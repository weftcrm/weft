// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { chmod, chown, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { artefactPath, sha256 } from "../../src/plugin-runner/artefact-store.ts";
import {
  type BarrierReport,
  openReport,
  reportSummary,
  runnerFingerprint,
} from "../../src/plugin-runner/gate.ts";
import { readHostFacts } from "../../src/plugin-runner/host.ts";
import {
  LAUNCHER_SOCKET,
  MCP_ARTEFACT_STORE,
  MCP_LAUNCHER_SOCKET,
} from "../../src/plugin-runner/launcher-protocol.ts";
import { DOCKER, DOCKER_HOST, ENV } from "../../src/plugin-runner/linux.ts";
import {
  keyFingerprint,
  parseReportKeys,
  readReportKeys,
  TARGET_KEY,
} from "../../src/plugin-runner/report-key.ts";
import { TARGET_BASE, TARGET_DEADLINES } from "../../src/plugin-runner/target-profile.ts";
import { canaryEvidence } from "./canary-evidence.ts";
import {
  allowedDocker,
  containerAddress,
  controlNetwork as controls,
  siblingFd,
  socketAccess,
} from "./native-controls.ts";
import { commandFailure, publicFailure } from "./public-failure.ts";
import {
  ciPrivatePath,
  privateKey,
  publicConfig,
  signReport,
  targetPrivatePath,
} from "./sign-report.ts";

const exec = promisify(execFile);
const setpriv = "/usr/bin/setpriv";
const kill = "/bin/kill";
const limits = { timeout: 5_000, maxBuffer: 128 * 1024, env: ENV };
const stage = "/run/weft-plugin-barrier";
const store = `${stage}/store`;
const label = "org.weftcrm.weft.barrier=native";

async function docker(args: readonly string[]) {
  return (await exec(DOCKER, [...DOCKER_HOST, ...args], limits)).stdout.trim();
}

async function run(image: string, brokerUid: number) {
  const uid = String(brokerUid + 4);
  const gid = String(brokerUid + 5);
  const child = spawn(
    setpriv,
    [
      "--reuid",
      uid,
      "--regid",
      uid,
      "--clear-groups",
      "--no-new-privs",
      process.execPath,
      `${stage}/dependencies/packages/core/test/barrier/run.ts`,
      image,
      `${stage}/test/outcomes.json`,
      store,
      String(brokerUid),
      gid,
    ],
    {
      env: {
        ...ENV,
        HOME: stage,
        WEFT_CANARY: "fictional",
        WEFT_BARRIER_NATIVE: "1",
        DATABASE_URL: `postgres://postgres@localhost/postgres?host=${encodeURIComponent(`${stage}/db/socket`)}`,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let listenerIp: string | undefined;
  let stderr = "";
  child.stdout?.on("data", () => undefined);
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < 2048) stderr += chunk.slice(0, 2048 - stderr.length);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
    child.on("message", (value: unknown) => {
      void (async () => {
        // Private test-only channel from the reviewed unprivileged harness.
        // No plugin or broker inherits it. Nothing listens on a host socket.
        const { id, command, args } = value as { id: number; command: string; args: string[] };
        if (
          !Number.isSafeInteger(id) ||
          !Array.isArray(args) ||
          args.length > 40 ||
          args.some((arg) => typeof arg !== "string" || arg.length > 1024)
        )
          return;
        let output: string;
        try {
          if (command === DOCKER && !allowedDocker(args, image, store, child.pid ?? 0, listenerIp))
            throw new Error("unsupported_control");
          if (command === DOCKER && args[0] === "run") {
            output = await docker([
              "run",
              "--label",
              label,
              "--log-driver",
              "none",
              ...args
                .slice(1)
                .map((arg, index, tail) =>
                  arg === "bridge" && tail[index - 1] === "--network" ? controls : arg,
                ),
            ]);
          } else if (
            command === DOCKER &&
            ["ps", "image", "inspect", "rm"].includes(args[0] ?? "")
          ) {
            const keep = args[0] === "inspect" || args[0] === "rm";
            output = await docker(
              keep ? args : args.map((arg) => (arg === "bridge" ? controls : arg)),
            );
            if (args[0] === "inspect") listenerIp = containerAddress(output) ? output : undefined;
          } else if (command === setpriv) {
            const target = Number(args[1]);
            if (
              args[0] !== "--reuid" ||
              !Number.isInteger(target) ||
              target < brokerUid ||
              target >= brokerUid + 4 ||
              args[2] !== "--regid" ||
              args[3] !== gid ||
              args[4] !== "--clear-groups"
            )
              throw new Error("unsupported_control");
            const commandArgs = args.slice(5);
            const fd =
              commandArgs.length === 4 &&
              commandArgs[0] === process.execPath &&
              commandArgs[1] === "-e" &&
              commandArgs[2] === siblingFd &&
              /^[1-9][0-9]*$/.test(commandArgs[3] ?? "");
            const access =
              commandArgs.length === 3 &&
              commandArgs[0] === "/bin/sh" &&
              commandArgs[1] === "-c" &&
              commandArgs[2] === socketAccess;
            if (!fd && !access) throw new Error("unsupported_control");
            output = (
              await exec(
                setpriv,
                [...args.slice(0, 5), "--no-new-privs", "--", ...args.slice(5)],
                limits,
              )
            ).stdout.trim();
          } else if (
            command === "/usr/bin/readlink" &&
            args.length === 1 &&
            /^\/proc\/(self|[1-9][0-9]*)\/ns\/net$/.test(args[0] ?? "")
          ) {
            output = (await exec(command, args, limits)).stdout.trim();
          } else if (
            command === kill &&
            args.length === 2 &&
            args[0] === "-KILL" &&
            /^[1-9][0-9]*$/.test(args[1] ?? "")
          ) {
            const group = await readFile(`/proc/${args[1]}/cgroup`, "utf8");
            if (!/^0::\/system\.slice\/weft-plugin-[a-f0-9-]{36}-broker\.scope\n$/.test(group))
              throw new Error("unsupported_control");
            output = (await exec(kill, args, limits)).stdout.trim();
          } else {
            throw new Error("unsupported_control");
          }
          if (child.connected) child.send({ id, output }, () => undefined);
        } catch (error) {
          if (child.connected) child.send({ id, error: commandFailure(error) }, () => undefined);
        }
      })().catch(() => child.kill("SIGKILL"));
    });
  });
  if (code !== 0) {
    process.exitCode = 1;
    const detail = publicFailure(new Error(stderr.trim()));
    const line = detail.startsWith("weft barrier:") ? detail : `weft barrier: ${detail}`;
    process.stderr.write(`${line}\n`);
  }
}

async function measuredReport(first?: string, second?: string) {
  const config = JSON.parse(await readFile(`${stage}/config.json`, "utf8"));
  const settings = await readFile(`${stage}/settings.json`, "utf8").then(
    JSON.parse,
    () => undefined,
  );
  const outcome = await readFile(`${stage}/test/outcomes.json`, "utf8").then(
    JSON.parse,
    () => undefined,
  );
  const image = await readFile(`${stage}/image`, "utf8").then(
    (raw) => raw.trim(),
    () => null,
  );
  const passed = first === "success" && outcome?.status === "passed" && settings !== undefined;
  const report: BarrierReport = {
    schema: 1,
    environment: config.environment,
    commit: config.commit,
    fingerprint: await runnerFingerprint(process.cwd()),
    host: JSON.parse(await readFile(`${stage}/facts.json`, "utf8")),
    runtimeBase: TARGET_BASE,
    image,
    brokerUid: config.brokerUid,
    limits: settings?.limits ?? null,
    deadlines: TARGET_DEADLINES,
    status: passed ? "passed" : "failed",
    failed_check: passed ? null : (outcome?.failed_check ?? second ?? "native_setup"),
    results: { ...settings?.results, ...outcome?.results },
  };
  return report;
}

function canaryProcess(
  command: string,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv = ENV,
) {
  const child = spawn(command, args, { env, stdio: ["pipe", "inherit", "inherit"] });
  const done = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  });
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  return { child, done };
}

const canaryInput = "packages/core/test/barrier/canary-input.ts";

/** Starts the launcher of this checkout as root and waits for its socket. */
async function startTargetLauncher(
  input: string,
  brokerUid: number,
  from: string,
  service: string,
  path: string,
) {
  const root = process.cwd();
  const core = brokerUid + 4;
  const previousUmask = process.umask(0o077);
  let launcher: ReturnType<typeof canaryProcess>;
  try {
    launcher = canaryProcess(
      process.execPath,
      [
        "--import",
        `./${canaryInput}`,
        "packages/core/src/plugin-runner/launcher.ts",
        "target",
        from,
        root,
        String(core),
        String(brokerUid),
        String(brokerUid + 5),
        service,
      ],
      input,
    );
  } finally {
    process.umask(previousUmask);
  }
  for (let attempt = 0; ; attempt++) {
    const socket = await stat(path).catch(() => undefined);
    if (socket?.isSocket() && socket.gid === core && (socket.mode & 0o777) === 0o660)
      return launcher;
    if (attempt === 49 || launcher.child.exitCode !== null) {
      launcher.child.kill("SIGTERM");
      await launcher.done;
      throw new Error("target_canary_launcher_unavailable");
    }
    await sleep(100);
  }
}

/** Runs one harness of this folder as the unprivileged core. */
function coreCanary(
  input: string,
  uid: string,
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv = ENV,
) {
  return canaryProcess(
    setpriv,
    [
      "--reuid",
      uid,
      "--regid",
      uid,
      "--clear-groups",
      "--no-new-privs",
      process.execPath,
      "--import",
      `${stage}/dependencies/${canaryInput}`,
      `${stage}/dependencies/packages/core/test/barrier/${script}`,
      process.cwd(),
      ...args,
    ],
    input,
    env,
  ).done;
}

/**
 * The service of an installation, with its own arguments, store, socket and trust file. The bundle
 * and its signed review are good: only the mark of a test file decides. Without the mark the same
 * service, still running, accepts the same keys.
 */
async function runPersistentCanary(input: string, brokerUid: number) {
  // Imported here: the other commands also run before the workspace packages are linked.
  const { LAUNCHER_TRUST_FILE } = await import("../../src/plugin-runner/launcher-approval.ts");
  const { approveBundle, readTestSigners } = await import("./test-approval.ts");
  const base = dirname(MCP_ARTEFACT_STORE);
  const core = brokerUid + 4;
  // Never on a machine that has an installation: this directory must be new.
  await mkdir(base, { mode: 0o755 });
  try {
    for (const [path, mode] of [
      [dirname(MCP_LAUNCHER_SOCKET), 0o750],
      [MCP_ARTEFACT_STORE, 0o770],
      [dirname(LAUNCHER_TRUST_FILE), 0o755],
    ] as const) {
      await mkdir(path);
      await chown(path, 0, core);
      await chmod(path, mode);
    }
    const bundle = await readFile(new URL("plugin.mjs", import.meta.url));
    const digest = sha256(bundle);
    const signers = readTestSigners(await readFile(`${stage}/test/signers.json`, "utf8"));
    await writeFile(artefactPath(MCP_ARTEFACT_STORE, digest), bundle, { mode: 0o444 });
    await approveBundle(MCP_ARTEFACT_STORE, digest, signers);
    const { test, ...keys } = JSON.parse(await readFile(`${stage}/launcher-trust.json`, "utf8"));
    assert.equal(test, true);
    const launcher = await startTargetLauncher(
      input,
      brokerUid,
      MCP_ARTEFACT_STORE,
      "persistent",
      MCP_LAUNCHER_SOCKET,
    );
    try {
      for (const [trust, outcome] of [
        [{ test, ...keys }, "unapproved_artefact"],
        [keys, "complete"],
      ] as const) {
        await writeFile(LAUNCHER_TRUST_FILE, JSON.stringify(trust));
        await chmod(LAUNCHER_TRUST_FILE, 0o644);
        assert.equal(
          await coreCanary(input, String(core), "persistent-canary.ts", [outcome]),
          0,
          "persistent_canary_failed",
        );
      }
    } finally {
      launcher.child.kill("SIGTERM");
      await launcher.done;
    }
    process.stderr.write("weft barrier: the persistent service refuses a test trust file\n");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function runTargetCanary() {
  const report = await measuredReport("success");
  assert.equal(report.status, "passed");
  const root = process.cwd();
  const evidence = canaryEvidence(root, report);
  if (report.environment === "target") {
    const enrolled = await readReportKeys(TARGET_KEY);
    assert.throws(() => openReport(Buffer.from(evidence.report), enrolled), {
      code: "barrier_report_tampered",
    });
  }
  const input = JSON.stringify(evidence);
  const launcher = await startTargetLauncher(
    input,
    report.brokerUid,
    store,
    `${stage}/launcher-trust.json`,
    LAUNCHER_SOCKET,
  );
  try {
    const harness = coreCanary(
      input,
      String(report.brokerUid + 4),
      "target-canary.ts",
      [store, `${stage}/test/signers.json`],
      {
        ...ENV,
        DATABASE_URL: `postgres://postgres@localhost/postgres?host=${encodeURIComponent(`${stage}/db/socket`)}`,
      },
    );
    assert.equal(await harness, 0, "target_canary_failed");
  } finally {
    launcher.child.kill("SIGTERM");
    await launcher.done;
  }
  // A server that measures its own barrier may already hold an installation.
  if (report.environment === "ci") await runPersistentCanary(input, report.brokerUid);
}

const [mode, first, second] = process.argv.slice(2);
switch (mode) {
  case "profile": {
    const { TARGET_BASE, TARGET_LIMITS } = await import(
      "../../src/plugin-runner/target-profile.ts"
    );
    console.log(Object.values({ TARGET_BASE, ...TARGET_LIMITS }).join(" "));
    break;
  }
  case "facts":
    console.log(JSON.stringify(await readHostFacts()));
    break;
  case "run":
    if (!first || !second) throw new Error("missing_suite_configuration");
    await run(first, Number(second));
    break;
  case "key-init": {
    const key = await privateKey(first === "ci" ? ciPrivatePath : targetPrivatePath, true);
    process.stderr.write(
      `weft barrier: local signing key ready (created if absent); fingerprint ${keyFingerprint(createPublicKey(key))}\n`,
    );
    process.stdout.write(publicConfig(key));
    break;
  }
  case "key-check": {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 4096) throw new Error("target_public_key_mismatch");
      chunks.push(chunk);
    }
    const reviewed = parseReportKeys(Buffer.concat(chunks).toString("utf8"));
    if (
      keyFingerprint(reviewed.active) !==
      keyFingerprint(createPublicKey(await privateKey(targetPrivatePath)))
    ) {
      throw new Error("target_public_key_mismatch");
    }
    break;
  }
  case "trust-init": {
    // The launcher reads the public keys from a file of root. Only the test core gets the private
    // ones. They live for this run and are in no trust file that an installation accepts.
    const { createTestSigners } = await import("./test-approval.ts");
    const uid = Number(first);
    if (!Number.isInteger(uid) || uid <= 0) throw new Error("missing_suite_configuration");
    const { trust, signers } = createTestSigners();
    await writeFile(`${stage}/launcher-trust.json`, trust, { mode: 0o644, flag: "wx" });
    await writeFile(`${stage}/test/signers.json`, signers, { mode: 0o400, flag: "wx" });
    await chown(`${stage}/test/signers.json`, uid, uid);
    break;
  }
  case "target-canary":
    await runTargetCanary();
    break;
  case "report": {
    const complete =
      first === "success" &&
      (await stat(`${stage}/cleanup-complete`).catch(() => undefined))?.uid === 0 &&
      (await readFile(`${stage}/check`, "utf8").catch(() => "")).trim() === "passed";
    const report = await measuredReport(complete ? "success" : "failed", second);
    const ci = report.environment === "ci";
    const key = await privateKey(ci ? ciPrivatePath : targetPrivatePath);
    const publicFile = publicConfig(key);
    const signed = signReport(report, key);
    const keys = ci ? parseReportKeys(publicFile) : await readReportKeys(TARGET_KEY);
    if (keyFingerprint(keys.active) !== keyFingerprint(createPublicKey(key)))
      throw new Error("target_public_key_mismatch");
    openReport(Buffer.from(signed), keys);
    if (ci) await writeFile(`${stage}/target-key.json`, publicFile, { mode: 0o644 });
    await writeFile(`${stage}/target.json`, signed, { mode: 0o600 });
    await writeFile(`${stage}/target.md`, reportSummary(report), { mode: 0o600 });
    if (report.status !== "passed") process.exitCode = 1;
    break;
  }
  default:
    throw new Error("unknown_barrier_command");
}
