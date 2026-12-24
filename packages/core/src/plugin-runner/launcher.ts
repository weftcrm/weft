// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, chown, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readArtefactFile, sha256 } from "./artefact-store.ts";
import { RunnerError } from "./errors.ts";
import { requireTargetBarrier } from "./gate.ts";
import { checkTargetConfiguration, readHostFacts } from "./host.ts";
import { approvedCode, LAUNCHER_TRUST_FILE } from "./launcher-approval.ts";
import { LauncherHealth } from "./launcher-health.ts";
import {
  configuredLimits,
  LAUNCHER_SOCKET,
  type LaunchRequest,
  launchRequest,
  MAX_LAUNCH_REQUEST,
  MCP_ARTEFACT_STORE,
  MCP_LAUNCHER_SOCKET,
  requireLease,
} from "./launcher-protocol.ts";
import { LauncherQueue, type Turn } from "./launcher-queue.ts";
import {
  brokerPacket,
  launcherPacket,
  MAX_PACKET_BYTES,
  relayStart,
} from "./launcher-transport.ts";
import {
  cleanContainer,
  cleanLeftovers,
  containerOptions,
  copyArtefact,
  createContainer,
  DOCKER,
  DOCKER_HOST,
  docker,
  ENV,
  engineering,
  killGroup,
  type Limits,
  probe,
  reservedBrokerUids,
  sweepOrphans,
  verifyContainer,
  verifyLauncherNode,
  waitForEmptyGroup,
} from "./linux.ts";
import { LAUNCHER_RUN_MS } from "./target-profile.ts";

// The last argument is "persistent" for the service of an installation. A test launcher may name
// its test trust file there. Without one it runs only the code of its own release.
const [mode, store, imageOrRelease, coreGroup, firstBrokerUid, brokerGroup, service] =
  process.argv.slice(2);
const persistent = service === "persistent";
const socketPath = persistent ? MCP_LAUNCHER_SOCKET : LAUNCHER_SOCKET;
const account = (value: string | undefined): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,8}$/.test(value);
if (mode !== "target") engineering(mode);
if (
  process.getuid?.() !== 0 ||
  !store ||
  !isAbsolute(store) ||
  !imageOrRelease ||
  !account(coreGroup) ||
  !account(firstBrokerUid) ||
  !account(brokerGroup) ||
  coreGroup === brokerGroup ||
  (persistent
    ? mode !== "target" || store !== MCP_ARTEFACT_STORE
    : store === MCP_ARTEFACT_STORE || (service !== undefined && !isAbsolute(service)))
) {
  throw new Error("invalid_launcher_configuration");
}
await verifyLauncherNode(process.execPath);
const brokerUids = await reservedBrokerUids(Number(firstBrokerUid));
const target = mode === "target" ? await requireTargetBarrier(imageOrRelease) : undefined;
if (target) {
  const host = await readHostFacts().catch(() => undefined);
  const checked = checkTargetConfiguration(target, host, {
    brokerUid: Number(firstBrokerUid),
    coreGroup: Number(coreGroup),
    brokerGroup: Number(brokerGroup),
  });
  if (typeof checked === "string") throw new RunnerError(checked);
  await probe(checked, target.image);
}
const trust = persistent
  ? { path: LAUNCHER_TRUST_FILE, test: false }
  : service === undefined
    ? undefined
    : { path: service, test: true };
const runtime = {
  store,
  image: target?.image ?? imageOrRelease,
  brokerGroup,
  limits: target?.limits,
};
const brokerFile = fileURLToPath(new URL("broker.ts", import.meta.url));

interface Lease {
  readonly token: string;
  readonly limits: Limits;
  readonly turn: Turn;
  readonly active: Map<string, { uid: number; stop(): void; done: Promise<string> }>;
}
let lease: Lease | undefined;
const queue = new LauncherQueue();
const instance = randomUUID();
const health = new LauncherHealth(
  (left) => cleanLeftovers(instance, left),
  // The owner reads it with journalctl -u weft-plugin-launcher.
  (line) => console.error(`weft launcher: ${line}`),
);

function frame(socket: Socket, type: string, value: Record<string, string>) {
  if (!socket.destroyed) socket.write(launcherPacket({ type, ...value }));
}

function first(socket: Socket): Promise<LaunchRequest> {
  return new Promise((resolve, reject) => {
    const buffer = Buffer.alloc(MAX_LAUNCH_REQUEST + 1);
    let used = 0;
    const timer = setTimeout(() => fail(), 1_000);
    const closed = () => fail();
    function remove() {
      clearTimeout(timer);
      socket.off("data", data);
      socket.off("close", closed);
      socket.off("end", closed);
    }
    function fail() {
      remove();
      reject(new RunnerError("invalid_launch_request"));
    }
    function data(chunk: Buffer) {
      const newline = chunk.indexOf(10);
      if (chunk.length > buffer.length - used) return fail();
      used += chunk.copy(buffer, used);
      if (newline < 0) return;
      socket.pause();
      remove();
      try {
        resolve(launchRequest(buffer.subarray(0, used)));
      } catch (error) {
        reject(error);
      }
    }
    socket.on("data", data);
    socket.once("close", closed);
    socket.once("end", closed);
  });
}

async function relayBroker(out: Readable, socket: Socket, signal: AbortSignal) {
  let bytes = 0;
  for await (const chunk of out) {
    if (signal.aborted || socket.destroyed) break;
    for (let offset = 0; offset < chunk.length; offset += MAX_PACKET_BYTES) {
      const piece = Buffer.from(chunk.subarray(offset, offset + MAX_PACKET_BYTES));
      bytes += piece.length;
      if (!socket.write(brokerPacket(piece))) await once(socket, "drain", { signal });
    }
  }
  return bytes;
}

/** Another job may close the launcher while this one waits for its start. */
function requireStart(): void {
  if (!health.open) throw new RunnerError("not_started");
}

async function run(
  socket: Socket,
  digest: string,
  uid: number,
  limits: Limits,
  signal: AbortSignal,
): Promise<string> {
  const name = `weft-plugin-${randomUUID()}`;
  const directory = await mkdtemp("/run/weft-plugin-");
  let attached: ReturnType<typeof spawn> | undefined;
  let outcome = "stopped";
  try {
    const path = await copyArtefact(runtime.store, digest, directory);
    // The digest of the bytes that will run, not the one that the caller asked for.
    const copied = sha256(await readArtefactFile(path));
    if (!(await approvedCode(runtime.store, copied, trust)))
      throw new RunnerError("unapproved_artefact");
    signal.throwIfAborted();
    await createContainer(name, containerOptions(name, runtime.image, path, limits, instance));
    signal.throwIfAborted();
    requireStart();
    const plugin = spawn(DOCKER, [...DOCKER_HOST, "start", "-ai", name], {
      env: ENV,
      stdio: ["pipe", "pipe", "ignore"],
    });
    attached = plugin;
    plugin.on("error", () => plugin.stdout.destroy());
    plugin.stdin.on("error", () => undefined);
    await verifyContainer(name, limits);
    signal.throwIfAborted();
    requireStart();
    const brokerScope = `/sys/fs/cgroup/system.slice/${name}-broker.scope`;

    const broker = spawn(
      "/usr/bin/systemd-run",
      [
        "--scope",
        "--quiet",
        "--collect",
        `--unit=${name}-broker`,
        "--property=CPUQuota=100%",
        "--property=MemoryMax=128M",
        "--property=MemorySwapMax=0",
        "--property=TasksMax=32",
        "/usr/bin/unshare",
        "--net",
        "/usr/bin/setpriv",
        "--reuid",
        String(uid),
        "--regid",
        runtime.brokerGroup,
        "--clear-groups",
        "--no-new-privs",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--bounding-set=-all",
        process.execPath,
        brokerFile,
        name,
        String(uid),
        runtime.brokerGroup,
      ],
      { env: ENV, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] },
    );
    const fromBroker = broker.stdout;
    const toBroker = broker.stdin;
    if (!fromBroker || !toBroker) throw new RunnerError("broker_failed");
    const input = broker.stdio[3] as Writable;
    const output = broker.stdio[4] as Readable;
    for (const stream of [toBroker, fromBroker, input, output]) stream.on("error", () => undefined);
    broker.on("error", () => undefined);
    let startupError = "none";
    broker.stderr?.on("data", (chunk: Buffer) => {
      const code =
        /\b(ERR_[A-Z0-9_]+|MODULE_NOT_FOUND|EACCES|EPERM|EBADF|ENOENT|barrier_unavailable)\b/.exec(
          chunk.toString("utf8"),
        )?.[1];
      if (code) startupError = code;
      else if (startupError === "none") startupError = "stderr";
    });
    const exit = new Promise<{ code: number | null; stoppedBy: NodeJS.Signals | null }>((resolve) =>
      broker.once("close", (code, stoppedBy) => resolve({ code, stoppedBy })),
    );
    const abort = () => {
      broker.kill("SIGKILL");
      void killGroup(brokerScope).catch(() => undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    // The privileged launcher forwards byte streams. Only the broker parses
    // plugin output, and only the core parses the broker's output.
    plugin.stdout.pipe(input);
    output.pipe(plugin.stdin, { end: false });
    const relayed = relayBroker(fromBroker, socket, signal).catch(() => 0);
    let refused = false;
    const stopRelay = relayStart(
      socket,
      toBroker,
      () => health.open,
      () => {
        refused = true;
        abort();
      },
    );
    try {
      const { code, stoppedBy } = await exit;
      const brokerOutput = await relayed;
      if (code !== 0 && !signal.aborted && !refused) {
        console.error("weft launcher: broker exited", code, stoppedBy, brokerOutput, startupError);
      }
      outcome = refused ? "not_started" : code === 0 ? "closed" : "broker_failed";
      if (!refused && plugin.stdout.readableEnded && code === 0 && !signal.aborted) {
        const status = await docker(["wait", name]);
        const oom = await docker(["inspect", "--format", "{{.State.OOMKilled}}", name]);
        // A clean exit lets the supervisor use the broker's framed outcome.
        // Missing completion remains a refusal even when the process exits 0.
        outcome =
          oom === "true"
            ? "memory_limit"
            : status === "152"
              ? "cpu_limit"
              : status === "137"
                ? "plugin_killed"
                : status === "0"
                  ? "closed"
                  : "plugin_exited";
      }
    } finally {
      signal.removeEventListener("abort", abort);
      stopRelay();
      try {
        await killGroup(brokerScope);
        await waitForEmptyGroup(brokerScope);
      } catch {
        health.close(name, directory);
        outcome = "cleanup_failed";
      }
    }
  } catch (error) {
    if (outcome !== "cleanup_failed")
      outcome = error instanceof RunnerError ? error.code : "runtime_failed";
    if (!signal.aborted && outcome === "runtime_timeout")
      console.error("weft launcher: Docker did not answer in time");
    if (!signal.aborted && outcome === "runtime_failed") {
      const code = (error as { code?: string })?.code;
      console.error(
        "weft launcher: runtime failed",
        code && /^[A-Z0-9_]+$/.test(code) ? code : "unknown",
      );
    }
  } finally {
    attached?.kill("SIGKILL");
    try {
      await cleanContainer(name);
      await rm(directory, { recursive: true, force: true });
    } catch {
      health.close(name, directory);
      outcome = "cleanup_failed";
    }
  }
  return outcome;
}

async function serve(socket: Socket) {
  const closed = new AbortController();
  socket.on("error", () => socket.destroy());
  socket.on("close", () => closed.abort());
  socket.on("end", () => closed.abort());
  try {
    const request = await first(socket);
    if (request.type === "run") health.requireOpen();
    else health.requireHope();
    if (request.type === "check") {
      if (!target) throw new RunnerError("barrier_unavailable");
      configuredLimits(request, runtime);
      frame(socket, "ready", {});
      return;
    }
    if (request.type === "open") {
      const limits = configuredLimits(request, runtime);
      // A caller that leaves while it waits must be seen, so the socket keeps reading.
      socket.resume();
      const turn = await queue.enter(request.queue ?? { kind: "background" }, closed.signal, () =>
        closed.abort(),
      );
      try {
        if (closed.signal.aborted) return;
        // This turn is the only one, and the runs of the turn before it have ended.
        await health.recover();
        await probe(limits, runtime.image);
        await sweepOrphans();
        if (closed.signal.aborted) return;
        const current: Lease = {
          token: randomBytes(32).toString("hex"),
          limits,
          turn,
          active: new Map(),
        };
        lease = current;
        try {
          turn.busy(false);
          frame(socket, "lease", { token: current.token });
          await new Promise<void>((resolve) => {
            if (closed.signal.aborted) resolve();
            else closed.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          for (const work of current.active.values()) work.stop();
          await Promise.allSettled([...current.active.values()].map(({ done }) => done));
        } finally {
          lease = undefined;
        }
        return;
      } finally {
        turn.release();
      }
    }
    const current = requireLease(request, lease);
    const used = new Set([...current.active.values()].map(({ uid }) => uid));
    const uid = brokerUids.find((candidate) => !used.has(candidate));
    if (uid === undefined || current.active.has(request.installation))
      throw new RunnerError("busy");
    const stop = new AbortController();
    const deadline = AbortSignal.timeout(target?.deadlines.launcherRunMs ?? LAUNCHER_RUN_MS);
    const done = run(
      socket,
      request.digest,
      uid,
      current.limits,
      AbortSignal.any([closed.signal, stop.signal, deadline]),
    );
    current.active.set(request.installation, { uid, stop: () => stop.abort(), done });
    current.turn.busy(true);
    try {
      const outcome = await done;
      const late = deadline.aborted && outcome !== "not_started";
      frame(socket, "closed", { outcome: late ? "launcher_timeout" : outcome });
    } finally {
      current.active.delete(request.installation);
      current.turn.busy(current.active.size > 0);
    }
  } catch (error) {
    frame(socket, "closed", {
      outcome: error instanceof RunnerError ? error.code : "runtime_failed",
    });
  } finally {
    socket.end(() => socket.destroy());
  }
}

// The singleton service starts under flock before it removes any stale socket.
const server = createServer({ allowHalfOpen: true }, (socket) => {
  void serve(socket);
});
// Every waiting caller holds one connection, besides the holder, its jobs and the checks.
server.maxConnections = 24;
await rm(socketPath, { force: true });
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(socketPath, resolve);
});
await chown(socketPath, 0, Number(coreGroup));
await chmod(socketPath, 0o660);
// Keep the service's signal handlers independent from the unprivileged core.
process.on("SIGTERM", () => {
  server.close();
  for (const work of lease?.active.values() ?? []) work.stop();
  void sleep(2_000).then(() => process.exit(0));
});
