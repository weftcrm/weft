// SPDX-License-Identifier: AGPL-3.0-only
// The first owner against a real database (slice S06): the install code is kept
// only as a hash, works once, expires and is replaced by the next one; creating
// the owner goes through the action registry and leaves its fact; after that the
// company is set up and nothing more can be done with a code.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionFailedError,
  CompanySetUpError,
  createOwner,
  createPool,
  INSTALL_CODE_ISSUED_REF,
  InstallCodeRefusedError,
  isCompanySetUp,
  issueInstallCode,
  OWNER_CREATED_REF,
  RUNTIME_ROLE,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

// v1 holds one company per database and sets it up once, so every test gets a
// database of its own.
let database: TestDatabase;
let runtime: pg.Pool;
let admin: pg.Client;
let sequence = 0;

beforeEach(async () => {
  database = await createTestDatabase();
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  admin = await database.connect("admin");
});

afterEach(async () => {
  await runtime?.end();
  await database?.drop();
});

/** Fixture: the fictional company "Bottega Esempio", the one company of the database. */
async function newCompany(): Promise<string> {
  const id = randomUUID();
  await withCompany(runtime, id, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [id]),
  );
  return id;
}

/** Marco, the owner of the fixture, with an address of his own in each test. */
function marco(code: string) {
  sequence++;
  return {
    code,
    name: "Marco",
    email: `Marco.${sequence}@Bottega-Esempio.example`,
    passwordHash: `hash-of-a-password-${sequence}`,
  };
}

/** createOwner with the fixture's precomputed hash in place of the slow one. */
function own(
  company: string,
  owner: ReturnType<typeof marco>,
  hashPassword = async () => owner.passwordHash,
) {
  return createOwner(runtime, company, owner, hashPassword);
}

const sha256 = (code: string) =>
  createHash("sha256").update(code.replaceAll("-", ""), "utf8").digest();

interface Fact {
  outcome: string;
  actor_kind: string;
  actor_name: string;
  via: string;
  action: string;
  target_kind: string;
  target_id: string;
}

/** The facts of `company`, read by the admin, oldest first. */
async function facts(company: string): Promise<Fact[]> {
  const result = await admin.query<Fact>(
    `select outcome, actor_kind, actor_name, via, action_id || '@' || action_version as action,
            target_kind, target_id::text
       from weft.audit_facts where company_id = $1 order by occurred_at, id`,
    [company],
  );
  return result.rows;
}

async function codes(company: string) {
  const result = await admin.query<{
    code_hash: Buffer;
    used: boolean;
    revoked: boolean;
    owner_user_id: string | null;
    valid_hours: number;
  }>(
    `select code_hash, used_at is not null as used, revoked_at is not null as revoked,
            owner_user_id::text,
            round(extract(epoch from expires_at - created_at) / 3600)::int as valid_hours
       from weft.install_codes where company_id = $1 order by created_at, id`,
    [company],
  );
  return result.rows;
}

async function usersNamed(email: string): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::int as n from weft_auth.users where email = $1",
    [email.toLowerCase()],
  );
  return result.rows[0]?.n ?? 0;
}

describe("install code", () => {
  it("is shown once and kept only as its SHA-256, valid 24 hours, with a fact of the installer", async () => {
    const company = await newCompany();
    const code = await issueInstallCode(runtime, company);

    const rows = await codes(company);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.code_hash.equals(sha256(code))).toBe(true);
    expect(rows[0]).toMatchObject({ used: false, revoked: false, owner_user_id: null });
    expect(rows[0]?.valid_hours).toBe(24);
    // No column of any Weft table holds the code as text.
    const plain = code.replaceAll("-", "");
    const dump = await admin.query<{ found: boolean }>(
      `select exists (select from weft.install_codes c
                       where c::text ilike '%' || $1 || '%' or c::text ilike '%' || $2 || '%') as found`,
      [plain, code],
    );
    expect(dump.rows[0]?.found).toBe(false);

    expect(await facts(company)).toEqual([
      {
        outcome: "succeeded",
        actor_kind: "system",
        actor_name: "installer",
        via: "cli",
        action: INSTALL_CODE_ISSUED_REF,
        target_kind: "company",
        target_id: company,
      },
    ]);
    const bodies = await admin.query("select 1 from weft.audit_content where company_id = $1", [
      company,
    ]);
    expect(bodies.rowCount).toBe(0);
  });

  it("stops working when a new one is issued", async () => {
    const company = await newCompany();
    const first = await issueInstallCode(runtime, company);
    const second = await issueInstallCode(runtime, company);
    expect((await codes(company)).map((row) => row.revoked)).toEqual([true, false]);

    await expect(own(company, marco(first))).rejects.toBeInstanceOf(InstallCodeRefusedError);
    await own(company, marco(second));
    expect(await isCompanySetUp(runtime, company)).toBe(true);
  });

  it("stops working once it has expired", async () => {
    const company = await newCompany();
    const code = await issueInstallCode(runtime, company);
    await admin.query(
      `update weft.install_codes
          set created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'
        where company_id = $1`,
      [company],
    );
    const owner = marco(code);
    await expect(own(company, owner)).rejects.toBeInstanceOf(InstallCodeRefusedError);
    expect(await usersNamed(owner.email)).toBe(0);
    expect(await isCompanySetUp(runtime, company)).toBe(false);
  });

  it("belongs to its company: another company context cannot use it or see it", async () => {
    const company = await newCompany();
    const other = randomUUID();
    const code = await issueInstallCode(runtime, company);
    await expect(own(other, marco(code))).rejects.toBeInstanceOf(InstallCodeRefusedError);
    const seen = await withCompany(runtime, other, (client) =>
      client.query("select 1 from weft.install_codes"),
    );
    expect(seen.rowCount).toBe(0);
  });

  it("cannot be rewritten by the app: no update of the hash, the expiry or the company", async () => {
    const company = await newCompany();
    await issueInstallCode(runtime, company);
    for (const set of [
      "code_hash = '\\x00'::bytea",
      "expires_at = now() + interval '1 year'",
      "company_id = company_id",
    ]) {
      const error = await withCompany(runtime, company, (client) =>
        client.query(`update weft.install_codes set ${set}`),
      ).catch((caught: unknown) => caught);
      expect((error as { code?: string }).code, set).toBe("42501");
    }
    const deleted = await withCompany(runtime, company, (client) =>
      client.query("delete from weft.install_codes"),
    ).catch((caught: unknown) => caught);
    expect((deleted as { code?: string }).code).toBe("42501");
  });
});

describe("first owner", () => {
  it("is created with the code, through the action registry, and leaves the fact of the installer via the web", async () => {
    const company = await newCompany();
    const code = await issueInstallCode(runtime, company);
    const owner = marco(code);
    const userId = await own(company, owner);

    const user = await admin.query(
      "select id::text, name, email, two_factor_enabled from weft_auth.users where id = $1",
      [userId],
    );
    expect(user.rows).toEqual([
      { id: userId, name: "Marco", email: owner.email.toLowerCase(), two_factor_enabled: false },
    ]);
    const account = await admin.query(
      "select provider_id, account_id, password from weft_auth.accounts where user_id = $1",
      [userId],
    );
    expect(account.rows).toEqual([
      { provider_id: "credential", account_id: userId, password: owner.passwordHash },
    ]);
    expect(await codes(company)).toMatchObject([
      { used: true, revoked: false, owner_user_id: userId },
    ]);
    expect(await isCompanySetUp(runtime, company)).toBe(true);

    expect((await facts(company)).at(-1)).toEqual({
      outcome: "succeeded",
      actor_kind: "system",
      actor_name: "installer",
      via: "web",
      action: OWNER_CREATED_REF,
      target_kind: "user",
      target_id: userId,
    });
    // The password hash and the code hash never reach the action log.
    const bodies = await admin.query("select 1 from weft.audit_content where company_id = $1", [
      company,
    ]);
    expect(bodies.rowCount).toBe(0);
  });

  it("is created once: the code is spent, and no new code can be issued", async () => {
    const company = await newCompany();
    const code = await issueInstallCode(runtime, company);
    await own(company, marco(code));
    const before = await facts(company);

    const again = marco(code);
    await expect(own(company, again)).rejects.toBeInstanceOf(InstallCodeRefusedError);
    expect(await usersNamed(again.email)).toBe(0);
    await expect(issueInstallCode(runtime, company)).rejects.toBeInstanceOf(CompanySetUpError);
    // Refused before any action ran: no new fact.
    expect(await facts(company)).toEqual(before);
    expect(await codes(company)).toHaveLength(1);
  });

  it("refuses a malformed or unknown code before any action runs", async () => {
    const company = await newCompany();
    await issueInstallCode(runtime, company);
    const before = await facts(company);
    for (const code of ["", "not a code", "00000-00000-00000-00000-00000"]) {
      const owner = marco(code);
      await expect(own(company, owner), code).rejects.toBeInstanceOf(InstallCodeRefusedError);
      expect(await usersNamed(owner.email)).toBe(0);
    }
    expect(await facts(company)).toEqual(before);
    expect(await isCompanySetUp(runtime, company)).toBe(false);
  });

  it("never hashes the password for a fake, replaced or used code", async () => {
    const company = await newCompany();
    const replaced = await issueInstallCode(runtime, company);
    const code = await issueInstallCode(runtime, company);
    await own(company, marco(code));
    const hashPassword = vi.fn(async () => "never");
    for (const typed of ["not a code", "00000-00000-00000-00000-00000", replaced, code]) {
      await expect(own(company, marco(typed), hashPassword), typed).rejects.toBeInstanceOf(
        InstallCodeRefusedError,
      );
    }
    expect(hashPassword).not.toHaveBeenCalled();
  });

  it("is created by only one of two calls racing with the same code", async () => {
    const company = await newCompany();
    const code = await issueInstallCode(runtime, company);
    const owners = [marco(code), marco(code)];
    const results = await Promise.allSettled(owners.map((owner) => own(company, owner)));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const [refused] = results.filter((result) => result.status === "rejected");
    const reason = (refused as PromiseRejectedResult).reason;
    expect(
      reason instanceof ActionFailedError || reason instanceof InstallCodeRefusedError,
      String(reason),
    ).toBe(true);
    const created = await Promise.all(owners.map((owner) => usersNamed(owner.email)));
    expect(created.sort()).toEqual([0, 1]);
    const outcomes = (await facts(company))
      .filter((fact) => fact.action === OWNER_CREATED_REF)
      .map((fact) => fact.outcome);
    expect(outcomes.filter((outcome) => outcome === "succeeded")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome !== "failed" && outcome !== "succeeded")).toEqual(
      [],
    );
  });

  it("cannot take an address that is already used, and then keeps nothing", async () => {
    const company = await newCompany();
    const code = await issueInstallCode(runtime, company);
    const taken = marco(code);
    await admin.query("insert into weft_auth.users (name, email) values ('Giulia', $1)", [
      taken.email.toLowerCase(),
    ]);
    const error = await own(company, taken).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    expect((await facts(company)).at(-1)).toMatchObject({
      outcome: "failed",
      action: OWNER_CREATED_REF,
    });
    // The failed call kept nothing: the code still works.
    expect(await isCompanySetUp(runtime, company)).toBe(false);
    await own(company, marco(code));
    expect(await isCompanySetUp(runtime, company)).toBe(true);
  });
});
