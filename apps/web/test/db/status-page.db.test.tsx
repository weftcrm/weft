// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import {
  createPool,
  enqueuePing,
  JOBS_ROLE,
  MIGRATIONS,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  recordInstallation,
  runOnce,
  withCompany,
} from "@weft/core";
import { loadShippedMigrations, migrate } from "@weft/core/admin";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import StatusPage from "../../app/stato/page";
import { closeRuntimePool } from "../../lib/database";
import { resetFakeRequest } from "../fake-request";

vi.mock("next/headers", () => import("../fake-request"));

async function render(): Promise<string> {
  return renderToStaticMarkup(await StatusPage());
}

/** The page as text, for the CI log of each PostgreSQL job. */
function asText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Points the app at `url`, with a fresh runtime pool. */
async function useDatabaseUrl(url: string): Promise<void> {
  await closeRuntimePool();
  process.env.WEFT_DATABASE_URL = url;
}

// The owner's demos of S01 and S03: the status page against a freshly installed
// database, through the runtime role the app uses in production.
describe("status page", () => {
  let database: TestDatabase;
  const saved = { url: process.env.WEFT_DATABASE_URL, company: process.env.WEFT_COMPANY_ID };

  beforeAll(async () => {
    database = await createTestDatabase();
  });

  beforeEach(() => {
    resetFakeRequest();
    delete process.env.WEFT_COMPANY_ID;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await closeRuntimePool();
    for (const [name, value] of [
      ["WEFT_DATABASE_URL", saved.url],
      ["WEFT_COMPANY_ID", saved.company],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await database?.drop();
  });

  it("shows the PostgreSQL major, every migration applied and row-level security on", async () => {
    await useDatabaseUrl(database.urlFor(RUNTIME_ROLE));
    const html = await render();

    const major = process.env.PG_MAJOR;
    expect(html).toMatch(major ? `<dd>PostgreSQL ${major}</dd>` : /<dd>PostgreSQL \d+<\/dd>/);
    expect(html).toContain(`<dd>${MIGRATIONS.length} of ${MIGRATIONS.length} applied</dd>`);
    expect(html).toContain("<dt>Row-level security</dt><dd>On</dd>");
    // Printed so the CI log of each PostgreSQL job shows what the page says.
    console.log(`status page: ${asText(html)}`);
  });

  it("shows the first line of the action log, Weft installed, in Italian and in English", async () => {
    await useDatabaseUrl(database.urlFor(RUNTIME_ROLE));
    // Fixture: the fictional company "Bottega Esempio", installed by the installer.
    const company = randomUUID();
    const setup = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      await withCompany(setup, company, (client) =>
        client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
          company,
        ]),
      );
      process.env.WEFT_COMPANY_ID = company;
      resetFakeRequest({ acceptLanguage: "it-IT,it;q=0.9,en;q=0.5" });
      expect(await render()).toContain(
        "<dt>Registro delle azioni</dt><dd>Ancora nessuna riga.</dd>",
      );
      expect(await render()).toContain("<dt>Ping</dt><dd>Ancora nessun ping.</dd>");

      // The synthetic system event: nothing happened but the installation itself.
      await recordInstallation(setup, company);
    } finally {
      await setup.end();
    }

    const italian = await render();
    expect(italian).toContain("<h1>Stato</h1>");
    expect(italian).toContain(
      `<dt>Aggiornamenti del database</dt><dd>${MIGRATIONS.length} su ${MIGRATIONS.length} applicati</dd>`,
    );
    expect(italian).toContain("<dt>Protezione delle righe</dt><dd>Attiva</dd>");
    const line =
      /<dt>Registro delle azioni<\/dt><dd>Weft installato · <time dateTime="([^"]+)">([^<]+)<\/time><\/dd>/.exec(
        italian,
      );
    expect(line).not.toBeNull();
    const at = new Date(line?.[1] ?? "");
    expect(Math.abs(Date.now() - at.getTime())).toBeLessThan(60_000);
    expect(line?.[2]).toMatch(/^\d{1,2} [a-z]+ \d{4}.* \d{2}:\d{2} UTC$/);
    // Printed so the CI log of each PostgreSQL job shows the owner's demo.
    console.log(`status page (it): ${asText(italian)}`);

    resetFakeRequest({ cookie: "en" });
    const english = await render();
    expect(english).toContain("<dt>Action log</dt><dd>Weft installed · <time");
    expect(english).toContain("<dt>Ping</dt><dd>No ping yet.</dd>");
    console.log(`status page (en): ${asText(english)}`);
  });

  it("shows a ping after a job that stopped is resumed once", async () => {
    await useDatabaseUrl(database.urlFor(RUNTIME_ROLE));
    resetFakeRequest({ cookie: "en" });
    const setup = createPool(database.urlFor(RUNTIME_ROLE));
    const jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
    const admin = new pg.Client({ connectionString: database.adminUrl });
    await admin.connect();
    try {
      // v1 holds one company. The install test may already have inserted it.
      const existing = await admin.query<{ id: string }>("select id from weft.companies");
      const company = existing.rows[0]?.id ?? randomUUID();
      if (existing.rows.length === 0) {
        await admin.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
          company,
        ]);
      }
      process.env.WEFT_COMPANY_ID = company;
      await enqueuePing(setup, company);
      const stopped = await runOnce(jobs, company, {
        leaseSeconds: 0,
        stopAfterClaim: true,
        backoff: "0 seconds",
      });
      expect(stopped.claimed).not.toBeNull();
      expect(stopped.finished).toBeNull();
      expect(await render()).toContain("<dt>Ping</dt><dd>No ping yet.</dd>");

      const resumed = await runOnce(jobs, company, { backoff: "0 seconds" });
      expect(resumed.finished).toBe(resumed.claimed);
      const html = await render();
      expect(html).toMatch(/<dt>Ping<\/dt><dd><time dateTime="[^"]+">/);

      const extra = await runOnce(jobs, company, { backoff: "0 seconds" });
      expect(extra.claimed).toBeNull();
      expect(await render()).toBe(html);
    } finally {
      await admin.end();
      await setup.end();
      await jobs.end();
    }
  });

  it("says no company is configured without WEFT_COMPANY_ID", async () => {
    await useDatabaseUrl(database.urlFor(RUNTIME_ROLE));
    for (const value of [undefined, "Bottega Esempio"]) {
      if (value === undefined) delete process.env.WEFT_COMPANY_ID;
      else process.env.WEFT_COMPANY_ID = value;
      const html = await render();
      expect(html).toContain("<dt>Row-level security</dt><dd>On</dd>");
      expect(html).toContain(
        "<dt>Action log</dt><dd>No company is configured (WEFT_COMPANY_ID).</dd>",
      );
      expect(html).toContain("<dt>Ping</dt><dd>No company is configured (WEFT_COMPANY_ID).</dd>");
    }
  });

  it("recovers by itself after the database comes back", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    await useDatabaseUrl(database.urlFor(RUNTIME_ROLE));
    // Connected to the server's own database: a session cannot close its own database.
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    const name = admin.escapeIdentifier(database.name);
    try {
      expect(await render()).toContain("<dt>Row-level security</dt><dd>On</dd>");

      // The database goes away: new connections are refused and the pooled ones die,
      // as in a server restart. The idle failure is logged, not thrown.
      await admin.query(`alter database ${name} allow_connections false`);
      await admin.query(
        `select pg_catalog.pg_terminate_backend(pid) from pg_catalog.pg_stat_activity
          where datname = $1 and usename = $2`,
        [database.name, RUNTIME_ROLE],
      );
      await vi.waitFor(() =>
        expect(logged.some((line) => line.includes("an idle database connection failed"))).toBe(
          true,
        ),
      );
      expect(await render()).toContain("The database cannot be reached.");

      // The database is back: the same pool serves the page again.
      await admin.query(`alter database ${name} allow_connections true`);
      expect(await render()).toContain("<dt>Row-level security</dt><dd>On</dd>");
    } finally {
      await admin.query(`alter database ${name} allow_connections true`);
      await admin.end();
    }
  });

  it("names the functions that an unfinished update or a lost grant takes away", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const old = await createTestDatabase({ migrate: false });
    const unfinished = "<dt>Migrations not finished: missing</dt><dd>function weft";
    try {
      const migrator = await old.connect(MIGRATOR_ROLE);
      const migrations = await loadShippedMigrations();
      await migrate(migrator, migrations.slice(0, 24));
      await closeRuntimePool();
      process.env.WEFT_DATABASE_URL = old.urlFor(RUNTIME_ROLE);
      resetFakeRequest({ cookie: "en" });
      const early = await render();
      expect(early, "0024").toContain(unfinished);
      expect(early).toContain("<dt>No grant yet: finish the migrations</dt><dd>weft_");
      expect(early).not.toContain("Grant missing");

      await migrate(migrator, migrations.slice(0, 129));
      const late = await render();
      expect(late, "0129").toContain(
        `<dd>129 of ${MIGRATIONS.length} applied (not up to date)</dd>`,
      );
      expect(late).toContain(`${unfinished}.catalog_line_kinds(`);
      expect(late).toContain("function weft.contact_handover_for(");
      // Ten names, then how many more.
      expect(late).toMatch(/function weft\.interactive_record_read\([^<]*\) \+28<\/dd>/);
      expect(late).not.toContain("Grant missing");
      resetFakeRequest({ cookie: "it" });
      expect(await render()).toContain("<dt>Aggiornamenti non finiti: mancano</dt>");

      await migrate(migrator, migrations);
      resetFakeRequest({ cookie: "en" });
      const ready = await render();
      expect(ready, "finished").toContain(
        `<dd>${MIGRATIONS.length} of ${MIGRATIONS.length} applied</dd>`,
      );
      expect(ready).not.toMatch(/Migrations not finished|Grant missing/);

      await migrator.query(
        "revoke execute on function weft.price_withdraw(uuid,uuid) from weft_business",
      );
      const revoked = await render();
      expect(revoked, "revoked").toContain(
        "<dt>Grant missing</dt><dd>weft_business function weft.price_withdraw(p_call uuid, p_price uuid)</dd>",
      );
      expect(revoked).not.toContain("Migrations not finished");
    } finally {
      await closeRuntimePool();
      await old.drop();
    }
  }, 30_000);

  it("refuses a connection whose role has more privileges than weft_runtime", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    // A superuser connection string, as a misconfigured install could set it.
    await useDatabaseUrl(database.adminUrl);

    const html = await render();

    expect(html).toContain(
      "The database connection was refused: it is not a plain weft_runtime connection.",
    );
    expect(html).not.toContain("Row-level security");
    expect(logged.join("\n")).toMatch(/the role is a superuser/);
  });
});
