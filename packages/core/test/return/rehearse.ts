// SPDX-License-Identifier: AGPL-3.0-only
// The return rehearsal: the real previous program, the update to the candidate, the return with a
// signed approval and the second update, on one database with one set of files. Then the same with
// two deliberate breaks, which have to be found and named. See "Return rehearsal" in
// wiki/testing.md.
//
//   node packages/core/test/return/rehearse.ts --previous=IMAGE --candidate=IMAGE --postgres=IMAGE
//
// It needs Docker and nothing installed. Both images are built from their own commit with
// deploy/test-server/Dockerfile. Every container, volume and network has a random prefix and goes
// away at the end. Nothing is published on the host, and nothing in the rehearsal can reach out.
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type Exception, judge, type Plan, readExceptions } from "./plan.ts";

const HERE = import.meta.dirname;
const INSIDE = "/srv/weft/packages/core/test/return";
const WORK = "/rehearsal";
const STORE = "/var/lib/weft-plugins";

const { values: options } = parseArgs({
  options: {
    previous: { type: "string" },
    candidate: { type: "string" },
    postgres: { type: "string" },
  },
});
const image = (name: "previous" | "candidate" | "postgres") => {
  const value = options[name];
  if (!value) throw new Error(`--${name}=IMAGE is missing`);
  return value;
};
const prefix = `weft-return-${randomBytes(4).toString("hex")}`;

interface Output {
  code: number;
  stdout: string;
  stderr: string;
}
const containers = new Set<string>();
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
const release = {
  previous: { commit: "", args: [] as string[] },
  candidate: { commit: "", args: [] as string[] },
};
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

function start(name: string, args: string[]) {
  const container = `${prefix}-${name}`;
  containers.add(container);
  return ok("run", "--detach", "--name", container, ...label, ...args);
}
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
const sql = (query: string) =>
  ok(
    "exec",
    `${prefix}-db`,
    "psql",
    "-XAtq",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "postgres",
    "-c",
    query,
  );

/** The four processes of an installation, with the commands and roles of the Compose file. */
async function stack<T>(
  which: Release,
  database: string,
  extra: Record<string, string>,
  use: (visit: (...command: string[]) => Promise<Result[]>) => Promise<T>,
): Promise<T> {
  const id = `${which}-${randomBytes(2).toString("hex")}`;
  const all = databases(database);
  const run = (name: string, directory: string, urls: (keyof typeof all)[], ...command: string[]) =>
    start(`${name}-${id}`, [
      "--network",
      prefix,
      "--no-healthcheck",
      ...environment({
        ...settings,
        ...Object.fromEntries(urls.map((entry) => [entry, all[entry]])),
        ...extra,
      }),
      "--workdir",
      `/srv/weft/${directory}`,
      ...volume("files", "/var/lib/weft/files"),
      ...volume("uploads", "/var/lib/weft/files/tmp"),
      ...volume("work", WORK, true),
      ...volume("plugins", STORE),
      ...volume("sockets", "/run"),
      ...release[which].args,
      image(which),
      "node",
      ...command,
    ]);
  const names = ["app", "mcp", "work", "retain"].map((name) => `${prefix}-${name}-${id}`);
  await Promise.all([
    run(
      "app",
      "apps/web",
      ["WEFT_DATABASE_URL", "WEFT_BUSINESS_DATABASE_URL", "WEFT_JOBS_DATABASE_URL"],
      "server.ts",
    ),
    run("mcp", "packages/mcp", ["WEFT_ASSISTANT_DATABASE_URL"], "src/main.ts"),
    run(
      "work",
      "packages/core",
      ["WEFT_JOBS_DATABASE_URL", "WEFT_INDEXER_DATABASE_URL"],
      "src/cli.ts",
      "work",
    ),
    run("retain", "packages/core", ["WEFT_JOBS_DATABASE_URL"], "src/cli.ts", "retain"),
  ]);
  try {
    const answer = await use(async (...command) => {
      const output = await inside(
        which,
        database,
        {
          ...extra,
          REHEARSAL_APP: `http://${prefix}-app-${id}:3000`,
          REHEARSAL_MCP: `http://${prefix}-mcp-${id}:3000`,
        },
        `${INSIDE}/act.ts`,
        ...command,
      );
      if (output.code) {
        const logs = await Promise.all(names.map((name) => docker("logs", "--tail", "15", name)));
        throw new Error(
          [
            `The ${which} program could not be used:`,
            output.stderr.trim().slice(-2000),
            ...logs.map((log, index) => `${names[index]}:\n${(log.stdout + log.stderr).trim()}`),
          ].join("\n"),
        );
      }
      return JSON.parse(output.stdout.trim().split("\n").at(-1) ?? "") as Result[];
    });
    // Each process has to be the one that started: none left after an error.
    for (const name of names)
      if ((await ok("inspect", "--format", "{{.State.Running}}", name)) !== "true") {
        const { stdout, stderr } = await docker("logs", "--tail", "15", name);
        throw new Error(`${name} stopped by itself:\n${(stdout + stderr).trim()}`);
      }
    return answer;
  } finally {
    await docker("stop", "--time", "10", ...names);
    await docker("rm", "--force", "--volumes", ...names);
    for (const name of names) containers.delete(name);
  }
}

interface Result {
  name: string;
  seconds: number;
  problem?: string;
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

type Planned = Plan & { newer: string[]; folder: string };
/** Compares the catalogs on an empty copy and signs the approval, with an extra migration if any. */
async function plan(name: string, ...extra: string[]): Promise<Planned> {
  const folder = `${WORK}/${name}`;
  await copy("empty", `plan_${name}`, "previous");
  await must(
    inside(
      "candidate",
      `plan_${name}`,
      { RETURN_TO: release.previous.commit },
      `${INSIDE}/catalog.ts`,
      "plan",
      folder,
      ...extra,
    ),
    "The comparison of the catalogs",
  );
  const text = await ok("exec", `${prefix}-tools-candidate`, "cat", `${folder}/plan.json`);
  return { ...JSON.parse(text), folder };
}
const approval = ({ folder }: Planned) => ({
  WEFT_RETURN_FROM: release.candidate.commit,
  WEFT_RETURN_KEYS: `${folder}/keys.json`,
  WEFT_RETURN_APPROVAL: `${folder}/approval.json`,
});

/** What the newer migrations changed among the functions that failed, or all of it if unknown. */
async function suspects(database: string, planned: Planned): Promise<string[]> {
  const { stdout, stderr } = await docker("logs", `${prefix}-db`);
  const errors: string[] = [];
  let mine = false;
  for (const line of `${stdout}\n${stderr}`.split("\n")) {
    const start = /^\[([^\]]*)\] (\w+):/.exec(line);
    if (start)
      mine = start[1] === database && ["ERROR", "CONTEXT", "STATEMENT"].includes(start[2] ?? "");
    if (mine) errors.push(line);
  }
  const named = new Set(errors.join("\n").match(/weft\w*\.\w+/g));
  const changed = Object.entries(planned.changed).filter(([object]) =>
    object.startsWith("function "),
  );
  const hit = changed.filter(([object]) => named.has(object.slice(9).split("(")[0] ?? ""));
  return (hit.length ? hit : changed).map(
    ([object, migration]) =>
      `${migration} ${hit.length ? "breaks the return" : "may break the return"}: it changed ${object}.`,
  );
}

class Blocked extends Error {}
/** All results are printed. One problem is enough to block. */
function settle(where: string, results: Result[], reasons: string[] = []) {
  const failed = results.filter(({ problem }) => problem !== undefined);
  console.log(`          ${results.length - failed.length} of ${results.length} checks passed`);
  for (const { name, seconds } of results)
    if (seconds > 5) console.log(`          slow: ${name}, ${seconds.toFixed(1)} s`);
  if (!failed.length) return;
  throw new Blocked(
    [
      ...reasons,
      `${where}: ${failed.length} of ${results.length} checks failed.`,
      ...failed.map(({ name, problem }) => `  ${name}: ${problem}`),
    ].join("\n"),
  );
}

/** The previous program must not open this database: `reason` is part of what it says. */
async function refused(database: string, extra: Record<string, string>, reason: RegExp) {
  const { code, stdout, stderr } = await inside(
    "previous",
    database,
    extra,
    `${INSIDE}/act.ts`,
    "open",
  );
  const said = `${stdout}${stderr}`;
  if (!code || !reason.test(said))
    throw new Blocked(
      `The previous program opened a database it cannot use:\n${said.trim().slice(-1000)}`,
    );
}

async function prepare() {
  for (const which of ["previous", "candidate"] as const) {
    const lines = await ok(
      "image",
      "inspect",
      "--format",
      "{{range .Config.Env}}{{println .}}{{end}}",
      image(which),
    );
    release[which].commit = /^WEFT_VERSION=([0-9a-f]{40})$/m.exec(lines)?.[1] ?? "";
    if (!release[which].commit) throw new Error(`The ${which} image does not name its commit`);
  }
  await ok("network", "create", "--internal", ...label, prefix);
  const volumes = ["files", "uploads", "work", "plugins", "sockets"];
  await Promise.all(volumes.map((name) => ok("volume", "create", ...label, `${prefix}-${name}`)));
  await start("db", [
    "--network",
    prefix,
    "--env",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    image("postgres"),
    ...[
      "fsync=off",
      "synchronous_commit=off",
      "full_page_writes=off",
      "log_line_prefix=[%d] ",
    ].flatMap((setting) => ["-c", setting]),
  ]);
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
    `cd /volumes && mkdir -p work/barrier-previous work/barrier-candidate work/return work/removed_function work/changed_download files/tmp && chown -R node:node .`,
  );
  await Promise.all(
    (["previous", "candidate"] as const).map(async (which) => {
      release[which].args = [
        "--mount",
        `type=volume,src=${prefix}-work,dst=/srv/weft/packages/core/barrier,readonly,volume-nocopy,volume-subpath=barrier-${which}`,
      ];
      // A release is driven by its own copy of these files. One from before they existed gets ours.
      const own = await docker(
        "run",
        "--rm",
        "--network",
        "none",
        ...label,
        image(which),
        "test",
        "-f",
        `${INSIDE}/act.ts`,
      );
      const mount = own.code ? ["--mount", `type=bind,src=${HERE},dst=${INSIDE},readonly`] : [];
      await start(`tools-${which}`, [
        "--network",
        prefix,
        "--no-healthcheck",
        "--init",
        ...environment(settings),
        ...volume("work", WORK),
        ...volume("plugins", STORE),
        ...volume("files", "/var/lib/weft/files"),
        ...volume("uploads", "/var/lib/weft/files/tmp"),
        ...release[which].args,
        ...mount,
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
    "--mount",
    `type=bind,src=${HERE},dst=${INSIDE},readonly`,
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
  await copy("weft", "empty", "previous");
  await must(inside("previous", "weft", {}, "src/cli.ts", "load-fixture"), "The company");
}

async function update(database: string, ...extra: string[]) {
  const provision = { WEFT_DATABASE_NAME: database };
  await must(inside("candidate", "postgres", provision, "src/cli.ts", "provision"), "Provision");
  await must(
    inside("candidate", database, {}, `${INSIDE}/catalog.ts`, "migrate", ...extra),
    "The update",
  );
}

async function rehearse(exceptions: Exception[]) {
  await step("prepare the database and the two programs", prepare);
  const [first, planned] = await Promise.all([
    step("previous program: company, first data", () =>
      stack("previous", "weft", {}, (visit) => visit("seed")),
    ),
    step("compare the catalogs, sign the approval", () => plan("return")),
  ]);
  settle("Before the update", first);
  console.log(`          newer migrations: ${planned.newer.join(", ") || "none"}`);
  const verdict = judge(planned.breaks, exceptions, planned.newer);

  await step("update to the candidate", () => update("weft"));
  settle(
    "After the update",
    await step("candidate: read, change, write", () =>
      stack("candidate", "weft", {}, (visit) => visit("visit", "after the update")),
    ),
  );
  if (verdict.result === "blocked") throw new Blocked(verdict.lines.join("\n"));
  if (planned.newer.length)
    await step("previous program without an approval: refused", () =>
      refused("weft", {}, /newer and needs a signed return approval/),
    );
  if (verdict.result === "declared") {
    await step("previous program on a declared break: refused", () =>
      refused("weft", approval(planned), /[Rr]eturn/),
    );
    return `There is no direct return, as declared.\n${verdict.lines.join("\n")}`;
  }

  // The deliberate breaks work on copies from before the return, beside the real rehearsal.
  await step("copy the database for the deliberate break", () =>
    copy("weft", "broken", "candidate"),
  );
  const extra = planned.newer.length ? approval(planned) : {};
  const results = await Promise.allSettled([
    (async () => {
      settle(
        "After the return",
        await step("previous program again: read, change, write", () =>
          stack("previous", "weft", extra, (visit) => visit("visit", "after the return")),
        ),
        await suspects("weft", planned),
      );
      settle(
        "After the second update",
        await step("candidate again: read, change, write", () =>
          stack("candidate", "weft", {}, (visit) => visit("visit", "after the second update")),
        ),
      );
    })(),
    removedFunction(exceptions),
    changedDownload(),
  ]);
  const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason as Error] : []));
  if (failed.length > 1) for (const error of failed.slice(1)) console.error(error.message);
  if (failed[0]) throw failed[0];
  return "The return works: every check passed.";
}

const DELIBERATE = (name: string) => `${INSIDE}/breaks/${name}.sql`;
function expectMessage(lines: string[], ...parts: string[]) {
  const said = lines.join("\n");
  if (!parts.every((part) => said.includes(part)))
    throw new Error(
      `A deliberate break was not named. Expected ${parts.join(" and ")} in:\n${said}`,
    );
  console.log(`          deliberate break found: ${lines[0]}`);
}

/** Found by comparing the catalogs. The previous program refuses it as well. */
async function removedFunction(exceptions: Exception[]) {
  const planned = await step("deliberate break 1: a function is gone", () =>
    plan("removed_function", DELIBERATE("removed_function")),
  );
  const { result, lines } = judge(planned.breaks, exceptions, planned.newer);
  if (result !== "blocked") throw new Error("A removed function did not block the return");
  expectMessage(lines, "_removed_function breaks", "weft.latest_ping()");
  await refused("plan_removed_function", approval(planned), /[Rr]eturn/);
}

/** Found only by the previous program at work. */
async function changedDownload() {
  await step("deliberate break 2: a function asks for more", async () => {
    const file = DELIBERATE("changed_download");
    const [planned] = await Promise.all([plan("changed_download", file), update("broken", file)]);
    if (planned.breaks.length) throw new Error("This break is meant to pass the catalogs");
    const results = await stack("previous", "broken", approval(planned), (visit) => visit("read"));
    try {
      settle("Deliberate break", results, await suspects("broken", planned));
    } catch (error) {
      if (!(error instanceof Blocked)) throw error;
      expectMessage(
        error.message.split("\n"),
        "_changed_download breaks",
        "weft.contact_file_download(",
        "attached file",
      );
      return;
    }
    throw new Error("A changed function did not block the return");
  });
}

async function clean() {
  if (containers.size) await docker("rm", "--force", "--volumes", ...containers);
  const volumes = ["files", "uploads", "work", "plugins", "sockets"].map(
    (name) => `${prefix}-${name}`,
  );
  await docker("volume", "rm", "--force", ...volumes);
  await docker("network", "rm", prefix);
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void clean().finally(() => process.exit(1)));

const began = performance.now();
let outcome = "";
try {
  const root = join(HERE, "../..");
  const { migrations } = JSON.parse(
    await ok(
      "run",
      "--rm",
      "--network",
      "none",
      ...label,
      image("candidate"),
      "node",
      "--input-type=module",
      "-e",
      'import { MIGRATIONS } from "/srv/weft/packages/core/src/manifest.ts"; console.log(JSON.stringify({ migrations: MIGRATIONS.map((m) => m.name) }))',
    ),
  ) as { migrations: string[] };
  outcome = await rehearse(
    readExceptions(readFileSync(join(root, "return-exceptions.json"), "utf8"), migrations),
  );
} catch (error) {
  process.exitCode = 1;
  outcome = error instanceof Error ? error.message : String(error);
  if (error instanceof Blocked) outcome = `THE RETURN IS BLOCKED\n${outcome}`;
} finally {
  await clean();
}
const total = (performance.now() - began) / 1000;
console.log(`${total.toFixed(1).padStart(6)} s  in all\n\n${outcome}`);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `### Return rehearsal`,
      "",
      `\`${release.previous.commit}\` → \`${release.candidate.commit}\``,
      "",
      "```",
      outcome,
      "```",
      "",
      "| Step | Seconds |",
      "| --- | ---: |",
      ...times.map(([name, seconds]) => `| ${name} | ${seconds.toFixed(1)} |`),
      `| in all | ${total.toFixed(1)} |`,
      "",
    ].join("\n"),
  );
