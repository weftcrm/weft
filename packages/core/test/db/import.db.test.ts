// SPDX-License-Identifier: AGPL-3.0-only
// Controlled historical import against PostgreSQL 18 and 19 (slice S60):
// isolated single-company sessions, idempotent batch replay, atomic rollback
// and resume from the last receipt, conflict detection on interactive edits,
// zero outgoing events/jobs/notifications/plugin dispatches, history
// distinction, and role isolation (no access for assistant, business or jobs).
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ASSISTANT_ROLE,
  addContactNote,
  BUSINESS_ROLE,
  closeImportSession,
  createOwner,
  createSite,
  ImportInputError,
  ImportSessionError,
  ImportVersionError,
  importContact,
  importContactBatch,
  issueInstallCode,
  JOBS_ROLE,
  listImportReceipts,
  openImportSession,
  RUNTIME_ROLE,
  readContact,
  readImportReceipt,
  readImportResumePoint,
  readImportSession,
  readRecordHistory,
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
let siteId = "";
let owner: WebActor;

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
  siteId = await createSite(business, COMPANY, owner, "Milano");
});

afterAll(async () => {
  await database.drop();
});

describe("controlled historical import on PostgreSQL (S60)", () => {
  it("enforces isolated single-company sessions with temporary token authorization", async () => {
    const first = await openImportSession(runtime, COMPANY, {
      source: "legacy_demo",
      validMinutes: 30,
    });
    expect(first.source).toBe("legacy_demo");
    expect(first.adapterVersion).toBe(1);

    // Only one open session per company at a time.
    await expect(
      openImportSession(runtime, COMPANY, { source: "legacy_demo" }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "already_open" });

    // Wrong token is refused.
    await expect(
      readImportSession(runtime, COMPANY, {
        sessionId: first.sessionId,
        token: "A".repeat(43),
      }),
    ).rejects.toBeInstanceOf(ImportSessionError);

    const summary = await readImportSession(runtime, COMPANY, first);
    expect(summary.state).toBe("open");
    expect(summary.counts).toEqual({
      applied: 0,
      updated: 0,
      skipped: 0,
      conflict: 0,
      excluded: 0,
    });

    await closeImportSession(runtime, COMPANY, first, "completed");

    const closed = await readImportSession(runtime, COMPANY, first);
    expect(closed.state).toBe("completed");
    expect(closed.closedAt).not.toBeNull();

    // Closed session cannot accept writes.
    await expect(
      importContact(runtime, COMPANY, first, {
        sourceTable: "contacts",
        sourceKey: "after-close-1",
        kind: "person",
        name: "After Close",
        siteId,
        assigneeId: owner.id,
        createdById: owner.id,
      }),
    ).rejects.toMatchObject({ name: "ImportSessionError", reason: "closed" });
  });

  it("replays the same batch idempotently without duplicating rows and resumes atomically after failure", async () => {
    const session = await openImportSession(runtime, COMPANY, { source: "legacy_crm" });
    try {
      const batch = [
        {
          sourceTable: "contacts",
          sourceKey: "c-101",
          kind: "person" as const,
          name: "Elena Bianchi",
          source: "website" as const,
          address: "Via Roma 10, Milano",
          siteId,
          assigneeId: owner.id,
          createdById: owner.id,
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
          siteId,
          assigneeId: owner.id,
          createdById: owner.id,
          email: "info@officina.example.test",
        },
      ];

      // First run applies both rows.
      const run1 = await importContactBatch(runtime, COMPANY, session, batch, {
        batchKey: "batch-01",
      });
      expect(run1.counts).toEqual({ applied: 2, updated: 0, skipped: 0, conflict: 0 });

      const factCountAfterRun1 = await admin.query<{ count: string }>(
        "select count(*)::text as count from weft.audit_facts where company_id = $1 and action_id = 'core.contact.imported'",
        [COMPANY],
      );

      // Second identical run skips both rows with zero domain writes and zero new audit facts.
      const run2 = await importContactBatch(runtime, COMPANY, session, batch, {
        batchKey: "batch-01",
      });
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

      // Simulate mid-batch failure on a bad site UUID: atomic rollback leaves
      // neither the failing contact nor a receipt for it.
      await expect(
        importContactBatch(
          runtime,
          COMPANY,
          session,
          [
            {
              sourceTable: "contacts",
              sourceKey: "c-103",
              kind: "person",
              name: "Giulia Verdi",
              siteId,
              assigneeId: owner.id,
              createdById: owner.id,
            },
            {
              sourceTable: "contacts",
              sourceKey: "c-bad",
              kind: "person",
              name: "Broken Site",
              siteId: randomUUID(),
              assigneeId: owner.id,
              createdById: owner.id,
            },
          ],
          { batchKey: "batch-02" },
        ),
      ).rejects.toBeInstanceOf(ImportInputError);

      // c-103 committed; c-bad rolled back completely (no contact, no receipt).
      expect(
        await readImportReceipt(runtime, COMPANY, session, "contacts", "c-103"),
      ).not.toBeNull();
      expect(await readImportReceipt(runtime, COMPANY, session, "contacts", "c-bad")).toBeNull();

      // Resume point reports the last committed receipt (c-103).
      const resume = await readImportResumePoint(runtime, COMPANY, session, "contacts");
      expect(resume.lastReceipt?.sourceKey).toBe("c-103");
      expect(resume.counts.applied).toBe(3);

      // Resuming with fixed record completes cleanly.
      const resumed = await importContact(runtime, COMPANY, session, {
        sourceTable: "contacts",
        sourceKey: "c-bad",
        batchKey: "batch-02-retry",
        kind: "person",
        name: "Fixed Site",
        siteId,
        assigneeId: owner.id,
        createdById: owner.id,
      });
      expect(resumed.outcome).toBe("applied");

      const listed = await listImportReceipts(runtime, COMPANY, session, {
        sourceTable: "contacts",
        limit: 10,
      });
      expect(listed.rows.length).toBe(4);
    } finally {
      await closeImportSession(runtime, COMPANY, session, "completed");
    }
  });

  it("updates unmodified imported contacts on variation, detects conflicts after interactive edits, and rejects version downgrades", async () => {
    const session = await openImportSession(runtime, COMPANY, { source: "legacy_crm" });
    try {
      const initial = await importContact(runtime, COMPANY, session, {
        sourceTable: "contacts",
        sourceKey: "c-201",
        transformVersion: 2,
        kind: "person",
        name: "Luca Neri",
        address: "Via Vecchia 1",
        siteId,
        assigneeId: owner.id,
        createdById: owner.id,
      });
      expect(initial.outcome).toBe("applied");

      // Version downgrade is refused.
      await expect(
        importContact(runtime, COMPANY, session, {
          sourceTable: "contacts",
          sourceKey: "c-201",
          transformVersion: 1,
          kind: "person",
          name: "Luca Neri",
          siteId,
          assigneeId: owner.id,
          createdById: owner.id,
        }),
      ).rejects.toBeInstanceOf(ImportVersionError);

      // Variation while destination is untouched updates allowed fields.
      const updated = await importContact(runtime, COMPANY, session, {
        sourceTable: "contacts",
        sourceKey: "c-201",
        transformVersion: 2,
        kind: "person",
        name: "Luca Neri Updated",
        address: "Via Nuova 2",
        siteId,
        assigneeId: owner.id,
        createdById: owner.id,
        email: "luca.neri@example.test",
      });
      expect(updated.outcome).toBe("updated");
      expect(updated.targetId).toBe(initial.targetId);

      const loaded = await readContact(business, COMPANY, owner, initial.targetId);
      expect(loaded?.name).toBe("Luca Neri Updated");
      expect(loaded?.address).toBe("Via Nuova 2");

      // Interactive edit on the contact prevents silent overwrite on a later import variation.
      await addContactNote(business, COMPANY, owner, initial.targetId, "Follow-up call completed");

      const conflicted = await importContact(runtime, COMPANY, session, {
        sourceTable: "contacts",
        sourceKey: "c-201",
        transformVersion: 2,
        kind: "person",
        name: "Should Not Overwrite",
        siteId,
        assigneeId: owner.id,
        createdById: owner.id,
      });
      expect(conflicted.outcome).toBe("conflict");

      const afterConflict = await readContact(business, COMPANY, owner, initial.targetId);
      expect(afterConflict?.name).toBe("Luca Neri Updated");
    } finally {
      await closeImportSession(runtime, COMPANY, session, "completed");
    }
  });

  it("emits zero outgoing events, jobs, effects, notifications or plugin dispatches, distinguishes history, and denies assistant/business/jobs roles", async () => {
    const outboxBefore = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.outbox where company_id = $1",
      [COMPANY],
    );
    const jobsBefore = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.jobs where company_id = $1",
      [COMPANY],
    );
    const effectsBefore = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.external_effects where company_id = $1",
      [COMPANY],
    );
    const notificationsBefore = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.notifications where company_id = $1",
      [COMPANY],
    );

    const session = await openImportSession(runtime, COMPANY, { source: "legacy_silent" });
    let importedContactId = "";
    try {
      const applied = await importContact(runtime, COMPANY, session, {
        sourceTable: "contacts",
        sourceKey: "silent-1",
        kind: "person",
        name: "Sara Conti",
        siteId,
        assigneeId: owner.id,
        createdById: owner.id,
        email: "sara.conti@example.test",
      });
      expect(applied.outcome).toBe("applied");
      importedContactId = applied.targetId;

      const receipt = await readImportReceipt(runtime, COMPANY, session, "contacts", "silent-1");
      expect(receipt?.lastFactId).not.toBeNull();

      // Plugin event projection returns 0 rows for an imported contact fact.
      const projected = await withCompany(jobs, COMPANY, async (client) => {
        const res = await client.query("select * from weft.plugin_event_for($1)", [
          receipt?.lastFactId,
        ]);
        return res.rows;
      });
      expect(projected).toEqual([]);
    } finally {
      await closeImportSession(runtime, COMPANY, session, "completed");
    }

    const outboxAfter = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.outbox where company_id = $1",
      [COMPANY],
    );
    const jobsAfter = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.jobs where company_id = $1",
      [COMPANY],
    );
    const effectsAfter = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.external_effects where company_id = $1",
      [COMPANY],
    );
    const notificationsAfter = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.notifications where company_id = $1",
      [COMPANY],
    );

    expect(outboxAfter.rows[0]?.count).toBe(outboxBefore.rows[0]?.count);
    expect(jobsAfter.rows[0]?.count).toBe(jobsBefore.rows[0]?.count);
    expect(effectsAfter.rows[0]?.count).toBe(effectsBefore.rows[0]?.count);
    expect(notificationsAfter.rows[0]?.count).toBe(notificationsBefore.rows[0]?.count);

    // Record history distinguishes the imported entry from interactive entries.
    const history = await readRecordHistory(business, COMPANY, owner, "contact", importedContactId);
    expect(history).not.toBeNull();
    expect(history?.rows[0]).toMatchObject({
      action: "core.contact.imported",
      imported: true,
      importSource: "legacy_silent",
      canUndo: false,
    });

    // Assistant, business, and jobs roles hold zero privileges on import functions.
    for (const pool of [assistant, business, jobs]) {
      await expect(
        withCompany(pool, COMPANY, (client) =>
          client.query("select weft.import_session_open($1, $2, $3, $4, $5)", [
            randomUUID(),
            "denied_src",
            1,
            Buffer.alloc(32),
            10,
          ]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });
});
