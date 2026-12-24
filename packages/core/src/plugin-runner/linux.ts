// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, open, readdir, readFile, rm, rmdir, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { artefactPath, readArtefactFile, sha256 } from "./artefact-store.ts";
import { RunnerError } from "./errors.ts";
import type { Limits } from "./limits.ts";

export { DEFAULT_LIMITS, type Limits, limitsFor } from "./limits.ts";

const exec = promisify(execFile);
export const ENV = { PATH: "/usr/bin:/bin", LANG: "C" };
export const DOCKER = "/usr/bin/docker";
export const DOCKER_HOST = ["--host", "unix:///var/run/docker.sock"];
export const SLICE = "weftplugins.slice";
export const GROUP = `/sys/fs/cgroup/${SLICE}`;
const SYSTEM = "/sys/fs/cgroup/system.slice";
const PLUGIN_SCOPE = /^docker-[0-9a-f]{64}\.scope$/;
export const DIGEST = /^[0-9a-f]{64}$/;
export const NAME = /^weft-plugin-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const BROKER_SCOPE = /^weft-plugin-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-broker\.scope$/;
export const BROKER_TASKS = 4;
/** Its value names one process of the launcher. */
export const LAUNCHER_LABEL = "org.weftcrm.weft.launcher";
const MIB = 1024 * 1024;
const DOCKER_MS = 5_000;
/** The time of one whole cleanup, whatever its steps are. */
export const CLEANUP_MS = 10_000;

export function engineering(mode: unknown): void {
  if (process.platform !== "linux") throw new RunnerError("unsupported_platform");
  if ((mode !== "ci" && mode !== "development") || process.env.NODE_ENV === "production") {
    throw new RunnerError("engineering_only");
  }
}

/** Docker commands that create a container and have not ended, by the name of the container. */
const creating = new Map<string, Promise<void>>();

/** Runs one step of a cleanup. The signal ends with the time of the whole cleanup. */
type Step = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;

/**
 * Every cleanup runs here, against one time that is fixed when it begins. Whatever takes time in
 * it, a Docker command or not, goes through `step`: no step starts after the end, none is waited
 * for after the end, and a cleanup whose last step ended late did not end well. `code` says what
 * a cleanup that took too long is.
 */
async function cleanup(
  work: (step: Step) => Promise<void>,
  code = "cleanup_failed",
): Promise<void> {
  const stop = new AbortController();
  const end = performance.now() + CLEANUP_MS;
  const late = () => stop.abort(new RunnerError(code));
  const timer = setTimeout(late, CLEANUP_MS);
  const ended = new Promise<never>((_, reject) => {
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
  });
  ended.catch(() => undefined);
  // The timer fires late in a busy process, so the clock is read too.
  const look = () => {
    if (performance.now() >= end) late();
    stop.signal.throwIfAborted();
  };
  try {
    await work(async (start) => {
      look();
      try {
        return await Promise.race([start(stop.signal), ended]);
      } finally {
        look();
      }
    });
    look();
  } finally {
    clearTimeout(timer);
  }
}

async function within(work: Promise<unknown>, code: string, signal?: AbortSignal): Promise<void> {
  const stop = new AbortController();
  const late = sleep(DOCKER_MS, undefined, {
    signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal,
  }).then(() => {
    throw new RunnerError(code);
  });
  try {
    await Promise.race([work, late]);
  } finally {
    stop.abort();
    late.catch(() => undefined);
  }
}

/**
 * Gives up after the same time as every Docker command, but leaves the client alive. Docker goes
 * on with a creation whose client was killed, and only the end of the client tells that the
 * container can no longer appear after a cleanup.
 */
export async function createContainer(name: string, options: readonly string[]): Promise<void> {
  const client = exec(DOCKER, [...DOCKER_HOST, ...options], {
    env: ENV as unknown as NodeJS.ProcessEnv,
    maxBuffer: 128 * 1024,
  });
  const ended = client.then(
    () => undefined,
    () => undefined,
  );
  creating.set(name, ended);
  void ended.then(() => creating.delete(name));
  await within(client, "runtime_timeout");
}

/** `runtime_timeout` when Docker did not end the command in time, for example on a busy disk. */
export async function docker(args: readonly string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec(DOCKER, [...DOCKER_HOST, ...args], {
    // Next's ProcessEnv requires NODE_ENV. The child still receives only PATH and LANG.
    env: ENV as unknown as NodeJS.ProcessEnv,
    maxBuffer: 128 * 1024,
    timeout: DOCKER_MS,
    ...(signal && { signal }),
    // It has no way to stay alive after its time.
    killSignal: "SIGKILL",
  }).catch((error: { killed?: boolean; code?: unknown }) => {
    // Too much output also kills the client, and says so in its code.
    if (error.killed && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw new RunnerError("runtime_timeout");
    throw error;
  });
  return stdout.trim();
}

export async function verifyLauncherNode(path: string): Promise<void> {
  const identity = await stat(path);
  if (!identity.isFile() || identity.uid !== 0 || (identity.mode & 0o022) !== 0) {
    throw new RunnerError("invalid_launcher_node");
  }
}

export async function reservedBrokerUids(first: number): Promise<number[]> {
  if (!Number.isSafeInteger(first) || first < 1_000 || first + BROKER_TASKS > 65_534) {
    throw new RunnerError("invalid_broker_uid_range");
  }
  const { stdout } = await exec("/usr/bin/getent", ["passwd"], {
    env: ENV as unknown as NodeJS.ProcessEnv,
    timeout: 1_000,
  });
  const assigned = new Set(stdout.split("\n").map((line) => Number(line.split(":")[2])));
  const uids = Array.from({ length: BROKER_TASKS }, (_, offset) => first + offset);
  if (uids.some((uid) => assigned.has(uid))) throw new RunnerError("invalid_broker_uid_range");
  return uids;
}

export function noCapabilities(status: string): boolean {
  return ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].every((key) =>
    new RegExp(`^${key}:[ \\t]+0+$`, "m").test(status),
  );
}

async function file(group: string, name: string, signal?: AbortSignal): Promise<string> {
  const options = { encoding: "utf8", ...(signal && { signal }) } as const;
  return (await readFile(join(group, name), options)).trim();
}

export async function groupLimits(
  group: string,
  memory: number,
  tasks: number,
  cpu: number,
  requireKill = true,
) {
  const [quota, period] = (await file(group, "cpu.max")).split(" ").map(Number);
  const memoryBytes = await file(group, "memory.max");
  const pids = await file(group, "pids.max");
  if (
    !quota ||
    !period ||
    quota / period !== cpu / 100 ||
    memoryBytes !== String(memory * MIB) ||
    (await file(group, "memory.swap.max")) !== "0" ||
    pids !== String(tasks)
  )
    throw new RunnerError("barrier_unavailable");
  if (requireKill) await access(join(group, "cgroup.kill"), constants.W_OK);
  return {
    memoryMiB: Number(memoryBytes) / MIB,
    tasks: Number(pids),
    cpuPercent: (quota / period) * 100,
  };
}

export async function probe(limits: Limits, image: string): Promise<void> {
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw new RunnerError("invalid_runtime_image");
  try {
    if (process.getuid?.() !== 0 || (await statfs(GROUP)).type !== 0x63677270) {
      throw new RunnerError("barrier_unavailable");
    }
    await access("/usr/bin/systemd-run", constants.X_OK);
    await groupLimits(GROUP, limits.totalMemoryMiB, limits.totalTasks, limits.totalCpuPercent);
    const info = JSON.parse(await docker(["info", "--format", "{{json .}}"]));
    if (
      info.CgroupVersion !== "2" ||
      info.CgroupDriver !== "systemd" ||
      typeof info.KernelVersion !== "string" ||
      !info.SecurityOptions?.includes("name=seccomp,profile=builtin")
    )
      throw new RunnerError("barrier_unavailable");
    const imageInfo = JSON.parse(
      await docker(["image", "inspect", "--format", "{{json .}}", image]),
    );
    if (imageInfo.Id !== image || Object.keys(imageInfo.Config?.Volumes ?? {}).length) {
      throw new RunnerError("barrier_unavailable");
    }
  } catch (error) {
    // A slow Docker says nothing against the barrier, and no lease was given yet.
    if (error instanceof RunnerError && error.code === "runtime_timeout") throw error;
    throw new RunnerError("barrier_unavailable");
  }
}

export async function copyArtefact(store: string, digest: string, directory: string) {
  if (!DIGEST.test(digest)) throw new RunnerError("invalid_artefact");
  const path = artefactPath(directory, digest);
  let created = false;
  try {
    const bytes = await readArtefactFile(artefactPath(store, digest));
    if (bytes.length === 0 || sha256(bytes) !== digest) throw new RunnerError("invalid_artefact");
    const fd = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o400,
    );
    created = true;
    try {
      await fd.writeFile(bytes);
      if (sha256(await readArtefactFile(path)) !== digest) {
        throw new RunnerError("invalid_artefact");
      }
      await fd.chmod(0o444);
    } finally {
      await fd.close();
    }
    return path;
  } catch {
    if (created) await rm(path, { force: true }).catch(() => undefined);
    throw new RunnerError("invalid_artefact");
  }
}

// Trusted bootstrap blocks before plugin code loads, until the broker verifies
// the live cgroups. It reads a single byte and leaves the RPC stream untouched.
const BOOTSTRAP =
  "if (require('node:fs').readSync(0,Buffer.alloc(1))!==1) process.exit(1); import('/weft/plugin.mjs')";

export function containerOptions(
  name: string,
  image: string,
  path: string,
  l: Limits,
  launcher?: string,
) {
  return [
    "create",
    "--name",
    name,
    ...(launcher === undefined ? [] : ["--label", `${LAUNCHER_LABEL}=${launcher}`]),
    "--interactive",
    "--pull",
    "never",
    "--runtime",
    "runc",
    "--cgroup-parent",
    SLICE,
    "--cgroupns",
    "private",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,noexec,nosuid,nodev,size=${l.tmpMiB}m,mode=1777`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    "65534:65534",
    "--pids-limit",
    String(l.tasks),
    "--memory",
    `${l.memoryMiB}m`,
    "--memory-swap",
    `${l.memoryMiB}m`,
    "--cpus",
    String(l.cpuPercent / 100),
    "--ulimit",
    `cpu=${l.cpuSoftSeconds}:${l.cpuHardSeconds}`,
    "--ulimit",
    "core=0:0",
    "--ulimit",
    "nofile=64:64",
    "--ipc",
    "none",
    "--init",
    "--network",
    "none",
    "--log-driver",
    "none",
    "--no-healthcheck",
    "--mount",
    `type=bind,src=${path},dst=/weft/plugin.mjs,readonly`,
    "--entrypoint",
    "/usr/local/bin/node",
    image,
    "-e",
    BOOTSTRAP,
  ];
}

class ContainerVerificationError extends RunnerError {
  readonly reason: string;

  constructor(reason: string) {
    super("barrier_unavailable");
    this.reason = reason;
  }
}

export async function verifyContainer(name: string, limits: Limits): Promise<Limits> {
  // The trusted bootstrap may still be starting when attach returns.
  for (let attempt = 0; attempt < 20; attempt++) {
    const raw = await docker(["inspect", "--format", "{{.Id}} {{.State.Pid}}", name]);
    const [id, pid] = raw.split(" ");
    if (id && DIGEST.test(id) && pid && /^[1-9][0-9]*$/.test(pid)) {
      const scope = `docker-${id}.scope`;
      if ((await file(`/proc/${pid}`, "cgroup")) !== `0::/${SLICE}/${scope}`) {
        throw new ContainerVerificationError("cgroup");
      }
      const status = await file(`/proc/${pid}`, "status");
      if (!/^Seccomp:\s+2$/m.test(status)) throw new ContainerVerificationError("seccomp");
      if (!/^NoNewPrivs:\s+1$/m.test(status))
        throw new ContainerVerificationError("noNewPrivileges");
      if (!noCapabilities(status)) throw new ContainerVerificationError("capabilities");
      if (!/^Uid:\s+65534\s+65534\s+65534\s+65534$/m.test(status)) {
        throw new ContainerVerificationError("uid");
      }
      const host = JSON.parse(await docker(["inspect", "--format", "{{json .HostConfig}}", name]));
      if (host.NetworkMode !== "none") throw new ContainerVerificationError("network");
      if (host.ReadonlyRootfs !== true) throw new ContainerVerificationError("rootfs");
      const settings = await file(`/proc/${pid}`, "limits");
      const cpu = /^Max cpu time[ \t]+(\d+)[ \t]+(\d+)[ \t]+seconds[ \t]*$/m.exec(settings);
      if (
        Number(cpu?.[1]) !== limits.cpuSoftSeconds ||
        Number(cpu?.[2]) !== limits.cpuHardSeconds
      ) {
        throw new ContainerVerificationError("cpu");
      }
      if (!/^Max open files[ \t]+64[ \t]+64[ \t]+files[ \t]*$/m.test(settings)) {
        throw new ContainerVerificationError("nofile");
      }
      const temp = await statfs(`/proc/${pid}/root/tmp`);
      if (temp.type !== 0x01021994 || temp.bsize * temp.blocks !== limits.tmpMiB * MIB) {
        throw new ContainerVerificationError("tmpfs");
      }
      const local = await groupLimits(
        join(GROUP, scope),
        limits.memoryMiB,
        limits.tasks,
        limits.cpuPercent,
      );
      const total = await groupLimits(
        GROUP,
        limits.totalMemoryMiB,
        limits.totalTasks,
        limits.totalCpuPercent,
      );
      return {
        ...local,
        cpuSoftSeconds: Number(cpu?.[1]),
        cpuHardSeconds: Number(cpu?.[2]),
        tmpMiB: (temp.bsize * temp.blocks) / MIB,
        totalMemoryMiB: total.memoryMiB,
        totalTasks: total.tasks,
        totalCpuPercent: total.cpuPercent,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new ContainerVerificationError("start_timeout");
}

export async function killGroup(group: string, signal?: AbortSignal): Promise<void> {
  try {
    const kill = await open(join(group, "cgroup.kill"), constants.O_WRONLY);
    try {
      signal?.throwIfAborted();
      await kill.writeFile("1");
    } finally {
      await kill.close();
    }
  } catch (error) {
    if (!goneGroup(error)) throw error;
  }
}

function goneGroup(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENODEV";
}

async function waitForEmptyGroup(scope: string, step: Step): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const events = await step((signal) => file(scope, "cgroup.events", signal));
      if (events.includes("populated 0")) return;
    } catch (error) {
      if (goneGroup(error)) return;
      throw error;
    }
    await step((signal) => sleep(25, undefined, { signal }));
  }
  throw new RunnerError("cleanup_failed");
}

async function emptyGroup(scope: string, step: Step): Promise<void> {
  await step((signal) => killGroup(scope, signal));
  await waitForEmptyGroup(scope, step);
}

async function removeContainer(name: string, step: Step): Promise<void> {
  if (!NAME.test(name)) throw new RunnerError("cleanup_failed");
  const pending = creating.get(name);
  if (pending) await step((signal) => within(pending, "cleanup_failed", signal));
  const id = await step((signal) =>
    docker(["ps", "-aq", "--no-trunc", "--filter", `name=^/?${name}$`], signal),
  );
  if (!id) return;
  if (!DIGEST.test(id)) throw new RunnerError("cleanup_failed");
  const scope = join(GROUP, `docker-${id}.scope`);
  await step((signal) => killGroup(scope, signal));
  await step((signal) => docker(["rm", "--force", name], signal));
  await waitForEmptyGroup(scope, step);
}

/** The broker and the container of a run. The container goes also when the broker does not. */
async function removeRun(name: string, step: Step): Promise<void> {
  if (!NAME.test(name)) throw new RunnerError("cleanup_failed");
  const [broker] = await Promise.allSettled([
    emptyGroup(join(SYSTEM, `${name}-broker.scope`), step),
  ]);
  await removeContainer(name, step);
  if (broker.status === "rejected") throw broker.reason;
}

const removeFolder = (directory: string, step: Step) =>
  step(() => rm(directory, { recursive: true, force: true }));

export async function cleanContainer(name: string): Promise<void> {
  await cleanup((step) => removeContainer(name, step));
}

/** Everything that a run may leave. It throws unless it proved in time that nothing is left. */
export async function cleanRun(name: string, directory: string): Promise<void> {
  await cleanup(async (step) => {
    await removeRun(name, step);
    await removeFolder(directory, step);
  });
}

/**
 * Repeats the cleanup of runs whose first cleanup was not proved, and proves that nothing is
 * left. It removes only containers with the label of this launcher and the brokers and folders
 * of these runs. A process that still lives in the slice under any other name is a refusal.
 */
export async function cleanLeftovers(launcher: string, runs: ReadonlyMap<string, string>) {
  await cleanup(async (step) => {
    const label = `label=${LAUNCHER_LABEL}=${launcher}`;
    const own = async () =>
      (
        await step((signal) =>
          docker(["ps", "-a", "--format", "{{.Names}}", "--filter", label], signal),
        )
      )
        .split("\n")
        .filter(Boolean);
    // Waits for a creation that has not ended, so that the lists below are complete.
    for (const name of runs.keys()) await removeRun(name, step);
    for (const name of await own()) await removeContainer(name, step);
    if ((await own()).length > 0) throw new RunnerError("cleanup_failed");
    for (const entry of await step(() => readdir(GROUP)))
      if (PLUGIN_SCOPE.test(entry)) await waitForEmptyGroup(join(GROUP, entry), step);
    for (const directory of runs.values()) await removeFolder(directory, step);
  });
}

/** Runs before a lease, so a sweep that takes too long is a server that is too slow. */
export async function sweepOrphans(): Promise<void> {
  await cleanup(async (step) => {
    for (const entry of await step(() => readdir(SYSTEM)))
      if (BROKER_SCOPE.test(entry)) await emptyGroup(join(SYSTEM, entry), step);
    const containers = await step((signal) =>
      docker(["ps", "-a", "--format", "{{.Names}}", "--filter", "name=weft-plugin-"], signal),
    );
    for (const name of containers.split("\n").filter((name) => NAME.test(name)))
      await removeContainer(name, step);
    for (const entry of await step(() => readdir(GROUP))) {
      if (!PLUGIN_SCOPE.test(entry)) continue;
      const scope = join(GROUP, entry);
      try {
        const events = await step((signal) => file(scope, "cgroup.events", signal));
        if (!events.includes("populated 0")) await step((signal) => killGroup(scope, signal));
        await step(() => rmdir(scope));
      } catch (error) {
        if (!goneGroup(error)) throw error;
      }
    }
  }, "runtime_timeout");
}
