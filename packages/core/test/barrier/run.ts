// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, readdir, readFile, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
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
import { startEngineeringPluginRunner } from "../../src/plugin-runner/index.ts";
import { LAUNCHER_SOCKET } from "../../src/plugin-runner/launcher-protocol.ts";
import { launcherPackets } from "../../src/plugin-runner/launcher-transport.ts";
import { DEFAULT_LIMITS, DOCKER, DOCKER_HOST, GROUP } from "../../src/plugin-runner/linux.ts";
import { encode, object, TOKEN } from "../../src/plugin-runner/protocol.ts";
import { startEngineeringSupervisor } from "../../src/plugin-runner/supervisor.ts";
import { TARGET_LIMITS } from "../../src/plugin-runner/target-profile.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";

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
    assert.ok(send);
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
const config = { mode: "ci", artefactStore: store, image, limits } as const;

function expect(label: string, actual: string, wanted: string) {
  failedCheck = label;
  results[label] = actual;
  assert.equal(actual, wanted, label);
}

async function counter(file: string, key: string): Promise<number> {
  const contents = await readFile(join(GROUP, file), "utf8");
  const line = contents.split("\n").find((value) => value.startsWith(`${key} `));
  assert.ok(line, key);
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
  assert.equal(first?.source, "launcher");
  return object(JSON.parse(first.body.toString("utf8")));
}

async function launchOutcome(request: string | Buffer): Promise<string> {
  const conn = launcherConnection(request);
  try {
    const reply = await launcherReply(conn);
    assert.equal(reply.type, "closed");
    assert.equal(typeof reply.outcome, "string");
    return String(reply.outcome);
  } finally {
    conn.socket.destroy();
  }
}

try {
  assert.notEqual(process.getuid?.(), 0);
  const open = { type: "open", image, store, limits };
  const absentDigest = "3".repeat(64);
  const before = {
    type: "run",
    lease: "4".repeat(64),
    installation: randomUUID(),
    digest: absentDigest,
  };
  expect("launch_before_open", await launchOutcome(encode(before)), "invalid_launch_request");
  const differentImage = `sha256:${"5".repeat(64)}`;
  expect(
    "launch_other_image",
    await launchOutcome(encode({ ...open, image: differentImage })),
    "barrier_unavailable",
  );
  expect(
    "launch_other_store",
    await launchOutcome(encode({ ...open, store: `${store}-other` })),
    "barrier_unavailable",
  );
  await assert.rejects(
    () =>
      startEngineeringSupervisor({
        ...config,
        limits: { ...limits, totalTasks: limits.totalTasks - 1 },
      }),
    { code: "barrier_unavailable" },
  );
  results.mismatched_kernel_limit = "barrier_unavailable";
  // The workflow also runs this fixture with a deliberately incorrect image.
  const admission = launcherConnection(encode(open));
  try {
    const reply = await launcherReply(admission);
    assert.equal(reply.type, "lease");
    assert.equal(typeof reply.token, "string");
    const token = String(reply.token);
    assert.ok(TOKEN.test(token));
    const valid = { ...before, lease: token };
    const wire = JSON.stringify(valid);
    expect(
      "launcher_1024_request_bytes",
      await launchOutcome(`${wire.padEnd(1024)}\n`),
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
      expect(label, await launchOutcome(raw), "invalid_launch_request");
    }
  } finally {
    admission.socket.end();
    await admission.packets.next();
    admission.socket.destroy();
  }
  const supervisor = await startEngineeringSupervisor(config);
  assert.equal(
    await docker([
      "ps",
      "-aq",
      "--filter",
      "name=weft-plugin-00000000-0000-4000-8000-000000000001",
    ]),
    "",
  );
  await assert.rejects(access(join(GROUP, `docker-${"0".repeat(64)}.scope`)), { code: "ENOENT" });
  results.stale_lock_and_orphans = "recovered";
  const local = createServer((socket) => socket.end());
  const pending: Promise<string>[] = [];
  let live = true;
  const errnos = new Map<string, string>();
  function run(
    input: object,
    options?: {
      readonly installation?: string;
      readonly digest?: string;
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
    expect("frame_65536_bytes", await run({ probe: "frame", bytes: 65_536 }), "complete");
    expect("frame_65537_bytes", await run({ probe: "frame", bytes: 65_537 }), "size");
    expect("sixteen_requests", await run({ probe: "flood", count: 16 }), "complete");
    expect("seventeenth_request", await run({ probe: "flood", count: 17 }), "rate");
    expect("slow_dispatch", await run({ probe: "slow" }), "timeout");
    expect("wrong_token", await run({ probe: "token" }), "context_denied");
    for (const probe of ["forged-installation", "undeclared-method", "forged-end"]) {
      expect(probe, await run({ probe }), "protocol");
    }

    failedCheck = "environment";
    const imageEnv = JSON.parse(
      await docker(["image", "inspect", "--format", "{{json .Config.Env}}", image]),
    ) as string[];
    const defaults = Object.fromEntries(
      imageEnv.map((entry) => {
        const split = entry.indexOf("=");
        return [entry.slice(0, split), entry.slice(split + 1)];
      }),
    );
    for (const [probe, verdict] of Object.entries({
      environment: "image_defaults_only",
      "proc-pids": "container_pids_only",
      "proc-environ": "host_environ_unreachable",
      "host-signal": "ESRCH",
      mount: "EPERM",
      unshare: "EPERM",
      "docker-socket": "ENOENT",
    })) {
      const observed = await run({ probe, defaults, hostPid: process.pid });
      expect(probe, observed === "complete" ? verdict : observed, verdict);
    }
    expect("process_memory_probe", await run({ probe: "process-memory" }), "complete");
    const memoryErrno = errnos.get("process-memory");
    assert.ok(memoryErrno === "EACCES" || memoryErrno === "EPERM");
    results.process_memory_errno = memoryErrno;

    failedCheck = "ptrace_same_uid_control";
    const yama = await readFile("/proc/sys/kernel/yama/ptrace_scope", "utf8")
      .then((value) => value.trim())
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "unavailable";
        throw error;
      });
    assert.match(yama, /^(0|1|2|3|unavailable)$/);
    results.ptrace_yama_scope = yama;
    // Keep the UID, capabilities and relationship to the container's own
    // PID 1 fixed. Remove only the container seccomp and AppArmor policies.
    const sameUid = await docker([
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
    assert.match(sameUid, /^(EPERM|allowed)$/);
    results.ptrace_same_uid_control = sameUid;
    const ptrace = await run({ probe: "ptrace" });
    expect("ptrace", ptrace === "complete" ? "EPERM" : ptrace, "EPERM");
    results.ptrace_attribution =
      sameUid === "allowed" ? "hardened_container_policy" : "host_policy_not_excluded";

    failedCheck = "kernel_positive_controls";
    for (const [probe, capability] of [
      ["mount", "SYS_ADMIN"],
      ["unshare", "SYS_ADMIN"],
      ["ptrace", "SYS_PTRACE"],
    ] as const) {
      assert.equal(
        await docker([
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
        ]),
        "allowed",
        probe,
      );
      results[`${probe}_control`] = "allowed";
    }
    assert.equal(
      await docker([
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
      ]),
      "visible",
    );
    results.host_signal_control = "visible";
    assert.equal(
      await docker([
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
      ]),
      "connected",
    );
    results.docker_socket_control = "connected";

    const canary = join(store, "host-canary");
    await writeFile(canary, "fictional barrier fixture");
    assert.equal(
      await docker([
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
      ]),
      "fictional barrier fixture",
    );
    results.filesystem_control = "readable";
    const hostHostname = (await readFile("/etc/hostname", "utf8")).trim();
    expect(
      "artefact_and_filesystem",
      await run({ probe: "filesystem", canary, hostHostname }),
      "complete",
    );
    assert.equal(await readFile(canary, "utf8"), "fictional barrier fixture");
    for (const [label, allowed] of Object.entries({
      "artefact-write": ["EROFS", "EACCES"],
      "host-read": ["ENOENT"],
      "host-write": ["ENOENT", "EROFS"],
    })) {
      const errno = errnos.get(label);
      assert.ok(errno && allowed.includes(errno));
      results[label] = errno;
    }
    await writeFile(join(store, `${"0".repeat(64)}.mjs`), artefact);
    expect(
      "artefact_digest_mismatch",
      await run({}, { digest: "0".repeat(64) }),
      "invalid_artefact",
    );

    const host = await docker([
      "network",
      "inspect",
      "bridge",
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
    ]);
    assert.match(host, /^\d{1,3}(\.\d{1,3}){3}$/);
    await new Promise<void>((resolve, reject) => {
      local.on("error", reject);
      local.listen(0, host, resolve);
    });
    const address = local.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    await docker([
      "run",
      "--rm",
      "--network",
      "bridge",
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "-e",
      "const s=require('node:net').connect(+process.argv[2],process.argv[1]); s.on('connect',()=>s.end());",
      host,
      String(port),
    ]);
    results.bridge_control = "connected";
    expect("network_none", await run({ probe: "network", host, port }), "complete");
    const networkErrno = errnos.get("network");
    assert.ok(networkErrno && ["ENETUNREACH", "EHOSTUNREACH"].includes(networkErrno));
    results.network_errno = networkErrno;

    const oom = await counter("memory.events", "oom_kill");
    const memoryStops = new Set(["memory_limit", "plugin_killed"]);
    assert.ok(memoryStops.has(await run({ probe: "memory" })));
    assert.ok((await counter("memory.events", "oom_kill")) > oom);
    results.memory_128_mib = "oom_kill";
    const aggregateOom = await counter("memory.events.local", "oom");
    const memory = await Promise.all(
      Array.from({ length: 3 }, () => run({ probe: "aggregate-memory" })),
    );
    assert.ok(memory.some((result) => memoryStops.has(result)));
    assert.ok(memory.includes("complete"));
    assert.ok(memory.every((result) => result === "complete" || memoryStops.has(result)));
    assert.ok((await counter("memory.events.local", "oom")) > aggregateOom);
    results.aggregate_memory = "oom_kill";
    const pids = await counter("pids.events", "max");
    expect("pid_64_limit", await run({ probe: "pids" }), "complete");
    assert.ok((await counter("pids.events", "max")) > pids);
    results.pids_kernel = "limit_hit";
    const pidsCounter = await access(join(GROUP, "pids.events.local")).then(
      () => "pids.events.local",
      () => "pids.events",
    );
    const aggregatePids = await counter(pidsCounter, "max");
    assert.deepEqual(
      await Promise.all(Array.from({ length: 3 }, () => run({ probe: "aggregate-pids" }))),
      ["complete", "complete", "complete"],
    );
    assert.ok((await counter(pidsCounter, "max")) > aggregatePids);
    results.aggregate_pids = "limit_hit";

    expect("detached_child_on_exit", await run({ probe: "descendant" }), "complete");
    expect(
      "detached_child_on_crash",
      await run({ probe: "descendant", crash: true }),
      "plugin_exited",
    );
    assert.ok(!(await readdir(GROUP)).some((entry) => entry.endsWith(".scope")));
    results.descendant_cleanup = "empty_cgroup";

    const throttled = await counter("cpu.stat", "nr_throttled");
    const installation = randomUUID();
    const first = run({ probe: "cpu" }, { installation });
    expect("one_process_per_installation", await run({}, { installation }), "busy");
    const cpus = [first, run({ probe: "cpu" }), run({ probe: "cpu" }), run({ probe: "cpu" })];
    expect("fifth_plugin", await run({}), "busy");
    for (const [index, result] of (await Promise.all(cpus)).entries()) {
      expect(`cpu_soft_limit_${index + 1}`, result, "cpu_limit");
    }
    assert.ok((await counter("cpu.stat", "nr_throttled")) > throttled);
    results.aggregate_cpu = "throttled";

    failedCheck = "broker_privileges_and_crash";
    let ready = () => {};
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const crashed = run({ probe: "idle" }, { started: ready });
    await Promise.race([
      started,
      crashed.then((outcome) => {
        throw new Error(outcome);
      }),
    ]);
    let siblingStart = () => {};
    const siblingReady = new Promise<void>((resolve) => {
      siblingStart = resolve;
    });
    const siblingStop = new AbortController();
    const sibling = run({ probe: "idle" }, { started: siblingStart, signal: siblingStop.signal });
    await Promise.race([
      siblingReady,
      sibling.then((outcome) => {
        throw new Error(outcome);
      }),
    ]);
    const identities = new Map<number, string>();
    for (const name of await readdir("/sys/fs/cgroup/system.slice")) {
      if (!/^weft-plugin-[0-9a-f-]+-broker\.scope$/.test(name)) continue;
      const pid = (
        await readFile(`/sys/fs/cgroup/system.slice/${name}/cgroup.procs`, "utf8")
      ).trim();
      if (pid === "") continue;
      assert.match(pid, /^[1-9][0-9]*$/);
      const identity = await readFile(`/proc/${pid}/status`, "utf8");
      const uid = Number(/^Uid:[ \t]+([0-9]+)/m.exec(identity)?.[1]);
      assert.ok(uid >= brokerUid && uid < brokerUid + 4);
      assert.match(
        identity,
        new RegExp(`^Uid:[ \\t]+${uid}[ \\t]+${uid}[ \\t]+${uid}[ \\t]+${uid}$`, "m"),
      );
      assert.match(
        identity,
        new RegExp(
          `^Gid:[ \\t]+${brokerGroup}[ \\t]+${brokerGroup}[ \\t]+${brokerGroup}[ \\t]+${brokerGroup}$`,
          "m",
        ),
      );
      assert.match(identity, /^Groups:[ \t]*$/m);
      for (const key of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
        assert.match(identity, new RegExp(`^${key}:\\s+0+$`, "m"));
      }
      identities.set(uid, pid);
    }
    assert.equal(identities.size, 2);
    const pid = identities.get(brokerUid);
    const siblingPid = identities.get(brokerUid + 1);
    assert.ok(pid && siblingPid);
    const namespace = (target: string) =>
      privileged("/usr/bin/readlink", [`/proc/${target}/ns/net`]);
    const hostNetwork = await namespace("self");
    const brokerNetwork = await namespace(pid);
    const siblingNetwork = await namespace(siblingPid);
    for (const value of [hostNetwork, brokerNetwork, siblingNetwork])
      assert.match(value, /^net:\[\d+\]$/);
    assert.equal(new Set([hostNetwork, brokerNetwork, siblingNetwork]).size, 3);
    results.broker_network = "isolated";
    const fd = (uid: number, target: string) =>
      privileged("/usr/bin/setpriv", [
        "--reuid",
        String(uid),
        "--regid",
        String(brokerGroup),
        "--clear-groups",
        process.execPath,
        "-e",
        "try { require('node:fs').readlinkSync('/proc/'+process.argv[1]+'/fd/0'); console.log('visible'); } catch (e) { console.log(e.code); }",
        target,
      ]);
    assert.equal(await fd(brokerUid, pid), "visible");
    const deniedFd = await fd(brokerUid, siblingPid);
    assert.match(deniedFd, /^(EACCES|EPERM)$/);
    results.sibling_broker_fd = deniedFd;
    results.broker_gid_and_groups = "dedicated_gid_no_supplementary_groups";
    await privileged("/usr/bin/setpriv", [
      "--reuid",
      String(brokerUid),
      "--regid",
      String(brokerGroup),
      "--clear-groups",
      "/bin/sh",
      "-c",
      "test ! -w /var/run/docker.sock && test ! -w /run/weft-plugin-launcher.sock",
    ]);
    results.broker_uid_capabilities_sockets = "unprivileged_no_caps_no_sockets";
    await privileged("/bin/kill", ["-KILL", pid]);
    expect("broker_crash", await crashed, "broker_failed");
    siblingStop.abort();
    expect("sibling_stop", await sibling, "stopped");
    assert.ok(!(await readdir(GROUP)).some((entry) => entry.endsWith(".scope")));

    const startedAt = performance.now();
    expect("wall_deadline", await run({ probe: "idle" }), "wall_timeout");
    const wall = Math.round(performance.now() - startedAt);
    assert.ok(wall >= 11_900 && wall < 16_000);
    results.wall_observed_ms = String(wall);
    assert.ok(!(await readdir(GROUP)).some((entry) => entry.endsWith(".scope")));

    const revoked = run({ probe: "idle" });
    await sleep(500);
    live = false;
    expect("revoked_work", await revoked, "context_denied");
  } finally {
    local.close();
    await supervisor.close();
    await Promise.all(pending);
  }

  failedCheck = "core_death";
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
    assert.equal(await Promise.race([coreReady, coreClosed]), "ready\n");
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
  assert.ok(!(await readdir(GROUP)).some((entry) => entry.endsWith(".scope")));
  results.core_death = "lease_recovered_empty_cgroup";

  failedCheck = "runner_admission";
  const db = await createTestDatabase();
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
    const owner = { kind: "user", id: person, session: await openFullSession(db, person) } as const;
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
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.ok(row);
      return { fact: row.id, contact };
    }
    const oldFact = await createFact();
    const plugin = {
      ...saluti,
      id: "com.example.barrier-test",
      data: {
        ...saluti.data,
        grants: [
          ...saluti.data.grants,
          { resource: "saluti.greeting", op: "create", fields: ["record_key", "label", "value"] },
        ],
      },
    };
    assert.deepEqual(await installPlugin(business, company, owner, JSON.stringify(plugin)), {
      answer: "installed",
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
    assert.deepEqual(await installPlugin(business, company, owner, JSON.stringify(otherPlugin)), {
      answer: "installed",
    });
    await asViewer(business, company, owner, async (client) => {
      const { rows } = await client.query(
        "select weft.plugin_data_put($1, 'other.greeting', 'host-canary', 'Example label', 'null') as answer",
        [otherPlugin.id],
      );
      assert.deepEqual(rows, [{ answer: "saved" }]);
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
      assert.deepEqual(await runner.dispatchFact(company, oldFact.fact), []);
      results.older_fact = "denied";
      assert.deepEqual(await runner.dispatchFact(otherCompany, fact), []);
      results.cross_tenant = "denied";
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await runner.dispatchFact(company, fact), [
          { plugin: plugin.id, outcome: "complete" },
        ]);
      }
      const { rows } = await admin.query(
        "select outcome from weft.audit_facts where action_id = 'core.plugin.data.created'",
      );
      assert.deepEqual(rows, [{ outcome: "succeeded" }]);
      results.cross_plugin = "denied";
      results.event_person_read = "denied";
      results.missing_idempotency_key = "idempotency_required";
      results.write_retry_and_event_replay = "one_record_one_fact";
      const target: PluginContextTarget = {
        companyId: company,
        actor: owner,
        pluginId: plugin.id,
        operation: "core.contact.read@1",
        targetId: contact,
      };
      const token = await issuePluginContext(business, target);
      assert.ok(token);
      try {
        expect("person_projection", await runner.runContact(target, token), "complete");
        expect(
          "person_cross_tenant",
          await runner.runContact({ ...target, companyId: otherCompany }, token),
          "context_denied",
        );
      } finally {
        await releasePluginContext(business, target, token);
      }
      assert.deepEqual(await changePlugin(business, company, owner, "disable", plugin.id), {
        answer: "disabled",
      });
      assert.deepEqual(await runner.dispatchFact(company, fact), []);
      results.disabled_replay = "denied";
    } finally {
      await runner.close();
    }

    failedCheck = "concurrent_dispatch_and_release";
    const idleId = "com.example.review-idle";
    const doneId = "com.example.review-later";
    for (const id of [idleId, doneId]) {
      assert.deepEqual(
        await installPlugin(business, company, owner, JSON.stringify({ ...saluti, id })),
        {
          answer: "installed",
        },
      );
    }
    const firstFact = (await createFact()).fact;
    const secondFact = (await createFact()).fact;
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
    const reviewed = await startEngineeringPluginRunner(
      {
        ...config,
        artefacts: { [idleId]: await eventFixture(firstFact), [doneId]: await eventFixture() },
      },
      { business, jobs },
    );
    const log: string[] = [];
    const stderr = console.error;
    console.error = (message: string) => {
      log.push(message);
    };
    try {
      const waiting = reviewed.dispatchFact(company, firstFact);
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
      assert.deepEqual(await changePlugin(business, company, owner, "disable", idleId), {
        answer: "disabled",
      });
      assert.deepEqual(await waiting, [
        { plugin: idleId, outcome: "context_denied" },
        { plugin: doneId, outcome: "complete" },
      ]);
      results.disabled_live_event = "context_denied";
      assert.deepEqual(log, ["weft plugin runner: event context release failed"]);
      results.failed_release = "logged_later_recipient_delivered";
    } finally {
      console.error = stderr;
      await reviewed.close();
    }
  } finally {
    await db.drop();
  }
  status = "passed";
} finally {
  await writeFile(
    report,
    `${JSON.stringify({ status, failed_check: status === "failed" ? failedCheck : null, results }, null, 2)}\n`,
  );
  if (native && process.connected) process.disconnect?.();
}
