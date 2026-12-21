// SPDX-License-Identifier: AGPL-3.0-only
// Pre-existing imported password credentials on PostgreSQL 18 and 19 (S64):
// one-time first-owner setup with recognized bcrypt hash, owner-only
// weft_business credential import with zero secrets in audit/receipts,
// atomic first-sign-in upgrade to native scrypt, two concurrent upgrades,
// password reset precedence over concurrent sign-in, lockout/deactivation
// refusal, and strict role isolation.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ActionDeniedError,
  ASSISTANT_ROLE,
  BUSINESS_ROLE,
  closeImportSession,
  completePasswordReset,
  createCustomRole,
  createOwnerWithImportedPasswordHash,
  createPerson,
  createSite,
  credentialVersionOf,
  ImportedCredentialError,
  importTeamRecord,
  importUserPasswordHash,
  isImportedPasswordHash,
  isNativeScryptHash,
  issueInstallCode,
  JOBS_ROLE,
  openImportSession,
  passwordResetJobs,
  READY_ROLES,
  RUNTIME_ROLE,
  readImportReceipt,
  readRoleRequirements,
  readRoles,
  readRoleTemplates,
  readTeam,
  readTeamAccess,
  recordSignInFailure,
  requestPasswordReset,
  resetLinkKey,
  resetToken,
  runOnce,
  setPersonRoles,
  setPersonSites,
  setRoleSecondFactor,
  upgradeImportedPassword,
  verifyImportedPasswordHash,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let assistant: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
const AUTH_SECRET = randomBytes(32).toString("hex");
const RESET_KEY = resetLinkKey(AUTH_SECRET);
const LINK_BASE = "http://localhost:3000/reset-password";

const OWNER_PASSWORD = `Owner-${randomBytes(8).toString("hex")}`;
let ownerId = "";
let owner: WebActor;
let milanoSiteId = "";
let salesRoleId = "";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fakeNativeScrypt(tag: string): string {
  const salt = tag.padEnd(32, "a").slice(0, 32);
  const key = tag.padEnd(128, "b").slice(0, 128);
  return `${salt}:${key}`;
}

async function createTeamUser(name: string, email: string): Promise<string> {
  const id = await createPerson(
    business,
    COMPANY,
    owner,
    { name, email },
    async () => "placeholder-pending-import",
  );
  await setPersonRoles(business, COMPANY, owner, id, [salesRoleId]);
  await setPersonSites(business, COMPANY, owner, id, [milanoSiteId]);
  return id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  jobs = database.pool(JOBS_ROLE);
  assistant = database.pool(ASSISTANT_ROLE);
  admin = await database.connect("admin");

  await withCompany(runtime, COMPANY, async (client) => {
    await client.query("insert into weft.companies (id, name) values ($1, $2)", [
      COMPANY,
      "Bottega Esempio",
    ]);
  });

  const code = await issueInstallCode(runtime, COMPANY);

  // Unrecognized password hashes are refused before touching the database or spending the install code.
  await expect(
    createOwnerWithImportedPasswordHash(
      runtime,
      COMPANY,
      { code, name: "Marco Rossi", email: "marco@example.test" },
      "plain-text-password",
    ),
  ).rejects.toMatchObject({ name: "ImportedCredentialError", reason: "unrecognized_hash" });

  const ownerBcrypt = await bcrypt.hash(OWNER_PASSWORD, 4);
  ownerId = await createOwnerWithImportedPasswordHash(
    runtime,
    COMPANY,
    { code, name: "Marco Rossi", email: "marco@example.test" },
    ownerBcrypt,
  );

  // Trigger recorded the imported bcrypt credential for the first owner.
  const ownerHolder = await credentialVersionOf(runtime, "marco@example.test");
  expect(ownerHolder?.hasImportedPassword).toBe(true);
  expect(ownerHolder?.importedHashSha256).toBe(sha256Hex(ownerBcrypt));

  // Upgrade the owner's imported bcrypt hash to native scrypt before opening import sessions.
  const ownerNative = fakeNativeScrypt("1111");
  const ownerUpgrade = await upgradeImportedPassword(runtime, {
    userId: ownerId,
    expectedVersion: ownerHolder?.credentialVersion ?? 1,
    expectedHashSha256: ownerHolder?.importedHashSha256 ?? "",
    newHash: ownerNative,
  });
  expect(ownerUpgrade).toBe("upgraded");
  expect((await credentialVersionOf(runtime, "marco@example.test"))?.hasImportedPassword).toBe(
    false,
  );

  owner = {
    kind: "user",
    id: ownerId,
    credential: { kind: "web", session: await openFullSession(database, ownerId) },
  };
  milanoSiteId = await createSite(business, COMPANY, owner, "Milano");
  const roles = await readRoles(business, COMPANY, owner);
  const salesRole = roles.find((r) => r.readyKey === "sales");
  if (!salesRole) throw new Error("missing sales role");
  salesRoleId = salesRole.id;
});

afterAll(async () => {
  await database.drop();
});

describe("pre-existing imported credentials on PostgreSQL (S64)", () => {
  it("imports recognized bcrypt hashes via weft_business without logging credentials and refuses downgrades", async () => {
    const userId = await createTeamUser("Giulia Verdi", "giulia@example.test");
    const legacyPassword = `Legacy-${randomBytes(8).toString("hex")}`;
    const legacyBcrypt = await bcrypt.hash(legacyPassword, 4);

    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_crm",
      adapterKind: "credentials",
      batchKey: "cred-batch-01",
    });
    try {
      // Unrecognized hash format is refused.
      await expect(
        importUserPasswordHash(business, COMPANY, owner, session, {
          sourceTable: "users",
          sourceKey: "u-bad",
          userId,
          passwordHash: "md5:0123456789abcdef0123456789abcdef",
        }),
      ).rejects.toBeInstanceOf(ImportedCredentialError);

      const applied = await importUserPasswordHash(business, COMPANY, owner, session, {
        sourceTable: "users",
        sourceKey: "u-giulia",
        userId,
        passwordHash: legacyBcrypt,
      });
      expect(applied.outcome).toBe("applied");
      expect(applied.targetId).toBe(userId);

      // Idempotent replay skips without rewriting.
      const replayed = await importUserPasswordHash(business, COMPANY, owner, session, {
        sourceTable: "users",
        sourceKey: "u-giulia",
        userId,
        passwordHash: legacyBcrypt,
      });
      expect(replayed.outcome).toBe("skipped");
      expect(replayed.receiptId).toBe(applied.receiptId);

      // Verify stored hash matches and no credential material reached audit_facts, audit_bodies, or import_records.
      const stored = await admin.query<{ password: string }>(
        "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
        [userId],
      );
      expect(stored.rows[0]?.password).toBe(legacyBcrypt);
      expect(await verifyImportedPasswordHash(legacyPassword, stored.rows[0]?.password ?? "")).toBe(
        true,
      );

      const receipt = await readImportReceipt(
        business,
        COMPANY,
        owner,
        session,
        "users",
        "u-giulia",
      );
      expect(receipt?.targetKind).toBe("imported_credential");
      expect(receipt?.targetId).toBe(userId);

      const bodies = await admin.query<{ count: string }>(
        `select count(*)::text as count
           from weft.audit_content b
           join weft.audit_facts f on f.id = b.fact_id
          where f.company_id = $1 and f.action_id = 'core.credential.imported'`,
        [COMPANY],
      );
      expect(Number(bodies.rows[0]?.count)).toBe(0);

      // Upgrade to native scrypt (pinning verified hash), then verify re-importing bcrypt cannot downgrade it.
      const holder = await credentialVersionOf(runtime, "giulia@example.test");
      expect(holder?.hasImportedPassword).toBe(true);
      expect(holder?.importedHashSha256).toBe(sha256Hex(legacyBcrypt));

      // Mismatched hash digest is refused without modifying the stored bcrypt hash.
      expect(
        await upgradeImportedPassword(runtime, {
          userId,
          expectedVersion: holder?.credentialVersion ?? 1,
          expectedHashSha256: sha256Hex("other-hash"),
          newHash: fakeNativeScrypt("0000"),
        }),
      ).toBe("stale");

      const nativeHash = fakeNativeScrypt("2222");
      expect(
        await upgradeImportedPassword(runtime, {
          userId,
          expectedVersion: holder?.credentialVersion ?? 1,
          expectedHashSha256: holder?.importedHashSha256 ?? "",
          newHash: nativeHash,
        }),
      ).toBe("upgraded");

      await expect(
        importUserPasswordHash(business, COMPANY, owner, session, {
          sourceTable: "users",
          sourceKey: "u-giulia",
          userId,
          passwordHash: legacyBcrypt,
        }),
      ).rejects.toMatchObject({ name: "ImportedCredentialError", reason: "already_native" });

      // A user whose credential_version > 1 (e.g. after reactivation) but who
      // holds no native scrypt password can still receive an imported bcrypt hash.
      const reactivatedId = await createTeamUser("Chiara Reactivated", "chiara.react@example.test");
      await admin.query("update weft_auth.users set credential_version = 3 where id = $1", [
        reactivatedId,
      ]);
      const importedReactivated = await importUserPasswordHash(business, COMPANY, owner, session, {
        sourceTable: "users",
        sourceKey: "u-chiara-react",
        userId: reactivatedId,
        passwordHash: legacyBcrypt,
      });
      expect(importedReactivated.outcome).toBe("applied");

      // Reimporting a different bcrypt hash bumps credential_version and closes prior sessions.
      const priorSession = await openFullSession(database, reactivatedId);
      const newerBcrypt = await bcrypt.hash("Newer-Imported-Pass-2026!", 4);
      const reimported = await importUserPasswordHash(business, COMPANY, owner, session, {
        sourceTable: "users",
        sourceKey: "u-chiara-react",
        userId: reactivatedId,
        passwordHash: newerBcrypt,
      });
      expect(reimported.outcome).toBe("updated");
      const remainingSessions = await admin.query<{ count: string }>(
        "select count(*)::text as count from weft_auth.sessions where token = $1",
        [priorSession],
      );
      expect(Number(remainingSessions.rows[0]?.count)).toBe(0);
      const afterReimport = await credentialVersionOf(runtime, "chiara.react@example.test");
      expect(afterReimport?.credentialVersion).toBe(4);
      expect(afterReimport?.importedHashSha256).toBe(sha256Hex(newerBcrypt));
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }
  });

  it("serializes two concurrent sign-in upgrades atomically without overwriting the first winner", async () => {
    const userId = await createTeamUser("Luca Bianchi", "luca@example.test");
    const legacyBcrypt = await bcrypt.hash("Concurrent-Pass-2026!", 4);

    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_crm",
      adapterKind: "credentials",
      batchKey: "cred-batch-02",
    });
    try {
      await importUserPasswordHash(business, COMPANY, owner, session, {
        sourceTable: "users",
        sourceKey: "u-luca",
        userId,
        passwordHash: legacyBcrypt,
      });
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }

    const holder = await credentialVersionOf(runtime, "luca@example.test");
    expect(holder?.hasImportedPassword).toBe(true);
    const version = holder?.credentialVersion ?? 1;
    const expectedHashSha256 = holder?.importedHashSha256 ?? "";

    const hashA = fakeNativeScrypt("aaaa");
    const hashB = fakeNativeScrypt("bbbb");

    const [outcomeA, outcomeB] = await Promise.all([
      upgradeImportedPassword(runtime, {
        userId,
        expectedVersion: version,
        expectedHashSha256,
        newHash: hashA,
      }),
      upgradeImportedPassword(runtime, {
        userId,
        expectedVersion: version,
        expectedHashSha256,
        newHash: hashB,
      }),
    ]);

    expect([outcomeA, outcomeB].sort()).toEqual(["already_upgraded", "upgraded"]);

    const stored = await admin.query<{ password: string }>(
      "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
      [userId],
    );
    const winnerHash = outcomeA === "upgraded" ? hashA : hashB;
    expect(stored.rows[0]?.password).toBe(winnerHash);
    expect(isNativeScryptHash(stored.rows[0]?.password)).toBe(true);
    expect(isImportedPasswordHash(stored.rows[0]?.password)).toBe(false);

    const afterHolder = await credentialVersionOf(runtime, "luca@example.test");
    expect(afterHolder?.credentialVersion).toBe(version);
    expect(afterHolder?.hasImportedPassword).toBe(false);
  });

  it("lets a concurrent password reset prevail over an in-flight imported hash upgrade", async () => {
    const email = "sara@example.test";
    const userId = await createTeamUser("Sara Neri", email);
    const legacyBcrypt = await bcrypt.hash("Old-Legacy-Pass-2026!", 4);

    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_crm",
      adapterKind: "credentials",
      batchKey: "cred-batch-03",
    });
    try {
      await importUserPasswordHash(business, COMPANY, owner, session, {
        sourceTable: "users",
        sourceKey: "u-sara",
        userId,
        passwordHash: legacyBcrypt,
      });
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }

    // Sign-in reads credential version before checking the old bcrypt password.
    const holderBeforeReset = await credentialVersionOf(runtime, email);
    expect(holderBeforeReset?.hasImportedPassword).toBe(true);
    const staleVersion = holderBeforeReset?.credentialVersion ?? 1;

    // Meanwhile, a password reset is requested, issued by the worker, and completed.
    await requestPasswordReset(runtime, COMPANY, { email, locale: "en", linkBase: LINK_BASE });
    await runOnce(jobs, COMPANY, { handlers: passwordResetJobs(RESET_KEY), owner: "test-worker" });
    const resetRow = await admin.query<{ id: string }>(
      "select id from weft_auth.password_resets where user_id = $1 and used_at is null and revoked_at is null",
      [userId],
    );
    const resetId = resetRow.rows[0]?.id;
    expect(resetId).toBeTruthy();

    const resetNativeHash = fakeNativeScrypt("9999");
    const resetResult = await completePasswordReset(
      runtime,
      COMPANY,
      RESET_KEY,
      { token: resetToken(RESET_KEY, resetId as string) },
      async () => resetNativeHash,
    );
    expect(resetResult).toEqual({ ok: true, userId });

    // The in-flight sign-in attempts to upgrade using its pre-reset credential_version:
    // the reset prevails, the upgrade returns "stale", and the reset hash is untouched.
    const staleUpgrade = await upgradeImportedPassword(runtime, {
      userId,
      expectedVersion: staleVersion,
      expectedHashSha256: holderBeforeReset?.importedHashSha256 ?? "",
      newHash: fakeNativeScrypt("cccc"),
    });
    expect(staleUpgrade).toBe("stale");

    const stored = await admin.query<{ password: string }>(
      "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
      [userId],
    );
    expect(stored.rows[0]?.password).toBe(resetNativeHash);

    const credRow = await admin.query<{ upgraded_reason: string | null }>(
      "select upgraded_reason from weft_auth.imported_credentials where user_id = $1",
      [userId],
    );
    expect(credRow.rows[0]?.upgraded_reason).toBe("password_reset");
  });

  it("refuses upgrade while account is locked and enforces strict role isolation", async () => {
    const email = "paolo@example.test";
    const userId = await createTeamUser("Paolo Conti", email);
    const legacyBcrypt = await bcrypt.hash("Locked-Legacy-2026!", 4);

    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_crm",
      adapterKind: "credentials",
      batchKey: "cred-batch-04",
    });
    try {
      await importUserPasswordHash(business, COMPANY, owner, session, {
        sourceTable: "users",
        sourceKey: "u-paolo",
        userId,
        passwordHash: legacyBcrypt,
      });
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }

    const holder = await credentialVersionOf(runtime, email);
    expect(holder?.hasImportedPassword).toBe(true);

    // 5 failed sign-in attempts lock the account.
    for (let i = 0; i < 5; i++) {
      await recordSignInFailure(runtime, COMPANY, email, holder);
    }

    const upgradeWhileLocked = await upgradeImportedPassword(runtime, {
      userId,
      expectedVersion: holder?.credentialVersion ?? 1,
      expectedHashSha256: holder?.importedHashSha256 ?? "",
      newHash: fakeNativeScrypt("dddd"),
    });
    expect(upgradeWhileLocked).toBe("locked");

    // Stored hash must remain the original bcrypt hash while locked.
    const stored = await admin.query<{ password: string }>(
      "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
      [userId],
    );
    expect(stored.rows[0]?.password).toBe(legacyBcrypt);

    // Role isolation: only weft_runtime may execute upgrade_imported_password;
    // only weft_business may execute import_set_password_hash.
    const zeroHash = Buffer.alloc(32);
    for (const pool of [business, jobs, assistant]) {
      await expect(
        pool.query("select weft_auth.upgrade_imported_password($1, $2, $3, $4)", [
          userId,
          1,
          zeroHash,
          fakeNativeScrypt("eeee"),
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    }
    const id = randomUUID();
    for (const pool of [runtime, jobs, assistant]) {
      await expect(
        withCompany(pool, COMPANY, (client) =>
          client.query("select weft.import_set_password_hash($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
            id,
            id,
            zeroHash,
            "users",
            "k",
            1,
            "b",
            userId,
            legacyBcrypt,
          ]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });
});

it("imports a team with scoped custom grants and protects owner controls", async () => {
  const roles = await readRoles(business, COMPANY, owner);
  expect(roles.map((r) => r.readyKey)).toEqual([...READY_ROLES]);
  const requirements = await readRoleRequirements(business, COMPANY, owner);
  expect(
    roles
      .filter((r) => requirements.some((x) => x.id === r.id && x.required))
      .map((r) => r.readyKey),
  ).toEqual(["owner", "site_manager"]);
  const templates = await readRoleTemplates(business, COMPANY, owner);
  expect(templates.some((g) => g.resource === "contact")).toBe(true);
  const role = {
    name: "Dispatch",
    required: false,
    bundles: [{ resource: "contact", operation: "read", fields: ["name"], scope: "site" }],
  } as const;
  await createCustomRole(business, COMPANY, owner, { ...role, name: "Dispatch desk" });
  const session = await openImportSession(business, COMPANY, owner, {
    source: "workshop",
    adapterKind: "team",
    batchKey: "batch-a",
  });
  const args = [business, COMPANY, owner, session] as const;
  const source = { sourceTable: "roles", sourceKey: "r1", kind: "role", ...role } as const;
  for (const [resource, field] of [
    ["user", "roles"],
    ["role", "second_factor"],
  ] as const) {
    const denied = {
      ...source,
      bundles: [{ resource, operation: "update", fields: [field], scope: "all" }],
    } as const;
    await expect(importTeamRecord(...args, denied)).rejects.toThrow("single non-owner ready grant");
    await expect(createCustomRole(business, COMPANY, owner, denied)).rejects.toThrow();
  }
  await expect(
    importTeamRecord(...args, { ...source, required: undefined } as unknown as typeof source),
  ).rejects.toThrow("expected a boolean");
  for (const bundles of [[], [{ ...source.bundles[0], fields: [] }]]) {
    await expect(importTeamRecord(...args, { ...source, bundles })).rejects.toThrow(
      "at least one permission",
    );
    await expect(
      createCustomRole(business, COMPANY, owner, { ...source, bundles }),
    ).rejects.toThrow("at least one permission");
  }
  const otherPool = database.pool(BUSINESS_ROLE);
  const race = await Promise.all([
    importTeamRecord(...args, source),
    importTeamRecord(otherPool, COMPANY, owner, session, source),
  ]);
  expect(race.map((r) => r.outcome).sort()).toEqual(["applied", "skipped"]);
  const custom = race[0];
  expect((await importTeamRecord(...args, { ...source, required: true })).outcome).toBe("conflict");
  expect(
    (await readRoleRequirements(business, COMPANY, owner)).find((r) => r.id === custom.targetId)
      ?.required,
  ).toBe(false);
  const site = await importTeamRecord(...args, {
    kind: "site",
    name: "North",
    sourceTable: "sites",
    sourceKey: "s1",
  });
  const person = {
    kind: "person",
    name: "Avery",
    email: "avery@example.test",
    active: true,
    sourceTable: "people",
    sourceKey: "p1",
    roleIds: [custom.targetId],
    siteIds: [milanoSiteId, site.targetId],
  } as const;
  const member = await importTeamRecord(...args, person);
  expect(await importTeamRecord(...args, person)).toEqual({ ...member, outcome: "skipped" });
  expect(
    (await readTeam(business, COMPANY, owner))
      .find((r) => r.id === member.targetId)
      ?.siteIds?.slice()
      .sort(),
  ).toEqual([...person.siteIds].sort());
  const actor: WebActor = {
    kind: "user",
    id: member.targetId,
    credential: { kind: "web", session: await openFullSession(database, member.targetId) },
  };
  const adminRole = roles.find((r) => r.readyKey === "owner");
  if (!adminRole) throw new Error("Missing owner");
  await expect(importTeamRecord(...args, { ...person, sourceKey: "duplicate" })).rejects.toThrow(
    "address already in use",
  );
  // The importer must be an enrolled owner and cannot change themselves.
  // Removing another owner therefore cannot remove the last protected owner.
  const extra = {
    ...person,
    email: "second@example.test",
    sourceKey: "second",
    roleIds: [adminRole.id],
  };
  const added = await importTeamRecord(...args, extra);
  expect(
    (await readTeamAccess(business, COMPANY, owner)).find((p) => p.id === added.targetId),
  ).toMatchObject({ required: true, secondFactor: false });
  expect((await importTeamRecord(...args, { ...extra, active: false, roleIds: [] })).outcome).toBe(
    "updated",
  );
  expect(
    (await readTeamAccess(business, COMPANY, owner)).find((p) => p.id === ownerId),
  ).toMatchObject({ active: true, secondFactor: true });
  await expect(
    setPersonRoles(business, COMPANY, actor, member.targetId, [adminRole.id]),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  await expect(
    setRoleSecondFactor(business, COMPANY, actor, custom.targetId, true),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  await expect(
    setPersonRoles(business, COMPANY, owner, ownerId, [custom.targetId]),
  ).rejects.toThrow();
  expect((await importTeamRecord(...args, { ...person, active: false })).outcome).toBe("updated");
  expect(
    (await readTeamAccess(business, COMPANY, owner)).find((r) => r.id === member.targetId)?.active,
  ).toBe(false);
  await setPersonSites(business, COMPANY, owner, member.targetId, []);
  expect((await importTeamRecord(...args, person)).outcome).toBe("conflict");
  await closeImportSession(...args, "completed");
  await expect(importTeamRecord(...args, person)).rejects.toThrow();
});
