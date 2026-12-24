// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createSite,
  installPlugin,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  type PluginContextTarget,
  RUNTIME_ROLE,
  releasePluginContext,
  withCompany,
} from "../../src/index.ts";
import { approvalPath } from "../../src/plugin-runner/artefact-store.ts";
import { startEngineeringPluginRunner } from "../../src/plugin-runner/index.ts";
import { LAUNCHER_SOCKET } from "../../src/plugin-runner/launcher-protocol.ts";
import { launcherPackets } from "../../src/plugin-runner/launcher-transport.ts";
import { DEFAULT_LIMITS, DOCKER, DOCKER_HOST, GROUP } from "../../src/plugin-runner/linux.ts";
import { encode, object, TOKEN } from "../../src/plugin-runner/protocol.ts";
import { startEngineeringSupervisor } from "../../src/plugin-runner/supervisor.ts";
import { TARGET_LIMITS } from "../../src/plugin-runner/target-profile.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";

import { checkAggregateMemory, memoryStop } from "./aggregate-memory.ts";
import {
  bridgeClient,
  containerAddress,
  listenerInspect,
  listenerPort,
  listenerRemove,
  listenerRun,
  siblingFd,
  socketAccess,
} from "./native-controls.ts";
import { publicFailure } from "./public-failure.ts";
import { approveBundle, readTestSigners, testApproval } from "./test-approval.ts";

const image = process.argv[2];
const report = process.argv[3];
const store = process.argv[4];
const brokerUid = Number(process.argv[5]);
const brokerGroup = Number(process.argv[6]);
if (!image || !report || !store || !brokerUid || !brokerGroup)
  throw new Error("Supply the barrier fixture configuration");
const results: Record<string, string> = {};
const exec = promisify(execFile);
const native = process.env.WEFT_BARRIER_NATIVE === "1";
const limits = native ? TARGET_LIMITS : DEFAULT_LIMITS;
let commandId = 0;
async function privileged(command: string, args: readonly string[]) {
  if (native) {
    const id = ++commandId;
    const send = process.send?.bind(process);
    if (!send) throw new Error("probe_channel_closed");
    return new Promise<string>((resolve, reject) => {
      const receive = (response: { id: number; output?: string; error?: string }) => {
        if (response.id !== id) return;
        clearTimeout(deadline);
        process.off("message", receive);
        if (response.output !== undefined) resolve(response.output);
        else reject(new Error(response.error ?? "probe_command_failed"));
      };
      const deadline = setTimeout(() => {
        process.off("message", receive);
        reject(new Error("probe_command_timeout"));
      }, 6_000);
      process.on("message", receive);
      send({ id, command, args });
    });
  }
  const { stdout } = await exec("/usr/bin/sudo", ["-n", command, ...args], { timeout: 5_000 });
  return stdout.trim();
}
const docker = (args: readonly string[]) =>
  privileged(DOCKER, native ? args : [...DOCKER_HOST, ...args]);
let failedCheck = "fixture_setup";
let status = "failed";
const artefact = await readFile(new URL("plugin.mjs", import.meta.url));
const digest = createHash("sha256").update(artefact).digest("hex");
await writeFile(join(store, `${digest}.mjs`), artefact);
const signers = readTestSigners(await readFile(join(dirname(report), "signers.json"), "utf8"));
await approveBundle(store, digest, signers);
const config = { mode: "ci", artefactStore: store, image, limits } as const;

async function checking(label: string, body: () => Promise<void>) {
  failedCheck = label;
  await body();
}

async function expect(label: string, produce: () => Promise<string>, wanted: string) {
  failedCheck = label;
  const actual = await produce();
  results[label] = actual;
  assert.equal(actual, wanted, label);
}

async function counter(file: string, key: string): Promise<number> {
  const contents = await readFile(join(GROUP, file), "utf8");
  const line = contents.split("\n").find((value) => value.startsWith(`${key} `));
  if (!line) throw new Error(`missing_counter_${key}`);
  return Number(line.split(" ")[1]);
}

function launcherConnection(request: Buffer | string) {
  const socket = createConnection(LAUNCHER_SOCKET);
  socket.on("error", () => undefined);
  socket.write(request);
  return { socket, packets: launcherPackets(socket) };
}

async function launcherReply(connection: ReturnType<typeof launcherConnection>) {
  const first = (await connection.packets.next()).value;
  if (first?.source !== "launcher") throw new Error("launcher_reply");
  return object(JSON.parse(first.body.toString("utf8")));
}

async function launchOutcome(request: string | Buffer): Promise<string> {
  const conn = launcherConnection(request);
  try {
    const reply = await launcherReply(conn);
    if (reply.type !== "closed" || typeof reply.outcome !== "string") {
      throw new Error("launcher_reply");
    }
    return reply.outcome;
  } finally {
    conn.socket.destroy();
  }
}

try {
  await checking("fixture_setup", async () => {
    if (process.getuid?.() === 0) throw new Error("fixture_setup");
  });
  const open = { type: "open", image, store, limits };
  const absentDigest = "3".repeat(64);
  const before = {
    type: "run",
    lease: "4".repeat(64),
    installation: randomUUID(),
    digest: absentDigest,
  };
  await expect("launch_before_open", () => launchOutcome(encode(before)), "invalid_launch_request");
  const differentImage = `sha256:${"5".repeat(64)}`;
  await expect(
    "launch_other_image",
    () => launchOutcome(encode({ ...open, image: differentImage })),
    "barrier_unavailable",
  );
  await expect(
    "launch_other_store",
    () => launchOutcome(encode({ ...open, store: `${store}-other` })),
    "barrier_unavailable",
  );
  await checking("mismatched_kernel_limit", async () => {
    await assert.rejects(
      () =>
        startEngineeringSupervisor({
          ...config,
          limits: { ...limits, totalTasks: limits.totalTasks - 1 },
        }),
      { code: "barrier_unavailable" },
    );
    results.mismatched_kernel_limit = "barrier_unavailable";
  });
  // The workflow also runs this fixture with a deliberately incorrect image.
  const admission = launcherConnection(encode(open));
  try {
    let token = "";
    await checking("launcher_lease", async () => {
      const reply = await launcherReply(admission);
      if (reply.type !== "lease" || typeof reply.token !== "string" || !TOKEN.test(reply.token)) {
        throw new Error("launcher_lease");
      }
      token = reply.token;
    });
    const valid = { ...before, lease: token };
    const wire = JSON.stringify(valid);
    await expect(
      "launcher_1024_request_bytes",
      () => launchOutcome(`${wire.padEnd(1024)}\n`),
      "invalid_artefact",
    );
    const invalidUtf8 = Buffer.from(encode(valid));
    invalidUtf8[invalidUtf8.indexOf(absentDigest)] = 0xff;
    for (const [label, raw] of Object.entries({
      launcher_1025_request_bytes: `${wire.padEnd(1025)}\n`,
      launcher_trailing: `${wire}\n `,
      launcher_missing_newline: wire,
      launcher_utf8: invalidUtf8,
      launcher_stale_lease: encode(before),
      launcher_lease_shape: encode({ ...valid, lease: "x" }),
      launcher_installation: encode({ ...valid, installation: "x" }),
      launcher_digest: encode({ ...valid, digest: "../fixture" }),
      launcher_extra_key: encode({ ...valid, argv: [] }),
    })) {
      await expect(label, () => launchOutcome(raw), "invalid_launch_request");
    }
  } finally {
    admission.socket.end();
    await admission.packets.next();
    admission.socket.destroy();
  }
  let supervisor!: Awaited<ReturnType<typeof startEngineeringSupervisor>>;
  await checking("supervisor_start", async () => {
    supervisor = await startEngineeringSupervisor(config);
  });
  await checking("stale_lock_and_orphans", async () => {
    const listed = await docker([
      "ps",
      "-aq",
      "--filter",
      "name=weft-plugin-00000000-0000-4000-8000-000000000001",
    ]);
    if (listed !== "") throw new Error("stale_lock_and_orphans");
    await assert.rejects(access(join(GROUP, `docker-${"0".repeat(64)}.scope`)), { code: "ENOENT" });
    results.stale_lock_and_orphans = "recovered";
  });
  const pending: Promise<string>[] = [];
  let live = true;
  const errnos = new Map<string, string>();
  function run(
    input: object,
    options?: {
      readonly installation?: string;
      readonly digest?: string;
      readonly beforeStart?: () => Promise<void>;
      readonly started?: () => void;
      readonly signal?: AbortSignal;
    },
  ) {
    const operation = supervisor.run({
      token: randomBytes(32).toString("hex"),
      installation: options?.installation ?? randomUUID(),
      digest: options?.digest ?? digest,
      ...(options?.signal ? { signal: options.signal } : {}),
      async current() {
        return live;
      },
      async start(emit) {
        if (options?.beforeStart) await options.beforeStart();
        emit(input);
        options?.started?.();
      },
      async call(call, signal) {
        if (call.id === "slow") await sleep(2_000, undefined, { signal });
        const observed = /^probe:([a-z-]+):([A-Z]+)$/.exec(call.id);
        if (observed?.[1] && observed[2]) errnos.set(observed[1], observed[2]);
        return { id: call.id, ok: true, result: null };
      },
    });
    pending.push(operation);
    return operation;
  }
  try {
    await expect("frame_65536_bytes", () => run({ probe: "frame", bytes: 65_536 }), "complete");
    await expect("frame_65537_bytes", () => run({ probe: "frame", bytes: 65_537 }), "size");
    await expect("sixteen_requests", () => run({ probe: "flood", count: 16 }), "complete");
    await expect("seventeenth_request", () => run({ probe: "flood", count: 17 }), "rate");
    await expect("slow_dispatch", () => run({ probe: "slow" }), "timeout");
    await expect("wrong_token", () => run({ probe: "token" }), "context_denied");
    for (const probe of ["forged-installation", "undeclared-method", "forged-end"]) {
      await expect(probe, () => run({ probe }), "protocol");
    }

    let defaults: Record<string, string> = {};
    await checking("environment", async () => {
      const imageEnv = JSON.parse(
        await docker(["image", "inspect", "--format", "{{json .Config.Env}}", image]),
      ) as string[];
      defaults = Object.fromEntries(
        imageEnv.map((entry) => {
          const split = entry.indexOf("=");
          return [entry.slice(0, split), entry.slice(split + 1)];
        }),
      );
    });
    for (const [probe, verdict] of Object.entries({
      environment: "image_defaults_only",
      "proc-pids": "container_pids_only",
      "proc-environ": "host_environ_unreachable",
      "host-signal": "ESRCH",
      mount: "EPERM",
      unshare: "EPERM",
      "docker-socket": "ENOENT",
    })) {
      await expect(
        probe,
        async () => {
          const observed = await run({ probe, defaults, hostPid: process.pid });
          return observed === "complete" ? verdict : observed;
        },
        verdict,
      );
    }
    await expect("process_memory_probe", () => run({ probe: "process-memory" }), "complete");
    await checking("process_memory_errno", async () => {
      const memoryErrno = errnos.get("process-memory");
      if (memoryErrno !== "EACCES" && memoryErrno !== "EPERM") {
        throw new Error("process_memory_errno");
      }
      results.process_memory_errno = memoryErrno;
    });

    let sameUid = "";
    await checking("ptrace_yama_scope", async () => {
      const yama = await readFile("/proc/sys/kernel/yama/ptrace_scope", "utf8")
        .then((value) => value.trim())
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "unavailable";
          throw error;
        });
      if (!/^(0|1|2|3|unavailable)$/.test(yama)) throw new Error("ptrace_yama_scope");
      results.ptrace_yama_scope = yama;
    });
    // Keep the UID, capabilities and relationship to the container's own
    // PID 1 fixed. Remove only the container seccomp and AppArmor policies.
    await checking("ptrace_same_uid_control", async () => {
      sameUid = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--init",
        "--user",
        "65534:65534",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "seccomp=unconfined",
        "--security-opt",
        "apparmor=unconfined",
        "--entrypoint",
        "/usr/local/bin/node",
        image,
        "-e",
        "require('node:child_process').execFileSync('/usr/local/bin/kernel-canary', ['ptrace'], {stdio:'inherit'})",
      ]);
      if (!/^(EPERM|allowed)$/.test(sameUid)) throw new Error("ptrace_same_uid_control");
      results.ptrace_same_uid_control = sameUid;
      results.ptrace_attribution =
        sameUid === "allowed" ? "hardened_container_policy" : "host_policy_not_excluded";
    });
    await expect(
      "ptrace",
      async () => {
        const ptrace = await run({ probe: "ptrace" });
        return ptrace === "complete" ? "EPERM" : ptrace;
      },
      "EPERM",
    );

    for (const [probe, capability] of [
      ["mount", "SYS_ADMIN"],
      ["unshare", "SYS_ADMIN"],
      ["ptrace", "SYS_PTRACE"],
    ] as const) {
      await checking(`${probe}_control`, async () => {
        const output = await docker([
          "run",
          "--rm",
          "--network",
          "none",
          "--init",
          "--user",
          "0:0",
          "--cap-add",
          capability,
          "--security-opt",
          "seccomp=unconfined",
          "--security-opt",
          "apparmor=unconfined",
          "--entrypoint",
          "/usr/local/bin/kernel-canary",
          image,
          probe,
        ]);
        if (output !== "allowed") throw new Error(`${probe}_control`);
        results[`${probe}_control`] = "allowed";
      });
    }
    await checking("host_signal_control", async () => {
      const output = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--pid",
        "host",
        "--entrypoint",
        "/usr/local/bin/node",
        image,
        "-e",
        "process.kill(Number(process.argv[1]),0); console.log('visible');",
        String(process.pid),
      ]);
      if (output !== "visible") throw new Error("host_signal_control");
      results.host_signal_control = "visible";
    });
    await checking("docker_socket_control", async () => {
      const output = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--mount",
        "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock,readonly",
        "--entrypoint",
        "/usr/local/bin/node",
        image,
        "-e",
        "const s=require('node:net').connect('/var/run/docker.sock'); s.once('connect',()=>{s.end(); console.log('connected')});",
      ]);
      if (output !== "connected") throw new Error("docker_socket_control");
      results.docker_socket_control = "connected";
    });

    const canary = join(store, "host-canary");
    await checking("filesystem_control", async () => {
      await writeFile(canary, "fictional barrier fixture");
      const output = await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "65534:65534",
        "--mount",
        `type=bind,src=${store},dst=/canary,readonly`,
        "--entrypoint",
        "/bin/cat",
        image,
        "/canary/host-canary",
      ]);
      if (output !== "fictional barrier fixture") throw new Error("filesystem_control");
      results.filesystem_control = "readable";
    });
    await expect(
      "artefact_and_filesystem",
      async () => {
        const hostHostname = (await readFile("/etc/hostname", "utf8")).trim();
        return run({ probe: "filesystem", canary, hostHostname });
      },
      "complete",
    );
    await checking("artefact_and_filesystem", async () => {
      if ((await readFile(canary, "utf8")) !== "fictional barrier fixture") {
        throw new Error("artefact_and_filesystem");
      }
    });
    for (const [label, allowed] of Object.entries({
      "artefact-write": ["EROFS", "EACCES"],
      "host-read": ["ENOENT"],
      "host-write": ["ENOENT", "EROFS"],
    })) {
      await checking(label, async () => {
        const errno = errnos.get(label);
        if (!errno || !allowed.includes(errno)) throw new Error(label);
        results[label] = errno;
      });
    }
    await checking("artefact_digest_mismatch", async () => {
      await writeFile(join(store, `${"0".repeat(64)}.mjs`), artefact);
    });
    await expect(
      "artefact_digest_mismatch",
      () => run({}, { digest: "0".repeat(64) }),
      "invalid_artefact",
    );
    // Whoever writes the store can add any bundle. It runs only with the signed review of exactly
    // these bytes in a plain file beside it. The signed report has no name for these checks.
    await checking("artefact_digest_mismatch", async () => {
      const source = Buffer.concat([artefact, Buffer.from("// Nobody reviewed this copy.\n")]);
      const other = createHash("sha256").update(source).digest("hex");
      const approval = approvalPath(store, other);
      const refused = async () =>
        assert.equal(await run({}, { digest: other }), "unapproved_artefact");
      await writeFile(join(store, `${other}.mjs`), source);
      await refused();
      await writeFile(approval, testApproval(digest, signers));
      await refused();
      await rm(approval);
      const elsewhere = join(store, "review.json");
      await writeFile(elsewhere, testApproval(other, signers));
      await symlink(elsewhere, approval);
      await refused();
      await rm(approval);
      await approveBundle(store, other, signers);
      assert.equal(await run({}, { digest: other }), "complete");
      for (const path of [approval, elsewhere, join(store, `${other}.mjs`)]) await rm(path);
    });

    // Two containers on the barrier network. The host firewall never sees this traffic.
    let bridgeHost = "";
    let bridgeError: unknown;
    try {
      await checking("bridge_control", async () => {
        await docker(listenerRun(image));
        let address = "";
        for (let attempt = 0; attempt < 20 && !containerAddress(address); attempt++) {
          address = (await docker(listenerInspect())).trim();
          if (!containerAddress(address)) await sleep(50);
        }
        if (!containerAddress(address)) throw new Error("bridge_listener_address");
        await docker(bridgeClient(image, address));
        results.bridge_control = "connected";
        bridgeHost = address;
      });
      await expect(
        "network_none",
        () => run({ probe: "network", host: bridgeHost, port: Number(listenerPort) }),
        "complete",
      );
      await checking("network_errno", async () => {
        const networkErrno = errnos.get("network");
        if (!networkErrno || !["ENETUNREACH", "EHOSTUNREACH"].includes(networkErrno)) {
          throw new Error("network_errno");
        }
        results.network_errno = networkErrno;
      });
    } catch (error) {
      bridgeError = error;
    }
    const saved = failedCheck;
    await checking("bridge_control", async () => {
      await docker(listenerRemove()).catch(() => undefined);
    });
    failedCheck = saved;
    if (bridgeError) {
      await checking(saved, async () => {
        throw bridgeError;
      });
    }

    await checking("memory_128_mib", async () => {
      const oom = await counter("memory.events", "oom_kill");
      const outcome = await run({ probe: "memory" });
      if (!memoryStop(outcome)) throw new Error("memory_128_mib");
      if (!((await counter("memory.events", "oom_kill")) > oom)) throw new Error("memory_128_mib");
      results.memory_128_mib = "oom_kill";
    });
    await checking("aggregate_memory", async () => {
      await checkAggregateMemory(
        (beforeStart) => run({ probe: "aggregate-memory" }, beforeStart ? { beforeStart } : {}),
        counter,
      );
      results.aggregate_memory = "oom_kill";
    });
    let pids = 0;
    await checking("pids_kernel", async () => {
      pids = await counter("pids.events", "max");
    });
    await expect("pid_64_limit", () => run({ probe: "pids" }), "complete");
    await checking("pids_kernel", async () => {
      if (!((await counter("pids.events", "max")) > pids)) throw new Error("pids_kernel");
      results.pids_kernel = "limit_hit";
    });
    await checking("aggregate_pids", async () => {
      const pidsCounter = await access(join(GROUP, "pids.events.local")).then(
        () => "pids.events.local",
        () => "pids.events",
      );
      const aggregatePids = await counter(pidsCounter, "max");
      const outcomes = await Promise.all(
        Array.from({ length: 3 }, () => run({ probe: "aggregate-pids" })),
      );
      if (outcomes.join(",") !== "complete,complete,complete") throw new Error("aggregate_pids");
      if (!((await counter(pidsCounter, "max")) > aggregatePids)) throw new Error("aggregate_pids");
      results.aggregate_pids = "limit_hit";
    });

    await expect("detached_child_on_exit", () => run({ probe: "descendant" }), "complete");
    await expect(
      "detached_child_on_crash",
      () => run({ probe: "descendant", crash: true }),
      "plugin_exited",
    );
    await checking("descendant_cleanup", async () => {
      if ((await readdir(GROUP)).some((entry) => entry.endsWith(".scope"))) {
        throw new Error("descendant_cleanup");
      }
      results.descendant_cleanup = "empty_cgroup";
    });

    const installation = randomUUID();
    let throttled = 0;
    let first: Promise<string> = Promise.resolve("");
    let extras: Promise<string>[] = [];
    await checking("aggregate_cpu", async () => {
      throttled = await counter("cpu.stat", "nr_throttled");
      first = run({ probe: "cpu" }, { installation });
    });
    await expect("one_process_per_installation", () => run({}, { installation }), "busy");
    await checking("aggregate_cpu", async () => {
      extras = [run({ probe: "cpu" }), run({ probe: "cpu" }), run({ probe: "cpu" })];
    });
    await expect("fifth_plugin", () => run({}), "busy");
    let finished: string[] = [];
    await checking("aggregate_cpu", async () => {
      finished = await Promise.all([first, ...extras]);
    });
    for (const [index, result] of finished.entries()) {
      await expect(`cpu_soft_limit_${index + 1}`, async () => result, "cpu_limit");
    }
    await checking("aggregate_cpu", async () => {
      if (!((await counter("cpu.stat", "nr_throttled")) > throttled)) {
        throw new Error("aggregate_cpu");
      }
      results.aggregate_cpu = "throttled";
    });

    let brokerPid = "";
    let siblingBrokerPid = "";
    let crashed: Promise<string> = Promise.resolve("");
    let sibling: Promise<string> = Promise.resolve("");
    const siblingStop = new AbortController();
    await checking("broker_crash", async () => {
      let ready = () => {};
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      crashed = run({ probe: "idle" }, { started: ready });
      await Promise.race([
        started,
        crashed.then((outcome) => {
          throw new Error(outcome);
        }),
      ]);
    });
    await checking("sibling_stop", async () => {
      let siblingStart = () => {};
      const siblingReady = new Promise<void>((resolve) => {
        siblingStart = resolve;
      });
      sibling = run({ probe: "idle" }, { started: siblingStart, signal: siblingStop.signal });
      await Promise.race([
        siblingReady,
        sibling.then((outcome) => {
          throw new Error(outcome);
        }),
      ]);
    });
    await checking("broker_uid_capabilities_sockets", async () => {
      const identities = new Map<number, string>();
      for (const name of await readdir("/sys/fs/cgroup/system.slice")) {
        if (!/^weft-plugin-[0-9a-f-]+-broker\.scope$/.test(name)) continue;
        const found = (
          await readFile(`/sys/fs/cgroup/system.slice/${name}/cgroup.procs`, "utf8")
        ).trim();
        if (found === "") continue;
        if (!/^[1-9][0-9]*$/.test(found)) throw new Error("broker_uid_capabilities_sockets");
        const identity = await readFile(`/proc/${found}/status`, "utf8");
        const uid = Number(/^Uid:[ \t]+([0-9]+)/m.exec(identity)?.[1]);
        const deny = () => {
          throw new Error("broker_uid_capabilities_sockets");
        };
        if (!(uid >= brokerUid && uid < brokerUid + 4)) deny();
        if (!new RegExp(`^Uid:[ \\t]+${uid}(?:[ \\t]+${uid}){3}$`, "m").test(identity)) deny();
        if (
          !new RegExp(`^Gid:[ \\t]+${brokerGroup}(?:[ \\t]+${brokerGroup}){3}$`, "m").test(identity)
        )
          deny();
        if (!/^Groups:[ \t]*$/m.test(identity)) deny();
        for (const key of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
          if (!new RegExp(`^${key}:\\s+0+$`, "m").test(identity)) deny();
        }
        identities.set(uid, found);
      }
      const foundBroker = identities.get(brokerUid);
      const foundSibling = identities.get(brokerUid + 1);
      if (identities.size !== 2 || !foundBroker || !foundSibling) {
        throw new Error("broker_uid_capabilities_sockets");
      }
      brokerPid = foundBroker;
      siblingBrokerPid = foundSibling;
      results.broker_gid_and_groups = "dedicated_gid_no_supplementary_groups";
    });
    await checking("broker_network", async () => {
      const namespace = (target: string) =>
        privileged("/usr/bin/readlink", [`/proc/${target}/ns/net`]);
      const hostNetwork = await namespace("self");
      const brokerNetwork = await namespace(brokerPid);
      const siblingNetwork = await namespace(siblingBrokerPid);
      for (const value of [hostNetwork, brokerNetwork, siblingNetwork]) {
        if (!/^net:\[\d+\]$/.test(value)) throw new Error("broker_network");
      }
      if (new Set([hostNetwork, brokerNetwork, siblingNetwork]).size !== 3) {
        throw new Error("broker_network");
      }
      results.broker_network = "isolated";
    });
    await checking("sibling_broker_fd", async () => {
      const fd = (uid: number, target: string) =>
        privileged("/usr/bin/setpriv", [
          "--reuid",
          String(uid),
          "--regid",
          String(brokerGroup),
          "--clear-groups",
          process.execPath,
          "-e",
          siblingFd,
          target,
        ]);
      if ((await fd(brokerUid, brokerPid)) !== "visible") throw new Error("sibling_broker_fd");
      const deniedFd = await fd(brokerUid, siblingBrokerPid);
      if (!/^(EACCES|EPERM)$/.test(deniedFd)) throw new Error("sibling_broker_fd");
      results.sibling_broker_fd = deniedFd;
    });
    await checking("broker_uid_capabilities_sockets", async () => {
      await privileged("/usr/bin/setpriv", [
        "--reuid",
        String(brokerUid),
        "--regid",
        String(brokerGroup),
        "--clear-groups",
        "/bin/sh",
        "-c",
        socketAccess,
      ]);
      results.broker_uid_capabilities_sockets = "unprivileged_no_caps_no_sockets";
    });
    await checking("broker_crash", async () => {
      await privileged("/bin/kill", ["-KILL", brokerPid]);
    });
    await expect("broker_crash", () => crashed, "broker_failed");
    siblingStop.abort();
    await expect("sibling_stop", () => sibling, "stopped");
    await checking("sibling_stop", async () => {
      if ((await readdir(GROUP)).some((entry) => entry.endsWith(".scope"))) {
        throw new Error("sibling_stop");
      }
    });

    const startedAt = performance.now();
    await expect("wall_deadline", () => run({ probe: "idle" }), "wall_timeout");
    await checking("wall_observed_ms", async () => {
      const wall = Math.round(performance.now() - startedAt);
      if (!(wall >= 11_900 && wall < 16_000)) throw new Error("wall_observed_ms");
      results.wall_observed_ms = String(wall);
      if ((await readdir(GROUP)).some((entry) => entry.endsWith(".scope"))) {
        throw new Error("wall_observed_ms");
      }
    });

    let revoked: Promise<string> = Promise.resolve("");
    await checking("revoked_work", async () => {
      revoked = run({ probe: "idle" });
      await sleep(500);
      live = false;
    });
    await expect("revoked_work", () => revoked, "context_denied");
  } finally {
    await supervisor.close();
    await Promise.all(pending);
  }

  await checking("core_death", async () => {
    const core = spawn(
      process.execPath,
      [fileURLToPath(new URL("core-canary.ts", import.meta.url)), image, store, digest],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const coreClosed = new Promise((resolve) => core.once("close", resolve));
    const coreReady = new Promise<string>((resolve) =>
      core.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8"))),
    );
    try {
      if ((await Promise.race([coreReady, coreClosed])) !== "ready\n") {
        throw new Error("core_ready");
      }
    } finally {
      core.kill("SIGKILL");
      await coreClosed;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const recovered = await startEngineeringSupervisor(config);
        await recovered.close();
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "runner_busy" || attempt >= 60) throw error;
        await sleep(50);
      }
    }
    if ((await readdir(GROUP)).some((entry) => entry.endsWith(".scope"))) {
      throw new Error("core_cgroup");
    }
    results.core_death = "lease_recovered_empty_cgroup";
  });

  let db!: Awaited<ReturnType<typeof createTestDatabase>>;
  await checking("runner_admission", async () => {
    db = await createTestDatabase();
  });
  try {
    const company = randomUUID();
    const otherCompany = randomUUID();
    const runtime = db.pool(RUNTIME_ROLE);
    const business = db.pool(BUSINESS_ROLE);
    const jobs = db.pool(JOBS_ROLE);
    const admin = await db.connect("admin");
    await admin.query("drop index weft.companies_one_company");
    await admin.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      otherCompany,
    ]);
    await withCompany(runtime, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
    const code = await issueInstallCode(runtime, company);
    const person = await createOwner(
      runtime,
      company,
      {
        code,
        name: "Marco",
        email: "marco@example.test",
      },
      async () => "hash-of-the-fixture-password",
    );
    const owner = {
      kind: "user",
      id: person,
      credential: { kind: "web" as const, session: await openFullSession(db, person) },
    } as const;
    const siteId = await createSite(business, company, owner, "Milano");
    async function createFact() {
      const contact = await createContact(business, company, owner, {
        name: "Anna Bianchi",
        kind: "person",
        siteId,
      });
      const { rows } = await admin.query<{ id: string }>(
        "select id from weft.audit_facts where target_id = $1 and action_id = 'core.contact.created'",
        [contact],
      );
      if (rows.length !== 1 || !rows[0]) throw new Error("contact_fact");
      return { fact: rows[0].id, contact };
    }
    const oldFact = await createFact();
    const plugin = {
      ...saluti,
      id: "com.example.barrier-test",
    };
    await checking("runner_admission", async () => {
      if (
        (await installPlugin(business, company, owner, JSON.stringify(plugin))).answer !==
        "installed"
      ) {
        throw new Error("plugin_install");
      }
    });
    const otherPlugin = {
      ...saluti,
      id: "com.example.other",
      data: {
        ...saluti.data,
        adds: { recordTypes: ["other.greeting"] },
        search: ["other.greeting"],
      },
    };
    await checking("runner_admission", async () => {
      if (
        (await installPlugin(business, company, owner, JSON.stringify(otherPlugin))).answer !==
        "installed"
      ) {
        throw new Error("plugin_install");
      }
      await asViewer(business, company, owner, async (client) => {
        const { rows } = await client.query(
          "select weft.plugin_data_put($1, 'other.greeting', 'host-canary', 'Example label', 'null') as answer",
          [otherPlugin.id],
        );
        if (rows.length !== 1 || rows[0]?.answer !== "saved") throw new Error("plugin_data");
      });
    });
    const { fact, contact } = await createFact();
    const runner = await startEngineeringPluginRunner(
      {
        ...config,
        artefacts: {
          [plugin.id]: { digest, publisher: plugin.publisher, version: plugin.version },
        },
      },
      { business, jobs },
    );
    try {
      await checking("older_fact", async () => {
        assert.deepEqual(await runner.dispatchFact(company, oldFact.fact), []);
        results.older_fact = "denied";
      });
      await checking("cross_tenant", async () => {
        assert.deepEqual(await runner.dispatchFact(otherCompany, fact), []);
        results.cross_tenant = "denied";
      });
      await checking("cross_plugin", async () => {
        assert.deepEqual(await runner.dispatchFact(company, fact), [
          { plugin: plugin.id, outcome: "complete" },
        ]);
      });
      await checking("write_retry_and_event_replay", async () => {
        assert.deepEqual(await runner.dispatchFact(company, fact), [
          { plugin: plugin.id, outcome: "complete" },
        ]);
        const { rows } = await admin.query(
          "select outcome from weft.audit_facts where action_id = 'core.plugin.data.created'",
        );
        assert.deepEqual(rows, [{ outcome: "succeeded" }]);
        results.cross_plugin = "denied";
        results.event_person_read = "denied";
        results.missing_idempotency_key = "idempotency_required";
        results.write_retry_and_event_replay = "one_record_one_fact";
      });
      const target: PluginContextTarget = {
        companyId: company,
        actor: owner,
        pluginId: plugin.id,
        operation: "core.contact.read@1",
        targetId: contact,
      };
      let token = "";
      await checking("person_projection", async () => {
        const issued = await issuePluginContext(business, target);
        if (!issued) throw new Error("plugin_context");
        token = issued;
      });
      try {
        await expect("person_projection", () => runner.runContact(target, token), "complete");
        await expect(
          "person_cross_tenant",
          () => runner.runContact({ ...target, companyId: otherCompany }, token),
          "context_denied",
        );
      } finally {
        await releasePluginContext(business, target, token);
      }
      await checking("disabled_replay", async () => {
        assert.deepEqual(await changePlugin(business, company, owner, "disable", plugin.id), {
          answer: "disabled",
        });
        assert.deepEqual(await runner.dispatchFact(company, fact), []);
        results.disabled_replay = "denied";
      });
    } finally {
      await runner.close();
    }

    const idleId = "com.example.review-idle";
    const doneId = "com.example.review-later";
    let firstFact = "";
    let secondFact = "";
    let reviewed!: Awaited<ReturnType<typeof startEngineeringPluginRunner>>;
    await checking("concurrent_dispatch_and_release", async () => {
      for (const id of [idleId, doneId]) {
        assert.deepEqual(
          await installPlugin(business, company, owner, JSON.stringify({ ...saluti, id })),
          { answer: "installed" },
        );
      }
      firstFact = (await createFact()).fact;
      secondFact = (await createFact()).fact;
      async function eventFixture(waitFor?: string) {
        const source = `
        import {createInterface} from "node:readline";
        const reader = createInterface({input: process.stdin});
        for await (const line of reader) {
          const { token, input } = JSON.parse(line);
          if (input.fact === ${JSON.stringify(waitFor ?? "")}) await new Promise(resolve => setTimeout(resolve, 20_000));
          process.stdout.write(JSON.stringify({type:"done", token}) + "\\n");
          break;
        }
      `;
        const digest = createHash("sha256").update(source).digest("hex");
        await writeFile(join(config.artefactStore, `${digest}.mjs`), source);
        await approveBundle(config.artefactStore, digest, signers);
        return { digest, publisher: saluti.publisher, version: saluti.version };
      }
      await admin.query(`
      create function weft.fixture_fail_event_release() returns trigger
      language plpgsql as $$
      begin
        if exists (select from weft.plugins p where p.id = old.installation
            and p.plugin_id = 'com.example.review-idle') then raise exception 'fixture release failure'; end if;
        return old;
      end
      $$;
      create trigger fixture_fail_event_release before delete on weft.plugin_event_contexts
      for each row execute function weft.fixture_fail_event_release();
    `);
      reviewed = await startEngineeringPluginRunner(
        {
          ...config,
          artefacts: { [idleId]: await eventFixture(firstFact), [doneId]: await eventFixture() },
        },
        { business, jobs },
      );
    });
    const log: string[] = [];
    const stderr = console.error;
    console.error = (message: string) => {
      log.push(message);
    };
    let waiting!: ReturnType<typeof reviewed.dispatchFact>;
    try {
      await checking("concurrent_facts", async () => {
        waiting = reviewed.dispatchFact(company, firstFact);
        void waiting.catch(() => undefined);
        for (let attempt = 0; ; attempt++) {
          const taken = (
            await admin.query<{ consumed: boolean }>(
              "select consumed from weft.plugin_event_contexts where fact = $1",
              [firstFact],
            )
          ).rows[0]?.consumed;
          if (taken) break;
          assert.ok(attempt < 100, "idle event was never delivered");
          await sleep(50);
        }
        assert.deepEqual(await reviewed.dispatchFact(company, secondFact), [
          { plugin: idleId, outcome: "busy" },
          { plugin: doneId, outcome: "complete" },
        ]);
        results.concurrent_facts = "busy";
      });
      await checking("disabled_live_event", async () => {
        assert.deepEqual(await changePlugin(business, company, owner, "disable", idleId), {
          answer: "disabled",
        });
        assert.deepEqual(await waiting, [
          { plugin: idleId, outcome: "context_denied" },
          { plugin: doneId, outcome: "complete" },
        ]);
        results.disabled_live_event = "context_denied";
      });
      await checking("failed_release", async () => {
        assert.deepEqual(log, ["weft plugin runner: event context release failed"]);
        results.failed_release = "logged_later_recipient_delivered";
      });
    } finally {
      console.error = stderr;
      await reviewed.close();
    }
  } finally {
    await db.drop();
  }
  status = "passed";
} catch (error) {
  console.error(`weft barrier: ${failedCheck}: ${publicFailure(error)}`);
  process.exitCode = 1;
} finally {
  await writeFile(
    report,
    `${JSON.stringify({ status, failed_check: status === "failed" ? failedCheck : null, results }, null, 2)}\n`,
  );
  if (native && process.connected) process.disconnect?.();
}
