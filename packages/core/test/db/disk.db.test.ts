// SPDX-License-Identifier: AGPL-3.0-only

// The disk budget against a real database (slice S13, migration 0014). The
// server's measurement is written as the server writes it, by the admin
// (weft.record_disk_measurement(), which none of the app's roles may call); the parts
// add up to the use the cap is compared with. The tests walk an instance from
// unmeasured to its alert, to its 5 GB cap, beyond its reserved margin, below
// the cap again with growth restored, and checks that Marco, the
// owner, authorises a larger cap; then to a stale measurement. Sessions are
// opened by the admin (openFullSession), as in the other database tests, and
// pass the same check in the database as a sign-in does. Only fictional people
// of "Bottega Esempio" appear.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  assertDiskAdmits,
  authoriseDiskCap,
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  createSite,
  DISK_CAP_AUTHORISED_REF,
  DISK_DEFAULTS,
  DiskCapReachedError,
  deactivatePerson,
  issueInstallCode,
  JOBS_ROLE,
  loadFixture,
  MIGRATOR_ROLE,
  managesDiskCap,
  RUNTIME_ROLE,
  readDiskBudget,
  readInstallation,
  readSites,
  SITE_CREATED_REF,
  withCompany,
} from "../../src/index.ts";
import { loadShippedMigrations } from "../../src/migration-files.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
let marco: WebActor;
let giulia: WebActor;
let luca: string;

const GB = 1_000_000_000;

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

/** Person `id` with a full session of their own. */
async function signedIn(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

/** Hashing is not under test: a fixed stand-in hash. */
const fixtureHash = async () => "hash-of-a-fixture-password";

/** The parts the server measures, in bytes. */
interface Parts {
  images: number;
  buildCache: number;
  database: number;
  files: number;
  logs: number;
  free: number;
  alert?: number;
}

/** A measurement of `used` bytes in all (the files make up the rest), as the server writes it. */
function partsOf(used: number, free = 20 * GB): Parts {
  const images = 900_000_000;
  const buildCache = 300_000_000;
  const db = 60_000_000;
  const logs = 5_000_000;
  return {
    images,
    buildCache,
    database: db,
    logs,
    files: used - db,
    free,
  };
}

/** Writes a measurement as the server's script does; returns where the instance stands. */
async function measure(parts: Parts): Promise<string> {
  const result = await admin.query<{ status: string }>(
    "select weft.record_disk_measurement($1, $2, $3, $4, $5, $6, $7) as status",
    [
      parts.images,
      parts.buildCache,
      parts.database,
      parts.files,
      parts.logs,
      parts.free,
      parts.alert ?? DISK_DEFAULTS.alertBytes,
    ],
  );
  return result.rows[0]?.status as string;
}

/** The cap in force, read by the admin. */
async function cap(): Promise<number> {
  const result = await admin.query<{ cap: string }>(
    "select cap_bytes as cap from weft_meta.disk_budget",
  );
  return Number(result.rows[0]?.cap);
}

/** How many facts and attempts name `action`, read by the admin. */
async function traces(action: string): Promise<{ facts: number; attempts: number }> {
  const [id, version] = action.split("@");
  const facts = await admin.query<{ n: number }>(
    "select count(*)::integer as n from weft.audit_facts where action_id = $1 and action_version = $2",
    [id, Number(version)],
  );
  const attempts = await admin.query<{ n: number }>(
    "select count(*)::integer as n from weft.action_attempts where action_id = $1 and action_version = $2",
    [id, Number(version)],
  );
  return { facts: facts.rows[0]?.n ?? -1, attempts: attempts.rows[0]?.n ?? -1 };
}

/** The error `work` throws, or undefined. */
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return undefined;
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE), max: 4 });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE), max: 4 });
  jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE), max: 1 });
  admin = await database.connect("admin");

  await loadFixture(runtime, COMPANY);
  const code = await issueInstallCode(runtime, COMPANY);
  marco = await signedIn(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Marco", email: "marco@bottega-esempio.example" },
      fixtureHash,
    ),
  );
  giulia = await signedIn(
    await createPerson(
      business,
      COMPANY,
      marco,
      { name: "Giulia", email: "giulia@bottega-esempio.example" },
      fixtureHash,
    ),
  );
  luca = await createPerson(
    business,
    COMPANY,
    marco,
    { name: "Luca", email: "luca@bottega-esempio.example" },
    fixtureHash,
  );
});

afterAll(async () => {
  await Promise.all([runtime?.end(), business?.end(), jobs?.end()]);
  await database?.drop();
});

describe("fixture of a test server", () => {
  it("loads idempotently: a second load keeps the one company and the one installation", async () => {
    expect(await loadFixture(runtime, COMPANY)).toEqual({ company: "kept", installation: "kept" });
    const companies = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.companies",
    );
    expect(companies.rows[0]?.n).toBe(1);
    const installed = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.audit_facts where action_id = 'core.system.installed' and outcome = 'succeeded'",
    );
    expect(installed.rows[0]?.n).toBe(1);
    expect(await readInstallation(runtime, COMPANY)).toBeInstanceOf(Date);
    // A database holds one company: the fixture of another one is refused.
    expect(await caught(() => loadFixture(runtime, randomUUID()))).toBeInstanceOf(Error);
  });
});

describe("disk budget", () => {
  it("starts unmeasured with a cap of 5 GB, an alert at 4 GB and a margin of 250 MB, and admits every kind of growth", async () => {
    const budget = await readDiskBudget(business, COMPANY, marco);
    expect(budget.status).toBe("unmeasured");
    expect(budget.capBytes).toBe(5 * GB);
    expect(budget.alertBytes).toBe(4 * GB);
    expect(budget.reserveBytes).toBe(250_000_000);
    expect(budget.measurement).toBeUndefined();
    expect(DISK_DEFAULTS).toEqual({
      capBytes: 5 * GB,
      reserveBytes: 250_000_000,
      alertBytes: 4 * GB,
    });
    for (const kind of ["record", "upload", "sign_in"] as const) {
      await withCompany(business, COMPANY, (client) => assertDiskAdmits(client, kind));
    }
  });

  it("counts only database and stored files even during a build and alerts at the threshold", async () => {
    expect(await measure({ ...partsOf(2 * GB), images: 6 * GB, buildCache: 9 * GB })).toBe("ok");
    const ok = await readDiskBudget(business, COMPANY, marco);
    expect(ok.status).toBe("ok");
    expect(ok.measurement?.usedBytes).toBe(2 * GB);
    const parts = ok.measurement;
    expect(parts?.imagesBytes).toBe(6 * GB);
    expect(parts?.buildCacheBytes).toBe(9 * GB);
    expect((parts?.databaseBytes ?? 0) + (parts?.filesBytes ?? 0)).toBe(2 * GB);
    expect(parts?.freeBytes).toBe(20 * GB);

    expect(await measure(partsOf(4 * GB - 1))).toBe("ok");
    expect(await measure(partsOf(4 * GB))).toBe("alert");
    // The alert warns; it refuses nothing.
    const site = await createSite(business, COMPANY, marco, "Milano");
    expect((await readSites(business, COMPANY, marco)).map((s) => s.id)).toContain(site);
  });

  it("takes the alert threshold from the server's setting, only below the cap", async () => {
    expect(await measure({ ...partsOf(3 * GB), alert: 3 * GB })).toBe("alert");
    const refused = await caught(() => measure({ ...partsOf(3 * GB), alert: 5 * GB }));
    expect(errorCode(refused)).toBe("22023");
    expect(String((refused as Error).message)).toContain("below the cap of 5.00 GB");
    expect(errorCode(await caught(() => measure({ ...partsOf(3 * GB), free: -1 })))).toBe("22023");
    expect(await measure(partsOf(3 * GB))).toBe("ok");
  });

  it("refuses new records and uploads with a clear message once the instance reaches its 5 GB cap, while reads and sign-in go on", async () => {
    expect(await measure(partsOf(5 * GB))).toBe("full");
    const before = await traces(SITE_CREATED_REF);

    // A new record: denied before an attempt opens, so it leaves nothing.
    const denied = await caught(() => createSite(business, COMPANY, marco, "Torino"));
    expect(denied).toBeInstanceOf(ActionDeniedError);
    expect((denied as ActionDeniedError).reason).toBe("disk");
    expect((denied as Error).message).toContain("disk cap");
    expect(await traces(SITE_CREATED_REF)).toEqual(before);

    // The database refuses it on any path: an attempt opened directly is refused too.
    const direct = await caught(() =>
      withCompany(business, COMPANY, async (client) => {
        await client.query("select weft.prove_session($1)", [marco.credential.session]);
        await client.query(
          "select weft.open_person_attempt($1, 'web', 'core.site.created', 1, 'site', $2, 'disk-test', 60)",
          [randomUUID(), randomUUID()],
        );
      }),
    );
    expect(errorCode(direct)).toBe("WFD01");

    // An upload, through the check a file store calls first.
    const upload = await caught(() =>
      withCompany(business, COMPANY, (client) => assertDiskAdmits(client, "upload")),
    );
    expect(upload).toBeInstanceOf(DiskCapReachedError);
    expect((upload as DiskCapReachedError).status).toBe("full");
    expect((upload as Error).message).toBe(
      "the disk cap is reached: Weft uses 5.00 GB of its cap of 5.00 GB",
    );

    // Reads go on.
    expect((await readSites(business, COMPANY, marco)).map((s) => s.name)).toEqual(["Milano"]);
    expect((await readDiskBudget(business, COMPANY, marco)).status).toBe("full");
    // Sign-in goes on: a new session, and the check sign-in passes.
    const again = await signedIn(marco.id);
    expect((await readSites(business, COMPANY, again)).length).toBe(1);
    await withCompany(runtime, COMPANY, (client) => assertDiskAdmits(client, "sign_in"));
    // The owner can still shut a person out: deactivation goes in within the margin.
    await deactivatePerson(business, COMPANY, marco, luca);
  });

  it("refuses sign-in and every other growth beyond the reserved margin, and still reads", async () => {
    expect(await measure(partsOf(5 * GB + 250_000_000 - 1))).toBe("full");
    expect(await measure(partsOf(5 * GB + 250_000_000))).toBe("beyond_reserve");

    const session = await caught(() => openFullSession(database, marco.id));
    expect(errorCode(session)).toBe("WFD02");
    expect((session as Error).message).toBe(
      "the disk cap and its reserved margin are used up: Weft uses 5.25 GB, its cap is 5.00 GB and the margin 0.25 GB",
    );
    const signIn = await caught(() =>
      withCompany(runtime, COMPANY, (client) => assertDiskAdmits(client, "sign_in")),
    );
    expect((signIn as DiskCapReachedError).status).toBe("beyond_reserve");
    const record = await caught(() => createSite(business, COMPANY, marco, "Torino"));
    expect((record as ActionDeniedError).reason).toBe("disk");

    // Reads, with a session opened before.
    expect((await readSites(business, COMPANY, marco)).length).toBe(1);
    expect((await readDiskBudget(business, COMPANY, marco)).status).toBe("beyond_reserve");
  });

  it("resumes records and uploads after a spike without raising the cap", async () => {
    expect(await measure(partsOf(5 * GB))).toBe("full");
    expect(await measure(partsOf(5 * GB - 1))).toBe("alert");
    const recovered = await readDiskBudget(business, COMPANY, marco);
    expect(recovered.capBytes).toBe(5 * GB);
    expect(recovered.capChangedAt).toBeUndefined();
    expect(
      (await admin.query("select cap_reached_at from weft_meta.disk_budget")).rows[0]
        .cap_reached_at,
    ).toBeNull();
    await createSite(business, COMPANY, marco, "Roma");
    await withCompany(business, COMPANY, (client) => assertDiskAdmits(client, "upload"));
  });

  it("never raises the cap by itself: no measurement, however much the disk holds, changes it", async () => {
    for (const free of [GB, 50 * GB, 500 * GB]) {
      await measure(partsOf(5 * GB + 250_000_000, free));
      expect(await cap()).toBe(5 * GB);
    }
    // No Weft role may write a measurement: that is the server's.
    for (const pool of [runtime, business, jobs]) {
      const refused = await caught(() =>
        pool.query("select weft.record_disk_measurement(0, 0, 0, 0, 0, 0, 1)"),
      );
      expect(errorCode(refused)).toBe("42501");
    }
    // Nor change the budget directly.
    for (const pool of [runtime, business, jobs]) {
      const refused = await caught(() =>
        pool.query("update weft_meta.disk_budget set cap_bytes = 9000000000"),
      );
      expect(errorCode(refused)).toBe("42501");
    }
    expect(await cap()).toBe(5 * GB);
  });

  it("lets only a person whose bundle updates disk_cap authorise a cap, only a larger one, and only what the disk holds", async () => {
    // Measured: 5.25 GB used, 3 GB free.
    await measure(partsOf(5 * GB + 250_000_000, 3 * GB));

    // Giulia's roles do not cover the budget: she neither reads it nor raises it.
    expect(errorCode(await caught(() => readDiskBudget(business, COMPANY, giulia)))).toBe("42501");
    expect(await managesDiskCap(business, COMPANY, giulia)).toBe(false);
    expect(await authoriseDiskCap(business, COMPANY, giulia, 8 * GB)).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(await managesDiskCap(business, COMPANY, marco)).toBe(true);
    expect(await authoriseDiskCap(business, COMPANY, marco, 5 * GB)).toEqual({
      ok: false,
      reason: "not_larger",
    });
    expect(await authoriseDiskCap(business, COMPANY, marco, 9 * GB)).toEqual({
      ok: false,
      reason: "no_room",
    });
    expect(await cap()).toBe(5 * GB);
    expect(await caught(() => authoriseDiskCap(business, COMPANY, marco, 1.5))).toBeInstanceOf(
      TypeError,
    );

    // The owner records the authorisation: it is admitted beyond the margin too.
    expect(await authoriseDiskCap(business, COMPANY, marco, 8 * GB)).toEqual({ ok: true });
    expect(await cap()).toBe(8 * GB);
    const facts = await admin.query<{ outcome: string; actor: string; body: unknown }>(
      `select f.outcome, f.actor_name as actor, c.body
         from weft.audit_facts f left join weft.audit_content c on c.fact_id = f.id
        where f.action_id || '@' || f.action_version = $1 and f.outcome = 'succeeded'`,
      [DISK_CAP_AUTHORISED_REF],
    );
    expect(facts.rows).toEqual([
      { outcome: "succeeded", actor: marco.id, body: { previous: ["5000000000"] } },
    ]);

    // Growth resumes at once, on the same measurement.
    const budget = await readDiskBudget(business, COMPANY, marco);
    expect(budget.status).toBe("alert");
    expect(budget.capChangedAt).toBeInstanceOf(Date);
    expect(await measure(partsOf(8 * GB))).toBe("full");
    expect(await measure(partsOf(3 * GB))).toBe("ok");
    const recovered = await readDiskBudget(business, COMPANY, marco);
    expect(recovered.capBytes).toBe(8 * GB);
    expect(recovered.capChangedAt).toEqual(budget.capChangedAt);
    const torino = await createSite(business, COMPANY, marco, "Torino");
    expect((await readSites(business, COMPANY, marco)).map((s) => s.id)).toContain(torino);
    await withCompany(business, COMPANY, (client) => assertDiskAdmits(client, "upload"));
    await signedIn(marco.id);
  });

  it("keeps room for the reserved margin on the disk: a cap takes at most the use and the free space less the margin", async () => {
    // Measured: 5.25 GB used, 3 GB free, cap 8 GB: the disk holds 8.25 GB.
    await measure(partsOf(5 * GB + 250_000_000, 3 * GB));
    expect(await authoriseDiskCap(business, COMPANY, marco, 8 * GB + 1)).toEqual({
      ok: false,
      reason: "no_room",
    });
    expect(await cap()).toBe(8 * GB);
  });

  it("admits no new record or upload on a stale measurement until the server measures again, while sign-in goes on", async () => {
    expect(await measure(partsOf(3 * GB))).toBe("ok");
    // The server stopped measuring: the latest measurement is 16 minutes old.
    await admin.query(
      "update weft_meta.disk_budget set measured_at = now() - interval '16 minutes'",
    );
    expect((await readDiskBudget(business, COMPANY, marco)).status).toBe("stale");
    const before = await traces(SITE_CREATED_REF);
    const denied = await caught(() => createSite(business, COMPANY, marco, "Bologna"));
    // Its own reason: the cap is not the cause.
    expect((denied as ActionDeniedError).reason).toBe("disk_stale");
    expect(await traces(SITE_CREATED_REF)).toEqual(before);
    const upload = await caught(() =>
      withCompany(business, COMPANY, (client) => assertDiskAdmits(client, "upload")),
    );
    expect(upload).toBeInstanceOf(DiskCapReachedError);
    expect((upload as DiskCapReachedError).status).toBe("stale");
    expect((upload as Error).message).toBe(
      "the disk needs a fresh measurement: the server has made none in the last 15 minutes",
    );
    await withCompany(runtime, COMPANY, (client) => assertDiskAdmits(client, "sign_in"));
    await signedIn(marco.id);

    // A new measurement admits growth again.
    expect(await measure(partsOf(3 * GB))).toBe("ok");
    const bologna = await createSite(business, COMPANY, marco, "Bologna");
    expect((await readSites(business, COMPANY, marco)).map((s) => s.id)).toContain(bologna);
  });
});

describe("disk budget of a managed server", () => {
  it("admits no new record or upload, and no authorisation, before the first measurement; sign-in goes on", async () => {
    const managed = await createTestDatabase();
    const pool = new pg.Pool({ connectionString: managed.urlFor(RUNTIME_ROLE), max: 2 });
    const owners = new pg.Pool({ connectionString: managed.urlFor(BUSINESS_ROLE), max: 2 });
    try {
      const observer = await managed.connect("admin");
      const company = randomUUID();
      await loadFixture(pool, company);
      // The install marks the budget managed before the app starts.
      await observer.query("select weft.manage_disk_budget()");
      for (const role of [pool, owners]) {
        expect(errorCode(await caught(() => role.query("select weft.manage_disk_budget()")))).toBe(
          "42501",
        );
      }

      const upload = await caught(() => assertDiskAdmits(pool, "upload"));
      expect((upload as DiskCapReachedError).status).toBe("stale");
      const record = await caught(() => assertDiskAdmits(pool, "record"));
      expect((record as DiskCapReachedError).status).toBe("stale");
      await assertDiskAdmits(pool, "sign_in");

      const code = await issueInstallCode(pool, company);
      const owner = await createOwner(
        pool,
        company,
        { code, name: "Marco", email: "marco@bottega-esempio.example" },
        fixtureHash,
      );
      const actor: WebActor = {
        kind: "user",
        id: owner,
        credential: { kind: "web" as const, session: await openFullSession(managed, owner) },
      };
      expect((await readDiskBudget(owners, company, actor)).status).toBe("stale");
      const site = await caught(() => createSite(owners, company, actor, "Milano"));
      expect((site as ActionDeniedError).reason).toBe("disk_stale");
      expect(await authoriseDiskCap(owners, company, actor, 8 * GB)).toEqual({
        ok: false,
        reason: "no_measurement",
      });

      // The first measurement opens growth.
      await observer.query("select weft.record_disk_measurement($1, $2, $3, $4, $5, $6, $7)", [
        GB,
        0,
        GB,
        0,
        0,
        20 * GB,
        DISK_DEFAULTS.alertBytes,
      ]);
      await createSite(owners, company, actor, "Milano");
      await assertDiskAdmits(pool, "upload");
    } finally {
      await Promise.all([pool.end(), owners.end()]);
      await managed.drop();
    }
  });
});

describe("disk budget on a database installed before it", () => {
  it("preserves an owner-raised cap and the block at that cap across migration 0051", async () => {
    const before = await createTestDatabase({ migrate: false });
    const pool = new pg.Pool({ connectionString: before.urlFor(RUNTIME_ROLE), max: 2 });
    const owners = new pg.Pool({ connectionString: before.urlFor(BUSINESS_ROLE), max: 2 });
    try {
      const shipped = await loadShippedMigrations();
      const migrator = await before.connect(MIGRATOR_ROLE);
      const upgrade = shipped.findIndex((migration) => migration.name === "0051_disk_data");
      expect(upgrade).toBeGreaterThan(0);
      await migrate(migrator, shipped.slice(0, upgrade));
      const observer = await before.connect("admin");
      const company = randomUUID();
      await loadFixture(pool, company);
      const code = await issueInstallCode(pool, company);
      const owner = await createOwner(
        pool,
        company,
        { code, name: "Owner", email: "owner@example.test" },
        fixtureHash,
      );
      const actor: WebActor = {
        kind: "user",
        id: owner,
        credential: { kind: "web" as const, session: await openFullSession(before, owner) },
      };
      await observer.query(
        "select weft.record_disk_measurement(0, 0, 100, 200, 0, 20000000000, 4000000000)",
      );
      expect(await authoriseDiskCap(owners, company, actor, 8 * GB)).toEqual({ ok: true });

      // Removing the image charge should restore sign-in but still block writes.
      await observer.query(
        "select weft.record_disk_measurement(1000000000, 0, 3000000000, 5000000000, 0, 20000000000, 4000000000)",
      );
      const snapshot =
        "select cap_bytes, cap_changed_at, cap_reached_at from weft_meta.disk_budget";
      const original = (await observer.query(snapshot)).rows[0];
      expect(original.cap_changed_at).toBeInstanceOf(Date);
      expect(original.cap_reached_at).toBeInstanceOf(Date);
      await migrate(migrator, shipped);
      expect((await observer.query(snapshot)).rows[0]).toEqual(original);
      expect(await readDiskBudget(owners, company, actor)).toMatchObject({
        capBytes: 8 * GB,
        status: "full",
        measurement: { usedBytes: 8 * GB },
      });
      await assertDiskAdmits(pool, "sign_in");
      for (const kind of ["record", "upload"] as const) {
        await expect(assertDiskAdmits(pool, kind)).rejects.toMatchObject({ status: "full" });
      }
    } finally {
      await Promise.all([pool.end(), owners.end()]);
      await before.drop();
    }
  });

  it("gives the owner of a company that existed before migration 0014 the field disk_cap", async () => {
    const before = await createTestDatabase({ migrate: false });
    try {
      const shipped = await loadShippedMigrations();
      const at = shipped.findIndex((migration) => migration.name === "0014_disk_budget");
      expect(at).toBeGreaterThan(0);
      const owner = await before.connect(MIGRATOR_ROLE);
      await migrate(owner, shipped.slice(0, at));
      const pool = new pg.Pool({ connectionString: before.urlFor(RUNTIME_ROLE), max: 2 });
      const company = randomUUID();
      try {
        await loadFixture(pool, company);
      } finally {
        await pool.end();
      }
      const upgrade = shipped.findIndex((migration) => migration.name === "0051_disk_data");
      await migrate(owner, shipped.slice(0, upgrade));
      const observer = await before.connect("admin");
      await observer.query(
        "select weft.record_disk_measurement(6000000000, 0, 100, 200, 0, 9000000000, 4000000000)",
      );
      await observer.query(
        "select weft.record_disk_measurement(0, 0, 100, 200, 0, 9000000000, 4000000000)",
      );
      const status = "select weft.disk_status(b) as status from weft_meta.disk_budget b";
      expect((await observer.query(status)).rows[0].status).toBe("full");
      await migrate(owner, shipped);
      expect((await observer.query(status)).rows[0].status).toBe("ok");
      const fields = await observer.query<{ operation: string; fields: string[] }>(
        `select g.operation, g.fields from weft.role_grants g join weft.roles r on r.id = g.role_id
          where r.company_id = $1 and r.ready_key = 'owner' and g.resource = 'company'
          order by g.operation`,
        [company],
      );
      expect(fields.rows.map((row) => [row.operation, [...row.fields].sort()])).toEqual([
        ["read", ["acceptance", "bank_accounts", "disk_cap", "import", "lockout"]],
        ["update", ["acceptance", "bank_accounts", "disk_cap", "import", "lockout"]],
      ]);
      const others = await observer.query<{ n: number }>(
        `select count(*)::integer as n from weft.role_grants g join weft.roles r on r.id = g.role_id
          where r.ready_key <> 'owner' and g.fields && array['disk_cap', 'acceptance', 'import', 'bank_accounts']`,
      );
      expect(others.rows[0]?.n).toBe(0);
    } finally {
      await before.drop();
    }
  });
});
