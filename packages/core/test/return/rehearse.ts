// SPDX-License-Identifier: AGPL-3.0-only
// The return rehearsal: the real previous program, the update to the candidate, the return with a
// signed approval and the second update, on one database with one set of files. Beside it, on
// copies, the deliberate breaks of breaks.ts, which have to be found and named. See "Return
// rehearsal" in wiki/testing.md.
//
//   node packages/core/test/return/rehearse.ts [COMMIT] --postgres=IMAGE [--breaks=all|quick|none|NAME,...]
//
// It needs Docker and git, and nothing installed. images.sh builds the two images first. Every
// container, volume and network has a random prefix and goes away at the end. Nothing is published
// on the host, and nothing in the rehearsal can reach out.
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { BREAKS, COMPARISONS, type Comparison, type DeliberateBreak } from "./breaks.ts";
import { CHECKS, expected, problemsOf, type Result, settle, type Trace, trace } from "./checks.ts";
import type { Door } from "./door.ts";
import { type Contents, identityProblem, pairOf } from "./pair.ts";
import { paperProtocol } from "./paper.ts";
import { type Declaration, judge, type Plan, type Verdict } from "./plan.ts";

const HERE = import.meta.dirname;
const INSIDE = "/srv/weft/packages/core/test/return";
const WORK = "/rehearsal";
const STORE = "/var/lib/weft-plugins";

const {
  values: { postgres = "", breaks = "all" },
  positionals: [commit],
} = parseArgs({
  allowPositionals: true,
  options: { postgres: { type: "string" }, breaks: { type: "string" } },
});
if (!postgres) throw new Error("--postgres=IMAGE is missing");
const chosen = BREAKS.filter(({ name, use }) =>
  breaks === "all" ? true : breaks === "quick" ? !use : breaks.split(",").includes(name),
);
// "none" is for mutations.ts, which only wants the real cycle.
const compared = COMPARISONS.filter(
  ({ name }) => ["all", "quick"].includes(breaks) || breaks.split(",").includes(name),
);
if (!chosen.length && !compared.length && breaks !== "none")
  throw new Error(`--breaks=${breaks} names no deliberate break`);

const pair = pairOf(HERE, commit);
const prefix = `weft-return-${randomBytes(4).toString("hex")}`;

interface Output {
  code: number;
  stdout: string;
  stderr: string;
}
/** Docker with separate arguments, never a shell line. */
function docker(...args: string[]): Promise<Output> {
  return new Promise((resolve) => {
    execFile("docker", args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) || 1 : 0, stdout, stderr }),
    );
  });
}
async function ok(...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await docker(...args);
  if (code) throw new Error(`docker ${args[0]} failed: ${(stderr || stdout).trim().slice(-3000)}`);
  return stdout.trim();
}

const times: [string, number][] = [];
async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await work();
  } finally {
    const seconds = (performance.now() - start) / 1000;
    times.push([name, seconds]);
    console.log(`${seconds.toFixed(1).padStart(6)} s  ${name}`);
  }
}

type Release = "previous" | "candidate";
/** images.sh names each image after its commit. identify() checks what is behind the name. */
const image = (which: Release) => `weft-return:${pair[which]}`;
/** The barrier report of a release: see act.ts. */
const barrier = (which: Release) => [
  "--mount",
  `type=volume,src=${prefix}-work,dst=/srv/weft/packages/core/barrier,readonly,volume-nocopy,volume-subpath=barrier-${which}`,
];
/** Both programs are driven by the files beside this one, so that both answer the same checks. */
const driver = ["--mount", `type=bind,src=${HERE},dst=${INSIDE},readonly`];
const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const { x = "", y = "", d = "" } = vapid.privateKey.export({ format: "jwk" });
const random = () => randomBytes(32).toString("base64url");
const settings: Record<string, string> = {
  WEFT_COMPANY_ID: randomUUID(),
  WEFT_BASE_URL: "https://weft.example.test",
  WEFT_AUTH_SECRET: random(),
  WEFT_EDGE_SECRET: random(),
  WEFT_FILE_ROOT: "/var/lib/weft/files",
  WEFT_VAPID_PUBLIC_KEY: Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, "base64url"),
    Buffer.from(y, "base64url"),
  ]).toString("base64url"),
  WEFT_VAPID_PRIVATE_KEY: d,
  WEFT_PRIVATE_PLUGIN_KEYS: `${WORK}/plugin-keys.json`,
  WEFT_PLUGIN_ARTEFACT_STORE: STORE,
};
const url = (role: string, database: string) => `postgres://${role}@${prefix}-db:5432/${database}`;
const databases = (database: string) => ({
  WEFT_ADMIN_DATABASE_URL: url("postgres", database),
  WEFT_MIGRATOR_DATABASE_URL: url("weft_migrator", database),
  WEFT_DATABASE_URL: url("weft_runtime", database),
  WEFT_BUSINESS_DATABASE_URL: url("weft_business", database),
  WEFT_JOBS_DATABASE_URL: url("weft_jobs", database),
  WEFT_INDEXER_DATABASE_URL: url("weft_indexer", database),
  WEFT_ASSISTANT_DATABASE_URL: url("weft_assistant", database),
});
const environment = (values: Record<string, string>) =>
  Object.entries(values).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
const volume = (name: string, target: string, readonly = false) => [
  "--mount",
  `type=volume,src=${prefix}-${name},dst=${target},volume-nocopy${readonly ? ",readonly" : ""}`,
];
const label = ["--label", `org.weft.rehearsal=${prefix}`];

const start = (name: string, args: string[]) =>
  ok("run", "--detach", "--name", `${prefix}-${name}`, ...label, ...args);

/** A command in the release's own image. `extra` is the approval, for a program that went back. */
const inside = (
  which: Release,
  database: string,
  extra: Record<string, string>,
  ...command: string[]
) =>
  docker(
    "exec",
    ...environment({ ...databases(database), ...extra }),
    "--workdir",
    "/srv/weft/packages/core",
    `${prefix}-tools-${which}`,
    "node",
    ...command,
  );
async function must(work: Promise<Output>, what: string) {
  const { code, stdout, stderr } = await work;
  if (code) throw new Error(`${what} failed:\n${(stderr || stdout).trim().slice(-3000)}`);
  return stdout.trim();
}
const sql = (query: string, database = "postgres") =>
  ok(
    "exec",
    `${prefix}-db`,
    "psql",
    "-XAtq",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "postgres",
    "-d",
    database,
    "-c",
    query,
  );

/**
 * The four processes of an installation, with the commands and roles of the Compose file, and one
 * more that uses them. A copy of the database comes with a copy of the files, under its name.
 */
async function stack<T>(
  which: Release,
  database: string,
  extra: Record<string, string>,
  use: (visit: (...command: string[]) => Promise<Result[]>) => Promise<T>,
): Promise<T> {
  const id = `${which}-${randomBytes(2).toString("hex")}`;
  const all = databases(database);
  const files =
    database === "weft"
      ? [...volume("files", "/var/lib/weft/files"), ...volume("uploads", "/var/lib/weft/files/tmp")]
      : volume(`files-${database}`, "/var/lib/weft/files");
  const run = (
    name: string,
    directory: string,
    urls: (keyof typeof all)[],
    command: string[],
    more: string[] = [],
  ) =>
    start(`${name}-${id}`, [
      "--network",
      prefix,
      "--no-healthcheck",
      // The web app and the MCP server do not listen to a stop, and would take ten seconds each.
      "--init",
      ...environment({
        ...settings,
        ...Object.fromEntries(urls.map((entry) => [entry, all[entry]])),
        ...extra,
      }),
      "--workdir",
      `/srv/weft/${directory}`,
      ...files,
      ...volume("work", WORK, name !== "hand"),
      ...volume("plugins", STORE),
      ...volume("sockets", "/run"),
      ...barrier(which),
      ...more,
      image(which),
      ...command,
    ]);
  const processes = ["app", "mcp", "work", "retain"].map((name) => `${prefix}-${name}-${id}`);
  const hand = `${prefix}-hand-${id}`;
  await Promise.all([
    run(
      "app",
      "apps/web",
      ["WEFT_DATABASE_URL", "WEFT_BUSINESS_DATABASE_URL", "WEFT_JOBS_DATABASE_URL"],
      ["node", "server.ts"],
    ),
    run("mcp", "packages/mcp", ["WEFT_ASSISTANT_DATABASE_URL"], ["node", "src/main.ts"]),
    run(
      "work",
      "packages/core",
      ["WEFT_JOBS_DATABASE_URL", "WEFT_INDEXER_DATABASE_URL"],
      ["node", "src/cli.ts", "work"],
    ),
    run("retain", "packages/core", ["WEFT_JOBS_DATABASE_URL"], ["node", "src/cli.ts", "retain"]),
    run(
      "hand",
      "packages/core",
      Object.keys(all) as (keyof typeof all)[],
      ["sleep", "3600"],
      [
        ...driver,
        ...environment({
          REHEARSAL_PAPER: paperProtocol(pair.history.migrations(pair[which])),
          REHEARSAL_APP: `http://${prefix}-app-${id}:3000`,
          REHEARSAL_MCP: `http://${prefix}-mcp-${id}:3000`,
          REHEARSAL_FACTS: `${WORK}/facts-${database}.json`,
        }),
      ],
    ),
  ]);
  try {
    const answer = await use(async (...command) => {
      const output = await docker("exec", hand, "node", `${INSIDE}/act.ts`, ...command);
      if (output.code) {
        const logs = await Promise.all(
          processes.map((name) => docker("logs", "--tail", "15", name)),
        );
        throw new Error(
          [
            `The ${which} program could not be used:`,
            output.stderr.trim().slice(-2000),
            ...logs.map(
              (log, index) => `${processes[index]}:\n${(log.stdout + log.stderr).trim()}`,
            ),
          ].join("\n"),
        );
      }
      return JSON.parse(output.stdout.trim().split("\n").at(-1) ?? "") as Result[];
    });
    // Each process has to be the one that started: none left after an error.
    for (const name of processes)
      if ((await ok("inspect", "--format", "{{.State.Running}}", name)) !== "true") {
        const { stdout, stderr } = await docker("logs", "--tail", "15", name);
        throw new Error(`${name} stopped by itself:\n${(stdout + stderr).trim()}`);
      }
    return answer;
  } finally {
    await docker("stop", "--time", "10", ...processes);
    await docker("rm", "--force", "--volumes", ...processes, hand);
  }
}

/** Writes a copy of a database that no process uses, with the grants a copy does not carry. */
async function copy(from: string, to: string, which: Release) {
  await sql(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${from}' and pid <> pg_backend_pid()`,
  );
  await ok(
    "exec",
    `${prefix}-db`,
    "createdb",
    "-U",
    "postgres",
    "-O",
    "weft_migrator",
    "-T",
    from,
    to,
  );
  await must(
    inside(which, "postgres", { WEFT_DATABASE_NAME: to }, "src/cli.ts", "provision"),
    "The provision of a copy",
  );
}

/** A copy of the database and of its files and facts, as they were before the update. */
async function branch(name: string) {
  await copy("before", name, "previous");
  await ok("volume", "create", ...label, `${prefix}-files-${name}`);
  await ok(
    "run",
    "--rm",
    "--user",
    "0",
    "--network",
    "none",
    ...label,
    ...volume("files-before", "/from", true),
    ...volume(`files-${name}`, "/to"),
    ...volume("work", WORK),
    image("candidate"),
    "sh",
    "-c",
    `cp -a /from/. /to/ && cp -a ${WORK}/facts-before.json ${WORK}/facts-${name}.json`,
  );
}

type Planned = Plan & { newer: string[]; folder: string };
/** Compares the catalogs on a copy and signs the approval, for the newer migrations or a break. */
async function plan(database: string, broken?: string): Promise<Planned> {
  const folder = `${WORK}/${database}`;
  await must(
    inside(
      "candidate",
      database,
      { RETURN_TO: pair.previous },
      `${INSIDE}/catalog.ts`,
      "plan",
      folder,
      ...(broken ? [`${INSIDE}/${broken}.sql`] : []),
    ),
    "The comparison of the catalogs",
  );
  const text = await ok("exec", `${prefix}-tools-candidate`, "cat", `${folder}/plan.json`);
  return { ...JSON.parse(text), folder };
}
const approval = ({ folder }: Pick<Planned, "folder">) => ({
  WEFT_RETURN_FROM: pair.candidate,
  WEFT_RETURN_KEYS: `${folder}/keys.json`,
  WEFT_RETURN_APPROVAL: `${folder}/approval.json`,
});

class Blocked extends Error {}
/** All results are printed. One problem is enough to block, and so is a check that did not run. */
function passed(where: string, results: Result[], wanted: string[], found?: Trace) {
  const settled = settle(results, wanted);
  console.log(`          ${where}: ${settled.passed} of ${wanted.length} checks passed`);
  for (const { check, visit, seconds } of results)
    if (seconds > 5) console.log(`          slow: ${check}, ${visit}, ${seconds.toFixed(1)} s`);
  const problems = problemsOf(settled);
  if (!problems.length) return;
  throw new Blocked(
    [
      ...(found?.causes ?? []),
      `${where}, ${settled.failed.length} of ${wanted.length} checks failed:`,
      ...problems,
      ...(found && !found.causes.length
        ? [
            "No database error links this to a newer migration. Look at the program, at the files and at what a review covers.",
            ...(found.clues.length
              ? [`What the newer migrations changed, only as a clue: ${found.clues.join("; ")}`]
              : []),
          ]
        : []),
    ].join("\n"),
  );
}
/** The PostgreSQL log of one step, against what the newer migrations changed. */
async function traced<T>(
  database: string,
  changed: Record<string, string>,
  work: () => Promise<T>,
) {
  const since = new Date().toISOString();
  const value = await work();
  const { stdout, stderr } = await docker("logs", "--since", since, `${prefix}-db`);
  return { value, found: trace(`${stdout}\n${stderr}`, database, changed) };
}

/** What the previous program finds at the door of a database, or why that is not known. */
async function door(
  database: string,
  extra: Record<string, string>,
): Promise<Door | { answer: "error"; said: string }> {
  const { code, stdout, stderr } = await inside(
    "previous",
    database,
    extra,
    `${INSIDE}/act.ts`,
    "open",
  );
  if (code) return { answer: "error", said: (stderr || stdout).trim().slice(-1500) };
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Door;
}
async function refused(database: string, extra: Record<string, string>, because: string[]) {
  const found = await door(database, extra);
  if (found.answer === "refused" && because.includes(found.because)) return;
  throw new Blocked(
    `The previous program had to refuse this database (${because.join(" or ")}). Instead: ${JSON.stringify(found, null, 1)}`,
  );
}

/** What an image holds, read from the image and not from its name. */
async function contents(name: string): Promise<Contents> {
  const text = await ok(
    "run",
    "--rm",
    "--network",
    "none",
    ...label,
    name,
    "node",
    "--input-type=module",
    "-e",
    `import { createHash } from "node:crypto";
     import { readdirSync, readFileSync } from "node:fs";
     import { MIGRATIONS } from "/srv/weft/packages/core/src/manifest.ts";
     const folder = "/srv/weft/packages/core/migrations/";
     const migrations = readdirSync(folder).filter((f) => /^\\d{4}_.*\\.sql$/.test(f)).sort().map((f) => {
       const bytes = readFileSync(folder + f);
       return { name: f.slice(0, -4), blob: createHash("sha1").update("blob " + bytes.length + "\\0").update(bytes).digest("hex") };
     });
     if (MIGRATIONS.map((m) => m.name).join() !== migrations.map((m) => m.name).join())
       throw new Error("The manifest and the migrations of this image do not agree");
     console.log(JSON.stringify({ commit: process.env.WEFT_VERSION ?? "", migrations }));`,
  );
  return JSON.parse(text);
}
async function identify() {
  const found = {
    previous: await contents(image("previous")),
    candidate: await contents(image("candidate")),
  };
  for (const which of ["previous", "candidate"] as const) {
    const problem = identityProblem(found[which], pair[which], pair.history);
    if (problem) throw new Blocked(`${image(which)} is not the ${which} program: ${problem}`);
  }
  // Two images that are not the previous program: another release under its name, and one that
  // claims its commit and holds other migrations.
  const { migrations } = found.previous;
  for (const wrong of [
    found.candidate,
    { commit: pair.previous, migrations: migrations.slice(0, -1) },
  ])
    if (!identityProblem(wrong, pair.previous, pair.history))
      throw new Error("An image that is not the previous program was accepted");
}

const FILES = ["files", "uploads", "work", "plugins", "sockets"];
async function prepare() {
  await ok("network", "create", "--internal", ...label, prefix);
  const volumes = [...FILES, "files-before"];
  await Promise.all(volumes.map((name) => ok("volume", "create", ...label, `${prefix}-${name}`)));
  await start("db", [
    "--network",
    prefix,
    "--env",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    postgres,
    ...[
      "fsync=off",
      "synchronous_commit=off",
      "full_page_writes=off",
      "log_line_prefix=[%d] ",
      // Which functions the previous program really calls: see used().
      "track_functions=all",
      "max_connections=400",
    ].flatMap((setting) => ["-c", setting]),
  ]);
  const folders = [
    "work/barrier-previous",
    "work/barrier-candidate",
    "work/plan_return",
    ...[...chosen, ...compared].map(({ name }) => `work/${name}`),
    "files/tmp",
  ];
  await ok(
    "run",
    "--rm",
    "--user",
    "0",
    "--network",
    "none",
    ...label,
    ...volumes.flatMap((name) => volume(name, `/volumes/${name}`)),
    image("candidate"),
    "sh",
    "-c",
    `cd /volumes && mkdir -p ${folders.join(" ")} && chown -R node:node .`,
  );
  await Promise.all(
    (["previous", "candidate"] as const).map(async (which) => {
      await start(`tools-${which}`, [
        "--network",
        prefix,
        "--no-healthcheck",
        "--init",
        ...environment(settings),
        ...volume("work", WORK),
        ...barrier(which),
        ...driver,
        image(which),
        "sleep",
        "3600",
      ]);
      const folder = `${WORK}/barrier-${which}`;
      await must(
        inside(which, "postgres", {}, `${INSIDE}/act.ts`, "barrier", folder),
        "The barrier report",
      );
    }),
  );
  await start("launcher", [
    "--network",
    "none",
    "--no-healthcheck",
    "--init",
    ...volume("sockets", "/run"),
    ...volume("plugins", STORE, true),
    ...driver,
    image("candidate"),
    "node",
    `${INSIDE}/launcher.mjs`,
    "/run/weft-plugin-launcher.sock",
    STORE,
  ]);
  for (
    let tries = 0;
    (await docker("exec", `${prefix}-db`, "pg_isready", "-h", "127.0.0.1", "-U", "postgres")).code;
    tries++
  ) {
    if (tries > 120) throw new Error("PostgreSQL did not start");
    await delay(500);
  }
  const provision = { WEFT_DATABASE_NAME: "weft" };
  await must(inside("previous", "postgres", provision, "src/cli.ts", "provision"), "Provision");
  await must(inside("previous", "weft", {}, "src/cli.ts", "migrate"), "The first migration");
  await must(inside("previous", "weft", {}, "src/cli.ts", "load-fixture"), "The company");
}

async function update() {
  const provision = { WEFT_DATABASE_NAME: "weft" };
  await must(inside("candidate", "postgres", provision, "src/cli.ts", "provision"), "Provision");
  await must(inside("candidate", "weft", {}, `${INSIDE}/catalog.ts`, "migrate"), "The update");
}

/** What the previous program touched in its last visit: calls of functions, uses of tables. */
async function used() {
  // Each process counts for itself and reports when it ends.
  for (let tries = 0; ; tries++) {
    const open = await sql(
      "select count(*) from pg_stat_activity where datname = 'weft' and pid <> pg_backend_pid()",
    );
    if (open === "0") break;
    if (tries > 40) throw new Error("The previous program is still connected");
    await delay(250);
  }
  const text = await sql(
    `select json_build_object(
      'functions', (select coalesce(json_object_agg(format('%I.%I(%s)', schemaname, funcname,
          pg_get_function_identity_arguments(funcid)), calls), '{}') from pg_stat_user_functions),
      'written', (select coalesce(json_object_agg(format('%I.%I', schemaname, relname),
          n_tup_ins + n_tup_upd + n_tup_del), '{}') from pg_stat_user_tables),
      'read', (select coalesce(json_object_agg(format('%I.%I', schemaname, relname),
          coalesce(seq_scan, 0) + coalesce(idx_scan, 0)), '{}') from pg_stat_user_tables))`,
    "weft",
  );
  return JSON.parse(text) as Record<"functions" | "written" | "read", Record<string, number>>;
}
type Used = Awaited<ReturnType<typeof used>>;
/** How often the previous program met something that a newer migration changed. */
function uses({ object, table }: { object: string; table?: string }, all: Used): number {
  if (!table) return all.functions[object.slice("function ".length)] ?? 0;
  return (object.startsWith("rows ") ? all.read[table] : all.written[table]) ?? 0;
}

/** Said at the top of the outcome, whatever happens next. */
const known: string[] = [];
function tell(lines: string[]) {
  known.push(...lines);
  for (const line of lines) console.log(`          ${line}`);
}

async function rehearse() {
  await step("check that the images are the two releases", identify);
  await step("prepare the database and the two programs", prepare);
  const first = "before the update";
  passed(
    "Before the update",
    await step("previous program: company, first data", () =>
      stack("previous", "weft", {}, (visit) => visit("seed")),
    ),
    expected([], first),
  );
  await step("keep a copy from before the update", async () => {
    await copy("weft", "before", "previous");
    await ok(
      "run",
      "--rm",
      "--user",
      "0",
      "--network",
      "none",
      ...label,
      ...volume("files", "/from", true),
      ...volume("files-before", "/to"),
      ...volume("work", WORK),
      image("candidate"),
      "sh",
      "-c",
      `cp -a /from/. /to/ && cp -a ${WORK}/facts-weft.json ${WORK}/facts-before.json`,
    );
  });
  const planned = await step("compare the catalogs, sign the approval", async () => {
    await copy("before", "plan_return", "previous");
    return plan("plan_return");
  });
  if (planned.newer.join() !== pair.newer.join())
    throw new Error(`The candidate adds ${planned.newer.join(", ")}, not ${pair.newer.join(", ")}`);
  // Before any visit, so that a visit that fails does not hide it.
  const verdict = judge(planned, pair.declarations, planned.newer, CHECKS);
  tell([...verdict.lines, ...planned.notes]);

  const results = await Promise.allSettled([cycle(first, planned, verdict), proofs()]);
  const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason as Error] : []));
  if (failed.length)
    throw failed.length === 1 && failed[0]
      ? failed[0]
      : new Blocked(failed.map(({ message }) => message).join("\n\n"));
  return (results[0] as PromiseFulfilledResult<string>).value;
}

async function cycle(first: string, planned: Planned, verdict: Verdict): Promise<string> {
  const after = "after the update";
  await step("update to the candidate", update);
  passed(
    "After the update",
    await step("candidate: read, change, write", () =>
      stack("candidate", "weft", {}, (visit) => visit("visit", after)),
    ),
    expected([first], after),
  );
  if (verdict.result === "blocked")
    throw new Blocked("The previous program cannot start on this database.");
  if (planned.newer.length)
    await step("previous program without an approval: refused", async () => {
      await refused("weft", {}, ["newer"]);
      // The same program, role and door: only the update makes the difference.
      const control = await door("before", {});
      if (control.answer !== "opened")
        throw new Error(`The door is shut before the update too: ${JSON.stringify(control)}`);
    });
  if (verdict.result === "declared") {
    const again = "after the refused return";
    await step("previous program on a declared break: refused", () =>
      refused("weft", approval(planned), ["catalog", "grants"]),
    );
    passed(
      "After the refused return",
      await step("candidate again: read, change, write", () =>
        stack("candidate", "weft", {}, (visit) => visit("visit", again)),
      ),
      expected([first, after], again),
    );
    return "There is no direct return, as declared: the previous program refuses the database, and the candidate goes on. The other way back, a bridge release or a restore, was not rehearsed.";
  }

  const back = "after the return";
  const extra = planned.newer.length ? approval(planned) : {};
  await sql("select pg_stat_reset()", "weft");
  const { value, found } = await traced("weft", planned.changed, () =>
    step("previous program again: read, change, write", () =>
      stack("previous", "weft", extra, (visit) => visit("visit", back)),
    ),
  );
  passed("After the return", value, expected([first, after], back), found);
  const touched = await used();
  const idle = verdict.covered.filter((review) => !uses(review, touched));
  if (idle.length)
    throw new Blocked(
      idle
        .map(
          ({ migration, object, checks }) =>
            `${migration} declares that ${checks.join(", ")} cover ${object}, but the previous program did not use it in this run.`,
        )
        .join("\n"),
    );
  if (verdict.result === "unreviewed")
    throw new Blocked(
      [
        "The rehearsal passed, and still a person has to check the points above. In this run the previous program used:",
        ...planned.reviews.map(
          (review) =>
            `  ${review.object}: ${uses(review, touched) || "never"}${uses(review, touched) ? " times" : ""}`,
        ),
      ].join("\n"),
    );
  const last = "after the second update";
  passed(
    "After the second update",
    await step("candidate again: read, change, write", () =>
      stack("candidate", "weft", {}, (visit) => visit("visit", last)),
    ),
    expected([first, after, back], last),
  );
  return planned.newer.length
    ? "The return works for what the rehearsal does: every check passed, with an approval signed in this run."
    : "The return works for what the rehearsal does: every check passed. Both programs have the same migrations, so no approval was needed or tried.";
}

// Everything below has to go wrong, for the right reason.

function wrong(name: string, wanted: string, found: unknown): never {
  throw new Error(
    `The deliberate break ${name} was not stopped as it should. Expected ${wanted}, found: ${typeof found === "string" ? found : JSON.stringify(found, null, 1)}`,
  );
}

async function proofs() {
  await step("what is not a refusal", notRefusals);
  const queue = [
    ...chosen.map((broken) => () => deliberate(broken)),
    ...compared.map((comparison) => () => compare(comparison)),
    ...(breaks === "all" ? [lostFile] : []),
  ];
  const problems: string[] = [];
  // Two at a time beside the real cycle, for a runner with four processors.
  await Promise.all(
    [0, 1].map(async () => {
      for (let next = queue.shift(); next; next = queue.shift())
        await next().catch((error: Error) => problems.push(error.message));
    }),
  );
  if (problems.length) throw new Error(problems.join("\n\n"));
}

/** A database that does not answer and an approval nobody can trust are errors, not refusals. */
async function notRefusals() {
  const closed = await door("before", {
    WEFT_DATABASE_URL: `postgres://weft_runtime@${prefix}-db:1/before`,
  });
  if (closed.answer !== "error") wrong("closed port", "an error", closed);
  const unsigned = await door("before", {
    ...approval({ folder: `${WORK}/plan_return` }),
    WEFT_RETURN_FROM: "0".repeat(40),
  });
  if (unsigned.answer !== "error") wrong("approval of another release", "an error", unsigned);
}

async function deliberate(broken: DeliberateBreak) {
  const { name, finding, object, problem, use } = broken;
  await step(`deliberate break: ${name}`, async () => {
    await (use ? branch(name) : copy("before", name, "previous"));
    const planned = await plan(name, `breaks/${name}`);
    const migration = planned.newer[0] ?? "";
    // First, nobody has declared anything.
    const open = judge(planned, [], planned.newer, CHECKS);
    const line = open.lines.find((l) => l.startsWith(`${migration} `) && l.includes(object));
    if (
      open.result !== (finding === "break" ? "blocked" : "unreviewed") ||
      !migration.endsWith(`_${name}`) ||
      !line?.includes(problem)
    )
      wrong(name, `${object} ${problem}`, open);
    console.log(`          stopped: ${line}`);
    if (broken.refused) {
      const found = await door(name, approval(planned));
      if (found.answer !== "refused" || found.because !== broken.refused)
        wrong(name, `a refusal for its ${broken.refused}`, found);
    }
    if (!use) return;

    // Then somebody declares that it is covered: the previous program has to stumble on it.
    const claim: Declaration = {
      migration,
      way: "direct",
      reviewed: planned.reviews.map((r) => ({ object: r.object, checks: [...use.checks] })),
    };
    const claimed = judge(planned, [claim], planned.newer, CHECKS);
    if (claimed.result !== "return") wrong(name, "a declaration that counts", claimed);
    const { value, found } = await traced(name, planned.changed, () =>
      stack("previous", name, approval(planned), (visit) => visit(use.act, "after the return")),
    );
    const { failed } = settle(value, []);
    const names = [...new Set(failed.map(({ check }) => check))].sort().join();
    if (
      names !== [...use.checks].sort().join() ||
      !failed.some((result) => result.problem?.includes(use.says)) ||
      found.causes.some((cause) => cause.includes(object)) !== use.traced
    )
      wrong(name, `${use.checks.join(" and ")} to fail with ${use.says}`, { failed, found });
    const [cause] = found.causes;
    console.log(`          stopped: ${cause ?? `${failed[0]?.check}: ${failed[0]?.problem}`}`);
  });
}

/** Asks about exactly what it should. A question too many teaches people to sign without reading. */
async function compare({ name, before, opens, ...wanted }: Comparison) {
  await step(`comparison: ${name}`, async () => {
    await copy("before", name, "previous");
    if (before) await sql(`set role weft_migrator; ${before}`, name);
    const planned = await plan(name, `compared/${name}`);
    for (const kind of ["breaks", "reviews"] as const) {
      const left = new Map(planned[kind].map(({ object, problem }) => [object, problem]));
      for (const [object, problem] of wanted[kind])
        if (left.get(object)?.includes(problem)) left.delete(object);
        else wrong(name, `${object}: ${problem}`, planned[kind]);
      if (left.size) wrong(name, `no other ${kind}`, [...left]);
    }
    if (
      planned.notes.length !== wanted.notes.length ||
      !wanted.notes.every((note, index) => planned.notes[index]?.includes(note))
    )
      wrong(name, JSON.stringify(wanted.notes), planned.notes);
    if (opens) {
      const found = await door(name, approval(planned));
      if (found.answer !== "opened") wrong(name, "a door that opens", found);
    }
    console.log(
      `          as expected: ${planned.breaks.length} breaks, ${planned.reviews.length} to review`,
    );
  });
}

/** Files are not in the catalogs, and no migration is to blame for a lost one. */
async function lostFile() {
  await step("deliberate break: a file is damaged", async () => {
    await branch("lost_file");
    const file = await sql(
      "select encode(sha256, 'hex') from weft.quote_prints order by published_at limit 1",
      "lost_file",
    );
    await ok(
      "run",
      "--rm",
      "--user",
      "0",
      "--network",
      "none",
      ...label,
      ...volume("files-lost_file", "/files"),
      image("candidate"),
      "sh",
      "-c",
      `found=$(find /files -type f -name '*${file.slice(4)}*') && test -n "$found" && printf damaged > "$found"`,
    );
    const { value, found } = await traced("lost_file", {}, () =>
      stack("previous", "lost_file", {}, (visit) => visit("read")),
    );
    const { failed } = settle(value, []);
    if (
      failed.map(({ check }) => check).join() !== "print of the signed quote" ||
      found.causes.length
    )
      wrong("lost_file", "the print of the signed quote to fail, and no migration to blame", {
        failed,
        found,
      });
    console.log(`          stopped: ${failed[0]?.check}: ${failed[0]?.problem}`);
  });
}

/** By label, so that it also finds what a failed step left behind. */
async function clean() {
  const mine = ["--filter", `label=org.weft.rehearsal=${prefix}`];
  const list = async (...what: string[]) =>
    (await docker(...what, "--quiet", ...mine)).stdout.split("\n").filter(Boolean);
  const containers = await list("ps", "--all");
  if (containers.length) await docker("rm", "--force", "--volumes", ...containers);
  const volumes = await list("volume", "ls");
  if (volumes.length) await docker("volume", "rm", "--force", ...volumes);
  await docker("network", "rm", prefix);
  const left = [
    ...(await list("ps", "--all")),
    ...(await list("volume", "ls")),
    ...(await list("network", "ls")),
  ];
  if (left.length) {
    process.exitCode = 1;
    console.error(`Left behind, remove by hand: ${left.join(", ")}`);
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void clean().finally(() => process.exit(1)));

const began = performance.now();
const heading = [
  `Previous:  ${pair.previous}`,
  `Candidate: ${pair.candidate}`,
  `Chosen:    ${pair.reason}.`,
  `Newer migrations: ${pair.newer.join(", ") || "none"}`,
];
console.log(heading.join("\n"));
let outcome = "";
try {
  outcome = await rehearse();
} catch (error) {
  process.exitCode = 1;
  const said = error instanceof Error ? error.message : String(error);
  outcome = `${error instanceof Blocked ? "THE RETURN IS BLOCKED" : "THE REHEARSAL FAILED"}\n${said}`;
} finally {
  await clean();
}
const [title = "", ...rest] = outcome.split("\n");
const text = [title, ...known, ...rest].join("\n");
const total = (performance.now() - began) / 1000;
console.log(`${total.toFixed(1).padStart(6)} s  in all\n\n${text}`);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `### Return rehearsal`,
      "",
      "```",
      ...heading,
      "",
      text,
      "```",
      "",
      "| Step | Seconds |",
      "| --- | ---: |",
      ...times.map(([name, seconds]) => `| ${name} | ${seconds.toFixed(1)} |`),
      `| in all | ${total.toFixed(1)} |`,
      "",
    ].join("\n"),
  );
