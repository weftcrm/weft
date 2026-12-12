// SPDX-License-Identifier: AGPL-3.0-only
import { execFile, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { arch, release } from "node:os";
import { promisify } from "node:util";
import {
  type BarrierReport,
  type HostFacts,
  reportSummary,
  runnerFingerprint,
  sealReport,
} from "../../src/plugin-runner/gate.ts";
import { DOCKER, DOCKER_HOST, ENV } from "../../src/plugin-runner/linux.ts";
import { TARGET_BASE, TARGET_DEADLINES } from "../../src/plugin-runner/target-profile.ts";

const exec = promisify(execFile);
const setpriv = "/usr/bin/setpriv";
const kill = "/bin/kill";
const limits = { timeout: 5_000, maxBuffer: 128 * 1024, env: ENV };
const stage = "/run/weft-plugin-barrier";
const store = `${stage}/store`;
const label = "org.weftcrm.weft.barrier=native";
const controls = "weft-plugin-barrier-net";

async function docker(args: readonly string[]) {
  return (await exec(DOCKER, [...DOCKER_HOST, ...args], limits)).stdout.trim();
}

async function facts(): Promise<HostFacts> {
  const version = (value: string) =>
    /\b[0-9]+\.[0-9]+(?:\.[0-9]+)?\b/.exec(value)?.[0] ?? "unavailable";
  const sysctl = async (path: string) => {
    const value = (await readFile(`/proc/sys/kernel/${path}`, "utf8").catch(() => "")).trim();
    return /^[0-3]$/.test(value) ? value : "unavailable";
  };
  const os = /^PRETTY_NAME="([a-zA-Z0-9 .()]+)"$/m.exec(await readFile("/etc/os-release", "utf8"));
  const info = JSON.parse(await docker(["info", "--format", "{{json .}}"]));
  const security: string[] = info.SecurityOptions ?? [];
  const available = (await readFile("/sys/fs/cgroup/cgroup.controllers", "utf8")).trim().split(" ");
  return {
    os: os?.[1] ?? "Linux",
    kernel: version(release()),
    arch: arch(),
    docker: version(info.ServerVersion ?? ""),
    compose: version(await docker(["compose", "version", "--short"])),
    cgroup:
      info.CgroupVersion === "2" && info.CgroupDriver === "systemd" ? "v2 systemd" : "unsupported",
    controllers:
      ["cpu", "memory", "pids"].filter((entry) => available.includes(entry)).join(" ") ||
      "unavailable",
    apparmor: security.includes("name=apparmor") ? "enabled" : "unavailable",
    seccomp: security.includes("name=seccomp,profile=builtin") ? "builtin" : "unsupported",
    noNewPrivileges: security.includes("name=no-new-privileges")
      ? "daemon default"
      : "per container",
    yama: await sysctl("yama/ptrace_scope"),
    unprivilegedUserns: await sysctl("apparmor_restrict_unprivileged_userns"),
    node: version(process.version),
  };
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
      "packages/core/test/barrier/run.ts",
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
    console.log(JSON.stringify(await facts()));
    break;
  case "run":
    if (!first || !second) throw new Error("missing_suite_configuration");
    await run(first, Number(second));
    break;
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
    await writeFile(`${stage}/target.json`, sealReport(report), { mode: 0o644 });
    await writeFile(`${stage}/target.md`, reportSummary(report), { mode: 0o644 });
    if (!passed) process.exitCode = 1;
    break;
  }
  default:
    throw new Error("unknown_barrier_command");
}
