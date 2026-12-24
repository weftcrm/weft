// SPDX-License-Identifier: AGPL-3.0-only
import type * as ChildProcess from "node:child_process";
import type * as Files from "node:fs/promises";
import { mkdtemp, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Timers from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LauncherHealth, RETRY_CLEANUP_MS } from "../src/plugin-runner/launcher-health.ts";
import {
  cleanContainer,
  cleanLeftovers,
  containerOptions,
  createContainer,
  DEFAULT_LIMITS,
  docker,
  GROUP,
  LAUNCHER_LABEL,
  probe,
} from "../src/plugin-runner/linux.ts";

/** A Docker with containers and their labels. While `slow` holds, its client never ends. */
const host = vi.hoisted(() => ({
  slow: false,
  keeps: false,
  commands: [] as string[],
  containers: new Map<string, string>(),
  scopes: [] as string[],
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
      if (args[0] === "create") {
        host.created = () => {
          host.containers.set(mine, label(own));
          done(null, { stdout: "" });
        };
        return undefined;
      }
      // A real process, so that the error is the one that Node gives for a time limit.
      if (host.slow)
        return real.execFile("/bin/sleep", ["60"], { timeout: options.timeout / 100 }, (error) =>
          done(error),
        );
      const filter = args[args.indexOf("--filter") + 1] ?? "";
      let stdout = "";
      if (args[0] === "ps" && filter.startsWith("label="))
        stdout = [...host.containers]
          .flatMap(([n, l]) => (filter === `label=${l}` ? n : []))
          .join("\n");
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
    readdir: vi.fn(async (path: string) => (path === GROUP ? host.scopes : real.readdir(path))),
    statfs: vi.fn(async (path: string) =>
      path === GROUP ? { type: 0x63677270 } : real.statfs(path),
    ),
    access: vi.fn(async () => undefined),
    readFile: vi.fn(async (path: string, ...rest: []) => {
      if (host.scopes.some((scope) => path === join(GROUP, scope, "cgroup.events")))
        return "populated 1\nfrozen 0";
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

const own = "00000000-0000-4000-8000-00000000000a";
const mine = "weft-plugin-00000000-0000-4000-8000-000000000001";
const foreign = "weft-plugin-00000000-0000-4000-8000-000000000002";
const label = (launcher: string) => `${LAUNCHER_LABEL}=${launcher}`;

beforeEach(() => {
  Object.assign(host, {
    slow: false,
    keeps: false,
    commands: [],
    scopes: [],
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

it("ends a cleanup that takes too long, and stays closed", async () => {
  const names = Array.from(
    { length: 3 },
    (_, n) => `weft-plugin-00000000-0000-4000-8000-0000000000b${n}`,
  );
  host.containers = new Map(names.map((name) => [name, label(own)]));
  const start = Date.now();
  let steps = 0;
  // Each look at the clock is four seconds later than the one before.
  vi.spyOn(Date, "now").mockImplementation(() => start + 4_000 * steps++);
  try {
    await expect(cleanLeftovers(own, new Map())).rejects.toMatchObject({ code: "cleanup_failed" });
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
  expect(host.containers.size).toBe(1);
});
