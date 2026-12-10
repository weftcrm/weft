// SPDX-License-Identifier: AGPL-3.0-only
// The trusted parts of the public browser job that run on the runner, run
// here for real: the report collector (scripts/collect-browser-report.py)
// copies the probe's report out of the sandbox with no link at any component
// and within its limits, or leaves nothing; the verdict
// (scripts/browser-inventory.mjs probe) passes only when every approved public
// test passed; the sealed inventory check (browser-inventory.mjs sealed)
// refuses a checkout that no longer requires an approved sealed test, reading
// its manifest word by word as the test-script guard does; the dependency
// inputs (browser-dependency-inputs.mjs) give the install sandbox the
// manifests and lockfile alone, refusing settings that run code; and the
// artefact scan refuses a zip, or a scan, that would inflate past its limits.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  commandSafe,
  dependencyInputs,
  Refused,
  trustedYaml,
} from "../../../scripts/browser-dependency-inputs.mjs";
import {
  isPublic,
  missingSealed,
  probeVerdict,
  requiredBrowserTests,
} from "../../../scripts/browser-inventory.mjs";
import {
  BudgetSpent,
  inflateBudget,
  scan,
  ZIP_ENTRY_LIMIT,
  zipEntries,
} from "../../../scripts/scan-browser-artefact.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, "../../../scripts");
const COLLECTOR = join(SCRIPTS, "collect-browser-report.py");
const INVENTORY = join(SCRIPTS, "browser-inventory.mjs");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "weft-harness-")));
  roots.push(root);
  return root;
}

function write(path: string, content: string | Buffer = "x") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A report as the probe leaves it: report.json, the HTML report, a screenshot and a trace. */
function report(root: string) {
  const from = join(root, "probe-out");
  write(join(from, "report.json"), "{}");
  write(join(from, "report", "index.html"), "<html></html>");
  write(join(from, "report", "trace", "sw.bundle.js"), "//");
  write(join(from, "output", ".last-run.json"), "{}");
  write(join(from, "output", "test-home-chromium", "test-finished-1.png"), "png");
  write(join(from, "output", "test-home-chromium", "trace.zip"), "zip");
  const logs = join(root, "logs");
  write(join(logs, "build.log"), `${"a".repeat(1000)}THE-END`);
  write(join(logs, "probe.log"), "probe");
  return { from, logs };
}

const owner = () => [
  "--uid",
  String(process.getuid?.() ?? 0),
  "--gid",
  String(process.getgid?.() ?? 0),
];

function collect(root: string, extra: string[] = [], dest = join(root, "out", "report")) {
  mkdirSync(dirname(dest), { recursive: true });
  const result = spawnSync(
    "python3",
    [
      "-I",
      COLLECTOR,
      "--dest",
      dest,
      ...owner(),
      "--report",
      join(root, "probe-out"),
      "--logs",
      join(root, "logs"),
      "--require",
      "report.json",
      "--log-bytes",
      "100",
      ...extra,
    ],
    { encoding: "utf8" },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}`, dest };
}

function files(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`],
  );
}

describe("browser report collector", () => {
  it("copies the probe's report and the end of each log to a new folder", () => {
    const root = scratch();
    report(root);
    const { status, output, dest } = collect(root);
    expect(output).toContain("copied 6 file(s)");
    expect(status).toBe(0);
    expect(files(dest).sort()).toEqual([
      "logs/build.log",
      "logs/probe.log",
      "output/.last-run.json",
      "output/test-home-chromium/test-finished-1.png",
      "output/test-home-chromium/trace.zip",
      "report.json",
      "report/index.html",
      "report/trace/sw.bundle.js",
    ]);
    const log = readFileSync(join(dest, "logs", "build.log"), "utf8");
    expect(log).toContain("bytes are not kept");
    expect(log.endsWith("THE-END")).toBe(true);
    expect(log.length).toBeLessThan(200);
  });

  const refusals: [string, (root: string, from: string, logs: string) => void, string][] = [
    [
      "a link in an ancestor of the report",
      (root, from) => {
        const real = join(root, "elsewhere");
        mkdirSync(real);
        write(join(real, "report.json"), "{}");
        rmSync(from, { recursive: true });
        symlinkSync(real, from);
      },
      "a component is a link",
    ],
    [
      "a link inside the report",
      (_root, from) => symlinkSync("/etc/hosts", join(from, "hosts.txt")),
      "not a folder or a regular file",
    ],
    [
      "a link to a folder inside the report",
      (_root, from) => symlinkSync("/etc", join(from, "etc")),
      "not a folder or a regular file",
    ],
    [
      "a file with a second link",
      (_root, from) => linkSync(join(from, "report.json"), join(from, "again.json")),
      "more than one link",
    ],
    [
      "a named pipe",
      (_root, from) => spawnSync("mkfifo", [join(from, "pipe.txt")]),
      "not a folder or a regular file",
    ],
    [
      "a kind of file the report does not hold",
      (_root, from) => write(join(from, "run.sh")),
      "not a kind of file",
    ],
    [
      "a name with a control character",
      (_root, from) => write(join(from, "bad\nname.txt")),
      "name of characters",
    ],
    [
      "a name shaped like a workflow command",
      (_root, from) => write(join(from, "::error::x.txt")),
      "name of characters",
    ],
    [
      "a log the sandbox does not write",
      (_root, _from, logs) => write(join(logs, "other.txt")),
      "not a log the sandbox writes",
    ],
    [
      "a log that is a link",
      (_root, _from, logs) => symlinkSync("/etc/hosts", join(logs, "server.log")),
      "cannot be opened",
    ],
    [
      "folders deeper than the limit",
      (_root, from) =>
        write(join(from, ...Array.from({ length: 14 }, (_, i) => `d${i}`), "x.json")),
      "folders deep",
    ],
    ["no report.json", (_root, from) => rmSync(join(from, "report.json")), "the report has no"],
  ];
  for (const [name, spoil, reason] of refusals) {
    it(`refuses ${name}, and leaves nothing behind`, () => {
      const root = scratch();
      const { from, logs } = report(root);
      spoil(root, from, logs);
      const { status, output, dest } = collect(root);
      expect(output).toContain(reason);
      expect(output).toContain("nothing is kept");
      expect(output).not.toMatch(/^::/m);
      expect(status).toBe(1);
      expect(existsSync(dest)).toBe(false);
    });
  }

  it("refuses more files, or more bytes, than its limits, and leaves nothing behind", () => {
    for (const [limit, reason] of [
      [["--max-files", "3"], "more than 3 files and folders"],
      [["--max-bytes", "10"], "more than 10 bytes in all"],
      [["--max-file-bytes", "2"], "is larger than 2 bytes"],
    ] as const) {
      const root = scratch();
      report(root);
      const { status, output, dest } = collect(root, [...limit]);
      expect(output).toContain(reason);
      expect(status).toBe(1);
      expect(existsSync(dest)).toBe(false);
    }
  });

  it("refuses a destination that exists, or whose folder is reached through a link", () => {
    const root = scratch();
    report(root);
    mkdirSync(join(root, "out", "report"), { recursive: true });
    const existing = collect(root);
    expect(existing.output).toContain("cannot be created");
    expect(existing.status).toBe(1);

    const real = join(root, "real-out");
    mkdirSync(real);
    symlinkSync(real, join(root, "linked-out"));
    const linked = collect(root, [], join(root, "linked-out", "report"));
    expect(linked.output).toContain("a component is a link");
    expect(linked.status).toBe(1);
    expect(readdirSync(real)).toEqual([]);
  });

  it("copies the logs alone when there is no report", () => {
    const root = scratch();
    const { logs } = report(root);
    const dest = join(root, "out", "logs-only");
    mkdirSync(dirname(dest), { recursive: true });
    const result = spawnSync(
      "python3",
      ["-I", COLLECTOR, "--dest", dest, ...owner(), "--logs", logs],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(files(dest).sort()).toEqual(["logs/build.log", "logs/probe.log"]);
    expect(statSync(dest).isDirectory()).toBe(true);
  });
});

const HOME =
  "test/browser/home.public.browser.test.ts::home page in a real browser opens in Italian with the main menu";
const OWNER = "test/browser/owner.browser.test.ts::first owner in a real browser creates Marco";
const TITLE = "opens in Italian with the main menu";

function manifest(required: readonly string[]) {
  const requires = required.map((id) => ` --require "${id.replaceAll('"', '\\"')}"`).join("");
  return JSON.stringify({
    scripts: { "test:browser": `node ../../scripts/run-tests.mjs --class browser${requires}` },
  });
}

/** A Playwright JSON report of the probe, as Playwright writes it. */
function playwrightReport(
  tests: { title: string; status: string; expectedStatus?: string }[],
  errors: unknown[] = [],
  rootDir = "/opt/weft-sandbox/harness/apps/web",
) {
  return {
    config: { rootDir },
    errors,
    suites: [
      {
        title: "test/browser/home.public.browser.test.ts",
        file: "test/browser/home.public.browser.test.ts",
        specs: [],
        suites: [
          {
            title: "home page in a real browser",
            specs: tests.map((test) => ({
              title: test.title,
              file: "test/browser/home.public.browser.test.ts",
              tests: [{ status: test.status, expectedStatus: test.expectedStatus ?? "passed" }],
            })),
          },
        ],
      },
    ],
  };
}

describe("browser inventory", () => {
  const packageDir = "/opt/weft-sandbox/harness/apps/web";

  it("reads the required tests of test:browser word by word, as the test-script guard does", () => {
    const script = (text: string) => JSON.stringify({ scripts: { "test:browser": text } });
    const runner = "node ../../scripts/run-tests.mjs --class browser";
    expect(requiredBrowserTests(manifest([HOME, OWNER]))).toEqual([HOME, OWNER]);
    expect(
      requiredBrowserTests(
        script(`${runner} --require '${HOME}' --require 'a.browser.test.ts::says "hi"'`),
      ),
    ).toEqual([HOME, 'a.browser.test.ts::says "hi"']);
    // A test named inside another argument is not one the runner is given.
    expect(
      requiredBrowserTests(script(`${runner} --require "${OWNER} --require ${HOME}"`)),
    ).toEqual([`${OWNER} --require ${HOME}`]);
    // Anything but the plain runner with --require pairs requires nothing.
    for (const text of [
      `${runner} --grep x --require "${HOME}"`,
      `echo --require "${HOME}"`,
      `${runner} --require "${HOME}"; true`,
      `${runner} --require "${HOME}" --require`,
      `${runner} --require "no-separator"`,
      `${runner} --require "a \\"quoted\\"::b"`,
    ]) {
      expect(requiredBrowserTests(script(text)), text).toBeUndefined();
    }
    expect(requiredBrowserTests(JSON.stringify({ scripts: {} }))).toBeUndefined();
  });

  it("counts a .tsx public browser test as public, as the runner does", () => {
    expect(isPublic("test/browser/home.public.browser.test.tsx::x")).toBe(true);
    expect(isPublic(OWNER)).toBe(false);
  });

  it("passes the probe only when every approved public test passed, none skipped, missing or failed", () => {
    const ok = probeVerdict(
      playwrightReport([{ title: TITLE, status: "expected" }]),
      [HOME],
      packageDir,
    );
    expect(ok.passed).toBe(true);
    expect(ok.lines).toContain(`  passed: ${HOME}`);

    const cases: [string, ReturnType<typeof playwrightReport>, string][] = [
      ["skipped", playwrightReport([{ title: TITLE, status: "skipped" }]), "did not pass"],
      ["failed", playwrightReport([{ title: TITLE, status: "unexpected" }]), "did not pass"],
      [
        "expected to fail",
        playwrightReport([{ title: TITLE, status: "expected", expectedStatus: "failed" }]),
        "did not pass",
      ],
      ["missing", playwrightReport([{ title: "something else", status: "expected" }]), "missing"],
      ["no test at all", playwrightReport([]), "the probe ran no test"],
      [
        "an error outside the tests",
        playwrightReport([{ title: TITLE, status: "expected" }], [{ message: "boom" }]),
        "error(s) outside the tests",
      ],
    ];
    for (const [name, report, reason] of cases) {
      const verdict = probeVerdict(report, [HOME], packageDir);
      expect(verdict.passed, name).toBe(false);
      expect(verdict.lines.join("\n"), name).toContain(reason);
    }
    expect(probeVerdict(playwrightReport([]), [], packageDir).lines.join("\n")).toContain(
      "requires no public browser test",
    );
  });

  it("prints nothing of the report's own messages, only counts and approved names", () => {
    const report = playwrightReport(
      [{ title: "::error::injected", status: "unexpected" }],
      [{ message: "::error::from the page" }],
    );
    expect(probeVerdict(report, [HOME], packageDir).lines.join("\n")).not.toContain("::error::");
  });

  it("finds the approved sealed tests a checkout no longer requires", () => {
    expect(missingSealed([HOME, OWNER], [HOME])).toEqual([OWNER]);
    expect(missingSealed([HOME, OWNER], [OWNER])).toEqual([]);
  });

  it("refuses, from the command line, a checkout that drops an approved sealed test", () => {
    const root = scratch();
    write(join(root, "trusted/apps/web/package.json"), manifest([HOME, OWNER]));
    write(
      join(root, "kept/apps/web/package.json"),
      manifest([HOME, OWNER, "test/browser/new.browser.test.ts::new one"]),
    );
    write(join(root, "narrowed/apps/web/package.json"), manifest([HOME]));
    const run = (checkout: string) =>
      spawnSync(
        "node",
        [
          INVENTORY,
          "sealed",
          "--trusted",
          join(root, "trusted"),
          "--checkout",
          join(root, checkout),
        ],
        { encoding: "utf8" },
      );
    const kept = run("kept");
    expect(kept.stdout).toContain("requires all 1 approved sealed browser tests");
    expect(kept.status).toBe(0);
    const narrowed = run("narrowed");
    expect(narrowed.stderr).toContain(`missing: ${OWNER}`);
    expect(narrowed.status).toBe(1);
    write(
      join(root, "hidden/apps/web/package.json"),
      JSON.stringify({
        scripts: {
          "test:browser": `node ../../scripts/run-tests.mjs --class browser --grep "--require ${OWNER}" --require "${HOME}"`,
        },
      }),
    );
    const hidden = run("hidden");
    expect(hidden.stderr).toContain(
      "is not the runner with --class browser and --require pairs only",
    );
    expect(hidden.status).toBe(1);
  });

  it("reads the probe's verdict from the command line: 0 passed, 1 failed, 2 unreadable", () => {
    const root = scratch();
    write(join(root, "trusted/apps/web/package.json"), manifest([HOME, OWNER]));
    const packageRoot = join(root, "trusted/apps/web");
    const run = (content: string) => {
      write(join(root, "report.json"), content);
      return spawnSync(
        "node",
        [
          INVENTORY,
          "probe",
          "--trusted",
          join(root, "trusted"),
          "--report",
          join(root, "report.json"),
        ],
        { encoding: "utf8" },
      ).status;
    };
    expect(
      run(
        JSON.stringify(playwrightReport([{ title: TITLE, status: "expected" }], [], packageRoot)),
      ),
    ).toBe(0);
    expect(
      run(
        JSON.stringify(playwrightReport([{ title: TITLE, status: "unexpected" }], [], packageRoot)),
      ),
    ).toBe(1);
    expect(run("not json")).toBe(2);
  });
});

describe("artefact scan of zips", () => {
  /** A zip of one deflated entry. */
  function zipOf(name: string, data: Buffer) {
    const compressed = deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(0, 42);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length + nameBytes.length, 12);
    end.writeUInt32LE(local.length + nameBytes.length + compressed.length, 16);
    return Buffer.concat([local, nameBytes, compressed, central, nameBytes, end]);
  }

  it("reads a zip within its limit, and refuses one whose entry would inflate past it", () => {
    const small = zipEntries(zipOf("small.txt", Buffer.from("hello")));
    expect(small.map((entry: { name: string }) => entry.name)).toEqual(["small.txt"]);
    const bomb = zipOf("bomb.bin", Buffer.alloc(ZIP_ENTRY_LIMIT + 1));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(() => zipEntries(bomb)).toThrow();
  });

  it("refuses a scan whose zips together inflate past its budget, nested or not", () => {
    const data = Buffer.alloc(1000, 1);
    expect(zipEntries(zipOf("a.bin", data), inflateBudget(1000))).toHaveLength(1);
    expect(() => zipEntries(zipOf("a.bin", data), inflateBudget(999))).toThrow(/limit/);
    const shared = inflateBudget(1500);
    zipEntries(zipOf("a.bin", data), shared);
    expect(() => zipEntries(zipOf("b.bin", data), shared)).toThrow(/limit/);
  });

  it("takes an entry's allowance from the budget before inflating it, and keeps it spent when the entry fails", () => {
    const budget = inflateBudget(ZIP_ENTRY_LIMIT * 2);
    expect(() =>
      zipEntries(zipOf("bomb.bin", Buffer.alloc(ZIP_ENTRY_LIMIT + 1)), budget),
    ).toThrow();
    expect(budget.inflations).toBe(1);
    expect(budget.left).toBe(ZIP_ENTRY_LIMIT);
  });

  it("stops the scan once its budget is spent: no later archive is inflated", () => {
    const data = Buffer.alloc(1000, 1);
    const folder = () => {
      const root = scratch();
      for (const name of ["a", "b", "c"])
        write(join(root, `${name}.zip`), zipOf(`${name}.bin`, data));
      return root;
    };
    // a.zip spends the budget exactly; b.zip would need more: nothing of it,
    // or of c.zip, is inflated.
    const exact = inflateBudget(1000);
    expect(() => scan([folder()], {}, exact)).toThrow(BudgetSpent);
    expect(exact.inflations).toBe(1);
    // a.zip leaves 500: b.zip is inflated up to that and no further, and
    // c.zip is never reached.
    const short = inflateBudget(1500);
    expect(() => scan([folder()], {}, short)).toThrow(BudgetSpent);
    expect(short.inflations).toBe(2);
    // Within the budget, the scan reads all three.
    const enough = inflateBudget(3000);
    expect(scan([folder()], {}, enough)).toEqual([]);
    expect(enough.inflations).toBe(3);
  });
});

describe("dependency inputs of the install sandbox", () => {
  const yaml = trustedYaml();
  const lockfile =
    "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n";

  /** A checkout: a root and a package, a lockfile, settings, and what must never reach the install. */
  function checkout(root: string, settings = "packages:\n  - apps/*\nminimumReleaseAge: 1440\n") {
    const from = join(root, "checkout");
    write(
      join(from, "package.json"),
      JSON.stringify({ name: "root", packageManager: "pnpm@12.26.0" }),
    );
    write(join(from, "apps/web/package.json"), JSON.stringify({ name: "web" }));
    write(join(from, "apps/web/src/page.tsx"), "source");
    write(join(from, "apps/web/node_modules/x/package.json"), "{}");
    write(join(from, ".git/package.json"), "{}");
    write(join(from, "pnpm-lock.yaml"), lockfile);
    write(join(from, "pnpm-workspace.yaml"), settings);
    write(join(from, ".npmrc"), "registry=https://example.invalid/");
    write(join(from, ".pnpmfile.cjs"), "module.exports = {}");
    return from;
  }

  it("writes the manifests, the lockfile and the allowed settings, and nothing else", () => {
    const root = scratch();
    const from = checkout(root);
    symlinkSync(join(from, "apps/web/package.json"), join(from, "apps/linked.json"));
    mkdirSync(join(from, "apps/through-link"));
    symlinkSync(join(from, "apps/web"), join(from, "apps/through-link/web"));
    const to = join(root, "inputs");
    dependencyInputs(from, to, yaml);
    expect(files(to).sort()).toEqual([
      "apps/web/package.json",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    expect(JSON.parse(readFileSync(join(to, "pnpm-workspace.yaml"), "utf8"))).toEqual({
      packages: ["apps/*"],
      minimumReleaseAge: 1440,
    });
    expect(readFileSync(join(to, "pnpm-lock.yaml"), "utf8")).toBe(lockfile);
  });

  it("refuses settings and lockfiles that would run code before the install, and writes nothing", () => {
    const cases: [string, (from: string) => void, RegExp][] = [
      [
        "a pnpmfile",
        (from) => write(join(from, "pnpm-workspace.yaml"), "pnpmfile: x.cjs\n"),
        /pnpmfile/,
      ],
      [
        "config dependencies",
        (from) => write(join(from, "pnpm-workspace.yaml"), "configDependencies:\n  x: 1.0.0\n"),
        /configDependencies/,
      ],
      [
        "startup options",
        (from) => write(join(from, "pnpm-workspace.yaml"), "nodeOptions: --require ./x.js\n"),
        /nodeOptions/,
      ],
      [
        "a lockfile with config dependencies",
        (from) =>
          write(
            join(from, "pnpm-lock.yaml"),
            lockfile.replace(
              "configDependencies: {}",
              "configDependencies:\n      x:\n        specifier: 1.0.0",
            ),
          ),
        /config dependencies/,
      ],
      [
        "a pnpm setting of the root package.json",
        (from) =>
          write(
            join(from, "package.json"),
            JSON.stringify({ pnpm: { onlyBuiltDependencies: ["x"] } }),
          ),
        /onlyBuiltDependencies/,
      ],
      [
        "a lockfile that is a link",
        (from) => {
          rmSync(join(from, "pnpm-lock.yaml"));
          symlinkSync("/etc/hosts", join(from, "pnpm-lock.yaml"));
        },
        /is a link/,
      ],
      ["no lockfile", (from) => rmSync(join(from, "pnpm-lock.yaml")), /no pnpm-lock.yaml/],
      [
        "a manifest that is not JSON",
        (from) => write(join(from, "apps/web/package.json"), "nope"),
        /not JSON/,
      ],
    ];
    for (const [name, spoil, reason] of cases) {
      const root = scratch();
      const from = checkout(root);
      spoil(from);
      const to = join(root, "inputs");
      expect(() => dependencyInputs(from, to, yaml), name).toThrow(Refused);
      expect(() => dependencyInputs(from, to, yaml), name).toThrow(reason);
      expect(existsSync(to), name).toBe(false);
    }
  });

  it("runs from the command line: 0 written, 1 refused", () => {
    const root = scratch();
    const run = (from: string, to: string) =>
      spawnSync(
        "node",
        [join(SCRIPTS, "browser-dependency-inputs.mjs"), "--from", from, "--to", to],
        {
          encoding: "utf8",
        },
      );
    const ok = run(checkout(root), join(root, "inputs"));
    expect(ok.stdout).toContain("4 file(s) for the install");
    expect(ok.status).toBe(0);
    const other = scratch();
    const refused = run(checkout(other, "pnpmfile: x.cjs\n"), join(other, "inputs"));
    expect(refused.stderr).toContain("refused: pnpm-workspace.yaml has settings");
    expect(refused.status).toBe(1);
  });

  it("refuses in one line of printable ASCII with no command marker anywhere in it: a name from the checkout can start neither a line nor a command in the log, and a parser's error is not quoted", () => {
    const run = (settings: string) => {
      const root = scratch();
      return spawnSync(
        "node",
        [
          join(SCRIPTS, "browser-dependency-inputs.mjs"),
          "--from",
          checkout(root, settings),
          "--to",
          join(root, "inputs"),
        ],
        { encoding: "utf8" },
      );
    };
    const oneLine = (stderr: string) => {
      const lines = stderr.split("\n").filter((line) => line !== "");
      expect(lines).toHaveLength(1);
      // Printable: one line of printable ASCII.
      expect(lines[0]).toMatch(/^browser-dependency-inputs: refused: [\x20-\x7e]+$/);
      // Command-safe: the runner looks for `::` and `##[` anywhere in a line.
      expect(stderr).not.toContain("::");
      expect(stderr).not.toContain("##[");
      return lines[0] ?? "";
    };
    // A setting whose name holds a line break and a workflow command.
    const named = run('"x\\n::error::forged\\r\\n##[error]forged\\u2028": 1\n');
    expect(named.status).toBe(1);
    expect(oneLine(named.stderr)).toContain(
      '"x\\n\\u003a\\u003aerror\\u003a\\u003aforged\\r\\n\\u0023\\u0023\\u005berror\\u005dforged\\u2028"',
    );
    // Commands in the middle of a name, as the legacy parser finds them.
    for (const name of ["a ##[error]mid", "a ::error::mid", "a :::: ###[[ ::warning title=x::y"]) {
      const mid = run(`${JSON.stringify(name)}: 1\n`);
      expect(mid.status, name).toBe(1);
      oneLine(mid.stderr);
    }
    // A name far longer than a refusal shows.
    const long = run(`${"y".repeat(5000)}: 1\n`);
    expect(long.status).toBe(1);
    expect(oneLine(long.stderr).length).toBeLessThan(200);
    // Settings the parser cannot read: only that they could not be read.
    const broken = run("packages: [\n::error::forged\n");
    expect(broken.status).toBe(1);
    expect(oneLine(broken.stderr)).toBe(
      "browser-dependency-inputs: refused: the checkout's dependency inputs could not be read",
    );
    // The final line's own guard: printable, and no marker left anywhere,
    // however the delimiters are run together.
    for (const line of [":::x", "::::", "##[##[", "###[", "#:#[::", "a\n##[b\u2028::c"]) {
      const safe = commandSafe(line);
      expect(safe, line).toMatch(/^[\x20-\x7e]*$/);
      expect(safe, line).not.toContain("::");
      expect(safe, line).not.toContain("##[");
    }
  });
});
