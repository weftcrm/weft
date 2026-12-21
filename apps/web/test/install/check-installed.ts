// SPDX-License-Identifier: AGPL-3.0-only
// The check of an instance installed by deploy/test-server/install.sh (S13),
// run by CI on a Linux runner right after a fresh install, as root, from
// apps/web:
//
//   sudo NODE_EXTRA_CA_CERTS=<the edge's root certificate> node test/install/check-installed.ts
//
// It reads the settings of WEFT_HOME/weft.env (/opt/weft by default) and
// never prints a value of them. It reaches the database on the runner's
// loopback (deploy/test-server/compose.ci.yaml) and the app only through the
// edge, over HTTPS, as people do. It checks, in order:
//
// 0. the install made the disk budget managed and measured the disk first;
// 1. the fixture loads again without a second company or installation;
// 2. the S12 refusal on the installed topology: the app's port is not
//    published, a request that bypasses the edge gets 403 with no secret and
//    with a wrong one, while the edge answers, replacing a secret the client
//    sends, and sends plain HTTP to HTTPS;
// 3. the disk cap: the instance, filled to its 5 GB cap with a file in its
//    files volume, refuses new records and uploads with a clear message,
//    while reads and sign-in go on; filled beyond its reserved margin, it
//    refuses sign-in too and still reads; no measurement raises the cap; the
//    logs are bounded; with the space freed again, writes resume; once the
//    owner authorises a larger cap, growth and sign-in resume. Retention then
//    deletes a removed file that once had a link, and it runs without mail;
// 4. no container's log holds a value of weft.env's passwords and secrets,
//    and the edge logs its requests without their headers.
//
// It is not a test file of any class (scripts/test-classes.mjs): it needs the
// installed instance, which only the CI job "install" has.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import {
  ActionDeniedError,
  assertDiskAdmits,
  attachContactFile,
  authoriseDiskCap,
  BUSINESS_ROLE,
  createContact,
  createContactFileCapability,
  createOwner,
  createPool,
  createSite,
  DISK_DEFAULTS,
  DiskCapReachedError,
  fileObjectPath,
  issueInstallCode,
  type PersonActor,
  readDiskBudget,
  removeContactFile,
  setPersonSites,
} from "@weft/core";
import { openFullSession, type TestDatabase } from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import { serializeSignedCookie } from "better-call";
import pg from "pg";
import { checkMcp } from "./mcp.ts";

const HOME = process.env.WEFT_HOME ?? "/opt/weft";
const ENV_FILE = `${HOME}/weft.env`;
const DB_PORT = 55432;
const OWNER = { name: "Marco", email: "marco@bottega-esempio.example" };

function settings(): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values[line.slice(0, at)] = line.slice(at + 1);
  }
  return values;
}

const env = settings();
function need(key: string): string {
  const value = env[key];
  if (value === undefined || value === "") throw new Error(`${ENV_FILE} has no ${key}`);
  return value;
}

const SITE = need("WEFT_SITE_ADDRESS");
const BASE = `https://${SITE}`;
const COMPANY = need("WEFT_COMPANY_ID");
const url = (role: string, password: string) =>
  `postgres://${role}:${password}@127.0.0.1:${DB_PORT}/weft`;
const ADMIN_URL = url("postgres", need("POSTGRES_PASSWORD"));

let step = 0;
function ok(what: string): void {
  step += 1;
  console.log(`ok ${step}: ${what}`);
}

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`not ok: ${what}`);
}

function compose(...args: string[]): string {
  return execFileSync(
    "docker",
    [
      "compose",
      "--project-name",
      "weft",
      "--env-file",
      ENV_FILE,
      "-f",
      `${HOME}/compose.yaml`,
      "-f",
      `${HOME}/compose.override.yaml`,
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024 },
  );
}

/** The status of a request from inside the edge's container straight to the app. */
function direct(headers: string[] = []): string {
  try {
    compose(
      "exec",
      "-T",
      "edge",
      "wget",
      "-S",
      "-q",
      "-O",
      "/dev/null",
      ...headers.flatMap((header) => ["--header", header]),
      "http://app:3000/stato",
    );
    return "200";
  } catch (error) {
    const output = String((error as { stderr?: unknown }).stderr ?? "");
    return /HTTP\/1\.[01] (\d{3})/.exec(output)?.[1] ?? "no answer";
  }
}

/** Whether something listens on the runner's loopback at `port`. */
function listens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * A sign-in over HTTPS through the edge, as the browser sends it; its status.
 * Better Auth admits 3 sign-in calls per address within 10 seconds of each
 * other and answers 429 beyond that. The check signs in more often than that,
 * so it waits out a 429 and asks again: each status it returns is the answer
 * to the sign-in itself, never the rate limit's.
 */
async function signIn(password: string): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email: OWNER.email, password }),
    });
    await response.body?.cancel();
    if (response.status !== 429 || attempt === 3) return response.status;
    const seconds = Number(response.headers.get("x-retry-after") ?? "10");
    await new Promise((resolve) => setTimeout(resolve, (Math.max(seconds, 1) + 1) * 1000));
  }
}

async function status(path: string, init?: RequestInit): Promise<number> {
  const response = await fetch(`${BASE}${path}`, init);
  await response.body?.cancel();
  return response.status;
}

/** Runs the server's measurement; its exit status (0 ok, 10 alert, 11 full, 12 beyond). */
function measure(): number {
  const run = spawnSync(`${HOME}/weft-disk.sh`, ["measure"], { encoding: "utf8" });
  process.stdout.write(run.stdout);
  if (run.status === 1 || run.status === null) {
    throw new Error(`the measurement failed: ${run.stderr}`);
  }
  return run.status;
}

interface Budget {
  status: string;
  cap: number;
  used: number;
}

async function budget(admin: pg.Client): Promise<Budget> {
  const result = await admin.query<{ status: string; cap: string; used: string }>(
    `select weft.disk_status(b) as status, b.cap_bytes::text as cap, b.used_bytes::text as used
       from weft_meta.disk_budget b`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("no disk budget");
  return { status: row.status, cap: Number(row.cap), used: Number(row.used) };
}

const filesDir = execFileSync(
  "docker",
  ["volume", "inspect", "weft_file_objects", "--format", "{{.Mountpoint}}"],
  { encoding: "utf8" },
).trim();
const fills: string[] = [];

/** Adds `bytes` to the files volume, as uploads would. */
function fill(bytes: number): void {
  const file = `${filesDir}/check-fill-${fills.length}`;
  execFileSync("fallocate", ["-l", String(bytes), file]);
  fills.push(file);
}

async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function main(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  const runtime = createPool(url("weft_runtime", need("WEFT_RUNTIME_PASSWORD")));
  const business = createPool(url("weft_business", need("WEFT_BUSINESS_PASSWORD")), {
    role: BUSINESS_ROLE,
  });
  try {
    // 0. The install made the disk budget managed, and measured the disk
    // before the app and the edge started.
    const managed = await admin.query<{ managed: boolean; measured: boolean }>(
      "select managed, used_bytes is not null as measured from weft_meta.disk_budget",
    );
    check(managed.rows[0]?.managed === true, "the install made the disk budget managed");
    check(managed.rows[0]?.measured === true, "the install measured the disk");
    ok("the disk budget is managed and measured: without a recent measurement nothing grows");

    // 1. The fixture, loaded again.
    const again = compose(
      "run",
      "--rm",
      "--no-deps",
      "-T",
      "--workdir",
      "/srv/weft/packages/core",
      "app",
      "node",
      "src/cli.ts",
      "load-fixture",
    );
    check(again.includes("company kept, installation kept"), "the fixture keeps what it loaded");
    const counts = await admin.query<{ companies: number; installed: number }>(
      `select (select count(*)::int from weft.companies) as companies,
              (select count(*)::int from weft.audit_facts where action_id = 'core.system.installed') as installed`,
    );
    check(
      counts.rows[0]?.companies === 1 && counts.rows[0]?.installed === 1,
      "one company and one installation after two loads",
    );
    ok("the fixture loads again and keeps the one company and the one installation");

    // 2. The topology: only the edge answers (S12).
    check(!(await listens(3000)), "nothing listens on the app's port on the host");
    check(direct() === "403", "a request to the app without the edge's secret gets 403");
    check(
      direct(["x-weft-edge-secret: not-the-secret-of-this-instance-0000"]) === "403",
      "a request to the app with a wrong secret gets 403",
    );
    ok("the app refuses every request that bypasses the edge (403), and its port is closed");
    check((await status("/stato")) === 200, "the status page answers through the edge");
    check(
      (await status("/stato", {
        headers: { "x-weft-edge-secret": "sent-by-the-client", "x-weft-client-ip": "192.0.2.1" },
      })) === 200,
      "the edge replaces the secret a client sends",
    );
    const plain = await fetch(`http://${SITE}/stato`, { redirect: "manual" });
    await plain.body?.cancel();
    check(
      plain.status >= 300 &&
        plain.status < 400 &&
        plain.headers.get("location")?.startsWith(BASE) === true,
      "plain HTTP goes to HTTPS",
    );
    ok("the edge answers over HTTPS, sends HTTP there, and replaces the secret a client sends");

    // The owner, created with an install code as on the setup page.
    const password = `check-${randomUUID()}`;
    let answer = 0;
    const code = await issueInstallCode(runtime, COMPANY);
    const ownerId = await createOwner(runtime, COMPANY, { code, ...OWNER }, () =>
      hashPassword(password),
    );
    answer = await signIn(password);
    check(answer === 200, `the owner signs in through the edge (answer ${answer})`);
    const session = await openFullSession({ adminUrl: ADMIN_URL } as TestDatabase, ownerId);
    const owner: PersonActor = { kind: "user", id: ownerId, credential: { kind: "web", session } };
    await createSite(business, COMPANY, owner, "Milano");
    ok("the owner signs in over HTTPS and adds a site");

    // 3. The disk cap.
    check([0, 10].includes(measure()), "the fresh instance is below its cap");
    let now = await budget(admin);
    check(now.cap === DISK_DEFAULTS.capBytes, "the cap starts at 5 GB");
    check(now.used < now.cap, "the fresh instance uses less than its cap");
    ok(`the fresh instance uses ${now.used} bytes of its cap of ${now.cap}`);

    fill(now.cap - now.used + 20_000_000);
    check(measure() === 11, "the measurement says the cap is reached");
    now = await budget(admin);
    check(now.status === "full" && now.used >= now.cap, "the instance is at its 5 GB cap");
    const record = await refusal(() => createSite(business, COMPANY, owner, "Torino"));
    check(
      record instanceof ActionDeniedError && record.reason === "disk",
      "a new record is refused for the disk",
    );
    console.log(`   new record: ${(record as Error).message}`);
    const upload = await refusal(() => assertDiskAdmits(runtime, "upload"));
    check(
      upload instanceof DiskCapReachedError && /the disk cap is reached/.test(upload.message),
      "an upload is refused with a clear message",
    );
    console.log(`   upload: ${(upload as Error).message}`);
    check((await status("/stato")) === 200, "pages still read through the edge");
    check(
      (await readDiskBudget(business, COMPANY, owner)).status === "full",
      "the owner still reads",
    );
    answer = await signIn(password);
    check(answer === 200, `sign-in goes on at the cap (answer ${answer})`);
    ok("at 5 GB new records and uploads are refused with a clear message; reads and sign-in go on");

    fill(DISK_DEFAULTS.reserveBytes + 20_000_000);
    check(measure() === 12, "the measurement says the reserved margin is used up");
    now = await budget(admin);
    check(now.status === "beyond_reserve", "the instance is beyond its reserved margin");
    const growth = await refusal(() => assertDiskAdmits(runtime, "sign_in"));
    check(
      growth instanceof DiskCapReachedError && /reserved margin are used up/.test(growth.message),
      "growth of sign-in is refused with a clear message",
    );
    console.log(`   sign-in growth: ${(growth as Error).message}`);
    answer = await signIn(password);
    check(
      answer !== 200 && answer !== 429,
      `a sign-in that would add a session is refused (answer ${answer})`,
    );
    check((await status("/stato")) === 200, "pages still read beyond the margin");
    check(
      (await readDiskBudget(business, COMPANY, owner)).status === "beyond_reserve",
      "the owner still reads beyond the margin",
    );
    ok("beyond the reserved margin every growth is refused, sign-in included; reads go on");

    check((await budget(admin)).cap === DISK_DEFAULTS.capBytes, "no measurement raised the cap");
    ok("the cap is still 5 GB: no measurement raised it");

    for (const container of compose("ps", "--all", "--quiet").split("\n").filter(Boolean)) {
      const config = JSON.parse(
        execFileSync(
          "docker",
          ["inspect", "--format", "{{json .HostConfig.LogConfig}}", container],
          { encoding: "utf8" },
        ),
      ) as { Type: string; Config: Record<string, string> };
      check(
        config.Type === "json-file" &&
          config.Config["max-size"] === "10m" &&
          config.Config["max-file"] === "3",
        "every container keeps at most 3 log files of 10 MB",
      );
    }
    ok("the logs of every container are bounded to 3 files of 10 MB");

    // The timer clears a temporary overrun without owner intervention.
    for (const file of fills.splice(0)) rmSync(file, { force: true });
    check([0, 10].includes(measure()), "the next sample clears the block");
    now = await budget(admin);
    check(
      now.used < now.cap && now.cap === DISK_DEFAULTS.capBytes,
      "the original cap still applies",
    );
    await createSite(business, COMPANY, owner, "Roma");
    await assertDiskAdmits(runtime, "upload");

    const larger = 8_000_000_000;
    check(
      (await authoriseDiskCap(business, COMPANY, owner, larger)).ok,
      "the owner authorises a larger cap",
    );
    check((await budget(admin)).cap === larger, "the cap is the one the owner authorised");
    check([0, 10].includes(measure()), "the measurement admits growth again");
    await createSite(business, COMPANY, owner, "Torino");
    await assertDiskAdmits(runtime, "upload");
    answer = await signIn(password);
    check(answer === 200, `sign-in adds a session again (answer ${answer})`);
    ok("after the owner's authorisation of a larger cap, growth and sign-in resume");

    // Distinct Docker mounts force the real EXDEV path even when both
    // named volumes use the same underlying disk.
    const scratch = compose(
      "exec",
      "-T",
      "app",
      "node",
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createHash, randomUUID } from "node:crypto";
      import { link, readFile, unlink, utimes, writeFile } from "node:fs/promises";
      import { fileObjectPath, publishStoredFile } from "@weft/core";
      const root = process.env.WEFT_FILE_ROOT;
      const company = process.env.WEFT_COMPANY_ID;
      const bytes = Buffer.from("%PDF-1.4 ticker");
      const sha = createHash("sha256").update(bytes).digest();
      const temp = root + "/tmp/" + randomUUID();
      const dest = fileObjectPath(root, company, sha);
      const partial = dest + ".partial";
      await assert.rejects(writeFile(root + "/outside-company", bytes), { code: "EACCES" });
      await writeFile(temp, bytes);
      await assert.rejects(link(temp, dest), { code: "EXDEV" });
      assert.equal(await publishStoredFile(root, company, sha, temp), true);
      assert.deepEqual(await readFile(dest), bytes);
      await unlink(dest);
      await writeFile(partial, bytes);
      const old = new Date(Date.now() - 7_200_000);
      await utimes(temp, old, old);
      await utimes(partial, old, old);
      console.log(JSON.stringify([temp, partial]));
    `,
    ).trim();
    const [oldTemp, oldPartial] = JSON.parse(scratch) as [string, string];
    compose("run", "--rm", "--no-deps", "-T", "retain", "node", "src/cli.ts", "retain", "--once");
    compose(
      "exec",
      "-T",
      "app",
      "sh",
      "-ec",
      'test ! -e "$1" && test ! -e "$2"',
      "sh",
      oldTemp,
      oldPartial,
    );
    ok("cross-volume publish and periodic cleanup work with scoped app storage");

    const archive = await createSite(business, COMPANY, owner, "Archivio");
    await setPersonSites(business, COMPANY, owner, ownerId, [archive]);
    const contact = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Cliente",
      siteId: archive,
    });
    const bytes = Buffer.from("%PDF-1.4\n% weft install\n");
    const sha = createHash("sha256").update(bytes).digest();
    const tempPath = `${filesDir}/check-upload-${randomUUID()}`;
    writeFileSync(tempPath, bytes);
    const fileId = await attachContactFile(
      runtime,
      business,
      COMPANY,
      owner,
      contact,
      {
        tempPath,
        sha256: sha,
        byteSize: bytes.length,
        mediaType: "application/pdf",
        displayName: "scheda.pdf",
      },
      filesDir,
    );
    const link = await createContactFileCapability(business, COMPANY, owner, contact, fileId);
    await admin.query(
      `update weft.file_capabilities
          set expires_at = clock_timestamp() - interval '1 second'
        where company_id = $1 and id = $2`,
      [COMPANY, link.capabilityId],
    );
    await removeContactFile(business, COMPANY, owner, contact, fileId);
    await admin.query(
      `update weft.files
          set retain_until = removed_at + interval '1 microsecond'
        where company_id = $1 and id = $2`,
      [COMPANY, fileId],
    );
    const objectPath = fileObjectPath(filesDir, COMPANY, sha);
    check(existsSync(objectPath), "the stored bytes are on the files volume");
    // This process is root, so the planted object is root-owned. retain runs
    // as the image user and unlinks inside the delete transaction: a directory
    // it cannot write rolls that delete back and the row stays.
    const planted = objectPath.slice(0, objectPath.lastIndexOf("/"));
    const uid = compose("exec", "-T", "retain", "id", "-u").trim();
    const gid = compose("exec", "-T", "retain", "id", "-g").trim();
    check(/^\d+$/.test(uid) && /^\d+$/.test(gid), "the retain process has a numeric user");
    execFileSync("chown", ["-R", `${uid}:${gid}`, planted]);
    compose("run", "--rm", "--no-deps", "-T", "retain", "node", "src/cli.ts", "retain", "--once");
    const left = await admin.query("select id from weft.files where company_id = $1 and id = $2", [
      COMPANY,
      fileId,
    ]);
    check(left.rowCount === 0, "retention removed the file that had an expired link");
    const caps = await admin.query(
      "select id from weft.file_capabilities where company_id = $1 and id = $2",
      [COMPANY, link.capabilityId],
    );
    check(caps.rowCount === 0, "retention removed the expired link");
    check(!existsSync(objectPath), "retention deleted the stored bytes");
    check(
      compose("ps", "--status", "running", "--services").split("\n").includes("retain"),
      "file retention is running without mail",
    );
    ok("file retention deletes a removed file that had an expired link, without mail");

    check(
      compose("ps", "--status", "running", "--services").split("\n").includes("work"),
      "the push worker runs without SMTP",
    );
    check(
      need("WEFT_VAPID_PUBLIC_KEY").length === 87 && need("WEFT_VAPID_PRIVATE_KEY").length === 43,
      "the installer created both VAPID keys",
    );
    for (const asset of ["/manifest.webmanifest", "/push.js"]) {
      const response = await fetch(BASE + asset, { redirect: "manual" });
      check(response.status === 200, "the push assets load before sign-in");
    }
    ok("push assets and worker are available with mail off");

    const sessionCookie =
      (
        await serializeSignedCookie(
          "__Secure-weft.session_token",
          session,
          need("WEFT_AUTH_SECRET"),
        )
      ).split(";")[0] ?? "";
    const bearer = await checkMcp(admin, BASE, COMPANY, ownerId, sessionCookie, contact, {
      runtime,
      business,
      owner,
      filesDir,
      site: archive,
      sessionFor: (id) => openFullSession({ adminUrl: ADMIN_URL } as TestDatabase, id),
    });
    ok(
      "assistant discovery, stateless reads, writes, confirmations, consent scope and cancellation through the edge",
    );

    // 4. The logs. Requests the client leaves before the answer is complete
    // make the edge log a warning with the request it sent to the app, which
    // carries the edge's secret: the edge's log filter must drop it.
    for (let request = 0; request < 3; request += 1) {
      const response = await fetch(`${BASE}/stato`);
      await response.body?.cancel();
    }
    const secrets = Object.entries(env)
      .filter(([key]) => /_(PASSWORD|SECRET|PRIVATE_KEY)$/.test(key))
      .map(([, value]) => value);
    check(
      secrets.length >= 7 && secrets.every((value) => value.length >= 32),
      "weft.env holds the generated passwords and secrets",
    );
    const logs = compose("logs", "--no-color", "--no-log-prefix");
    check(
      !logs.includes(bearer) && !logs.includes(session),
      "no assistant or browser credential in logs",
    );
    check(logs.length > 0, "the containers have logs");
    check(
      secrets.every((value) => !logs.includes(value)),
      "no container's log holds a password or a secret of weft.env",
    );
    ok("no container's log holds a password or a secret of weft.env");
    // The edge's access log is on, and its filter drops every header.
    const access = compose("logs", "--no-color", "--no-log-prefix", "edge")
      .split("\n")
      .filter((line) => line.includes('"logger":"http.log.access'));
    check(access.length > 0, "the edge logs its requests");
    check(
      access.every((line) => !line.includes('"headers"')),
      "no access line of the edge holds request or response headers",
    );
    check(
      access.every((line) => !line.includes('"uri"')),
      "no access line of the edge holds a request URI",
    );
    ok("the edge logs its requests without their headers");
  } finally {
    for (const file of fills) rmSync(file, { force: true });
    await runtime.end();
    await business.end();
    await admin.end();
  }
  measure();
  console.log(`The installed instance passed ${step} checks.`);
}

await main();
