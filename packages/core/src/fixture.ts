// SPDX-License-Identifier: AGPL-3.0-only
// The fixture of a test server (slice S13): the data an installed test server
// starts with, loaded by `node src/cli.ts load-fixture` and safe to load again.
// It is fictitious (the company Bottega Esempio) and holds no person: the first
// owner is created with an install code on the setup page.
import type pg from "pg";
import { readInstallation } from "./audit.ts";
import { withCompany } from "./context.ts";
import { recordInstallation } from "./core-actions.ts";

/** The name of the fictitious company of a test server's fixture. */
export const FIXTURE_COMPANY_NAME = "Bottega Esempio";

/**
 * Loads the fixture of a test server, idempotently: the company `companyId`
 * (created only when missing; the database admits one company only) and the
 * fact of the installation (recorded only when missing). Says what it did.
 */
export async function loadFixture(
  pool: pg.Pool,
  companyId: string,
  companyName = FIXTURE_COMPANY_NAME,
): Promise<{ company: "created" | "kept"; installation: "recorded" | "kept" }> {
  const found = await withCompany(pool, companyId, (client) =>
    client.query("select 1 from weft.companies where id = $1", [companyId]),
  );
  let company: "created" | "kept" = "kept";
  if (found.rowCount === 0) {
    await withCompany(pool, companyId, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, $2)", [
        companyId,
        companyName,
      ]),
    );
    company = "created";
  }
  let installation: "recorded" | "kept" = "kept";
  if ((await readInstallation(pool, companyId)) === undefined) {
    await recordInstallation(pool, companyId);
    installation = "recorded";
  }
  return { company, installation };
}
