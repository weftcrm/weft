// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, chown, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RunnerError } from "./errors.ts";
import {
  LAUNCHER_SOCKET,
  type LaunchRequest,
  launchRequest,
  MAX_LAUNCH_REQUEST,
} from "./launcher-protocol.ts";
import {
  cleanContainer,
  containerOptions,
  copyArtefact,
  DOCKER,
  DOCKER_HOST,
  docker,
  ENV,
  engineering,
  killGroup,
  type Limits,
  probe,
  sweepOrphans,
  verifyContainer,
} from "./linux.ts";

const [mode, store, image, coreGroup, brokerUid, brokerGroup] = process.argv.slice(2);
const account = (value: string | undefined): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,8}$/.test(value);
engineering(mode);
if (
  process.getuid?.() !== 0 ||
  !store ||
  !isAbsolute(store) ||
  !image ||
  !account(coreGroup) ||
  !account(brokerUid) ||
  !account(brokerGroup) ||
  coreGroup === brokerGroup
) {
  throw new Error("invalid_launcher_configuration");
}
const runtime = { store, image, brokerUid, brokerGroup };
const brokerFile = fileURLToPath(new URL("broker.ts", import.meta.url));

interface Lease {
  readonly token: string;
  readonly limits: Limits;
  readonly active: Map<string, { stop(): void; done: Promise<string> }>;
}
let lease: Lease | undefined;
let opening = false;
let unhealthy = false;

function frame(socket: Socket, type: string, value: Record<string, string>) {
  if (!socket.destroyed) socket.write(`${JSON.stringify({ type, ...value })}\n`);
}

function first(socket: Socket): Promise<LaunchRequest> {
  return new Promise((resolve, reject) => {
    const buffer = Buffer.alloc(MAX_LAUNCH_REQUEST);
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
      const end = newline < 0 ? chunk.length : newline;
      if (end > buffer.length - used || (newline >= 0 && newline !== chunk.length - 1))
        return fail();
      used += chunk.copy(buffer, used, 0, end);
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

async function run(
  socket: Socket,
  digest: string,
  limits: Limits,
  signal: AbortSignal,
): Promise<string> {
  const name = `weft-plugin-${randomUUID()}`;
  const directory = await mkdtemp("/run/weft-plugin-");
  let attached: ReturnType<typeof spawn> | undefined;
  let outcome = "stopped";
  try {
    const path = await copyArtefact(runtime.store, digest, directory);
    signal.throwIfAborted();
    await docker(containerOptions(name, runtime.image, path, limits));
    signal.throwIfAborted();
    const plugin = spawn(DOCKER, [...DOCKER_HOST, "start", "-ai", name], {
      env: ENV,
      stdio: ["pipe", "pipe", "ignore"],
    });
    attached = plugin;
    plugin.on("error", () => plugin.stdout.destroy());
    plugin.stdin.on("error", () => undefined);
    await verifyContainer(name, limits);
    signal.throwIfAborted();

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
        "/usr/bin/setpriv",
        "--reuid",
        runtime.brokerUid,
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
    let brokerOutput = 0;
    let startupError = "none";
    fromBroker.on("data", (chunk: Buffer) => {
      brokerOutput += chunk.length;
    });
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
      void killGroup(`/sys/fs/cgroup/system.slice/${name}-broker.scope`).catch(() => undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    // The privileged launcher forwards byte streams. Only the broker parses
    // plugin output, and only the core parses the broker's output.
    plugin.stdout.pipe(input);
    output.pipe(plugin.stdin, { end: false });
    fromBroker.pipe(socket, { end: false });
    socket.pipe(toBroker);
    try {
      const { code, stoppedBy } = await exit;
      if (code !== 0 && !signal.aborted) {
        console.error("weft launcher: broker exited", code, stoppedBy, brokerOutput, startupError);
      }
      outcome = code === 0 ? "closed" : "broker_failed";
      if (plugin.stdout.readableEnded && code === 0 && !signal.aborted) {
        const status = await docker(["wait", name]);
        const oom = await docker(["inspect", "--format", "{{.State.OOMKilled}}", name]);
        outcome =
          oom === "true"
            ? "memory_limit"
            : status === "152"
              ? "cpu_limit"
              : status === "137"
                ? "plugin_killed"
                : "plugin_exited";
      }
    } finally {
      signal.removeEventListener("abort", abort);
      socket.unpipe(toBroker);
      await killGroup(`/sys/fs/cgroup/system.slice/${name}-broker.scope`);
    }
  } catch (error) {
    outcome = error instanceof RunnerError ? error.code : "runtime_failed";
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
      unhealthy = true;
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
    if (unhealthy) throw new RunnerError("runner_unavailable");
    if (request.type === "open") {
      if (opening || lease) throw new RunnerError("runner_busy");
      opening = true;
      try {
        if (request.image !== runtime.image || request.store !== runtime.store) {
          throw new RunnerError("barrier_unavailable");
        }
        await probe(request.limits, runtime.image);
        await sweepOrphans();
        if (closed.signal.aborted) return;
        const current: Lease = {
          token: randomBytes(32).toString("hex"),
          limits: request.limits,
          active: new Map(),
        };
        lease = current;
        socket.resume();
        frame(socket, "lease", { token: current.token });
        await new Promise<void>((resolve) => {
          if (closed.signal.aborted) resolve();
          else closed.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        for (const work of current.active.values()) work.stop();
        await Promise.allSettled([...current.active.values()].map(({ done }) => done));
        lease = undefined;
        return;
      } finally {
        opening = false;
      }
    }
    const current = lease;
    if (!current || request.lease !== current.token)
      throw new RunnerError("invalid_launch_request");
    if (current.active.size >= 4 || current.active.has(request.installation))
      throw new RunnerError("busy");
    const stop = new AbortController();
    const deadline = AbortSignal.timeout(16_000);
    const done = run(
      socket,
      request.digest,
      current.limits,
      AbortSignal.any([closed.signal, stop.signal, deadline]),
    );
    current.active.set(request.installation, { stop: () => stop.abort(), done });
    try {
      const outcome = await done;
      frame(socket, "closed", { outcome: deadline.aborted ? "launcher_timeout" : outcome });
    } finally {
      current.active.delete(request.installation);
    }
  } catch (error) {
    frame(socket, "closed", {
      outcome: error instanceof RunnerError ? error.code : "runtime_failed",
    });
  } finally {
    socket.end();
  }
}

// The singleton service starts under flock before it removes any stale socket.
const server = createServer({ allowHalfOpen: true }, (socket) => {
  void serve(socket);
});
server.maxConnections = 12;
await rm(LAUNCHER_SOCKET, { force: true });
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(LAUNCHER_SOCKET, resolve);
});
await chown(LAUNCHER_SOCKET, 0, Number(coreGroup));
await chmod(LAUNCHER_SOCKET, 0o660);
// Keep the service's signal handlers independent from the unprivileged core.
process.on("SIGTERM", () => {
  server.close();
  for (const work of lease?.active.values() ?? []) work.stop();
  void sleep(2_000).then(() => process.exit(0));
});
