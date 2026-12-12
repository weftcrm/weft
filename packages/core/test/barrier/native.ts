// SPDX-License-Identifier: AGPL-3.0-only

import { execFile, spawn } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  type BarrierReport,
  openReport,
  reportSummary,
  runnerFingerprint,
  TARGET_REPORT,
} from "../../src/plugin-runner/gate.ts";
import { readHostFacts } from "../../src/plugin-runner/host.ts";
import { DOCKER, DOCKER_HOST, ENV } from "../../src/plugin-runner/linux.ts";
import {
  keyFingerprint,
  parseReportKeys,
  readReportKeys,
  TARGET_KEY,
} from "../../src/plugin-runner/report-key.ts";
import { TARGET_BASE, TARGET_DEADLINES } from "../../src/plugin-runner/target-profile.ts";
import {
  allowedDocker,
  controlNetwork as controls,
  inspectGateway,
  siblingFd,
  socketAccess,
} from "./native-controls.ts";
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
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  let gateway: string | undefined;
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
          if (command === DOCKER && !allowedDocker(args, image, store, child.pid ?? 0, gateway))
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
          } else if (command === DOCKER && ["ps", "image", "network"].includes(args[0] ?? "")) {
            output = await docker(args.map((arg) => (arg === "bridge" ? controls : arg)));
            if (args[0] === "network" && args[4] === inspectGateway) gateway = output;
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
        } catch {
          if (child.connected) child.send({ id, error: "probe_command_failed" }, () => undefined);
        }
      })().catch(() => child.kill("SIGKILL"));
    });
  });
  if (code !== 0) process.exitCode = 1;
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
  case "target-canary":
  case "report": {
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
    const fixture = mode === "target-canary";
    const passed =
      (fixture || first === "success") && outcome?.status === "passed" && settings !== undefined;
    const report: BarrierReport = {
      schema: 1,
      environment: fixture ? "target" : config.environment,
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
    const key = await privateKey(config.environment === "ci" ? ciPrivatePath : targetPrivatePath);
    const publicFile = publicConfig(key);
    const signed = signReport(report, key);
    const keys =
      config.environment === "ci" ? parseReportKeys(publicFile) : await readReportKeys(TARGET_KEY);
    if (keyFingerprint(keys.active) !== keyFingerprint(createPublicKey(key)))
      throw new Error("target_public_key_mismatch");
    openReport(Buffer.from(signed), keys);
    if (fixture) {
      if (config.environment === "ci") await writeFile(TARGET_KEY, publicFile, { mode: 0o644 });
      await writeFile(TARGET_REPORT, signed, { mode: 0o644 });
    } else {
      if (config.environment === "ci")
        await writeFile(`${stage}/target-key.json`, publicFile, { mode: 0o644 });
      await writeFile(`${stage}/target.json`, signed, { mode: 0o644 });
      await writeFile(`${stage}/target.md`, reportSummary(report), { mode: 0o644 });
    }
    if (!passed) process.exitCode = 1;
    break;
  }
  default:
    throw new Error("unknown_barrier_command");
}
