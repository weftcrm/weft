// SPDX-License-Identifier: AGPL-3.0-only
import type * as ChildProcess from "node:child_process";
import type * as Files from "node:fs/promises";
import { mkdtemp, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type * as Timers from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LauncherHealth, RETRY_CLEANUP_MS } from "../src/plugin-runner/launcher-health.ts";
import { relayStart } from "../src/plugin-runner/launcher-transport.ts";
import {
  CLEANUP_MS,
  cleanContainer,
  cleanLeftovers,
  cleanRun,
  containerOptions,
  createContainer,
  DEFAULT_LIMITS,
  docker,
  GROUP,
  LAUNCHER_LABEL,
  probe,
  sweepOrphans,
} from "../src/plugin-runner/linux.ts";

/** A Docker with containers and their labels. While `slow` holds, its client never ends. */
const host = vi.hoisted(() => ({
  slow: false,
  keeps: false,
  commands: [] as string[],
  /** Sees each step that takes time, a Docker command or not, before it is done. */
  step: (_what: string): unknown => undefined,
  /** The brokers of system.slice. */
  brokers: [] as string[],
  children: [] as ChildProcess.ChildProcess[],
  containers: new Map<string, string>(),
  scopes: [] as string[],
  /** Whether a process lives in these scopes. */
  busy: true,
  /** Ends a creation that Docker still works on, as its client sees it. */
  created: undefined as undefined | (() => void),
}));

// The limits are the real ones, a hundred times shorter.
vi.mock("node:timers/promises", async (original) => {
  const real = await original<typeof Timers>();
  return {
    ...real,
    setTimeout: (ms: number, value: unknown, options: object) =>
      real.setTimeout(ms / 100, value, options),
  };
});

vi.mock("node:child_process", async (original) => {
  const real = await original<typeof ChildProcess>();
  type Done = (error: unknown, value?: { stdout: string }) => void;
  return {
    ...real,
    execFile(_file: string, all: string[], options: { timeout: number }, done: Done) {
      const args = all.slice(2);
      host.commands.push(args.join(" "));
      // A command that hangs never calls back.
      if (host.step(`docker ${args[0]}`) instanceof Promise) return undefined;
      if (args[0] === "create") {
        host.created = () => {
          host.containers.set(mine, label(own));
          done(null, { stdout: "" });
        };
        return undefined;
      }
      // A real process, so that the error is the one that Node gives for a time limit.
      if (host.slow)
        return host.children[
          host.children.push(
            real.execFile(
              "/bin/sleep",
              ["60"],
              { ...options, timeout: options.timeout / 100 },
              (error) => done(error),
            ),
          ) - 1
        ];
      const filter = args[args.indexOf("--filter") + 1] ?? "";
      let stdout = "";
      if (args[0] === "ps" && filter.startsWith("label="))
        stdout = [...host.containers]
          .flatMap(([n, l]) => (filter === `label=${l}` ? n : []))
          .join("\n");
      else if (args.includes("{{.Names}}"))
        stdout = [...host.containers.keys()].filter((n) => n.startsWith("weft-plugin-")).join("\n");
      else if (args[0] === "ps")
        stdout = [...host.containers.keys()].some((n) => filter.includes(n)) ? "a".repeat(64) : "";
      else if (args[0] === "rm" && !host.keeps) host.containers.delete(args.at(-1) ?? "");
      return done(null, { stdout });
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof Files>();
  return {
    ...real,
    readdir: vi.fn(async (path: string) => {
      if (path !== GROUP && path !== SYSTEM) return real.readdir(path);
      await host.step(`readdir ${path}`);
      return path === GROUP ? host.scopes : host.brokers;
    }),
    rm: vi.fn(async (path: string, options: object) => {
      await host.step("rm");
      return real.rm(path, options);
    }),
    rmdir: vi.fn(async () => void (await host.step("rmdir"))),
    open: vi.fn(async (path: string, ...rest: []) => {
      if (!path.endsWith("cgroup.kill")) return real.open(path, ...rest);
      await host.step("open cgroup.kill");
      return {
        writeFile: async () => void (await host.step("write cgroup.kill")),
        close: async () => {},
      };
    }),
    statfs: vi.fn(async (path: string) =>
      path === GROUP ? { type: 0x63677270 } : real.statfs(path),
    ),
    access: vi.fn(async () => undefined),
    readFile: vi.fn(async (path: string, ...rest: []) => {
      if (path.endsWith("cgroup.events")) {
        await host.step("read cgroup.events");
        const busy = host.scopes.some((scope) => path === join(GROUP, scope, "cgroup.events"));
        return `populated ${busy && host.busy ? 1 : 0}\nfrozen 0`;
      }
      const { totalMemoryMiB, totalTasks, totalCpuPercent } = DEFAULT_LIMITS;
      const slice: Record<string, string> = {
        "cpu.max": `${totalCpuPercent * 1_000} 100000`,
        "memory.max": String(totalMemoryMiB * 1024 * 1024),
        "memory.swap.max": "0",
        "pids.max": String(totalTasks),
      };
      return slice[path.replace(`${GROUP}/`, "")] ?? real.readFile(path, ...rest);
    }),
  };
});

const SYSTEM = "/sys/fs/cgroup/system.slice";
const own = "00000000-0000-4000-8000-00000000000a";
const mine = "weft-plugin-00000000-0000-4000-8000-000000000001";
const foreign = "weft-plugin-00000000-0000-4000-8000-000000000002";
const label = (launcher: string) => `${LAUNCHER_LABEL}=${launcher}`;

beforeEach(() => {
  Object.assign(host, {
    slow: false,
    keeps: false,
    commands: [],
    step: () => undefined,
    brokers: [],
    children: [],
    scopes: [],
    busy: true,
    created: undefined,
  });
  host.containers = new Map([
    [mine, label(own)],
    [foreign, label("another-launcher")],
    ["database", ""],
  ]);
});
afterEach(() => vi.useRealTimers());

it("labels a container with its launcher, before the image", () => {
  const options = containerOptions(mine, "image", "/plugin.mjs", DEFAULT_LIMITS, own);
  expect(options[options.indexOf("--label") + 1]).toBe(label(own));
  expect(options.indexOf("--label")).toBeLessThan(options.indexOf("image"));
  expect(containerOptions(mine, "image", "/plugin.mjs", DEFAULT_LIMITS)).not.toContain("--label");
});

it("tells a Docker that is too slow from a Docker that refuses", async () => {
  host.slow = true;
  await expect(docker(["info"])).rejects.toMatchObject({ code: "runtime_timeout" });
});

it("removes only the containers of this launcher and the folder of the run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "weft-leftover-"));
  await cleanLeftovers(own, new Map([[mine, directory]]));
  expect([...host.containers.keys()]).toEqual([foreign, "database"]);
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  expect(host.commands.filter((command) => command.startsWith("rm"))).toEqual([
    `rm --force ${mine}`,
  ]);
});

it("proves nothing while a container or a process is left", async () => {
  host.keeps = true;
  await expect(cleanLeftovers(own, new Map())).rejects.toMatchObject({ code: "cleanup_failed" });
  host.keeps = false;
  host.scopes = [`docker-${"b".repeat(64)}.scope`];
  await expect(cleanLeftovers(own, new Map())).rejects.toMatchObject({ code: "cleanup_failed" });
  host.scopes = [];
  await expect(cleanLeftovers(own, new Map())).resolves.toBeUndefined();
  expect(vi.mocked(readdir)).toHaveBeenCalledWith(GROUP);
});

it("stays closed while Docker is too slow, and works again after a proved cleanup", async () => {
  const lines: string[] = [];
  const health = new LauncherHealth(
    (left) => cleanLeftovers(own, left),
    (line) => lines.push(line),
  );
  await health.recover();
  expect(host.commands).toEqual([]);
  const directory = await mkdtemp(join(tmpdir(), "weft-leftover-"));
  health.close(mine, directory);
  health.close(mine, directory);
  expect(() => health.requireOpen()).toThrow("runner_unavailable");
  // The first request after the failure may repeat the cleanup at once.
  health.requireHope();

  host.slow = true;
  await expect(health.recover()).rejects.toMatchObject({ code: "runner_unavailable" });
  const tried = host.commands.length;
  host.slow = false;
  expect(() => health.requireHope()).toThrow("runner_unavailable");
  await expect(health.recover()).rejects.toMatchObject({ code: "runner_unavailable" });
  expect(host.commands).toHaveLength(tried);
  expect(lines).toHaveLength(1);

  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + RETRY_CLEANUP_MS });
  await health.recover();
  health.requireOpen();
  expect(host.containers.has(mine)).toBe(false);
  expect(lines).toEqual([
    expect.stringMatching(/^closed: /),
    expect.stringMatching(/^works again after \d+ s$/),
  ]);
});

it("starts one cleanup for many requests, and refuses them all when it fails", async () => {
  let finish = (_proved: boolean) => {};
  const clean = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        finish = (proved) => (proved ? resolve() : reject(new Error("left")));
      }),
  );
  const health = new LauncherHealth(clean, () => {});
  health.close(mine, "/run/weft-plugin-x");
  const many = Array.from({ length: 20 }, () => health.recover());
  finish(false);
  const answers = await Promise.allSettled(many);
  expect(answers.every(({ status }) => status === "rejected")).toBe(true);
  await expect(health.recover()).rejects.toMatchObject({ code: "runner_unavailable" });
  expect(clean).toHaveBeenCalledTimes(1);
});

it("says that Docker was too slow before the lease, apart from a barrier that is wrong", async () => {
  vi.stubGlobal("process", Object.assign(Object.create(process), { getuid: () => 0 }));
  const image = `sha256:${"5".repeat(64)}`;
  try {
    // This Docker answers at once, with facts that are not the ones of the barrier.
    await expect(probe(DEFAULT_LIMITS, image)).rejects.toMatchObject({
      code: "barrier_unavailable",
    });
    expect(host.commands).toEqual(["info --format {{json .}}"]);
    host.slow = true;
    await expect(probe(DEFAULT_LIMITS, image)).rejects.toMatchObject({ code: "runtime_timeout" });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("proves nothing before a creation that was too slow has ended", async () => {
  host.containers.delete(mine);
  const directory = await mkdtemp(join(tmpdir(), "weft-leftover-"));
  const health = new LauncherHealth(
    (left) => cleanLeftovers(own, left),
    () => {},
  );
  await expect(
    createContainer(mine, containerOptions(mine, "image", "/plugin.mjs", DEFAULT_LIMITS, own)),
  ).rejects.toMatchObject({ code: "runtime_timeout" });
  // Docker lists no container yet, and would make one later.
  await expect(cleanContainer(mine)).rejects.toMatchObject({ code: "cleanup_failed" });
  health.close(mine, directory);
  await expect(health.recover()).rejects.toMatchObject({ code: "runner_unavailable" });
  expect(() => health.requireOpen()).toThrow("runner_unavailable");

  host.created?.();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + RETRY_CLEANUP_MS });
  await health.recover();
  health.requireOpen();
  expect(host.containers.has(mine)).toBe(false);
});

/** The three cleanups, each with something to do in every kind of step it has. */
const cleanups = {
  "of a run": { clean: () => cleanRun(mine, "/nowhere/weft"), code: "cleanup_failed" },
  "that is repeated": {
    clean: () => cleanLeftovers(own, new Map([[mine, "/nowhere/weft"]])),
    code: "cleanup_failed",
  },
  "before a lease": { clean: () => sweepOrphans(), code: "runtime_timeout" },
};

it.each(Object.entries(cleanups))(
  "gives a cleanup %s one time, whichever step is the slow one",
  async (name, { clean, code }) => {
    const fill = () => {
      host.containers = new Map([[mine, label(own)]]);
      host.scopes = [`docker-${"b".repeat(64)}.scope`];
      // Only the sweep ends a process that no container explains.
      host.busy = name === "before a lease";
      host.brokers = [`${mine}-broker.scope`];
    };
    let steps: string[] = [];
    host.step = (what) => void steps.push(what);
    fill();
    await clean();
    const all = steps;
    expect(all).toEqual(expect.arrayContaining(["docker rm", "write cgroup.kill"]));
    expect(all).toContain(name === "before a lease" ? "rmdir" : "rm");

    // The names that fail say which step escaped the time.
    const escaped: string[] = [];
    for (const kind of ["ends late", "hangs"])
      for (const [slow, step] of all.entries()) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        steps = [];
        host.step = (what) => {
          steps.push(what);
          if (steps.length !== slow + 1) return undefined;
          if (kind === "hangs") {
            setImmediate(() => vi.advanceTimersByTime(CLEANUP_MS));
            return new Promise(() => {});
          }
          vi.advanceTimersByTime(CLEANUP_MS + 1_000);
          return undefined;
        };
        fill();
        const answer = await clean().then(
          () => "finished",
          (error) => error.code,
        );
        if (answer !== code) escaped.push(`${kind}, ${step}: ${answer}`);
        await new Promise((resolve) => setImmediate(resolve));
        if (steps.length !== slow + 1)
          escaped.push(`${kind}, ${step}: then ${steps.slice(slow + 1)}`);
        vi.useRealTimers();
      }
    expect(escaped).toEqual([]);
  },
);

it("reads the clock too, because a busy process runs its timers late", async () => {
  let now = performance.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const steps: string[] = [];
  host.step = (what) => {
    steps.push(what);
    if (what.startsWith("docker")) now += 4_000;
  };
  try {
    await expect(cleanLeftovers(own, new Map())).rejects.toMatchObject({ code: "cleanup_failed" });
  } finally {
    clock.mockRestore();
  }
  expect(steps).toHaveLength(5);
  expect(steps.at(-1)).toBe("docker rm");
});

it("does not say that a cleanup is finished when only its last step ended late", async () => {
  let now = performance.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const steps: string[] = [];
  host.step = (what) => {
    steps.push(what);
    if (what === "rm") now += CLEANUP_MS;
  };
  try {
    await expect(cleanRun(mine, "/nowhere/weft")).rejects.toMatchObject({ code: "cleanup_failed" });
  } finally {
    clock.mockRestore();
  }
  expect(steps.at(-1)).toBe("rm");
});

it("stops a Docker command that still runs when the time of the cleanup ends", async () => {
  host.slow = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const cleaned = expect(cleanContainer(mine)).rejects.toMatchObject({ code: "cleanup_failed" });
  await new Promise((resolve) => setImmediate(resolve));
  const [child] = host.children;
  expect(child?.killed).toBe(false);
  vi.advanceTimersByTime(CLEANUP_MS);
  await cleaned;
  expect(child?.killed).toBe(true);
});

it("removes the container of a run also when its broker does not end", async () => {
  host.step = (what) => {
    if (what === "open cgroup.kill" && host.commands.length === 0) throw new Error("broker");
  };
  await expect(cleanRun(mine, "/nowhere/weft")).rejects.toThrow("broker");
  expect(host.containers.has(mine)).toBe(false);
});

/** A job that waits for its start in front of a broker, while the launcher is open. */
function waiting() {
  const health = new LauncherHealth(
    async () => {},
    () => {},
  );
  const core = new PassThrough();
  const broker = new PassThrough();
  const refuse = vi.fn();
  relayStart(core, broker, () => health.open, refuse);
  const given = () => String(broker.read() ?? "");
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  return { health, core, given, refuse, turn };
}

it("keeps the start from a plugin when the launcher closed while the job waited", async () => {
  for (const before of ["", '{"type":"sta']) {
    const { health, core, given, refuse, turn } = waiting();
    if (before) core.write(before);
    await turn();
    // Another job closes the launcher, and only then the rest of the start arrives.
    health.close(mine, "/run/weft-plugin-x");
    core.write('rt"}\n{"id":"1"}\n');
    core.write("more\n");
    await turn();
    expect(given()).toBe(before);
    expect(refuse).toHaveBeenCalledTimes(1);
  }
});

it("lets a job whose start was given run to its end after the launcher closed", async () => {
  const { health, core, given, refuse, turn } = waiting();
  core.write('{"type":"start"}\n');
  await turn();
  health.close(mine, "/run/weft-plugin-x");
  core.write('{"id":"1"}\n');
  await turn();
  expect(given()).toBe('{"type":"start"}\n{"id":"1"}\n');
  expect(refuse).not.toHaveBeenCalled();
});

it("relays more than the broker can hold, whole and in order, and then its end", async () => {
  const { core, turn } = waiting();
  core.destroy();
  const source = new PassThrough();
  const broker = new PassThrough({ highWaterMark: 16 });
  relayStart(
    source,
    broker,
    () => true,
    () => {},
  );
  const text = Array.from({ length: 500 }, (_, n) => `line ${n}\n`).join("");
  for (let at = 0; at < text.length; at += 100) source.write(text.slice(at, at + 100));
  source.end();
  await turn();
  let read = "";
  for await (const chunk of broker) read += chunk;
  expect(read).toBe(text);
});

it("holds the last start byte while managed evidence is checked, even across a split frame", async () => {
  for (const outcome of ["valid", "replaced", "revoked", "closed", "stopped"]) {
    const core = new PassThrough();
    const broker = new PassThrough();
    const refuse = vi.fn();
    let open = true;
    const authorize = vi.fn(async () => {
      if (outcome === "revoked") throw new Error("revoked");
      return outcome !== "replaced";
    });
    const stop = relayStart(core, broker, () => open, refuse, authorize);
    core.write("start");
    core.write("\n");
    core.end("next\n");
    expect(String(broker.read())).toBe("start");
    expect(authorize).toHaveBeenCalledTimes(1);
    if (outcome === "closed") open = false;
    if (outcome === "stopped") stop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(String(broker.read() ?? "")).toBe(outcome === "valid" ? "\nnext\n" : "");
    expect(refuse).toHaveBeenCalledTimes(outcome === "valid" || outcome === "stopped" ? 0 : 1);
  }
});
