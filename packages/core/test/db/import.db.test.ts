// SPDX-License-Identifier: AGPL-3.0-only
// Controlled historical import against PostgreSQL 18 and 19 (slice S60):
// weft_business owner+2FA sessions, expiry auto-abort, tokenless owner revoke,
// cross-company denial, user_roles/user_sites checks for assignee and author,
// idempotent replay with zero audit facts, atomic rollback after a succeeded
// insert, channel replacement on update, distinct conflict audit action,
// original author and date in history, zero outgoing events/push/email/plugin
// dispatches, and full role denial for runtime/jobs/assistant.

import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ActionFailedError,
  ASSISTANT_ROLE,
  addContactNote,
  BUSINESS_ROLE,
  CONTACT_IMPORT_CONFLICT_REF,
  closeImportSession,
  createOwner,
  createPerson,
  createSite,
  hashImportToken,
  ImportInputError,
  ImportSessionError,
  ImportVersionError,
  importContact,
  importContactBatch,
  importStatusChange,
  issueInstallCode,
  JOBS_ROLE,
  listImportReceipts,
  openImportSession,
  performAction,
  RUNTIME_ROLE,
  readContact,
  readContactStatus,
  readContactStatuses,
  readImportReceipt,
  readImportResumePoint,
  readImportSession,
  readRecordHistory,
  readRoles,
  revokeImportSession,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  openPasswordSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { underErasureLock } from "./rights-lock.ts";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let assistant: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
let milanoSiteId = "";
let torinoSiteId = "";
let owner: WebActor;
let ownerNo2fa: WebActor;
let giulia: WebActor;
let orphanUserId = "";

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
  const ownerId = await createOwner(
    runtime,
    COMPANY,
    { code, name: "Marco Rossi", email: "marco@example.test" },
    async () => "scrypt:test-only-hash",
  );
  owner = {
    kind: "user",
    id: ownerId,
    credential: { kind: "web", session: await openFullSession(database, ownerId) },
  };
  ownerNo2fa = {
    kind: "user",
    id: ownerId,
    credential: { kind: "web", session: await openPasswordSession(database, ownerId) },
  };

  milanoSiteId = await createSite(business, COMPANY, owner, "Milano");
  torinoSiteId = await createSite(business, COMPANY, owner, "Torino");

  const roles = await readRoles(business, COMPANY, owner);
  const salesRole = roles.find((r) => r.readyKey === "sales");
  if (!salesRole) throw new Error("missing sales role");

  const giuliaId = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Giulia Verdi", email: "giulia@example.test" },
    async () => "scrypt:test-only-hash",
  );
  await setPersonRoles(business, COMPANY, owner, giuliaId, [salesRole.id]);
  await setPersonSites(business, COMPANY, owner, giuliaId, [milanoSiteId]);
  giulia = {
    kind: "user",
    id: giuliaId,
    credential: { kind: "web", session: await openFullSession(database, giuliaId) },
  };

  // A user in weft_auth.users with no role or site in COMPANY (simulates another tenant).
  orphanUserId = randomUUID();
  await admin.query(
    `insert into weft_auth.users (id, name, email, email_verified, created_at, updated_at)
     values ($1, 'Outside User', 'outside@example.test', false, now(), now())`,
    [orphanUserId],
  );
});

afterAll(async () => {
  await database.drop();
});

describe("controlled historical import on PostgreSQL (S60)", () => {
  it("enforces owner+2FA weft_business sessions, cross-company denial, expiry auto-abort, and tokenless owner revoke", async () => {
    // Password-only owner session (without 2FA) is refused.
    await expect(
      openImportSession(business, COMPANY, ownerNo2fa, {
        source: "legacy_demo",
        adapterKind: "contacts",
        batchKey: "batch-auth",
      }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "refused" });

    // Non-owner (sales) is refused.
    await expect(
      openImportSession(business, COMPANY, giulia, {
        source: "legacy_demo",
        adapterKind: "contacts",
        batchKey: "batch-auth",
      }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "refused" });

    // Cross-company attempt is refused.
    await expect(
      openImportSession(business, OTHER_COMPANY, owner, {
        source: "legacy_demo",
        adapterKind: "contacts",
        batchKey: "batch-other",
      }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "refused" });

    const first = await openImportSession(business, COMPANY, owner, {
      source: "legacy_demo",
      adapterKind: "contacts",
      batchKey: "batch-01",
      validMinutes: 30,
    });
    expect(first.source).toBe("legacy_demo");
    expect(first.adapterKind).toBe("contacts");
    expect(first.batchKey).toBe("batch-01");

    // Active open session blocks opening a second one.
    await expect(
      openImportSession(business, COMPANY, owner, {
        source: "legacy_demo",
        adapterKind: "contacts",
        batchKey: "batch-02",
      }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "already_open" });

    // Wrong token, wrong company, and non-owner reads are refused.
    await expect(
      readImportSession(business, COMPANY, owner, {
        sessionId: first.sessionId,
        token: "A".repeat(43),
      }),
    ).rejects.toBeInstanceOf(ImportSessionError);
    await expect(readImportSession(business, OTHER_COMPANY, owner, first)).rejects.toBeInstanceOf(
      ImportSessionError,
    );
    await expect(readImportSession(business, COMPANY, giulia, first)).rejects.toBeInstanceOf(
      ImportSessionError,
    );

    // Wrong batch key on write is refused.
    await expect(
      importContact(
        business,
        COMPANY,
        owner,
        { ...first, batchKey: "wrong-batch" },
        {
          sourceTable: "contacts",
          sourceKey: "wrong-batch-1",
          kind: "person",
          name: "Wrong Batch",
          siteId: milanoSiteId,
          assigneeId: owner.id,
          createdById: owner.id,
        },
      ),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "refused" });

    // Simulate expiry: writes are refused, and opening a new session auto-aborts the expired one.
    await admin.query(
      "update weft.import_sessions set expires_at = created_at + interval '1 millisecond' where id = $1",
      [first.sessionId],
    );
    await expect(
      importContact(business, COMPANY, owner, first, {
        sourceTable: "contacts",
        sourceKey: "expired-1",
        kind: "person",
        name: "Expired Session",
        siteId: milanoSiteId,
        assigneeId: owner.id,
        createdById: owner.id,
      }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "closed" });

    const second = await openImportSession(business, COMPANY, owner, {
      source: "legacy_demo",
      adapterKind: "contacts",
      batchKey: "batch-reopen",
    });
    const expiredSummary = await readImportSession(business, COMPANY, owner, first);
    expect(expiredSummary.state).toBe("aborted");
    expect(expiredSummary.closedAt).not.toBeNull();

    // Non-owner cannot revoke; owner can revoke without holding the session token.
    await expect(
      revokeImportSession(business, COMPANY, giulia, second.sessionId),
    ).rejects.toBeInstanceOf(ImportSessionError);
    await expect(
      revokeImportSession(business, OTHER_COMPANY, owner, second.sessionId),
    ).rejects.toBeInstanceOf(ImportSessionError);

    const revoked = await revokeImportSession(business, COMPANY, owner, second.sessionId);
    expect(revoked.revokedAt).toBeTruthy();

    const revokedSummary = await readImportSession(business, COMPANY, owner, second);
    expect(revokedSummary.state).toBe("revoked");

    await expect(
      importContact(business, COMPANY, owner, second, {
        sourceTable: "contacts",
        sourceKey: "after-revoke-1",
        kind: "person",
        name: "After Revoke",
        siteId: milanoSiteId,
        assigneeId: owner.id,
        createdById: owner.id,
      }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "closed" });
  });

  it("replays the same batch idempotently, verifies user_roles/user_sites, and rolls back atomically after a succeeded insert", async () => {
    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_crm",
      adapterKind: "contacts",
      batchKey: "batch-01",
    });
    try {
      // Assignee and historical author must belong to the same company (user_roles + user_sites).
      await expect(
        importContact(business, COMPANY, owner, session, {
          sourceTable: "contacts",
          sourceKey: "bad-assignee-outside",
          kind: "person",
          name: "Outside Assignee",
          siteId: milanoSiteId,
          assigneeId: orphanUserId,
          createdById: owner.id,
        }),
      ).rejects.toBeInstanceOf(ImportInputError);

      await expect(
        importContact(business, COMPANY, owner, session, {
          sourceTable: "contacts",
          sourceKey: "bad-author-outside",
          kind: "person",
          name: "Outside Author",
          siteId: milanoSiteId,
          assigneeId: owner.id,
          createdById: orphanUserId,
        }),
      ).rejects.toBeInstanceOf(ImportInputError);

      // Giulia is assigned to Milano only, so assigning her a Torino contact is refused.
      await expect(
        importContact(business, COMPANY, owner, session, {
          sourceTable: "contacts",
          sourceKey: "bad-assignee-site",
          kind: "person",
          name: "Wrong Site Assignee",
          siteId: torinoSiteId,
          assigneeId: giulia.id,
          createdById: giulia.id,
        }),
      ).rejects.toBeInstanceOf(ImportInputError);

      const batch = [
        {
          sourceTable: "contacts",
          sourceKey: "c-101",
          kind: "person" as const,
          name: "Elena Bianchi",
          source: "website" as const,
          address: "Via Roma 10, Milano",
          siteId: milanoSiteId,
          assigneeId: giulia.id,
          createdById: giulia.id,
          createdAt: "2024-03-15T10:30:00.000Z",
          email: "elena.bianchi@example.test",
          phone: "+39 02 11112222",
        },
        {
          sourceTable: "contacts",
          sourceKey: "c-102",
          kind: "company" as const,
          name: "Officina Esempio Srl",
          source: "referral" as const,
          siteId: milanoSiteId,
          assigneeId: owner.id,
          createdById: owner.id,
          email: "info@officina.example.test",
        },
      ];

      const run1 = await importContactBatch(business, COMPANY, owner, session, batch);
      expect(run1.counts).toEqual({ applied: 2, updated: 0, skipped: 0, conflict: 0 });

      const factCountAfterRun1 = await admin.query<{ count: string }>(
        "select count(*)::text as count from weft.audit_facts where company_id = $1 and action_id = 'core.contact.imported'",
        [COMPANY],
      );

      // Second identical run skips both rows with zero domain writes and zero new audit facts.
      const run2 = await importContactBatch(business, COMPANY, owner, session, batch);
      expect(run2.counts).toEqual({ applied: 0, updated: 0, skipped: 2, conflict: 0 });
      expect(run2.results[0]?.targetId).toBe(run1.results[0]?.targetId);
      expect(run2.results[1]?.targetId).toBe(run1.results[1]?.targetId);

      const contactsAfterRun2 = await admin.query<{ count: string }>(
        "select count(*)::text as count from weft.contacts where company_id = $1",
        [COMPANY],
      );
      expect(Number(contactsAfterRun2.rows[0]?.count)).toBe(2);

      const factCountAfterRun2 = await admin.query<{ count: string }>(
        "select count(*)::text as count from weft.audit_facts where company_id = $1 and action_id = 'core.contact.imported'",
        [COMPANY],
      );
      expect(factCountAfterRun2.rows[0]?.count).toBe(factCountAfterRun1.rows[0]?.count);

      // True mid-transaction rollback after a succeeded contact + channel insert:
      // c-103 commits; c-bad inserts into weft.contacts and weft.contact_channels,
      // then fails when writing weft.import_records; the whole record rolls back
      // cleanly leaving zero orphan contact, channel, or receipt.
      const existingC103Target = randomUUID();
      await admin.query(`
        create or replace function weft.test_fail_receipt_once() returns trigger
          language plpgsql as $$
          begin
            if new.source_key = 'c-bad' then
              raise exception 'simulated_receipt_failure' using errcode = 'P0001';
            end if;
            return new;
          end $$;
        create trigger test_fail_receipt_trigger
          before insert on weft.import_records
          for each row execute function weft.test_fail_receipt_once();
      `);
      try {
        await expect(
          importContactBatch(business, COMPANY, owner, session, [
            {
              sourceTable: "contacts",
              sourceKey: "c-103",
              targetId: existingC103Target,
              kind: "person",
              name: "Sara Monti",
              siteId: milanoSiteId,
              assigneeId: owner.id,
              createdById: giulia.id,
            },
            {
              sourceTable: "contacts",
              sourceKey: "c-bad",
              kind: "person",
              name: "Mid Tx Fail",
              siteId: milanoSiteId,
              assigneeId: owner.id,
              createdById: owner.id,
              email: "mid.tx.fail@example.test",
            },
          ]),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ActionFailedError &&
            (err.cause as { message?: string } | undefined)?.message ===
              "simulated_receipt_failure",
        );
      } finally {
        await admin.query(`
          drop trigger if exists test_fail_receipt_trigger on weft.import_records;
          drop function if exists weft.test_fail_receipt_once();
        `);
      }

      expect(
        await readImportReceipt(business, COMPANY, owner, session, "contacts", "c-103"),
      ).not.toBeNull();
      expect(
        await readImportReceipt(business, COMPANY, owner, session, "contacts", "c-bad"),
      ).toBeNull();
      const badContact = await admin.query<{ count: string }>(
        "select count(*)::text as count from weft.contacts where company_id = $1 and name = 'Mid Tx Fail'",
        [COMPANY],
      );
      expect(Number(badContact.rows[0]?.count)).toBe(0);
      const badChannel = await admin.query<{ count: string }>(
        "select count(*)::text as count from weft.contact_channels where company_id = $1 and value = 'mid.tx.fail@example.test'",
        [COMPANY],
      );
      expect(Number(badChannel.rows[0]?.count)).toBe(0);

      // Concurrent duplicate replay on c-103 leaves zero failed core.contact.imported facts.
      const failedBeforeRace = await admin.query<{ count: string }>(
        `select count(*)::text as count from weft.audit_facts
          where company_id = $1 and action_id = 'core.contact.imported' and outcome = 'failed'`,
        [COMPANY],
      );
      const raceResults = await Promise.all([
        importContact(business, COMPANY, owner, session, {
          sourceTable: "contacts",
          sourceKey: "c-103",
          targetId: existingC103Target,
          kind: "person",
          name: "Sara Monti",
          siteId: milanoSiteId,
          assigneeId: owner.id,
          createdById: giulia.id,
        }),
        importContact(business, COMPANY, owner, session, {
          sourceTable: "contacts",
          sourceKey: "c-103",
          targetId: existingC103Target,
          kind: "person",
          name: "Sara Monti",
          siteId: milanoSiteId,
          assigneeId: owner.id,
          createdById: giulia.id,
        }),
      ]);
      expect(raceResults.every((r) => r.outcome === "skipped")).toBe(true);
      const failedAfterRace = await admin.query<{ count: string }>(
        `select count(*)::text as count from weft.audit_facts
          where company_id = $1 and action_id = 'core.contact.imported' and outcome = 'failed'`,
        [COMPANY],
      );
      expect(failedAfterRace.rows[0]?.count).toBe(failedBeforeRace.rows[0]?.count);

      // Resume point reports the last committed receipt (c-103).
      const resume = await readImportResumePoint(business, COMPANY, owner, session, "contacts");
      expect(resume.lastReceipt?.sourceKey).toBe("c-103");
      expect(resume.counts.applied).toBe(3);

      // Resuming with fixed record completes cleanly.
      const resumed = await importContact(business, COMPANY, owner, session, {
        sourceTable: "contacts",
        sourceKey: "c-bad",
        kind: "person",
        name: "Fixed Site",
        siteId: milanoSiteId,
        assigneeId: owner.id,
        createdById: owner.id,
      });
      expect(resumed.outcome).toBe("applied");

      const listed = await listImportReceipts(business, COMPANY, owner, session, {
        sourceTable: "contacts",
        limit: 10,
      });
      expect(listed.rows.length).toBe(4);

      const other = database.pool(BUSINESS_ROLE);
      const shared = {
        sourceTable: "contacts",
        sourceKey: "parallel",
        kind: "person",
        name: "Dispatch",
        siteId: milanoSiteId,
        assigneeId: owner.id,
        createdById: giulia.id,
      } as const;
      const runBoth = (name: string = shared.name) =>
        Promise.all(
          [business, other].map((pool) =>
            importContact(pool, COMPANY, owner, session, { ...shared, name }),
          ),
        );
      const pair = await runBoth();
      expect(pair.map((r) => r.outcome).sort()).toEqual(["applied", "skipped"]);
      const target = pair[0]?.targetId;
      if (!target) throw new Error("Missing shared contact");
      await addContactNote(business, COMPANY, owner, target, "Review");
      expect((await runBoth("Changed")).map((r) => r.outcome)).toEqual(["conflict", "conflict"]);
      const facts = await admin.query(
        "select action_id,outcome from weft.audit_facts where target_id=$1 and action_id like 'core.contact.import%' order by action_id",
        [target],
      );
      expect(facts.rows).toEqual([
        { action_id: "core.contact.import_conflict", outcome: "succeeded" },
        { action_id: "core.contact.imported", outcome: "succeeded" },
      ]);
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }
  });

  it("replaces email/phone on update, records distinct conflict action after interactive edits, and rejects version downgrades", async () => {
    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_crm",
      adapterKind: "contacts",
      batchKey: "batch-02",
    });
    try {
      const initial = await importContact(business, COMPANY, owner, session, {
        sourceTable: "contacts",
        sourceKey: "c-201",
        transformVersion: 2,
        kind: "person",
        name: "Luca Neri",
        address: "Via Vecchia 1",
        siteId: milanoSiteId,
        assigneeId: owner.id,
        createdById: giulia.id,
        createdAt: "2023-11-05T09:15:00.000Z",
        email: "old.luca@example.test",
        phone: "+39 02 10000001",
      });
      expect(initial.outcome).toBe("applied");

      // Version downgrade is refused.
      await expect(
        importContact(business, COMPANY, owner, session, {
          sourceTable: "contacts",
          sourceKey: "c-201",
          transformVersion: 1,
          kind: "person",
          name: "Luca Neri",
          siteId: milanoSiteId,
          assigneeId: owner.id,
          createdById: giulia.id,
        }),
      ).rejects.toBeInstanceOf(ImportVersionError);

      // Variation while destination is untouched replaces email and phone (single-value policy).
      const updated = await importContact(business, COMPANY, owner, session, {
        sourceTable: "contacts",
        sourceKey: "c-201",
        transformVersion: 2,
        kind: "person",
        name: "Luca Neri Updated",
        address: "Via Nuova 2",
        siteId: milanoSiteId,
        assigneeId: owner.id,
        createdById: giulia.id,
        createdAt: "2023-11-05T09:15:00.000Z",
        email: "new.luca@example.test",
        phone: null,
      });
      expect(updated.outcome).toBe("updated");
      expect(updated.targetId).toBe(initial.targetId);

      const loaded = await readContact(business, COMPANY, owner, initial.targetId);
      expect(loaded?.name).toBe("Luca Neri Updated");
      expect(loaded?.address).toBe("Via Nuova 2");
      const channels = await admin.query<{ kind: string; value: string }>(
        `select kind, value from weft.contact_channels
          where company_id = $1 and contact_id = $2 order by kind, value`,
        [COMPANY, initial.targetId],
      );
      expect(channels.rows).toEqual([{ kind: "email", value: "new.luca@example.test" }]);

      const importedFactsBeforeConflict = await admin.query<{ count: string }>(
        `select count(*)::text as count from weft.audit_facts
          where company_id = $1 and target_id = $2 and action_id = 'core.contact.imported' and outcome = 'succeeded'`,
        [COMPANY, initial.targetId],
      );

      // Interactive edit prevents silent overwrite; conflict records core.contact.import_conflict,
      // NOT core.contact.imported as succeeded.
      await addContactNote(business, COMPANY, owner, initial.targetId, "Follow-up call completed");

      // Cross-process / two-pool race on the FIRST conflict (bypassing the
      // adapter lock): two separate business pools call
      // core.contact.import_conflict@1 concurrently. Database advisory lock +
      // P0006 ensure exactly ONE succeeded conflict fact is recorded.
      const secondPool = database.pool(BUSINESS_ROLE);
      const conflictInput = {
        sessionId: session.sessionId,
        tokenHash: hashImportToken(session.token),
        sourceTable: "contacts",
        sourceKey: "c-201",
        batchKey: session.batchKey,
      };
      const [firstRace, secondRace] = await Promise.allSettled([
        performAction(business, {
          companyId: COMPANY,
          actor: owner,
          via: "cli",
          action: CONTACT_IMPORT_CONFLICT_REF,
          target: { kind: "contact", id: initial.targetId },
          input: conflictInput,
        }),
        performAction(secondPool, {
          companyId: COMPANY,
          actor: owner,
          via: "cli",
          action: CONTACT_IMPORT_CONFLICT_REF,
          target: { kind: "contact", id: initial.targetId },
          input: conflictInput,
        }),
      ]);
      const fulfilled = [firstRace, secondRace].filter((r) => r.status === "fulfilled");
      const rejected = [firstRace, secondRace].filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      const rejectedReason = (rejected[0] as PromiseRejectedResult).reason;
      expect(rejectedReason).toBeInstanceOf(ActionFailedError);
      expect(
        ((rejectedReason as ActionFailedError).cause as { code?: string } | undefined)?.code,
      ).toBe("P0006");

      const succeededConflicts = await admin.query<{ count: string }>(
        `select count(*)::text as count from weft.audit_facts
          where company_id = $1 and target_id = $2
            and action_id = 'core.contact.import_conflict'
            and outcome = 'succeeded'`,
        [COMPANY, initial.targetId],
      );
      expect(Number(succeededConflicts.rows[0]?.count)).toBe(1);

      // Subsequent importContact calls also return "conflict" without adding facts.
      const repeated = await importContact(business, COMPANY, owner, session, {
        sourceTable: "contacts",
        sourceKey: "c-201",
        transformVersion: 2,
        kind: "person",
        name: "Should Not Overwrite",
        siteId: milanoSiteId,
        assigneeId: owner.id,
        createdById: giulia.id,
      });
      expect(repeated.outcome).toBe("conflict");
      const afterRepeated = await admin.query<{ count: string }>(
        `select count(*)::text as count from weft.audit_facts
          where company_id = $1 and target_id = $2
            and action_id = 'core.contact.import_conflict'
            and outcome = 'succeeded'`,
        [COMPANY, initial.targetId],
      );
      expect(Number(afterRepeated.rows[0]?.count)).toBe(1);

      const afterConflict = await readContact(business, COMPANY, owner, initial.targetId);
      expect(afterConflict?.name).toBe("Luca Neri Updated");

      const importedFactsAfterConflict = await admin.query<{ count: string }>(
        `select count(*)::text as count from weft.audit_facts
          where company_id = $1 and target_id = $2 and action_id = 'core.contact.imported' and outcome = 'succeeded'`,
        [COMPANY, initial.targetId],
      );
      expect(importedFactsAfterConflict.rows[0]?.count).toBe(
        importedFactsBeforeConflict.rows[0]?.count,
      );

      const history = await readRecordHistory(
        business,
        COMPANY,
        owner,
        "contact",
        initial.targetId,
      );
      expect(history?.rows[0]).toMatchObject({
        action: "core.contact.import_conflict",
        imported: true,
        importConflict: true,
        importSource: "legacy_crm",
        originalAuthorName: "Giulia Verdi",
        canUndo: false,
      });
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }
  });

  it("measures every table when a session closes, so that no page is read without statistics", async () => {
    // Empty tables too, which autovacuum never visits. A table that autovacuum holds at the
    // moment of the closing is measured by autovacuum, so that also counts.
    const unmeasured = async (since: string) =>
      (
        await admin.query<{ name: string }>(
          `select schemaname || '.' || relname as name from pg_stat_all_tables
            where schemaname in ('weft', 'weft_auth')
              and coalesce(greatest(last_analyze, last_autoanalyze, last_autovacuum) < $1, true)`,
          [since],
        )
      ).rows.map(({ name }) => name);
    for (const state of ["completed", "aborted"] as const) {
      const session = await openImportSession(business, COMPANY, owner, {
        source: "legacy_crm",
        adapterKind: "contacts",
        batchKey: `statistics-${state}`,
      });
      const { rows } = await admin.query<{ now: string }>("select clock_timestamp()::text as now");
      const since = rows[0]?.now ?? "";
      expect(await unmeasured(since)).toContain("weft.contacts");
      await closeImportSession(business, COMPANY, owner, session, state);
      await expect.poll(() => unmeasured(since), { timeout: 4_000 }).toEqual([]);
    }
  });

  it("emits zero outgoing events/push/emails, exposes original author and date in history, and denies runtime/jobs/assistant on all import functions", async () => {
    const countTable = async (table: string) => {
      const res = await admin.query<{ count: string }>(
        `select count(*)::text as count from ${table} where company_id = $1`,
        [COMPANY],
      );
      return Number(res.rows[0]?.count ?? 0);
    };

    const before = {
      outbox: await countTable("weft.outbox"),
      jobs: await countTable("weft.jobs"),
      effects: await countTable("weft.external_effects"),
      notifications: await countTable("weft.notifications"),
      notificationEmails: await countTable("weft.notification_emails"),
      pushQueue: await countTable("weft.push_queue"),
    };

    const historicalDate = "2022-07-14T14:20:00.000Z";
    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_silent",
      adapterKind: "contacts",
      batchKey: "batch-silent",
    });
    let importedContactId = "";
    try {
      // Importer is Marco (owner), original historical author is Giulia (different person).
      const statuses = await readContactStatuses(business, COMPANY, owner);
      const customer = statuses.find((s) => s.type === "customer");
      const lost = statuses.find((s) => s.type === "lost");
      if (!customer || !lost) throw new Error("Missing statuses");
      const row = {
        statusId: customer.id,
        sourceTable: "contacts",
        sourceKey: "silent-1",
        kind: "person",
        name: "Sara Conti",
        siteId: milanoSiteId,
        assigneeId: giulia.id,
        createdById: giulia.id,
        createdAt: historicalDate,
        email: "sara.conti@example.test",
      } as const;
      // Allow a second team only in this disposable database.
      await admin.query("drop index weft.companies_one_company");
      await admin.query("insert into weft.companies(id,name) values ($1,'Other')", [OTHER_COMPANY]);
      const other = await admin.query(
        "select id from weft.contact_statuses where company_id=$1 limit 1",
        [OTHER_COMPANY],
      );
      for (const statusId of [other.rows[0].id, randomUUID()]) {
        await expect(
          importContact(business, COMPANY, owner, session, { ...row, statusId }),
        ).rejects.toThrow("unknown contact status");
      }
      const applied = await importContact(business, COMPANY, owner, session, row);
      expect(applied.outcome).toBe("applied");
      importedContactId = applied.targetId;
      const readStatus = () => readContactStatus(business, COMPANY, owner, importedContactId);
      expect(await readStatus()).toMatchObject({ statusId: customer.id, history: [] });
      const changed = { ...row, statusId: lost.id };
      const updated = await importContact(business, COMPANY, owner, session, changed);
      expect(updated.outcome).toBe("updated");
      const facts = await countTable("weft.audit_facts");
      expect(await importContact(business, COMPANY, owner, session, changed)).toEqual({
        ...updated,
        outcome: "skipped",
      });
      expect(await countTable("weft.audit_facts")).toBe(facts);
      expect(await readStatus()).toMatchObject({ statusId: lost.id, history: [] });

      const receipt = await readImportReceipt(
        business,
        COMPANY,
        owner,
        session,
        "contacts",
        "silent-1",
      );
      expect(receipt?.lastFactId).not.toBeNull();
      expect(receipt?.originalAuthor).toBe(giulia.id);
      expect(new Date(receipt?.originalCreatedAt ?? "").toISOString()).toBe(historicalDate);

      // Plugin event projection returns 0 rows for an imported contact fact.
      const projected = await withCompany(jobs, COMPANY, async (client) => {
        const res = await client.query("select * from weft.plugin_event_for($1)", [
          receipt?.lastFactId,
        ]);
        return res.rows;
      });
      expect(projected).toEqual([]);
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }

    const timeline = await openImportSession(business, COMPANY, owner, {
      source: "legacy_silent",
      adapterKind: "timeline",
      batchKey: "history",
    });
    const current = await readContactStatus(business, COMPANY, owner, importedContactId);
    const previous = (await readContactStatuses(business, COMPANY, owner)).find(
      (s) => s.type === "open",
    );
    if (!current || !previous) throw new Error("Missing status");
    await importStatusChange(business, COMPANY, owner, timeline, {
      kind: "status_change",
      sourceTable: "changes",
      sourceKey: "previous",
      contactId: importedContactId,
      authorId: giulia.id,
      createdAt: historicalDate,
      fromStatus: current.statusId,
      toStatus: previous.id,
    });
    await closeImportSession(business, COMPANY, owner, timeline, "completed");
    expect(await readContactStatus(business, COMPANY, owner, importedContactId)).toMatchObject({
      statusId: current.statusId,
      history: [{ imported: true, toStatusId: previous.id }],
    });

    const after = {
      outbox: await countTable("weft.outbox"),
      jobs: await countTable("weft.jobs"),
      effects: await countTable("weft.external_effects"),
      notifications: await countTable("weft.notifications"),
      notificationEmails: await countTable("weft.notification_emails"),
      pushQueue: await countTable("weft.push_queue"),
    };
    expect(after).toEqual(before);

    // Record history exposes original historical author (Giulia) and date.
    const history = await readRecordHistory(business, COMPANY, owner, "contact", importedContactId);
    expect(history).not.toBeNull();
    expect(history?.rows[0]).toMatchObject({
      action: "core.contact.imported",
      imported: true,
      importConflict: false,
      importSource: "legacy_silent",
      originalAuthorName: "Giulia Verdi",
      canUndo: false,
    });
    expect(new Date(history?.rows[0]?.originalOccurredAt ?? "").toISOString()).toBe(historicalDate);

    // weft_runtime, weft_jobs, and weft_assistant hold zero privileges on ALL import functions.
    const zeroHash = Buffer.alloc(32);
    const id = randomUUID();
    const deniedCalls: readonly [string, readonly unknown[]][] = [
      [
        "select weft.import_session_open($1, $2, $3, $4, $5, $6, $7)",
        [id, "s", "contacts", 1, "b", zeroHash, 10],
      ],
      ["select weft.import_session_close($1, $2, $3)", [id, zeroHash, "completed"]],
      ["select weft.import_session_revoke($1)", [id]],
      ["select weft.import_session_read($1, $2)", [id, zeroHash]],
      ["select weft.import_receipt_lookup($1, $2, $3, $4)", [id, zeroHash, "contacts", "k"]],
      ["select weft.import_resume_point($1, $2, $3)", [id, zeroHash, "contacts"]],
      [
        "select weft.import_receipts_list($1, $2, $3, $4, $5)",
        [id, zeroHash, "contacts", null, 10],
      ],
      [
        "select weft.import_apply_contact($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)",
        [
          id,
          id,
          zeroHash,
          "contacts",
          "k",
          1,
          zeroHash,
          "b",
          id,
          "person",
          "Denied",
          null,
          null,
          milanoSiteId,
          owner.id,
          owner.id,
          null,
          null,
          null,
        ],
      ],
      [
        "select weft.import_record_contact_conflict($1,$2,$3,$4,$5,$6)",
        [id, id, zeroHash, "contacts", "k", "b"],
      ],
    ];

    for (const pool of [runtime, jobs, assistant]) {
      for (const [sql, params] of deniedCalls) {
        await expect(
          withCompany(pool, COMPANY, (client) => client.query(sql, [...params])),
        ).rejects.toMatchObject({ code: "42501" });
      }
    }
  });
});

it("locks the team before updating an existing imported contact", async () => {
  const session = await openImportSession(business, COMPANY, owner, {
    source: "lock_order",
    adapterKind: "contacts",
    batchKey: "batch",
  });
  try {
    const row = {
      sourceTable: "contacts",
      sourceKey: "lock",
      transformVersion: 1,
      kind: "person" as const,
      name: "Initial",
      siteId: milanoSiteId,
      assigneeId: owner.id,
      createdById: owner.id,
    };
    const first = await importContact(business, COMPANY, owner, session, row);
    if (first.outcome !== "applied") throw new Error("Missing contact");
    expect(
      await underErasureLock(admin, COMPANY, first.targetId, () =>
        importContact(business, COMPANY, owner, session, { ...row, name: "Updated" }),
      ),
    ).toMatchObject({ outcome: "updated" });
  } finally {
    await closeImportSession(business, COMPANY, owner, session, "completed");
  }
});
