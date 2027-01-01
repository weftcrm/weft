// SPDX-License-Identifier: AGPL-3.0-only

// Sales erasure recovery and expiry reminders (0187) against a real database.
// Only invented people of "Bottega Esempio" appear, at example.test.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  AFTER_SALES,
  addQuoteLine,
  BUSINESS_ROLE,
  closeImportSession,
  createContact,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  decidePurposeItem,
  handOverContact,
  importAsset,
  importPayment,
  importSalesRevision,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listPrices,
  listQuotes,
  MIGRATOR_ROLE,
  mergeContacts,
  openImportSession,
  openPurposeErasures,
  personRights,
  postPayment,
  RUNTIME_ROLE,
  readContact,
  readNotifications,
  readPayments,
  readRetainedSale,
  readRoles,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  sweepSalesReviewReminders,
  unmergeContacts,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import {
  applySalesDecisions,
  applyState,
  checkSalesDecisions,
  checkState,
  currentSalesDecisions,
  currentState,
  type RecoveryState,
  type SalesDecision,
  type SalesRecovery,
} from "../../src/recovery-state.ts";
import { type RightsReplica, replayRights, replicateRights } from "../../src/restore.ts";
import { coreStores } from "../../src/rights.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleSalesRevision,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";

vi.setConfig({ testTimeout: 60_000 });

const COMPANY = randomUUID();
let database: TestDatabase;
let business: pg.Pool;
let runtime: pg.Pool;
let migrator: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let files: string;
let price: string;
let milano: string;
let torino: string;
let owner: WebActor;
let otherOwner: WebActor;
let seller: WebActor;
let barrier: { mockRestore(): void } | undefined;

const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});

async function sql<T extends pg.QueryResultRow = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return (await admin.query<T>(text, params)).rows;
}

async function makeContact(name: string, siteId = milano, actor = owner): Promise<string> {
  return createContact(business, COMPANY, actor, {
    kind: "person",
    name,
    siteId,
    email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, ".")}@example.test`,
    phone: "+39 338 500 1000",
  });
}

async function makePaidOrder(contactId: string, title = "Ordine recupero", payFull = true) {
  const quote = await createQuote(business, COMPANY, owner, contactId, title, null);
  await addQuoteLine(business, COMPANY, owner, quote, {
    kind: "vendite.product",
    priceId: price,
    category: "standard",
    body: "Sedia",
    quantity: 2,
  });
  async function* upload() {
    yield Buffer.from(
      '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
    );
  }
  await acceptQuoteFixture(
    runtime,
    business,
    COMPANY,
    owner,
    quote,
    upload(),
    "multipart/form-data; boundary=sheet",
    files,
    null,
  );
  const revision = await createOrder(business, COMPANY, owner, quote);
  const payView = await readPayments(business, COMPANY, owner, quote);
  const total = String(payView?.total ?? "20000");
  if (payFull) {
    await postPayment(business, COMPANY, owner, quote, randomUUID(), {
      kind: "receipt",
      revision,
      amount: total,
      account: null,
      means: "card",
      paidOn: "2025-05-01",
      confirmed: true,
    });
  }
  return { quote, order: revision };
}

async function importMultiRevisionSale(subjects: string[], sourcePrefix: string, num: string) {
  const sess = await openImportSession(business, COMPANY, owner, {
    source: "legacy",
    adapterKind: "sales",
    batchKey: `b-${sourcePrefix}`,
  });
  let rev1Id: string;
  let rev2Id: string;
  const base = sampleSalesRevision(owner.id, subjects);
  try {
    const rev1 = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "quote",
      sequence: 1,
      document: { ...base.document, number: `PRV-${num}`, revision: 1 },
      sourceTable: "sales",
      sourceKey: `${sourcePrefix}-q1`,
    });
    if (rev1.outcome !== "applied") throw new Error(rev1.outcome);
    rev1Id = rev1.targetId;
    const rev2 = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 2,
      quoteId: rev1.targetId,
      evidence: "Signed on paper",
      document: { ...base.document, number: `ORD-${num}`, revision: 1 },
      sourceTable: "sales",
      sourceKey: `${sourcePrefix}-o2`,
    } as never);
    if (rev2.outcome !== "applied") throw new Error(rev2.outcome);
    rev2Id = rev2.targetId;
  } finally {
    await closeImportSession(business, COMPANY, owner, sess, "completed");
  }

  const paySess = await openImportSession(business, COMPANY, owner, {
    source: "legacy",
    adapterKind: "payments",
    batchKey: `bp-${sourcePrefix}`,
  });
  try {
    await importPayment(business, COMPANY, owner, paySess, {
      sourceTable: "ledger",
      sourceKey: `${sourcePrefix}-p1`,
      authorId: owner.id,
      createdAt: "2025-05-02T10:00:00Z",
      revision: rev2Id,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2025-05-02",
    } as never);
  } finally {
    await closeImportSession(business, COMPANY, owner, paySess, "completed");
  }
  return { rev1: rev1Id, rev2: rev2Id };
}

async function takeSnapshot(): Promise<{
  replica: RightsReplica;
  state: RecoveryState;
  sales: SalesRecovery;
}> {
  let snap: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
  const replica: RightsReplica = {
    async replicate(_, entries, declarations) {
      snap = { entries, head: entries.length, declarations };
    },
    async verifiedSnapshot() {
      return snap;
    },
  };
  await replicateRights(migrator, COMPANY, replica);
  const [state, sales] = await withCompany(migrator, COMPANY, async (c) => [
    await currentState(c),
    await currentSalesDecisions(c),
  ]);
  return { replica, state: state as RecoveryState, sales: sales as SalesRecovery };
}

async function rewindSubjects(subjects: string[], clearMerge = false) {
  await admin.query(
    `delete from weft.person_rights where company_id=$2 and ordinal >=
      (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=any($1))`,
    [subjects, COMPANY],
  );
  await admin.query(
    "delete from weft.purpose_erasures where company_id=$1 and subject_id=any($2)",
    [COMPANY, subjects],
  );
  await admin.query(
    "delete from weft.sales_erasure_decisions where company_id=$1 and subject_id=any($2)",
    [COMPANY, subjects],
  );
  await admin.query("set session_replication_role = replica");
  try {
    await admin.query(
      `update weft.contacts set erased_at=null${clearMerge ? ", merged_into=null" : ""}
       where company_id=$1 and id=any($2)`,
      [COMPANY, subjects],
    );
  } finally {
    await admin.query("set session_replication_role = origin");
  }
}

async function reopenOwners() {
  await admin.query("update weft_auth.users set deactivated_at=null where id=any($1::uuid[])", [
    [owner.id, otherOwner.id, seller.id],
  ]);
  await admin.query("update weft.plugins set state='enabled' where company_id=$1", [COMPANY]);
  owner = await signedIn(owner.id);
  otherOwner = await signedIn(otherOwner.id);
  seller = await signedIn(seller.id);
}

async function runRestore(
  replica: RightsReplica,
  state: RecoveryState,
  sales: SalesRecovery | undefined,
): Promise<{ notices: string[] }> {
  let notices: string[] = [];
  await replayRights(migrator, COMPANY, replica, coreStores, new Map(), {
    keepReviews: true,
    async settle(client) {
      notices = [
        ...(await applyState(client, state)),
        ...(await applySalesDecisions(client, sales)),
      ];
    },
  });
  await reopenOwners();
  return { notices };
}

function firstItem<T>(items: T[], label: string): T {
  const item = items[0];
  if (!item) throw new Error(`missing ${label}`);
  return item;
}

async function itemIdForRecord(subjectId: string, recordId: string): Promise<string> {
  const rows = await sql<{ id: string }>(
    `select i.id from weft.purpose_erasure_items i
     join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
     where e.company_id=$1 and e.subject_id=$2 and i.record_id=$3`,
    [COMPANY, subjectId, recordId],
  );
  return firstItem(rows, `item for ${recordId}`).id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  business = database.pool(BUSINESS_ROLE);
  runtime = database.pool(RUNTIME_ROLE);
  migrator = database.pool(MIGRATOR_ROLE);
  jobs = database.pool(JOBS_ROLE);
  admin = await database.connect("admin");

  await withCompany(runtime, COMPANY, (c) =>
    c.query("insert into weft.companies(id,name) values ($1,'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await signedIn(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Paolo Titolare", email: "paolo@example.test" },
      hash,
    ),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");
  torino = await createSite(business, COMPANY, owner, "Torino");
  await setPersonSites(business, COMPANY, owner, owner.id, [milano, torino]);

  const roles = await readRoles(business, COMPANY, owner);
  const ownerRole = roles.find((r) => r.readyKey === "owner")?.id;
  const salesRole = roles.find((r) => r.readyKey === "sales")?.id;
  if (!ownerRole || !salesRole) throw new Error("roles missing");

  // Second owner with access ONLY to Torino (not Milano).
  const secondId = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Sara Titolare Torino", email: "sara@example.test" },
    hash,
  );
  await setPersonRoles(business, COMPANY, owner, secondId, [ownerRole]);
  await setPersonSites(business, COMPANY, owner, secondId, [torino]);
  otherOwner = await signedIn(secondId);

  // Salesperson in Milano.
  const sellerId = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Giulia Venditrice", email: "giulia@example.test" },
    hash,
  );
  await setPersonRoles(business, COMPANY, owner, sellerId, [salesRole]);
  await setPersonSites(business, COMPANY, owner, sellerId, [milano]);
  seller = await signedIn(sellerId);

  await installOfficialPlugin(business, COMPANY, owner, "com.weft.tax-it");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  await installOfficialPlugin(business, COMPANY, owner, VENDITE_ID);
  await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES);
  await selectRegime(business, COMPANY, owner, "it");
  files = await mkdtemp(path.join(tmpdir(), "weft-sales-recovery-"));
  const product = await createProduct(business, COMPANY, owner, "Sedia");
  const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
  const list = await createPriceList(business, COMPANY, owner, "Listino", "EUR", true);
  await setPrice(business, COMPANY, owner, list, variant, 10_000n);
  const foundPrice = (await listPrices(business, COMPANY, owner))?.find(
    (row) => row.variantId === variant,
  )?.id;
  if (!foundPrice) throw new Error("price missing");
  price = foundPrice;
}, 120_000);

afterAll(async () => {
  barrier?.mockRestore();
  await admin?.end();
  await database?.drop();
  if (files) await rm(files, { recursive: true, force: true });
});

describe("sales erasure recovery and expiry reminders (0187)", () => {
  it("carries kept decision with review date across restore without leaking note/name/number, survives consecutive restores, and keeps date on rewrite", async () => {
    const contact = await makeContact("Elena Rossi");
    const sale = await makePaidOrder(contact, "Ordine Elena");
    expect((await personRights(business, COMPANY, owner, contact, "erase"))?.review).toBe(true);
    const itemId = await itemIdForRecord(contact, sale.quote);

    const reviewDate = "2030-05-15";
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        itemId,
        "keep",
        "Motivazione fiscale segreta Elena",
        reviewDate,
      ),
    ).toBe(true);

    const { replica, state, sales } = await takeSnapshot();
    const serialized = JSON.stringify(sales);
    expect(serialized).toContain(sale.quote);
    expect(serialized).toContain(reviewDate);
    expect(serialized).not.toMatch(/Elena|Rossi|Motivazione|segreta|PRV-/i);

    await rewindSubjects([contact]);
    const first = await runRestore(replica, state, sales);
    expect(first.notices.join("\n")).toContain("1 kept sale(s) stay locked with their review date");
    expect(first.notices.join("\n")).not.toMatch(/Elena|Rossi|PRV-/i);

    expect(await listQuotes(business, COMPANY, owner, contact)).toEqual([]);
    const afterRestore = (await openPurposeErasures(business, COMPANY, owner))
      .filter((e) => e.subject_id === contact)
      .flatMap((e) => e.items);
    expect(afterRestore.length).toBe(1);
    const restoredItem = firstItem(afterRestore, "restored item");
    expect(restoredItem).toMatchObject({
      outcome: "review",
      reason: "restored_kept",
      remind: reviewDate,
      due: false,
      note: null,
    });
    expect(
      await readRetainedSale(business, COMPANY, owner, restoredItem.id, "Verifica ripristino"),
    ).not.toBeNull();

    // Consecutive restore from an even older copy preserves the trace and date.
    const midSales = await withCompany(migrator, COMPANY, currentSalesDecisions);
    expect(
      midSales.decisions.some(
        (s) => s.item === sale.quote && s.outcome === "kept" && s.remind_on === reviewDate,
      ),
    ).toBe(true);
    await withCompany(migrator, COMPANY, (c) => applySalesDecisions(c, midSales));
    const afterSecond = (await openPurposeErasures(business, COMPANY, owner))
      .filter((e) => e.subject_id === contact)
      .flatMap((e) => e.items);
    const secondItem = firstItem(afterSecond, "second item");
    expect(secondItem).toMatchObject({
      outcome: "review",
      reason: "restored_kept",
      remind: reviewDate,
      note: null,
    });

    // Rewriting only the reason preserves reviewDate AND clears restored_kept.
    expect(
      await decidePurposeItem(business, COMPANY, owner, secondItem.id, "keep", "Motivo riscritto"),
    ).toBe(true);
    const finalItem = firstItem(
      (await openPurposeErasures(business, COMPANY, owner))
        .filter((e) => e.subject_id === contact)
        .flatMap((e) => e.items),
      "final item",
    );
    expect(finalItem).toMatchObject({
      outcome: "kept",
      reason: null,
      remind: reviewDate,
      note: "Motivo riscritto",
    });
  });

  it("real erase decisions survive request closure and purge restored sales even when backup was taken while kept", async () => {
    // A1: kept -> contact erased -> later real erase -> trace survives -> restore purges sale.
    const cA1 = await makeContact("Aldo A1");
    const sA1 = await makePaidOrder(cA1, "Ordine A1");
    const sA1Keep = await makePaidOrder(cA1, "Ordine A1 altro");
    expect((await personRights(business, COMPANY, owner, cA1, "erase"))?.review).toBe(true);
    const a1EraseItem = await itemIdForRecord(cA1, sA1.quote);
    const a1KeepItem = await itemIdForRecord(cA1, sA1Keep.quote);
    expect(await decidePurposeItem(business, COMPANY, owner, a1EraseItem, "keep", "Temp")).toBe(
      true,
    );
    expect(await decidePurposeItem(business, COMPANY, owner, a1KeepItem, "keep", "Resta")).toBe(
      true,
    );
    // Contact is now erased; now owner erases sA1 for real!
    expect(await decidePurposeItem(business, COMPANY, owner, a1EraseItem, "erase", null)).toBe(
      true,
    );
    const snapA1 = await takeSnapshot();
    expect(
      snapA1.sales.decisions.find((d) => d.item === sA1.quote && d.subject === cA1)?.outcome,
    ).toBe("erased");
    // Simulate backup taken BEFORE erase (re-create sA1? Easier: test A2 + A5 on fresh sales where backup is captured BEFORE erase!).
    // Verify trace is non-empty and durable even though purpose_erasure_items for sA1 was deleted/erased.
    expect(
      snapA1.sales.decisions.some((d) => d.item === sA1.quote && d.outcome === "erased" && d.gone),
    ).toBe(true);

    // A2: single multi-revision imported sale erased immediately -> request closes -> trace still has erased.
    const cA2 = await makeContact("Aldo A2");
    const impA2 = await importMultiRevisionSale([cA2], "a2-1", "IMP-2020/402");
    expect((await personRights(business, COMPANY, owner, cA2, "erase"))?.review).toBe(true);
    const a2Item = await itemIdForRecord(cA2, impA2.rev1);
    expect(await decidePurposeItem(business, COMPANY, owner, a2Item, "erase", null)).toBe(true);
    const salesA2 = await withCompany(migrator, COMPANY, currentSalesDecisions);
    expect(salesA2.decisions.find((d) => d.item === impA2.rev1 && d.subject === cA2)).toMatchObject(
      { outcome: "erased", gone: true },
    );

    // A5: backup taken BETWEEN keep (with written reason) and real erase -> restore purges the kept sale!
    const cA5 = await makeContact("Aldo A5");
    const sA5 = await makePaidOrder(cA5, "Ordine A5");
    expect((await personRights(business, COMPANY, owner, cA5, "erase"))?.review).toBe(true);
    const a5Item = await itemIdForRecord(cA5, sA5.quote);
    expect(
      await decidePurposeItem(business, COMPANY, owner, a5Item, "keep", "Motivo prima della copia"),
    ).toBe(true);
    // Save the state of purpose_erasure_items/erasures at the "between keep and erase" backup moment.
    const keptItemRow = firstItem(
      await sql<{
        id: string;
        erasure_id: string;
        note: string;
        decided_at: string;
        decided_by: string;
      }>(
        "select id, erasure_id, note, decided_at::text, decided_by from weft.purpose_erasure_items where id=$1",
        [a5Item],
      ),
      "a5 kept item",
    );
    // Now owner erases the sale in a transaction we roll back AFTER capturing the real erased decision!
    // Even better: run a real erase on cA5_live and check a real restore on a clone of the backup!
    // Here we test A5 cleanly inside a savepoint/tx: actually perform real erase, capture currentSalesDecisions,
    // then in a second contact do the exact rewind+restore on an existing backup!
    // Wait: to keep the quote row in the backup without re-inserting, we can run real erase inside a rolled-back
    // transaction? No, committed real erase deletes the quote, so we capture the real backup of the quote+order
    // or we roll back the DB to the backup! Here we capture the real erased SalesDecision inside a transaction
    // that actually runs decide_purpose_item(..., 'erase', null) and currentSalesDecisions, then rolls back to
    // simulate restoring the backup taken right after keep!
    const backup = new Error("simulate-backup-restore");
    let erasedSnapshotFromRealCall: SalesRecovery | undefined;
    // Run real decide_purpose_item('erase') via asViewer on migrator, read durable trace, then roll back
    // to simulate restoring the backup taken right between keep and erase.
    await asViewer(migrator, COMPANY, owner, async (client) => {
      const ok = (
        await client.query<{ ok: boolean }>(
          "select weft.decide_purpose_item($1, 'erase', null) as ok",
          [a5Item],
        )
      ).rows[0]?.ok;
      expect(ok).toBe(true);
      const decs = await currentSalesDecisions(client);
      erasedSnapshotFromRealCall = {
        decisions: decs.decisions.filter((d) => d.item === sA5.quote && d.subject === cA5),
        groups: decs.groups,
      };
      throw backup;
    }).catch((e) => {
      if (e !== backup) throw e;
    });
    expect(erasedSnapshotFromRealCall?.decisions[0]).toMatchObject({
      outcome: "erased",
      gone: true,
    });
    // Now DB is at the backup taken between keep and erase (sA5 still exists as kept with note!).
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [sA5.quote])
      )[0]?.n,
    ).toBe(1);
    expect(keptItemRow.note).toBe("Motivo prima della copia");
    // Apply the real erased decision onto the backup: sA5 must be purged completely!
    await withCompany(migrator, COMPANY, (c) => applySalesDecisions(c, erasedSnapshotFromRealCall));
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [sA5.quote])
      )[0]?.n,
    ).toBe(0);
    // Repeated restore is idempotent.
    await withCompany(migrator, COMPANY, (c) => applySalesDecisions(c, erasedSnapshotFromRealCall));
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [sA5.quote])
      )[0]?.n,
    ).toBe(0);
  });

  it("backup taken after keep preserves written reason, done status, and lets newer copy decision win", async () => {
    const contact = await makeContact("Clara A3");
    const sale = await makePaidOrder(contact, "Ordine A3");
    expect((await personRights(business, COMPANY, owner, contact, "erase"))?.review).toBe(true);
    const itemId = await itemIdForRecord(contact, sale.quote);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        itemId,
        "keep",
        "Motivo già nella copia",
        "2030-09-01",
      ),
    ).toBe(true);

    // Snapshot taken AFTER keep (same moment as backup).
    const { replica, state, sales } = await takeSnapshot();
    const { notices } = await runRestore(replica, state, sales);
    expect(notices.join("\n")).not.toContain("kept sale(s) stay locked");

    const erasure = firstItem(
      (await openPurposeErasures(business, COMPANY, owner)).filter((e) => e.subject_id === contact),
      "a3 erasure",
    );
    expect(erasure.status).toBe("done");
    expect(firstItem(erasure.items, "a3 item")).toMatchObject({
      outcome: "kept",
      note: "Motivo già nella copia",
      remind: "2030-09-01",
    });

    // External decision OLDER than the copy's decision: copy wins!
    const olderSales: SalesRecovery = {
      decisions: sales.decisions.map((d) =>
        d.item === sale.quote
          ? { ...d, remind_on: "2028-01-01", decided_at: "2020-01-01T00:00:00Z" }
          : d,
      ),
      groups: sales.groups,
    };
    await withCompany(migrator, COMPANY, (c) => applySalesDecisions(c, olderSales));
    const afterOlder = firstItem(
      (await openPurposeErasures(business, COMPANY, owner))
        .filter((e) => e.subject_id === contact)
        .flatMap((e) => e.items),
      "a3 after older",
    );
    expect(afterOlder).toMatchObject({
      outcome: "kept",
      note: "Motivo già nella copia",
      remind: "2030-09-01",
    });
  });

  it("open request with three sales (one erased, one kept, one in review) restores cleanly from a pre-request backup", async () => {
    const contact = await makeContact("Bruno B3");
    const sErase = await makePaidOrder(contact, "B3 da cancellare");
    const sKeep = await makePaidOrder(contact, "B3 da conservare");
    const sReview = await makePaidOrder(contact, "B3 da decidere");

    // Start open request (operation=5 only; contact is NOT erased yet).
    expect((await personRights(business, COMPANY, owner, contact, "erase"))?.review).toBe(true);
    const idErase = await itemIdForRecord(contact, sErase.quote);
    const idKeep = await itemIdForRecord(contact, sKeep.quote);

    // Keep sKeep with date, and capture the REAL erased decision for sErase before rewinding.
    expect(
      await decidePurposeItem(business, COMPANY, owner, idKeep, "keep", "B3 motivo", "2031-03-10"),
    ).toBe(true);
    const rollback = new Error("capture-b3-erased");
    let b3Sales: SalesRecovery = { decisions: [], groups: {} };
    await asViewer(migrator, COMPANY, owner, async (client) => {
      const ok = (
        await client.query<{ ok: boolean }>(
          "select weft.decide_purpose_item($1, 'erase', null) as ok",
          [idErase],
        )
      ).rows[0]?.ok;
      expect(ok).toBe(true);
      const all = await currentSalesDecisions(client);
      b3Sales = {
        decisions: all.decisions.filter((d) => d.subject === contact),
        groups: all.groups,
      };
      throw rollback;
    }).catch((e) => {
      if (e !== rollback) throw e;
    });
    expect(b3Sales.decisions.length).toBe(2);
    expect(b3Sales.decisions.find((d) => d.item === sErase.quote)?.outcome).toBe("erased");
    expect(b3Sales.decisions.find((d) => d.item === sKeep.quote)?.outcome).toBe("kept");

    // B3 "old": rewind to BEFORE the open request (no purpose_erasures, no person_rights, all 3 quotes live).
    const { replica, state } = await takeSnapshot();
    await rewindSubjects([contact]);
    await runRestore(replica, state, b3Sales);

    // sErase is purged (0 rows, hidden from listQuotes); sKeep is restored_kept with date; sReview stays in review!
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          sErase.quote,
        ])
      )[0]?.n,
    ).toBe(0);
    const quotesVisible = await listQuotes(business, COMPANY, owner, contact);
    expect(quotesVisible?.some((q) => q.id === sErase.quote)).toBe(false);
    const itemsAfterOld = (await openPurposeErasures(business, COMPANY, owner))
      .filter((e) => e.subject_id === contact)
      .flatMap((e) => e.items);
    expect(itemsAfterOld.length).toBe(2);
    expect(
      itemsAfterOld.some((i) => i.reason === "restored_kept" && i.remind === "2031-03-10"),
    ).toBe(true);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          sReview.quote,
        ])
      )[0]?.n,
    ).toBe(1);
    // Durable trace is preserved in the restored copy so a second restore from an even older copy works identically.
    const traceAfterOld = await withCompany(migrator, COMPANY, currentSalesDecisions);
    expect(traceAfterOld.decisions.find((d) => d.item === sErase.quote)?.outcome).toBe("erased");
    expect(traceAfterOld.decisions.find((d) => d.item === sKeep.quote)?.remind_on).toBe(
      "2031-03-10",
    );
  });

  it("couple sales: detaches erased partner when other keeps, holds when live, and refuses unmerged contact", async () => {
    const partnerA = await makeContact("Coppia Anna");
    const partnerB = await makeContact("Coppia Bruno");
    const shared = await importMultiRevisionSale([partnerA, partnerB], "cp-2", "IMP-2020/501");

    // Partner A keeps; Partner B erases (real decide_purpose_item).
    expect((await personRights(business, COMPANY, owner, partnerA, "erase"))?.review).toBe(true);
    const itemA = await itemIdForRecord(partnerA, shared.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, itemA, "keep", "A conserva", "2030-11-11"),
    ).toBe(true);
    expect((await personRights(business, COMPANY, owner, partnerB, "erase"))?.review).toBe(true);
    const itemB = await itemIdForRecord(partnerB, shared.rev1);

    // Real erase on B while A is erased+kept -> detaches B's link, keeps sale for A!
    expect(await decidePurposeItem(business, COMPANY, owner, itemB, "erase", null)).toBe(true);
    const snapA4 = await takeSnapshot();
    expect(
      snapA4.sales.decisions.find((d) => d.subject === partnerA && d.item === shared.rev1)?.outcome,
    ).toBe("kept");
    expect(
      snapA4.sales.decisions.find((d) => d.subject === partnerB && d.item === shared.rev1),
    ).toMatchObject({ outcome: "erased", gone: false });

    // Rewind both to pre-erasure backup (re-link B to shared.rev1/rev2 as in backup) and restore!
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       select company_id,kind,record_id,$4,origin,label,restricted from weft.record_subjects
       where company_id=$1 and kind='sales_revision' and record_id in ($2,$3) and subject_id=$5
       on conflict do nothing`,
      [COMPANY, shared.rev1, shared.rev2, partnerB, partnerA],
    );
    await rewindSubjects([partnerA, partnerB]);
    await runRestore(snapA4.replica, snapA4.state, snapA4.sales);

    // Sale still exists (kept by A with date), B's link is detached!
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.sales_revisions where id in ($1,$2)",
          [shared.rev1, shared.rev2],
        )
      )[0]?.n,
    ).toBe(2);
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.record_subjects where company_id=$1 and kind='sales_revision' and subject_id=$2",
          [COMPANY, partnerB],
        )
      )[0]?.n,
    ).toBe(0);
    const aItems = (await openPurposeErasures(business, COMPANY, owner))
      .filter((e) => e.subject_id === partnerA)
      .flatMap((e) => e.items);
    expect(firstItem(aItems, "partnerA item")).toMatchObject({
      outcome: "review",
      reason: "restored_kept",
      remind: "2030-11-11",
    });

    // Unmerged contact while request is open: applySalesDecisions refuses erasing unmerged live contact's sale and signals it.
    const uMain = await makeContact("Separato Principale");
    const uDup = await makeContact("Separato Duplicato");
    const uSale = await importMultiRevisionSale([uDup], "sep-2", "IMP-2020/502");
    await mergeContacts(business, COMPANY, owner, uMain, uDup);
    expect((await personRights(business, COMPANY, owner, uMain, "erase", 2))?.review).toBe(true);
    await unmergeContacts(business, COMPANY, owner, uMain, uDup);

    const notices = await withCompany(migrator, COMPANY, (c) =>
      applySalesDecisions(c, {
        decisions: [
          {
            item: uSale.rev1,
            kind: "imported_sale",
            subject: uMain,
            outcome: "erased",
            gone: false,
            remind_on: null,
            reminded_for: null,
            decided_by: owner.id,
            decided_at: new Date().toISOString(),
            assignee: null,
            site: null,
          },
        ],
        groups: { [uMain]: uMain, [uDup]: uDup },
      }),
    );
    expect(notices.join("\n")).toContain(
      "1 sales erasure decision(s) were not applied because the contact is active with no open request in this copy; those sales remain visible.",
    );
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.sales_revisions where id in ($1,$2)",
          [uSale.rev1, uSale.rev2],
        )
      )[0]?.n,
    ).toBe(2);
  });

  it("restores active owner assignee and site on erased contact with kept sale, signals custody if missing, and keeps restored_open ahead of restored_kept", async () => {
    // B4: contact originally assigned to seller in backup, handed to owner who erases & keeps sale.
    const cB4 = await makeContact("Dario B4", milano, seller);
    // Assign to owner for the erasure decision.
    await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
      COMPANY,
      owner.id,
      cB4,
    ]);
    const sB4 = await makePaidOrder(cB4, "Ordine B4");
    expect((await personRights(business, COMPANY, owner, cB4, "erase"))?.review).toBe(true);
    const b4Item = await itemIdForRecord(cB4, sB4.quote);
    expect(
      await decidePurposeItem(business, COMPANY, owner, b4Item, "keep", "B4 motivo", "2030-07-01"),
    ).toBe(true);
    const snapB4 = await takeSnapshot();
    const b4Dec = snapB4.sales.decisions.find((d) => d.item === sB4.quote && d.subject === cB4);
    expect(b4Dec).toMatchObject({ assignee: owner.id, site: milano });

    // Rewind to backup where cB4 was still assigned to seller (giulia)!
    await rewindSubjects([cB4]);
    await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
      COMPANY,
      seller.id,
      cB4,
    ]);
    await runRestore(snapB4.replica, snapB4.state, snapB4.sales);

    // Owner MUST now be the assignee again, see the item in openPurposeErasures, and be able to rewrite!
    const b4Restored = (await openPurposeErasures(business, COMPANY, owner))
      .filter((e) => e.subject_id === cB4)
      .flatMap((e) => e.items);
    expect(b4Restored.length).toBe(1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        firstItem(b4Restored, "b4").id,
        "keep",
        "Riscritto",
      ),
    ).toBe(true);

    // When the erased contact already has an active non-technical owner in this copy,
    // a missing recorded live assignee does NOT emit a false custody notice.
    const activeOwnerNotice = await withCompany(migrator, COMPANY, (c) =>
      applySalesDecisions(c, {
        decisions: [
          {
            ...(b4Dec as SalesDecision),
            assignee: randomUUID(),
            site: milano,
          },
        ],
        groups: snapB4.sales.groups,
      }),
    );
    expect(activeOwnerNotice.some((n) => n.includes("stay in custody"))).toBe(false);

    // When the erased contact IS genuinely in technical custody and the recorded assignee
    // is missing in this copy, leave custody and emit the count-only notice.
    const techRow = (
      await sql<{ id: string }>("select id from weft_auth.users where technical limit 1")
    )[0];
    if (!techRow) throw new Error("missing technical holder");
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
        COMPANY,
        techRow.id,
        cB4,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    const missingOwnerNotice = await withCompany(migrator, COMPANY, (c) =>
      applySalesDecisions(c, {
        decisions: [
          {
            ...(b4Dec as SalesDecision),
            assignee: randomUUID(),
            site: milano,
          },
        ],
        groups: snapB4.sales.groups,
      }),
    );
    expect(missingOwnerNotice.join("\n")).toContain(
      "1 contact(s) with held sales have no active owner in this copy and stay in custody. Assign them first to decide.",
    );
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
        COMPANY,
        owner.id,
        cB4,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }

    // C3: backup taken BEFORE payment (order still open) + kept decision -> restored_open wins over restored_kept AND date stays!
    const cC3 = await makeContact("Fabio C3");
    const sC3 = await makePaidOrder(cC3, "Ordine C3", true);
    expect((await personRights(business, COMPANY, owner, cC3, "erase"))?.review).toBe(true);
    const c3Item = await itemIdForRecord(cC3, sC3.quote);
    expect(
      await decidePurposeItem(business, COMPANY, owner, c3Item, "keep", "C3 motivo", "2031-04-20"),
    ).toBe(true);
    const snapC3 = await takeSnapshot();

    // Rewind cC3 AND remove the payment (simulating backup taken before the order was paid!).
    await rewindSubjects([cC3]);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("delete from weft.payment_events where company_id=$1 and lineage=$2", [
        COMPANY,
        sC3.quote,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await runRestore(snapC3.replica, snapC3.state, snapC3.sales);

    const c3Restored = firstItem(
      (await openPurposeErasures(business, COMPANY, owner))
        .filter((e) => e.subject_id === cC3)
        .flatMap((e) => e.items),
      "c3 item",
    );
    expect(c3Restored).toMatchObject({
      outcome: "review",
      reason: "restored_open",
      remind: "2031-04-20",
    });
  });

  it("recovery state stays compatible with earlier releases, legacy snapshots work, and tampered or duplicate sales fail closed", async () => {
    const state = await withCompany(migrator, COMPANY, currentState);
    // D1: state has NO 'sales' section (exact 18 keys of 0186).
    expect("sales" in state).toBe(false);
    expect(() => checkState(state)).not.toThrow();
    // Legacy snapshot without sales (undefined): no-op.
    await expect(
      withCompany(migrator, COMPANY, (c) => applySalesDecisions(c, undefined)),
    ).resolves.toEqual([]);

    const valid: SalesDecision = {
      item: randomUUID(),
      kind: "sale",
      subject: randomUUID(),
      outcome: "kept",
      gone: false,
      remind_on: "2030-01-15",
      reminded_for: null,
      decided_by: owner.id,
      decided_at: new Date().toISOString(),
      assignee: null,
      site: null,
    };
    for (const bad of [
      null,
      "none",
      [valid],
      { decisions: [valid] },
      { decisions: [valid], groups: "bad" },
      { decisions: [valid], groups: { "not-a-uuid": valid.subject } },
      { decisions: [valid], groups: { [valid.subject]: "not-a-uuid" } },
      { decisions: [{ ...valid, gone: true }], groups: {} },
      { decisions: [{ ...valid, note: "secret reason" }], groups: {} },
      { decisions: [{ ...valid, resource: "PRV-2026/0001" }], groups: {} },
      { decisions: [{ ...valid, outcome: "review" }], groups: {} },
      { decisions: [{ ...valid, kind: "original" }], groups: {} },
      { decisions: [{ ...valid, remind_on: "2026-02-30" }], groups: {} },
      { decisions: [{ ...valid, reminded_for: "2026-02-30" }], groups: {} },
      { decisions: [{ ...valid, decided_at: "yesterday" }], groups: {} },
    ]) {
      expect(() => checkSalesDecisions(bad)).toThrow(
        "Missing or malformed list of sales decisions",
      );
    }
    // Contradictory / duplicate entries for the same (kind, item, subject) or kept+gone fail closed!
    expect(() =>
      checkSalesDecisions({
        decisions: [valid, { ...valid, outcome: "erased", gone: false }],
        groups: {},
      }),
    ).toThrow("Duplicate or contradictory sales decision");
    expect(() =>
      checkSalesDecisions({
        decisions: [valid, { ...valid, subject: randomUUID(), outcome: "erased", gone: true }],
        groups: {},
      }),
    ).toThrow("Duplicate or contradictory sales decision");
    await expect(
      withCompany(migrator, COMPANY, (c) =>
        applySalesDecisions(c, {
          decisions: [valid, { ...valid, outcome: "erased", gone: false }],
          groups: {},
        }),
      ),
    ).rejects.toThrow("Duplicate or contradictory sales decision");
  });

  it("sends one opaque reminder when due, never repeats after restore and rewrite if date is unchanged, resets on date move, and excludes out-of-site owner", async () => {
    const contact = await makeContact("Giulia Scadenza", milano);
    const sale = await makePaidOrder(contact, "Ordine scadenza");
    expect((await personRights(business, COMPANY, owner, contact, "erase"))?.review).toBe(true);
    const itemId = await itemIdForRecord(contact, sale.quote);

    expect(
      await decidePurposeItem(business, COMPANY, owner, itemId, "keep", "Motivo", "2099-12-31"),
    ).toBe(true);
    const futureView = firstItem(
      (await openPurposeErasures(business, COMPANY, owner))
        .filter((e) => e.subject_id === contact)
        .flatMap((e) => e.items),
      "future view",
    );
    expect(futureView.due).toBe(false);
    expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(0);

    // Set due date via remind_purpose_item -> due=true, sweep sends 1 opaque notice to owner only.
    await asViewer(business, COMPANY, owner, (c) =>
      c.query("select weft.remind_purpose_item($1, '2020-01-01'::date)", [itemId]),
    );
    const dueView = firstItem(
      (await openPurposeErasures(business, COMPANY, owner))
        .filter((e) => e.subject_id === contact)
        .flatMap((e) => e.items),
      "due view",
    );
    expect(dueView.due).toBe(true);
    expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(1);
    expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(0);

    const ownerBell = await readNotifications(business, COMPANY, owner);
    const dueNotices = ownerBell.rows.filter((n) => n.kind === "sales_review_due");
    expect(dueNotices.length).toBe(1);
    expect(JSON.stringify(dueNotices[0])).not.toMatch(/Giulia|Scadenza|PRV-/i);
    const otherBell = await readNotifications(business, COMPANY, otherOwner);
    expect(otherBell.rows.filter((n) => n.kind === "sales_review_due").length).toBe(0);

    // R1 restore check: snapshot carries reminded_for='2020-01-01'; after restore + rewrite without moving date, 0 duplicate notices!
    const snapR1 = await takeSnapshot();
    expect(snapR1.sales.decisions.find((d) => d.item === sale.quote)?.reminded_for).toBe(
      "2020-01-01",
    );
    await rewindSubjects([contact]);
    await runRestore(snapR1.replica, snapR1.state, snapR1.sales);
    const restoredId = await itemIdForRecord(contact, sale.quote);
    expect(
      await decidePurposeItem(business, COMPANY, owner, restoredId, "keep", "Motivo confermato"),
    ).toBe(true);
    expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(0);

    // Moving date to a new due date resets reminded_for and sends 1 new reminder.
    await asViewer(business, COMPANY, owner, (c) =>
      c.query("select weft.remind_purpose_item($1, '2020-02-01'::date)", [restoredId]),
    );
    expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(1);
    expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(0);

    // Sale is never erased automatically.
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          sale.quote,
        ])
      )[0]?.n,
    ).toBe(1);
  });

  it("preserves a sale kept by another person even when merge trees overlap in the backup, and lets the owner rewrite it", async () => {
    // Shared imported sale of A and B, plus a live third partner Z on another shared sale.
    const a = await makeContact("Coppia Unita A");
    const b = await makeContact("Coppia Unita B");
    const z = await makeContact("Partner Vivo Z");
    const sharedAB = await importMultiRevisionSale([a, b], "mrg-ab", "IMP-2020/701");
    const sharedAZ = await importMultiRevisionSale([a, z], "mrg-az", "IMP-2020/702");
    const ownZ = await importMultiRevisionSale([z], "mrg-z", "IMP-2020/703");

    // Live: A and B were merged, then unmerged; B keeps sharedAB until 2033-03-03, A erases sharedAB and keeps sharedAZ.
    await mergeContacts(business, COMPANY, owner, a, b);
    await unmergeContacts(business, COMPANY, owner, a, b);
    expect((await personRights(business, COMPANY, owner, b, "erase"))?.review).toBe(true);
    const itemB = await itemIdForRecord(b, sharedAB.rev1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        itemB,
        "keep",
        "Obbligo fiscale",
        "2033-03-03",
      ),
    ).toBe(true);
    expect((await personRights(business, COMPANY, owner, a, "erase"))?.review).toBe(true);
    const itemAab = await itemIdForRecord(a, sharedAB.rev1);
    const itemAaz = await itemIdForRecord(a, sharedAZ.rev1);
    expect(await decidePurposeItem(business, COMPANY, owner, itemAab, "erase", null)).toBe(true);
    expect(await decidePurposeItem(business, COMPANY, owner, itemAaz, "erase", null)).toBe(false);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        itemAaz,
        "keep",
        "Condivisa con Z",
        "2034-04-04",
      ),
    ).toBe(true);

    // Live verification: sharedAB + its payment remain intact.
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.sales_revisions where id in ($1,$2)",
          [sharedAB.rev1, sharedAB.rev2],
        )
      )[0]?.n,
    ).toBe(2);
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.payment_events where lineage=$1",
          [sharedAB.rev1],
        )
      )[0]?.n,
    ).toBe(1);

    const snap = await takeSnapshot();

    // Restore on BOTH a separate copy and a merged copy (A and B still merged in backup).
    for (const mergedInBackup of [false, true]) {
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         select company_id,kind,record_id,$4,origin,label,restricted from weft.record_subjects
         where company_id=$1 and kind='sales_revision' and record_id in ($2,$3) and subject_id=$5
         on conflict do nothing`,
        [COMPANY, sharedAB.rev1, sharedAB.rev2, a, b],
      );
      await rewindSubjects([a, b], true);
      if (mergedInBackup) {
        await mergeContacts(business, COMPANY, owner, a, b);
      }
      await runRestore(snap.replica, snap.state, snap.sales);

      // Sale and payment MUST still exist (never destroyed by A's erase)!
      expect(
        (
          await sql<{ n: number }>(
            "select count(*)::int n from weft.sales_revisions where id in ($1,$2)",
            [sharedAB.rev1, sharedAB.rev2],
          )
        )[0]?.n,
      ).toBe(2);
      expect(
        (
          await sql<{ n: number }>(
            "select count(*)::int n from weft.payment_events where lineage=$1",
            [sharedAB.rev1],
          )
        )[0]?.n,
      ).toBe(1);

      // Owner can read and rewrite the kept item of B (after assigning/unmerging if the living contact stayed in custody).
      if (mergedInBackup) {
        await admin.query(
          "update weft.contacts set assignee=$1 where company_id=$2 and id in ($3,$4)",
          [owner.id, COMPANY, a, b],
        );
        await unmergeContacts(business, COMPANY, owner, a, b);
      }
      const restoredB = (
        await sql<{ id: string }>(
          "select id from weft.purpose_erasure_items where company_id=$1 and record_id=$2 and outcome in ('review','kept') limit 1",
          [COMPANY, sharedAB.rev1],
        )
      )[0]?.id;
      expect(restoredB).toBeTruthy();
      if (!restoredB) throw new Error("missing restoredB");
      expect(
        await readRetainedSale(business, COMPANY, owner, restoredB, "Verifica"),
      ).not.toBeNull();
      expect(
        await decidePurposeItem(
          business,
          COMPANY,
          owner,
          restoredB,
          "keep",
          "Confermato",
          "2033-03-03",
        ),
      ).toBe(true);

      // Live partner Z stays alive and still sees sharedAZ and ownZ.
      expect(
        (
          await asViewer(business, COMPANY, owner, (c) =>
            c.query("select * from weft.sales_history($1,null)", [ownZ.rev1]),
          )
        ).rows.length,
      ).toBeGreaterThan(0);
      expect(
        (
          await asViewer(business, COMPANY, owner, (c) =>
            c.query("select * from weft.sales_history($1,null)", [sharedAZ.rev1]),
          )
        ).rows.length,
      ).toBeGreaterThan(0);
    }
  });

  it("preserves both imported and native sales kept by another person across pre-merge, merged, and post-keep copies", async () => {
    // 1. Imported sale on Dup: Main+Dup merged -> Main keeps Dup's imported sale -> unmerge -> Dup erases.
    const main = await makeContact("Fusione Main");
    const dup = await makeContact("Fusione Dup");
    const mainNative = await makePaidOrder(main, "Ordine Main");
    const dupImp = await importMultiRevisionSale([dup], "fus-dup", "IMP-2020/710");

    await mergeContacts(business, COMPANY, owner, main, dup);
    expect((await personRights(business, COMPANY, owner, main, "erase", 2))?.review).toBe(true);
    const mainDupImp = await itemIdForRecord(main, dupImp.rev1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        mainDupImp,
        "keep",
        "Conserva imp",
        "2031-01-01",
      ),
    ).toBe(true);

    await unmergeContacts(business, COMPANY, owner, main, dup);
    expect((await personRights(business, COMPANY, owner, dup, "erase"))?.review).toBe(true);
    const dupImpItem = await itemIdForRecord(dup, dupImp.rev1);
    expect(await decidePurposeItem(business, COMPANY, owner, dupImpItem, "erase", null)).toBe(true);

    const mainOwnItem = await itemIdForRecord(main, mainNative.quote);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        mainOwnItem,
        "keep",
        "Conserva main",
        "2030-01-01",
      ),
    ).toBe(true);

    // Live state: dupImp STILL EXISTS (held by Main's kept item).
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
          dupImp.rev1,
        ])
      )[0]?.n,
    ).toBe(1);

    const snap = await takeSnapshot();

    // Test restore from pre-merge copy and merged copy.
    for (const mergedInBackup of [false, true]) {
      // Re-attach dup to dupImp as in the backup taken before dup's live erase detached it.
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         values ($1,'sales_revision',$2,$4,'import','buyer',false),
                ($1,'sales_revision',$3,$4,'import','buyer',false)
         on conflict do nothing`,
        [COMPANY, dupImp.rev1, dupImp.rev2, dup],
      );
      await rewindSubjects([main, dup], true);
      if (mergedInBackup) {
        await admin.query("set session_replication_role = replica");
        try {
          await admin.query(
            "update weft.contacts set merged_into=$1 where company_id=$2 and id=$3",
            [main, COMPANY, dup],
          );
        } finally {
          await admin.query("set session_replication_role = origin");
        }
      }
      await runRestore(snap.replica, snap.state, snap.sales);

      expect(
        (
          await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
            dupImp.rev1,
          ])
        )[0]?.n,
      ).toBe(1);

      // Both pre-merge and merged copies carry Main's review date (2031-01-01) and restored_kept on the item holding dupImp.
      const heldItem = (
        await sql<{ id: string; outcome: string; reason: string | null; remind_on: string | null }>(
          "select id, outcome, reason, remind_on::text from weft.purpose_erasure_items where company_id=$1 and record_id=$2 and outcome in ('review','kept') limit 1",
          [COMPANY, dupImp.rev1],
        )
      )[0];
      expect(heldItem).toMatchObject({
        outcome: "review",
        reason: "restored_kept",
        remind_on: "2031-01-01",
      });
      if (!heldItem) throw new Error("missing heldItem");
      expect(
        await decidePurposeItem(
          business,
          COMPANY,
          owner,
          heldItem.id,
          "keep",
          "Riscritto imp",
          "2031-01-01",
        ),
      ).toBe(true);
    }

    // 2. Native sale: buyer owns paid native order, another person has a kept decision on that native sale ->
    // even when buyer's erased decision is newer and contacts are merged in backup, restore never destroys it!
    const natBuyer = await makeContact("Nativa Compratore");
    const natOther = await makeContact("Nativa Partner");
    const natSale = await makePaidOrder(natBuyer, "Ordine nativo protetto");
    await mergeContacts(business, COMPANY, owner, natBuyer, natOther);
    expect((await personRights(business, COMPANY, owner, natBuyer, "erase", 2))?.review).toBe(true);
    const natBuyerItem = await itemIdForRecord(natBuyer, natSale.quote);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        natBuyerItem,
        "keep",
        "Motivo nativo",
        "2032-06-01",
      ),
    ).toBe(true);
    const natSnap = await takeSnapshot();
    const natWithConflictingErase: SalesRecovery = {
      decisions: [
        ...natSnap.sales.decisions,
        {
          item: natSale.quote,
          kind: "sale",
          subject: natOther,
          outcome: "erased",
          gone: false,
          remind_on: null,
          reminded_for: null,
          decided_by: owner.id,
          decided_at: new Date(Date.now() + 60_000).toISOString(),
          assignee: null,
          site: null,
        },
      ],
      groups: natSnap.sales.groups,
    };
    await rewindSubjects([natBuyer, natOther], false);
    const { notices: natNotices } = await runRestore(
      natSnap.replica,
      natSnap.state,
      natWithConflictingErase,
    );
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          natSale.quote,
        ])
      )[0]?.n,
    ).toBe(1);
    expect(natNotices.some((n) => n.includes("stay locked"))).toBe(true);
    const restoredNat = await itemIdForRecord(natBuyer, natSale.quote);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        restoredNat,
        "keep",
        "Confermato nativo",
        "2032-06-01",
      ),
    ).toBe(true);
  });

  it("clears earlier kept trace rows when a later merged erase truly destroys a sale, so restore erases it again", async () => {
    const main = await makeContact("Distruzione Main");
    const dup = await makeContact("Distruzione Dup");
    const dupImp1 = await importMultiRevisionSale([dup], "dest-imp-1", "IMP-2020/720");
    const dupImp2 = await importMultiRevisionSale([dup], "dest-imp-2", "IMP-2020/721");

    // Dup keeps dupImp1 while dupImp2 stays in review (so Dup stays live and can merge into Main).
    expect((await personRights(business, COMPANY, owner, dup, "erase"))?.review).toBe(true);
    const d1 = await itemIdForRecord(dup, dupImp1.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, d1, "keep", "Prima imp", "2032-02-02"),
    ).toBe(true);

    // Merge Dup into Main, then Main's erase truly destroys dupImp1 in live.
    await mergeContacts(business, COMPANY, owner, main, dup);
    expect((await personRights(business, COMPANY, owner, main, "erase", 2))?.review).toBe(true);
    const mImp = (
      await sql<{ id: string }>(
        "select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id where i.company_id=$1 and i.record_id=$2 and i.outcome in ('review','kept') order by (e.subject_id=$3) desc limit 1",
        [COMPANY, dupImp1.rev1, main],
      )
    )[0]?.id;
    if (!mImp) throw new Error("missing mImp");
    expect(await decidePurposeItem(business, COMPANY, owner, mImp, "erase", null)).toBe(true);
    const d2 = (
      await sql<{ id: string }>(
        "select id from weft.purpose_erasure_items where company_id=$1 and record_id=$2 and outcome='review' limit 1",
        [COMPANY, dupImp2.rev1],
      )
    )[0]?.id;
    if (!d2) throw new Error("missing d2");
    expect(
      await decidePurposeItem(business, COMPANY, owner, d2, "keep", "Resta", "2032-03-03"),
    ).toBe(true);

    // Live: dupImp1 is truly gone, and NO 'kept' trace row remains for it!
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
          dupImp1.rev1,
        ])
      )[0]?.n,
    ).toBe(0);
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.sales_erasure_decisions where company_id=$1 and record_id=$2 and outcome='kept'",
          [COMPANY, dupImp1.rev1],
        )
      )[0]?.n,
    ).toBe(0);

    const snap = await takeSnapshot();
    expect(
      snap.sales.decisions.filter((s) => s.item === dupImp1.rev1 && s.outcome === "kept"),
    ).toEqual([]);
  });

  it("reports separate notices for locked vs visible unapplied sales, and clears note, date, and resource on erased items", async () => {
    // 1. Live contact with no open request: decision is reported as unapplied/visible, never as locked.
    const liveContact = await makeContact("Vivo Senza Richiesta");
    const liveSale = await makePaidOrder(liveContact, "Ordine vivo");
    const liveNotices = await withCompany(migrator, COMPANY, async (c) =>
      applySalesDecisions(c, {
        decisions: [
          {
            item: liveSale.quote,
            kind: "sale",
            subject: liveContact,
            outcome: "erased",
            gone: false,
            remind_on: null,
            reminded_for: null,
            decided_by: owner.id,
            decided_at: new Date().toISOString(),
            assignee: null,
            site: null,
          },
        ],
        groups: { ...(await currentSalesDecisions(c)).groups, [liveContact]: liveContact },
      }),
    );
    expect(liveNotices).toContain(
      "1 sales erasure decision(s) were not applied because the contact is active with no open request in this copy; those sales remain visible.",
    );
    expect(liveNotices.some((n) => n.includes("could not be applied automatically"))).toBe(false);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          liveSale.quote,
        ])
      )[0]?.n,
    ).toBe(1);

    // 2. Unmerged live duplicate after merged request kept its sale: post-unmerge restore reports unapplied (visible), not locked.
    const g5Main = await makeContact("Visibile Main");
    const g5Dup = await makeContact("Visibile Dup");
    const g5MainSale = await makePaidOrder(g5Main, "Ordine G5 Main");
    const g5DupImp = await importMultiRevisionSale([g5Dup], "g5-dup", "IMP-2020/730");
    await mergeContacts(business, COMPANY, owner, g5Main, g5Dup);
    expect((await personRights(business, COMPANY, owner, g5Main, "erase", 2))?.review).toBe(true);
    const g5ImpItem = await itemIdForRecord(g5Main, g5DupImp.rev1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        g5ImpItem,
        "keep",
        "Motivo G5",
        "2031-01-01",
      ),
    ).toBe(true);
    await unmergeContacts(business, COMPANY, owner, g5Main, g5Dup);
    const g5MainItem = await itemIdForRecord(g5Main, g5MainSale.quote);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        g5MainItem,
        "keep",
        "Motivo Main",
        "2030-01-01",
      ),
    ).toBe(true);
    const g5Snap = await takeSnapshot();

    // Post-unmerge backup: g5Dup is alive and unmerged while g5Main still carries the earlier item on g5DupImp.
    const g5ScopedSales: SalesRecovery = {
      decisions: g5Snap.sales.decisions.filter((s) => s.subject === g5Main || s.subject === g5Dup),
      groups: g5Snap.sales.groups,
    };
    const g5Notices = await withCompany(migrator, COMPANY, (c) =>
      applySalesDecisions(c, g5ScopedSales),
    );
    expect(g5Notices.some((n) => n.includes("remain visible"))).toBe(true);
    expect(g5Notices.some((n) => n.includes("could not be applied automatically"))).toBe(false);

    // 3. Erased sale restored from a backup that had a written note/date/resource leaves no note, date, or resource behind.
    const h6Contact = await makeContact("Pulizia Voce");
    const h6Sale = await makePaidOrder(h6Contact, "Ordine pulizia");
    const h6Sale2 = await makePaidOrder(h6Contact, "Ordine pulizia 2");
    const h6Imp = await importMultiRevisionSale([h6Contact], "h6-imp", "IMP-2020/731");
    expect((await personRights(business, COMPANY, owner, h6Contact, "erase"))?.review).toBe(true);
    const h6SaleItem = await itemIdForRecord(h6Contact, h6Sale.quote);
    const h6Sale2Item = await itemIdForRecord(h6Contact, h6Sale2.quote);
    const h6ImpItem = await itemIdForRecord(h6Contact, h6Imp.rev1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        h6SaleItem,
        "keep",
        "Motivo segreto H6",
        "2030-01-01",
      ),
    ).toBe(true);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        h6Sale2Item,
        "keep",
        "Motivo segreto backup",
        "2030-01-01",
      ),
    ).toBe(true);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        h6ImpItem,
        "keep",
        "Resta imp",
        "2031-01-01",
      ),
    ).toBe(true);
    // Erase h6Sale live, keep h6Sale2 in backup with written note/date/resource, then apply external erase for h6Sale2.
    expect(await decidePurposeItem(business, COMPANY, owner, h6SaleItem, "erase", null)).toBe(true);
    const h6Snap = await takeSnapshot();
    await withCompany(migrator, COMPANY, (c) =>
      applySalesDecisions(c, {
        decisions: [
          ...h6Snap.sales.decisions.filter(
            (s) => s.subject === h6Contact && s.item !== h6Sale2.quote,
          ),
          {
            item: h6Sale2.quote,
            kind: "sale",
            subject: h6Contact,
            outcome: "erased",
            gone: true,
            remind_on: null,
            reminded_for: null,
            decided_by: owner.id,
            decided_at: new Date(Date.now() + 60_000).toISOString(),
            assignee: null,
            site: null,
          },
        ],
        groups: h6Snap.sales.groups,
      }),
    );
    // Sale is gone and the erased item left no note, remind_on, or resource in purpose_erasure_items!
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          h6Sale2.quote,
        ])
      )[0]?.n,
    ).toBe(0);
    expect(
      await sql<{ note: string | null; remind_on: string | null; resource: string | null }>(
        "select note, remind_on::text, resource from weft.purpose_erasure_items where company_id=$1 and record_id=$2",
        [COMPANY, h6Sale2.quote],
      ),
    ).toEqual([]);
  });

  it("never reassigns a living merge root in custody, detaches original file links cleanly, and preserves erased merge people on pre-merge restore", async () => {
    // 1. Living root in Torino in custody stays in custody in Torino (never moved to Milano or given to Milano owner).
    const torinoRoot = await makeContact("Radice Viva Torino", torino);
    const milanoDup = await makeContact("Duplicato Milano", milano);
    const dupSale = await importMultiRevisionSale([milanoDup], "k9-dup", "IMP-2020/740");
    await mergeContacts(business, COMPANY, owner, torinoRoot, milanoDup);
    await unmergeContacts(business, COMPANY, owner, torinoRoot, milanoDup);
    // Simulate torinoRoot reassigned to a salesperson hired after the backup (in Torino).
    const rolesList = await readRoles(business, COMPANY, owner);
    const salesRole = rolesList.find((r) => r.readyKey === "sales");
    if (!salesRole) throw new Error("missing sales role");
    const nuovo = await createPerson(
      business,
      COMPANY,
      owner,
      { name: "Nuovo Torino", email: "nuovo.torino@example.test" },
      async () => "x",
    );
    await setPersonRoles(business, COMPANY, owner, nuovo, [salesRole.id]);
    await setPersonSites(business, COMPANY, owner, nuovo, [torino]);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("update weft.contacts set assignee=$1 where company_id=$2 and id=$3", [
        nuovo,
        COMPANY,
        torinoRoot,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    expect((await personRights(business, COMPANY, owner, milanoDup, "erase"))?.review).toBe(true);
    const dupSaleItem = await itemIdForRecord(milanoDup, dupSale.rev1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        dupSaleItem,
        "keep",
        "Motivo D",
        "2031-01-01",
      ),
    ).toBe(true);
    const k9Snap = await takeSnapshot();
    const k9Sales: SalesRecovery = {
      decisions: k9Snap.sales.decisions.filter((s) => s.subject === milanoDup),
      groups: k9Snap.sales.groups,
    };

    // Simulate backup taken BEFORE nuovo existed and while torinoRoot & milanoDup were merged.
    await rewindSubjects([milanoDup], true);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("update weft.contacts set assignee=$1 where company_id=$2 and id=$3", [
        owner.id,
        COMPANY,
        torinoRoot,
      ]);
      await admin.query("delete from weft.user_sites where company_id=$1 and user_id=$2", [
        COMPANY,
        nuovo,
      ]);
      await admin.query("delete from weft.user_roles where company_id=$1 and user_id=$2", [
        COMPANY,
        nuovo,
      ]);
      await admin.query("delete from weft_auth.users where id=$1", [nuovo]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await mergeContacts(business, COMPANY, owner, torinoRoot, milanoDup);
    const holderId = (
      await sql<{ id: string }>("select id from weft_auth.users where technical limit 1")
    )[0]?.id;
    if (!holderId) throw new Error("missing technical holder");
    const { notices: k9Notices } = await runRestore(k9Snap.replica, k9Snap.state, k9Sales);
    const rootAfter = (
      await sql<{ assignee: string; site_id: string; erased_at: string | null }>(
        "select assignee, site_id, erased_at from weft.contacts where id=$1",
        [torinoRoot],
      )
    )[0];
    // Root stays in Torino in custody; Milano seller/owner does not steal it; merged custody notice is emitted.
    expect(rootAfter).toEqual({ assignee: holderId, site_id: torino, erased_at: null });
    expect(await readContact(business, COMPANY, seller, torinoRoot)).toBeNull();
    expect(
      k9Notices.some((n) =>
        n.includes(
          "stay in custody and cannot be assigned while merged. Unmerge them first, then assign them to decide.",
        ),
      ),
    ).toBe(true);
    // Unmerging leaves torinoRoot in Torino in custody; assigning milanoDup to owner lets owner decide on its kept sale.
    await unmergeContacts(business, COMPANY, owner, torinoRoot, milanoDup);
    await admin.query("update weft.contacts set assignee=$1 where company_id=$2 and id=$3", [
      owner.id,
      COMPANY,
      milanoDup,
    ]);
    const k9Item = await itemIdForRecord(milanoDup, dupSale.rev1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        k9Item,
        "keep",
        "Dopo separazione",
        "2031-01-01",
      ),
    ).toBe(true);

    // 2. Detaching an erased partner also removes their 'asset' link to linked originals so their erasure settles.
    const fA = await makeContact("File Coppia A");
    const fB = await makeContact("File Coppia B");
    const fSale = await importMultiRevisionSale([fA, fB], "k11-sale", "IMP-2020/741");
    const pdfBytes = Buffer.from("%PDF-1.7\n% k11 original\n%%EOF\n");
    const assetSess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "private_assets",
      batchKey: "b-k11-asset",
    });
    try {
      await importAsset(business, COMPANY, owner, assetSess, {
        sourceTable: "files",
        sourceKey: "k11-orig-1",
        authorId: owner.id,
        createdAt: "2019-11-02T08:00:00Z",
        subjects: [fA, fB],
        purpose: "operational",
        displayName: "orig-k11.pdf",
        sha256: createHash("sha256").update(pdfBytes).digest("hex"),
        bytes: pdfBytes,
        salesRevisionId: fSale.rev2,
      } as never);
    } finally {
      await closeImportSession(business, COMPANY, owner, assetSess, "completed");
    }
    await mergeContacts(business, COMPANY, owner, fA, fB);
    await unmergeContacts(business, COMPANY, owner, fA, fB);
    expect((await personRights(business, COMPANY, owner, fB, "erase"))?.review).toBe(true);
    const fBItem = await itemIdForRecord(fB, fSale.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, fBItem, "keep", "B tiene", "2033-03-03"),
    ).toBe(true);
    expect((await personRights(business, COMPANY, owner, fA, "erase"))?.review).toBe(true);
    const fAItem = await itemIdForRecord(fA, fSale.rev1);
    expect(await decidePurposeItem(business, COMPANY, owner, fAItem, "erase", null)).toBe(true);
    const k11Snap = await takeSnapshot();
    const k11Sales: SalesRecovery = {
      decisions: k11Snap.sales.decisions.filter((s) => s.subject === fA || s.subject === fB),
      groups: k11Snap.sales.groups,
    };

    // Re-attach fA to both sales_revision and asset as in merged backup, restore, then unmerge and resolve fA.
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       select company_id,kind,record_id,$4,origin,label,restricted from weft.record_subjects
       where company_id=$1 and subject_id=$5
         and ((kind='sales_revision' and record_id in ($2,$3))
           or (kind='asset' and record_id in (select id from weft.private_assets where company_id=$1 and sales_revision_id in ($2,$3))))
       on conflict do nothing`,
      [COMPANY, fSale.rev1, fSale.rev2, fA, fB],
    );
    await rewindSubjects([fA, fB], true);
    await mergeContacts(business, COMPANY, owner, fA, fB);
    await runRestore(k11Snap.replica, k11Snap.state, k11Sales);
    // fA has zero remaining sales_revision OR asset links on fSale, while fB keeps both!
    const fALinks = (
      await sql<{ n: number }>(
        `select count(*)::int n from weft.record_subjects
         where company_id=$1 and subject_id=$2
           and ((kind='sales_revision' and record_id in ($3,$4))
             or (kind='asset' and record_id in (select id from weft.private_assets where company_id=$1 and sales_revision_id in ($3,$4))))`,
        [COMPANY, fA, fSale.rev1, fSale.rev2],
      )
    )[0]?.n;
    expect(fALinks).toBe(0);
    await admin.query(
      "update weft.contacts set assignee=$1 where company_id=$2 and id in ($3,$4)",
      [owner.id, COMPANY, fA, fB],
    );
    await unmergeContacts(business, COMPANY, owner, fA, fB);
    const fAResolved = await personRights(business, COMPANY, owner, fA, "resolve");
    expect(fAResolved?.review).toBe(false);
    expect(
      (
        await sql<{ e: string | null }>("select erased_at::text e from weft.contacts where id=$1", [
          fA,
        ])
      )[0]?.e,
    ).not.toBeNull();

    // 3. Pre-merge backup where Main and Dup were merged and erased together: collection preserves erased Dup in people!
    const k12Main = await makeContact("PreUnione Main");
    const k12Dup = await makeContact("PreUnione Dup");
    const k12MainSale = await makePaidOrder(k12Main, "Ordine K12 Main");
    const k12DupImp = await importMultiRevisionSale([k12Dup], "k12-dup", "IMP-2020/742");
    await mergeContacts(business, COMPANY, owner, k12Main, k12Dup);
    expect((await personRights(business, COMPANY, owner, k12Main, "erase", 2))?.review).toBe(true);
    const k12MItem = await itemIdForRecord(k12Main, k12MainSale.quote);
    const k12DItem = await itemIdForRecord(k12Main, k12DupImp.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, k12MItem, "keep", "M1", "2030-01-01"),
    ).toBe(true);
    expect(
      await decidePurposeItem(business, COMPANY, owner, k12DItem, "keep", "M2", "2031-01-01"),
    ).toBe(true);
    const k12Snap = await takeSnapshot();
    const k12Sales: SalesRecovery = {
      decisions: k12Snap.sales.decisions.filter(
        (s) => s.subject === k12Main || s.subject === k12Dup,
      ),
      groups: k12Snap.sales.groups,
    };

    // Rewind to PRE-MERGE backup (clearMerge=true), then restore!
    await rewindSubjects([k12Main, k12Dup], true);
    const { notices: k12Notices } = await runRestore(k12Snap.replica, k12Snap.state, k12Sales);
    expect(k12Notices.some((n) => n.includes("remain visible"))).toBe(false);

    // Owner sees k12DupImp with 2031-01-01 and restored_kept, can read it, keep it, AND erase it!
    const restoredK12Dup = (
      await sql<{ id: string; reason: string | null; remind_on: string | null }>(
        "select id, reason, remind_on::text from weft.purpose_erasure_items where company_id=$1 and record_id=$2 and outcome='review' limit 1",
        [COMPANY, k12DupImp.rev1],
      )
    )[0];
    expect(restoredK12Dup).toMatchObject({ reason: "restored_kept", remind_on: "2031-01-01" });
    if (!restoredK12Dup) throw new Error("missing restoredK12Dup");
    expect(
      await readRetainedSale(business, COMPANY, owner, restoredK12Dup.id, "Verifica K12"),
    ).not.toBeNull();
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        restoredK12Dup.id,
        "keep",
        "Riscritto K12",
        "2031-01-01",
      ),
    ).toBe(true);
    expect(
      await decidePurposeItem(business, COMPANY, owner, restoredK12Dup.id, "erase", null),
    ).toBe(true);
  });

  it("never erases an unconfirmed merged living contact on restore across outcomes, sale kinds, and UUID orders", async () => {
    const makeOrderedPair = async (prefix: string, firstSmaller: boolean) => {
      for (let i = 0; i < 64; i++) {
        const a = await createContact(business, COMPANY, owner, {
          kind: "person",
          name: `${prefix} Mario ${i}`,
          phone: "+39 02 555 0101",
          siteId: milano,
        });
        const b = await createContact(business, COMPANY, owner, {
          kind: "person",
          name: `${prefix} Dina ${i}`,
          phone: "+39 02 555 0102",
          siteId: milano,
        });
        if (a < b === firstSmaller) return [a, b] as const;
      }
      throw new Error("could not generate ordered UUID pair");
    };

    for (const variant of [
      {
        label: "erased-imported-asc",
        firstSmaller: true,
        native: false,
        keep: false,
        dinaOpen: false,
      },
      {
        label: "erased-imported-desc",
        firstSmaller: false,
        native: false,
        keep: false,
        dinaOpen: false,
      },
      { label: "kept-native-asc", firstSmaller: true, native: true, keep: true, dinaOpen: false },
      {
        label: "erased-native-dina-open-desc",
        firstSmaller: false,
        native: true,
        keep: false,
        dinaOpen: true,
      },
    ]) {
      const [mario, dina] = await makeOrderedPair(variant.label, variant.firstSmaller);
      const marioImp = variant.native
        ? null
        : await importMultiRevisionSale([mario], `imp-${variant.label}`, `IMP-${variant.label}`);
      const marioSaleId = variant.native
        ? (await makePaidOrder(mario, `Ordine ${variant.label}`)).quote
        : (marioImp as { rev1: string; rev2: string }).rev1;
      const dinaSaleId = variant.dinaOpen
        ? (await importMultiRevisionSale([dina], `dina-${variant.label}`, `IMP-D-${variant.label}`))
            .rev1
        : null;

      // Capture imported sale rows as they exist in the backup before live erasure purges them.
      const savedRevs =
        !variant.native && !variant.keep && marioImp
          ? await sql<{ row: unknown }>(
              "select to_jsonb(r) as row from weft.sales_revisions r where r.company_id=$1 and r.id in ($2,$3) order by r.revision",
              [COMPANY, marioImp.rev1, marioImp.rev2],
            )
          : [];

      // Merge before backup; unmerge in live; Mario requests erasure and owner decides.
      await mergeContacts(business, COMPANY, owner, mario, dina);
      await unmergeContacts(business, COMPANY, owner, mario, dina);

      expect((await personRights(business, COMPANY, owner, mario, "erase"))?.review).toBe(true);
      const mItem = await itemIdForRecord(mario, marioSaleId);
      if (variant.keep) {
        expect(
          await decidePurposeItem(business, COMPANY, owner, mItem, "keep", "Fiscale", "2031-05-01"),
        ).toBe(true);
      } else {
        expect(await decidePurposeItem(business, COMPANY, owner, mItem, "erase", null)).toBe(true);
      }
      if (variant.dinaOpen && dinaSaleId) {
        expect((await personRights(business, COMPANY, owner, dina, "erase"))?.review).toBe(true);
      }
      const snap = await takeSnapshot();
      const subSales: SalesRecovery = {
        decisions: snap.sales.decisions.filter((s) => s.subject === mario || s.subject === dina),
        groups: snap.sales.groups,
      };

      // Rewind to merged backup (Dina genuinely merged into Mario, and Mario's sale still present) and restore!
      await rewindSubjects([mario, dina], true);
      await admin.query("set session_replication_role = replica");
      try {
        for (const rev of savedRevs) {
          await admin.query(
            `insert into weft.sales_revisions(company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload,label)
             select company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload,label
             from jsonb_populate_record(null::weft.sales_revisions, $1::jsonb) on conflict do nothing`,
            [JSON.stringify(rev.row)],
          );
          const revId = (rev.row as { id: string }).id;
          await admin.query(
            `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
             values($1,'sales_revision',$2,$3,'import','buyer',false) on conflict do nothing`,
            [COMPANY, revId, mario],
          );
        }
      } finally {
        await admin.query("set session_replication_role = origin");
      }
      await mergeContacts(business, COMPANY, owner, mario, dina);

      const { notices } = await runRestore(snap.replica, snap.state, subSales);
      expect(notices.some((n) => n.includes("Unmerge the contacts first"))).toBe(true);
      expect(notices.join("\n")).not.toContain("Dina");
      expect(notices.join("\n")).not.toContain("Mario");

      // Periodic sweep runs with NO human action: Dina MUST stay alive with name and phone intact!
      await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));
      const dinaRow = (
        await sql<{ name: string | null; erased_at: string | null; phones: number }>(
          `select c.name, c.erased_at::text,
            (select count(*)::int from weft.contact_channels ch
              where ch.company_id=c.company_id and ch.contact_id in ($2,$3) and ch.value like '%0102') phones
           from weft.contacts c where c.company_id=$1 and c.id=$2`,
          [COMPANY, dina, mario],
        )
      )[0];
      expect(dinaRow?.erased_at).toBeNull();
      expect(dinaRow?.name).toContain("Dina");
      expect(dinaRow?.phones).toBeGreaterThan(0);

      // Even if owner assigns Mario and rewrites Mario's kept reason without unmerging first, Dina STILL stays alive!
      if (variant.keep) {
        const mRow = (
          await sql<{ assignee: string }>(
            "select assignee from weft.contacts where company_id=$1 and id=$2",
            [COMPANY, mario],
          )
        )[0];
        if (mRow && mRow.assignee !== owner.id) {
          await handOverContact(business, COMPANY, owner, mario, {
            from: mRow.assignee,
            to: owner.id,
            reason: "given",
          } as never);
        }
        const marioReview = (
          await sql<{ id: string }>(
            `select i.id from weft.purpose_erasure_items i
             join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
             where i.company_id=$1 and e.subject_id=$2 and i.record_id=$3 and i.outcome='review' limit 1`,
            [COMPANY, mario, marioSaleId],
          )
        )[0];
        if (!marioReview) throw new Error("missing marioReview");
        expect(
          await decidePurposeItem(
            business,
            COMPANY,
            owner,
            marioReview.id,
            "keep",
            "Riscritto prima di separare",
            "2031-05-01",
          ),
        ).toBe(true);
        const dinaAfterKeep = (
          await sql<{ erased_at: string | null }>(
            "select erased_at::text from weft.contacts where company_id=$1 and id=$2",
            [COMPANY, dina],
          )
        )[0];
        expect(dinaAfterKeep?.erased_at).toBeNull();
      }

      if (variant.dinaOpen) {
        const dinaPending = (
          await withCompany(migrator, COMPANY, (c) =>
            c.query<{ p: boolean }>("select weft.rights_pending($1) p", [dina]),
          )
        ).rows[0]?.p;
        expect(dinaPending).toBe(true);
      }

      // After unmerging, Mario's erasure finishes cleanly while Dina stays alive (and Dina's open request stays open)!
      await unmergeContacts(business, COMPANY, owner, mario, dina);
      await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));
      if (variant.native && !variant.keep) {
        const mRow = (
          await sql<{ assignee: string }>(
            "select assignee from weft.contacts where company_id=$1 and id=$2",
            [COMPANY, mario],
          )
        )[0];
        if (mRow && mRow.assignee !== owner.id) {
          await handOverContact(business, COMPANY, owner, mario, {
            from: mRow.assignee,
            to: owner.id,
            reason: "given",
          } as never);
        }
        await personRights(business, COMPANY, owner, mario, "resolve", 1);
      }
      const finalRows = await sql<{ id: string; erased_at: string | null }>(
        "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
        [COMPANY, [mario, dina]],
      );
      expect(finalRows.find((r) => r.id === mario)?.erased_at).not.toBeNull();
      expect(finalRows.find((r) => r.id === dina)?.erased_at).toBeNull();
      if (variant.dinaOpen) {
        const dinaStillPending = (
          await withCompany(migrator, COMPANY, (c) =>
            c.query<{ p: boolean }>("select weft.rights_pending($1) p", [dina]),
          )
        ).rows[0]?.p;
        expect(dinaStillPending).toBe(true);
      }
    }
  });

  it("prunes stale unmerged review items on restore with or without sales decisions, guards retained_sale_view, and deletes live unmerged sales without leaving orphans", async () => {
    // 1. Stale review item on unmerged backup: pruned on restore BOTH with and without sales decisions!
    for (const omitSales of [false, true]) {
      const m = await makeContact(`Stale Main ${omitSales ? "nosales" : "sales"}`);
      const d = await makeContact(`Stale Dup ${omitSales ? "nosales" : "sales"}`);
      const dSale = await importMultiRevisionSale(
        [d],
        `stale-d-${omitSales ? "1" : "2"}`,
        `IMP-STALE-${omitSales ? "1" : "2"}`,
      );
      await mergeContacts(business, COMPANY, owner, m, d);
      expect((await personRights(business, COMPANY, owner, m, "erase", 2))?.review).toBe(true);
      await unmergeContacts(business, COMPANY, owner, m, d);

      // Verify retained_sale_view refuses Main's owner on Dup's stale review item even before restore!
      const staleBefore = (
        await sql<{ id: string }>(
          `select i.id from weft.purpose_erasure_items i
           join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
           where i.company_id=$1 and e.subject_id=$2 and i.record_id=$3 limit 1`,
          [COMPANY, m, dSale.rev1],
        )
      )[0];
      if (!staleBefore) throw new Error("missing staleBefore");
      expect(
        await readRetainedSale(business, COMPANY, owner, staleBefore.id, "Check stale"),
      ).toBeNull();

      // Snapshot the live resolution (Main resolves and is erased; Dup stays alive).
      const backupErasures = await sql<{ id: string; people: string[] | null }>(
        "select id, people from weft.purpose_erasures where company_id=$1 and subject_id=$2 and plugin is null and purpose='*'",
        [COMPANY, m],
      );
      expect((await personRights(business, COMPANY, owner, m, "resolve", 1))?.review).toBe(false);
      const snap = await takeSnapshot();
      const subSales: SalesRecovery = {
        decisions: snap.sales.decisions.filter((s) => s.subject === m || s.subject === d),
        groups: snap.sales.groups,
      };

      // Rewind to the unmerged-but-open backup state where Main's erasure still holds Dup's stale review item.
      await rewindSubjects([m], false);
      await admin.query("set session_replication_role = replica");
      try {
        const eid = backupErasures[0]?.id ?? randomUUID();
        await admin.query(
          `insert into weft.purpose_erasures(company_id,id,subject_id,plugin,plugin_name,purpose,source,status,people)
           values($1,$2,$3,null,'','*','owner','review',$4)`,
          [COMPANY, eid, m, [m, d]],
        );
        await admin.query(
          `insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,outcome,reason)
           values($1,$2,'imported_sale',$3,'IMP-STALE','review','sales_retention')`,
          [COMPANY, eid, dSale.rev1],
        );
      } finally {
        await admin.query("set session_replication_role = origin");
      }

      await runRestore(snap.replica, snap.state, omitSales ? undefined : subSales);

      // Stale review item MUST be pruned and Main's erasure closed; Dup stays alive with her sale!
      const leftover = await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
         where i.company_id=$1 and e.subject_id=$2`,
        [COMPANY, m],
      );
      expect(leftover).toHaveLength(0);
      expect(
        (
          await sql<{ n: number }>(
            "select count(*)::int n from weft.sales_revisions where company_id=$1 and id=$2",
            [COMPANY, dSale.rev1],
          )
        )[0]?.n,
      ).toBe(1);
    }

    // 2. Live unmerged stale item on Main does NOT hold Dup's erase (no orphan sale left in DB).
    const uM = await makeContact("Orphan Main");
    const uD = await makeContact("Orphan Dup");
    const uMSale = await importMultiRevisionSale([uM], "orphan-m", "IMP-ORPHAN-M");
    const uDSale = await importMultiRevisionSale([uD], "orphan-d", "IMP-ORPHAN-D");
    await mergeContacts(business, COMPANY, owner, uM, uD);
    expect((await personRights(business, COMPANY, owner, uM, "erase", 2))?.review).toBe(true);
    await unmergeContacts(business, COMPANY, owner, uM, uD);
    expect((await personRights(business, COMPANY, owner, uD, "erase"))?.review).toBe(true);
    const uDItem = await itemIdForRecord(uD, uDSale.rev1);
    expect(await decidePurposeItem(business, COMPANY, owner, uDItem, "erase", null)).toBe(true);
    // Dup's sale rows MUST be gone (0 rows), not orphaned by Main's stale item!
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.sales_revisions where company_id=$1 and id in ($2,$3)",
          [COMPANY, uDSale.rev1, uDSale.rev2],
        )
      )[0]?.n,
    ).toBe(0);
    // Main's own sale is untouched; clean up Main's request.
    const uMItem = await itemIdForRecord(uM, uMSale.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, uMItem, "keep", "Main ok", "2031-01-01"),
    ).toBe(true);

    // 3. Custody count deduplicates by merge root when two merged contacts both have held sales.
    const cRoot = await makeContact("Custody Root");
    const cSub = await makeContact("Custody Sub");
    const cRootSale = await importMultiRevisionSale([cRoot], "cust-r", "IMP-CUST-R");
    const cSubSale = await importMultiRevisionSale([cSub], "cust-s", "IMP-CUST-S");
    expect((await personRights(business, COMPANY, owner, cRoot, "erase"))?.review).toBe(true);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        await itemIdForRecord(cRoot, cRootSale.rev1),
        "keep",
        "Root kept",
        "2032-01-01",
      ),
    ).toBe(true);
    expect((await personRights(business, COMPANY, owner, cSub, "erase"))?.review).toBe(true);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        await itemIdForRecord(cSub, cSubSale.rev1),
        "keep",
        "Sub kept",
        "2032-01-01",
      ),
    ).toBe(true);
    const tech = (
      await sql<{ id: string }>("select id from weft_auth.users where technical limit 1")
    )[0];
    if (!tech) throw new Error("missing technical holder");
    const custSnap = await takeSnapshot();
    const custSales: SalesRecovery = {
      decisions: custSnap.sales.decisions
        .filter((s) => s.subject === cRoot || s.subject === cSub)
        .map((s) => ({ ...s, assignee: randomUUID() })),
      groups: custSnap.sales.groups,
    };
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        "update weft.contacts set assignee=$2 where company_id=$1 and id in ($3,$4)",
        [COMPANY, tech.id, cRoot, cSub],
      );
      await admin.query("update weft.contacts set merged_into=$2 where company_id=$1 and id=$3", [
        COMPANY,
        cRoot,
        cSub,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    const custNotices = await withCompany(migrator, COMPANY, (c) =>
      applySalesDecisions(c, custSales),
    );
    expect(custNotices.join("\n")).toContain(
      "1 contact(s) with held sales have no active owner in this copy and stay in custody. Assign them first to decide.",
    );
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        "update weft.contacts set assignee=$2, merged_into=null where company_id=$1 and id in ($3,$4)",
        [COMPANY, owner.id, cRoot, cSub],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
  });

  it("keeps a contact separated after joint confirmation alive across copies, with or without live groups, and in both action orders", async () => {
    for (const variant of [
      {
        label: "before-request-with-groups",
        afterRequest: false,
        omitGroups: false,
        splitFirst: true,
      },
      {
        label: "after-request-with-groups",
        afterRequest: true,
        omitGroups: false,
        splitFirst: false,
      },
      {
        label: "after-request-without-groups",
        afterRequest: true,
        omitGroups: true,
        splitFirst: true,
      },
    ]) {
      const p0 = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `Conferma P0 ${variant.label}`,
        phone: "+39 02 555 0201",
        siteId: milano,
      });
      const p1 = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `Conferma P1 ${variant.label}`,
        phone: "+39 02 555 0202",
        siteId: milano,
      });
      const v0 = await importMultiRevisionSale(
        [p0],
        `conf-${variant.label}`,
        `IMP-CONF-${variant.label}`,
      );
      const savedV0 = await sql<{ row: unknown }>(
        "select to_jsonb(r) as row from weft.sales_revisions r where r.company_id=$1 and r.id in ($2,$3) order by r.revision",
        [COMPANY, v0.rev1, v0.rev2],
      );

      // 1. Merge P1 into P0; 2. Ask erasure confirming both; 3. Unmerge P1; 4. Erase V0.
      await mergeContacts(business, COMPANY, owner, p0, p1);
      expect((await personRights(business, COMPANY, owner, p0, "erase", 2))?.review).toBe(true);
      const savedErasure = await sql<{ id: string }>(
        "select id from weft.purpose_erasures where company_id=$1 and subject_id=$2 and plugin is null and purpose='*'",
        [COMPANY, p0],
      );
      await unmergeContacts(business, COMPANY, owner, p0, p1);
      const v0Item = await itemIdForRecord(p0, v0.rev1);
      expect(await decidePurposeItem(business, COMPANY, owner, v0Item, "erase", null)).toBe(true);

      const snap = await takeSnapshot();
      const subSales: SalesRecovery = {
        decisions: snap.sales.decisions.filter((d) => d.subject === p0 || d.subject === p1),
        groups: snap.sales.groups,
      };
      expect(subSales.groups[p0]).toBe(p0);
      expect(subSales.groups[p1]).toBe(p1);

      // Rewind to backup (either between merge and erase, or between erase and unmerge).
      await rewindSubjects([p0, p1], true);
      await admin.query("set session_replication_role = replica");
      try {
        for (const rev of savedV0) {
          await admin.query(
            `insert into weft.sales_revisions(company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload,label)
             select company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload,label
             from jsonb_populate_record(null::weft.sales_revisions, $1::jsonb) on conflict do nothing`,
            [JSON.stringify(rev.row)],
          );
          const revId = (rev.row as { id: string }).id;
          await admin.query(
            `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
             values($1,'sales_revision',$2,$3,'import','buyer',false) on conflict do nothing`,
            [COMPANY, revId, p0],
          );
        }
      } finally {
        await admin.query("set session_replication_role = origin");
      }
      await mergeContacts(business, COMPANY, owner, p0, p1);
      if (variant.afterRequest) {
        await admin.query("set session_replication_role = replica");
        try {
          const eid = savedErasure[0]?.id ?? randomUUID();
          await admin.query(
            `insert into weft.purpose_erasures(company_id,id,subject_id,plugin,plugin_name,purpose,source,status,people)
             values($1,$2,$3,null,'','*','owner','review',$4)`,
            [COMPANY, eid, p0, [p0, p1]],
          );
          await admin.query(
            `insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,outcome,reason)
             values($1,$2,'imported_sale',$3,'IMP-CONF','review','sales_retention')`,
            [COMPANY, eid, v0.rev1],
          );
        } finally {
          await admin.query("set session_replication_role = origin");
        }
      }

      const { notices } = await runRestore(
        snap.replica,
        snap.state,
        variant.omitGroups ? undefined : subSales,
      );
      expect(notices.some((n) => n.includes("Unmerge the contacts first"))).toBe(true);

      // Periodic sweep runs with NO human action: P1 MUST stay alive with name and phone intact!
      await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));
      const p1Mid = (
        await sql<{ name: string | null; erased_at: string | null; phones: number }>(
          `select c.name, c.erased_at::text,
            (select count(*)::int from weft.contact_channels ch
              where ch.company_id=c.company_id and ch.contact_id in ($2,$3) and ch.value like '%0202') phones
           from weft.contacts c where c.company_id=$1 and c.id=$2`,
          [COMPANY, p1, p0],
        )
      )[0];
      expect(p1Mid?.erased_at).toBeNull();
      expect(p1Mid?.name).toContain("Conferma P1");
      expect(p1Mid?.phones).toBeGreaterThan(0);

      // Owner actions in two orders: either unmerge first, or decide first (when no groups) then unmerge.
      if (!variant.splitFirst && variant.omitGroups) {
        const openIt = (
          await sql<{ id: string }>(
            `select i.id from weft.purpose_erasure_items i
             join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
             where i.company_id=$1 and e.subject_id=$2 and i.outcome='review' limit 1`,
            [COMPANY, p0],
          )
        )[0];
        if (openIt) {
          expect(await decidePurposeItem(business, COMPANY, owner, openIt.id, "erase", null)).toBe(
            true,
          );
        }
        expect(
          (
            await sql<{ erased_at: string | null }>(
              "select erased_at::text from weft.contacts where company_id=$1 and id=$2",
              [COMPANY, p1],
            )
          )[0]?.erased_at,
        ).toBeNull();
      }
      await unmergeContacts(business, COMPANY, owner, p0, p1);
      await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));

      // P1 is still alive with her own name and phone, and has no open request!
      const p1End = (
        await sql<{ name: string | null; erased_at: string | null; phones: number }>(
          `select c.name, c.erased_at::text,
            (select count(*)::int from weft.contact_channels ch
              where ch.company_id=c.company_id and ch.contact_id=$2 and ch.value like '%0202') phones
           from weft.contacts c where c.company_id=$1 and c.id=$2`,
          [COMPANY, p1],
        )
      )[0];
      expect(p1End?.erased_at).toBeNull();
      expect(p1End?.name).toContain("Conferma P1");
      expect(p1End?.phones).toBeGreaterThan(0);
    }
  });

  it("removes sales erased while merged across pre-merge, merged, and post-request copies, and destroys gone native orders with payments", async () => {
    // 1. P1's sale erased while merged with P0, then unmerged and P0 resolved -> stays gone on all 3 backups!
    for (const stage of ["pre-merge", "merged-pre-request", "post-request"] as const) {
      const p0 = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `Sparita P0 ${stage}`,
        phone: "+39 02 555 0301",
        siteId: milano,
      });
      const p1 = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `Sparita P1 ${stage}`,
        phone: "+39 02 555 0302",
        siteId: milano,
      });
      const v0 = await importMultiRevisionSale([p0], `sp0-${stage}`, `IMP-SP0-${stage}`);
      const v1 = await importMultiRevisionSale([p1], `sp1-${stage}`, `IMP-SP1-${stage}`);
      const savedRevs = await sql<{ row: unknown; owner_id: string }>(
        `select to_jsonb(r) as row, s.subject_id as owner_id
         from weft.sales_revisions r
         join weft.record_subjects s on s.company_id=r.company_id and s.kind='sales_revision' and s.record_id=r.id
         where r.company_id=$1 and r.id in ($2,$3,$4,$5) order by r.revision`,
        [COMPANY, v0.rev1, v0.rev2, v1.rev1, v1.rev2],
      );

      await mergeContacts(business, COMPANY, owner, p0, p1);
      expect((await personRights(business, COMPANY, owner, p0, "erase", 2))?.review).toBe(true);
      const v1Item = await itemIdForRecord(p0, v1.rev1);
      expect(await decidePurposeItem(business, COMPANY, owner, v1Item, "erase", null)).toBe(true);
      await unmergeContacts(business, COMPANY, owner, p0, p1);
      const v0Item = await itemIdForRecord(p0, v0.rev1);
      expect(await decidePurposeItem(business, COMPANY, owner, v0Item, "erase", null)).toBe(true);
      await personRights(business, COMPANY, owner, p0, "resolve", 1);

      const snap = await takeSnapshot();
      const subSales: SalesRecovery = {
        decisions: snap.sales.decisions.filter((d) => d.subject === p0 || d.subject === p1),
        groups: snap.sales.groups,
      };
      expect(subSales.decisions.find((d) => d.item === v1.rev1)).toMatchObject({
        outcome: "erased",
        gone: true,
      });

      // Rewind to chosen backup stage and restore!
      await rewindSubjects([p0, p1], true);
      await admin.query("set session_replication_role = replica");
      try {
        for (const rev of savedRevs) {
          await admin.query(
            `insert into weft.sales_revisions(company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload,label)
             select company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload,label
             from jsonb_populate_record(null::weft.sales_revisions, $1::jsonb) on conflict do nothing`,
            [JSON.stringify(rev.row)],
          );
          const revId = (rev.row as { id: string }).id;
          await admin.query(
            `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
             values($1,'sales_revision',$2,$3,'import','buyer',false) on conflict do nothing`,
            [COMPANY, revId, rev.owner_id],
          );
        }
      } finally {
        await admin.query("set session_replication_role = origin");
      }
      if (stage !== "pre-merge") {
        await mergeContacts(business, COMPANY, owner, p0, p1);
      }

      await runRestore(snap.replica, snap.state, subSales);
      await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));

      // P1's erased sale MUST be gone on ALL backup stages, and P1 stays alive with name and phone!
      expect(
        (
          await sql<{ n: number }>(
            "select count(*)::int n from weft.sales_revisions where company_id=$1 and id in ($2,$3)",
            [COMPANY, v1.rev1, v1.rev2],
          )
        )[0]?.n,
      ).toBe(0);
      if (stage !== "pre-merge") {
        await unmergeContacts(business, COMPANY, owner, p0, p1);
        await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));
      }
      const p1Final = (
        await sql<{ name: string | null; erased_at: string | null; phones: number }>(
          `select c.name, c.erased_at::text,
            (select count(*)::int from weft.contact_channels ch
              where ch.company_id=c.company_id and ch.contact_id=$2 and ch.value like '%0302') phones
           from weft.contacts c where c.company_id=$1 and c.id=$2`,
          [COMPANY, p1],
        )
      )[0];
      expect(p1Final?.erased_at).toBeNull();
      expect(p1Final?.name).toContain("Sparita P1");
      expect(p1Final?.phones).toBeGreaterThan(0);
    }

    // 2. Native paid order with gone=true is completely destroyed even when its contact is alive with no request.
    const natLive = await makeContact("Nativo Sparito");
    const natOrder = await makePaidOrder(natLive, "Ordine nativo gone");
    await withCompany(migrator, COMPANY, (c) =>
      applySalesDecisions(c, {
        decisions: [
          {
            item: natOrder.quote,
            kind: "sale",
            subject: natLive,
            outcome: "erased",
            gone: true,
            remind_on: null,
            reminded_for: null,
            decided_by: owner.id,
            decided_at: new Date().toISOString(),
            assignee: null,
            site: null,
          },
        ],
        groups: { [natLive]: natLive },
      }),
    );
    expect(
      (
        await sql<{ q: number; o: number; p: number }>(
          `select
            (select count(*)::int from weft.quotes where company_id=$1 and id=$2) q,
            (select count(*)::int from weft.order_revisions where company_id=$1 and quote_id=$2) o,
            (select count(*)::int from weft.payment_events where company_id=$1 and lineage=$2) p`,
          [COMPANY, natOrder.quote],
        )
      )[0],
    ).toEqual({ q: 0, o: 0, p: 0 });
  });

  it("restores holder on an open absorbed contact and blocks erasure while in custody until assigned", async () => {
    // Clear any technical-custody contacts left behind by earlier tests in this shared company.
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        `update weft.contacts set assignee=$2
         where company_id=$1 and assignee in (select id from weft_auth.users where technical)`,
        [COMPANY, owner.id],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    for (const ownerMissing of [false, true]) {
      const p0 = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `Assorbita P0 ${ownerMissing ? "custody" : "active"}`,
        phone: "+39 02 555 0401",
        siteId: milano,
      });
      const p1 = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `Assorbita P1 ${ownerMissing ? "custody" : "active"}`,
        phone: "+39 02 555 0402",
        siteId: milano,
      });
      const v1 = await importMultiRevisionSale(
        [p1],
        `abs-${ownerMissing ? "c" : "a"}`,
        `IMP-ABS-${ownerMissing ? "C" : "A"}`,
      );

      // 1. Merge P1 into P0 (backup point); 2. Unmerge; 3. Erase P1 alone and keep V1.
      await mergeContacts(business, COMPANY, owner, p0, p1);
      await unmergeContacts(business, COMPANY, owner, p0, p1);
      expect((await personRights(business, COMPANY, owner, p1, "erase"))?.review).toBe(true);
      const v1Item = await itemIdForRecord(p1, v1.rev1);
      expect(
        await decidePurposeItem(business, COMPANY, owner, v1Item, "keep", "Fiscale", "2031-06-01"),
      ).toBe(true);

      const snap = await takeSnapshot();
      const subSales: SalesRecovery = {
        decisions: snap.sales.decisions
          .filter((d) => d.subject === p1)
          .map((d) => (ownerMissing ? { ...d, assignee: randomUUID() } : d)),
        groups: snap.sales.groups,
      };

      // Rewind to merged backup where P1's own assignee is the technical holder!
      const tech = (
        await sql<{ id: string }>("select id from weft_auth.users where technical limit 1")
      )[0];
      if (!tech) throw new Error("missing technical holder");
      await rewindSubjects([p0, p1], true);
      await mergeContacts(business, COMPANY, owner, p0, p1);
      await admin.query("set session_replication_role = replica");
      try {
        await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
          COMPANY,
          tech.id,
          p1,
        ]);
      } finally {
        await admin.query("set session_replication_role = origin");
      }

      const { notices } = await runRestore(snap.replica, snap.state, subSales);
      expect(notices.some((n) => n.includes("Unmerge the contacts first"))).toBe(true);
      if (ownerMissing) {
        expect(
          notices.some((n) =>
            n.includes(
              "stay in custody and cannot be assigned while merged. Unmerge them first, then assign them to decide.",
            ),
          ),
        ).toBe(true);
      } else {
        expect(notices.some((n) => n.includes("stay in custody"))).toBe(false);
        expect(
          (
            await sql<{ assignee: string }>(
              "select assignee from weft.contacts where company_id=$1 and id=$2",
              [COMPANY, p1],
            )
          )[0]?.assignee,
        ).toBe(owner.id);
      }

      // Rewrite reason first, then unmerge P1 from P0, then run periodic sweep!
      const p1Review = (
        await sql<{ id: string }>(
          `select i.id from weft.purpose_erasure_items i
           join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
           where i.company_id=$1 and e.subject_id=$2 and i.outcome='review' limit 1`,
          [COMPANY, p1],
        )
      )[0];
      if (!p1Review) throw new Error("missing p1Review");
      expect(
        await decidePurposeItem(
          business,
          COMPANY,
          owner,
          p1Review.id,
          "keep",
          "Riscritto",
          "2031-06-01",
        ),
      ).toBe(true);
      await unmergeContacts(business, COMPANY, owner, p0, p1);
      await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));

      if (ownerMissing) {
        // P1 MUST NOT finish erasing while still in custody!
        expect(
          (
            await sql<{ erased_at: string | null }>(
              "select erased_at::text from weft.contacts where company_id=$1 and id=$2",
              [COMPANY, p1],
            )
          )[0]?.erased_at,
        ).toBeNull();
        // Owner assigns P1 from custody, then sweep finishes P1 cleanly with owner able to read and erase V1!
        await handOverContact(business, COMPANY, owner, p1, {
          from: tech.id,
          to: owner.id,
          reason: "given",
        } as never);
        await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));
      }

      expect(
        (
          await sql<{ erased_at: string | null }>(
            "select erased_at::text from weft.contacts where company_id=$1 and id=$2",
            [COMPANY, p1],
          )
        )[0]?.erased_at,
      ).not.toBeNull();
      // P0 stays alive with name and phone, and owner can read V1!
      const p0End = (
        await sql<{ name: string | null; erased_at: string | null; phones: number }>(
          `select c.name, c.erased_at::text,
            (select count(*)::int from weft.contact_channels ch
              where ch.company_id=c.company_id and ch.contact_id=$2 and ch.value like '%0401') phones
           from weft.contacts c where c.company_id=$1 and c.id=$2`,
          [COMPANY, p0],
        )
      )[0];
      expect(p0End?.erased_at).toBeNull();
      expect(p0End?.name).toContain("Assorbita P0");
      expect(p0End?.phones).toBeGreaterThan(0);
      expect(
        await readRetainedSale(business, COMPANY, owner, p1Review.id, "Verifica"),
      ).not.toBeNull();
    }
  });

  it("backfills 0186 decisions on real migration to 0187 including kept+gone, and exports gone sales safely", async () => {
    const upDb = await createTestDatabase({ migrate: false });
    try {
      const shipped = await loadShippedMigrations();
      const idx186 = shipped.findIndex((m) => m.name === "0186_sales_erasure_hold");
      const idx187 = shipped.findIndex((m) => m.name === "0187_sales_erasure_recovery");
      expect(idx186).toBeGreaterThan(0);
      expect(idx187).toBe(idx186 + 1);
      await migrate(await upDb.connect(MIGRATOR_ROLE), shipped.slice(0, idx186 + 1));

      const co = randomUUID();
      const rt = upDb.pool(RUNTIME_ROLE);
      const bus = upDb.pool(BUSINESS_ROLE);
      const mig = upDb.pool(MIGRATOR_ROLE);
      const adm = await upDb.connect("admin");
      try {
        await withCompany(rt, co, (c) =>
          c.query("insert into weft.companies (id, name) values ($1, 'Bottega Upgrade')", [co]),
        );
        const ownerId = await createOwner(
          rt,
          co,
          {
            code: await issueInstallCode(rt, co),
            name: "Paolo",
            email: "paolo-up@example.test",
          },
          async () => "hash-of-the-fixture-password",
        );
        const upOwner = {
          kind: "user" as const,
          id: ownerId,
          credential: { kind: "web" as const, session: await openFullSession(upDb, ownerId) },
        };
        const site = await createSite(bus, co, upOwner, "Milano");
        const p0 = await createContact(bus, co, upOwner, {
          kind: "person",
          name: "Up P0",
          siteId: site,
        });
        const p1 = await createContact(bus, co, upOwner, {
          kind: "person",
          name: "Up P1",
          siteId: site,
        });
        const importUpSale = async (subject: string, key: string, num: string) => {
          const sess = await openImportSession(bus, co, upOwner, {
            source: "legacy",
            adapterKind: "sales",
            batchKey: `b-${key}`,
          });
          const base = sampleSalesRevision(upOwner.id, [subject]);
          let rev1Id: string;
          let rev2Id: string;
          try {
            const rev1 = await importSalesRevision(bus, co, upOwner, sess, {
              ...base,
              kind: "quote",
              sequence: 1,
              document: { ...base.document, number: `PRV-${num}`, revision: 1 },
              sourceTable: "sales",
              sourceKey: `${key}-q1`,
            });
            if (rev1.outcome !== "applied") throw new Error(rev1.outcome);
            rev1Id = rev1.targetId;
            const rev2 = await importSalesRevision(bus, co, upOwner, sess, {
              ...base,
              kind: "order",
              sequence: 2,
              quoteId: rev1.targetId,
              evidence: "Signed on paper",
              document: { ...base.document, number: `ORD-${num}`, revision: 1 },
              sourceTable: "sales",
              sourceKey: `${key}-o2`,
            } as never);
            if (rev2.outcome !== "applied") throw new Error(rev2.outcome);
            rev2Id = rev2.targetId;
          } finally {
            await closeImportSession(bus, co, upOwner, sess, "completed");
          }
          const paySess = await openImportSession(bus, co, upOwner, {
            source: "legacy",
            adapterKind: "payments",
            batchKey: `bp-${key}`,
          });
          try {
            await importPayment(bus, co, upOwner, paySess, {
              sourceTable: "ledger",
              sourceKey: `${key}-p1`,
              authorId: upOwner.id,
              createdAt: "2025-05-02T10:00:00Z",
              revision: rev2Id,
              kind: "receipt",
              amount: "1102",
              means: "card",
              account: null,
              paidOn: "2025-05-02",
            } as never);
          } finally {
            await closeImportSession(bus, co, upOwner, paySess, "completed");
          }
          return { id: rev1Id };
        };
        const s0Keep = await importUpSale(p0, "up-s0-keep", "9101");
        const s0Erase = await importUpSale(p0, "up-s0-erase", "9102");
        const s1 = await importUpSale(p1, "up-s1", "9103");

        // Sequence on 0186 that produces kept+gone on s1 plus one kept and one erased on p0:
        await mergeContacts(bus, co, upOwner, p0, p1);
        await personRights(bus, co, upOwner, p0, "erase", 2);
        const p0Items = (
          await adm.query<{ id: string; record_id: string }>(
            `select i.id, i.record_id from weft.purpose_erasure_items i
             join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
             where i.company_id=$1 and e.subject_id=$2`,
            [co, p0],
          )
        ).rows;
        const itemKeep0 = p0Items.find((r) => r.record_id === s0Keep.id);
        const itemErase0 = p0Items.find((r) => r.record_id === s0Erase.id);
        const itemS1OnP0 = p0Items.find((r) => r.record_id === s1.id);
        if (!itemKeep0 || !itemErase0 || !itemS1OnP0) throw new Error("missing 0186 items");
        // Keep s1 on P0 while P0's request is still open.
        expect(
          await decidePurposeItem(
            bus,
            co,
            upOwner,
            itemS1OnP0.id,
            "keep",
            "S1 su P0",
            "2031-05-01",
          ),
        ).toBe(true);

        // Unmerge P1, ask erasure of P1 alone, re-merge P1 under P0, erase S1 from P1's item.
        await unmergeContacts(bus, co, upOwner, p0, p1);
        await personRights(bus, co, upOwner, p1, "erase");
        await mergeContacts(bus, co, upOwner, p0, p1);
        const itemS1OnP1 = (
          await adm.query<{ id: string }>(
            `select i.id from weft.purpose_erasure_items i
             join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
             where i.company_id=$1 and e.subject_id=$2 and i.record_id=$3`,
            [co, p1, s1.id],
          )
        ).rows[0];
        if (!itemS1OnP1) throw new Error("missing p1 item on 0186");
        expect(await decidePurposeItem(bus, co, upOwner, itemS1OnP1.id, "erase", null)).toBe(true);
        // Decide P0's two remaining sales on 0186.
        expect(
          await decidePurposeItem(
            bus,
            co,
            upOwner,
            itemKeep0.id,
            "keep",
            "Fiscale 0186",
            "2031-04-01",
          ),
        ).toBe(true);
        expect(await decidePurposeItem(bus, co, upOwner, itemErase0.id, "erase", null)).toBe(true);

        // Real migration from 0186 to 0187 as weft_migrator.
        await migrate(await upDb.connect(MIGRATOR_ROLE), shipped.slice(0, idx187 + 1));

        // Backfill MUST have copied the 0186 decisions, turning P0's kept-on-gone s1 into erased.
        const traceRows = (
          await adm.query<{
            record_id: string;
            subject_id: string;
            outcome: string;
            remind_on: string | null;
          }>(
            `select record_id, subject_id, outcome, to_char(remind_on,'YYYY-MM-DD') as remind_on
             from weft.sales_erasure_decisions where company_id=$1 order by subject_id, record_id`,
            [co],
          )
        ).rows;
        expect(traceRows.length).toBeGreaterThanOrEqual(2);
        const s0KeepRow = traceRows.find((r) => r.record_id === s0Keep.id && r.subject_id === p0);
        const s1OnP0Row = traceRows.find((r) => r.record_id === s1.id && r.subject_id === p0);
        expect(s0KeepRow).toMatchObject({ outcome: "kept", remind_on: "2031-04-01" });
        expect(s1OnP0Row).toMatchObject({ outcome: "erased", remind_on: null });

        // currentSalesDecisions must succeed (never fail on kept+gone).
        const exported = await withCompany(mig, co, currentSalesDecisions);
        expect(exported.decisions.find((d) => d.item === s0Keep.id)).toMatchObject({
          outcome: "kept",
          gone: false,
          remind_on: "2031-04-01",
        });
        expect(
          exported.decisions
            .filter((d) => d.item === s1.id)
            .every((d) => d.outcome === "erased" && d.gone),
        ).toBe(true);

        // Even if a trace row is forced to 'kept' on a missing sale, currentSalesDecisions
        // exports it as erased+gone so backups never fail, while checkSalesDecisions still rejects kept+gone.
        await adm.query(
          `update weft.sales_erasure_decisions set outcome='kept', remind_on='2031-08-01'
           where company_id=$1 and record_id=$2 and subject_id=$3`,
          [co, s1.id, p0],
        );
        const exportedForced = await withCompany(mig, co, currentSalesDecisions);
        expect(
          exportedForced.decisions.find((d) => d.item === s1.id && d.subject === p0),
        ).toMatchObject({ outcome: "erased", gone: true, remind_on: null });
        expect(() =>
          checkSalesDecisions({
            decisions: [
              {
                ...(exportedForced.decisions[0] as SalesDecision),
                outcome: "kept",
                gone: true,
              },
            ],
            groups: {},
          }),
        ).toThrow("Missing or malformed list of sales decisions");
      } finally {
        await adm.end();
      }
    } finally {
      await upDb.drop();
    }
  }, 60_000);

  it("custody block checks only the request subject, not absorbed contacts in the group", async () => {
    const tech = (
      await sql<{ id: string }>("select id from weft_auth.users where technical limit 1")
    )[0];
    if (!tech) throw new Error("missing technical holder");

    // Case 1: P1 is in custody, merged under P0 (assigned to owner). Owner requests erasure
    // of P0 confirming both and keeps both sales -> finishes cleanly and owner reads both.
    const p0 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Custody Case1 P0",
      siteId: milano,
    });
    const p1 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Custody Case1 P1",
      siteId: milano,
    });
    const s0 = await importMultiRevisionSale([p0], "cust-c1-s0", "9201");
    const s1 = await importMultiRevisionSale([p1], "cust-c1-s1", "9202");
    await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
      COMPANY,
      tech.id,
      p1,
    ]);
    await mergeContacts(business, COMPANY, owner, p0, p1);
    await personRights(business, COMPANY, owner, p0, "erase", 2);
    const i0 = await itemIdForRecord(p0, s0.rev1);
    const i1 = await itemIdForRecord(p0, s1.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, i0, "keep", "Legge", "2031-07-01"),
    ).toBe(true);
    expect(
      await decidePurposeItem(business, COMPANY, owner, i1, "keep", "Legge", "2031-07-02"),
    ).toBe(true);
    const endCase1 = await sql<{ id: string; erased_at: string | null }>(
      "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2) order by id",
      [COMPANY, [p0, p1]],
    );
    expect(endCase1.every((r) => r.erased_at !== null)).toBe(true);
    expect(await readRetainedSale(business, COMPANY, owner, i0, "Check")).not.toBeNull();
    expect(await readRetainedSale(business, COMPANY, owner, i1, "Check")).not.toBeNull();

    // Case 2: P1 merged under P0 in copy, P1 in custody, P0 has open erasure (no decisions yet).
    // Restore emits no false custody notice for P0 and P0+P1 finishes cleanly once decided.
    const q0 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Custody Case2 Q0",
      siteId: milano,
    });
    const q1 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Custody Case2 Q1",
      siteId: milano,
    });
    const t0 = await importMultiRevisionSale([q0], "cust-c2-t0", "9203");
    await mergeContacts(business, COMPANY, owner, q0, q1);
    await personRights(business, COMPANY, owner, q0, "erase", 2);
    const snapC2 = await takeSnapshot();
    await rewindSubjects([q0, q1], false);
    await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
      COMPANY,
      tech.id,
      q1,
    ]);
    const { notices: c2Notices } = await runRestore(snapC2.replica, snapC2.state, snapC2.sales);
    expect(c2Notices.some((n) => n.includes("stay in custody"))).toBe(false);
    await personRights(business, COMPANY, owner, q0, "resolve", 2);
    const ti0 = await itemIdForRecord(q0, t0.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, ti0, "keep", "Legge", "2031-07-03"),
    ).toBe(true);
    const endCase2 = await sql<{ id: string; erased_at: string | null }>(
      "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2) order by id",
      [COMPANY, [q0, q1]],
    );
    expect(endCase2.every((r) => r.erased_at !== null)).toBe(true);
  });

  it("reports confirmed contacts merged after backup and keeps sweep from finishing while groups differ", async () => {
    const p0 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Remerge P0",
      siteId: milano,
    });
    const p1 = await createContact(business, COMPANY, seller, {
      kind: "person",
      name: "Remerge P1",
      siteId: milano,
    });
    const v0 = await importMultiRevisionSale([p0], "remerge-v0", "9301");
    await importMultiRevisionSale([p1], "remerge-v1", "9302");

    // In live: merge P1 into P0 and open erasure confirming both; keep V0, leave V1 open.
    await mergeContacts(business, COMPANY, owner, p0, p1);
    await personRights(business, COMPANY, owner, p0, "erase", 2);
    const liveI0 = await itemIdForRecord(p0, v0.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, liveI0, "keep", "Fiscale", "2031-08-01"),
    ).toBe(true);
    const snap = await takeSnapshot();

    // Restore pre-merge copy where P0 and P1 are separate.
    await rewindSubjects([p0, p1], true);
    await admin.query("delete from weft.contact_merges where company_id=$1 and absorbed_id=$2", [
      COMPANY,
      p1,
    ]);
    const { notices } = await runRestore(snap.replica, snap.state, snap.sales);
    expect(notices).toContain(
      "1 contact(s) were merged into an open erasure request after this backup. Merge them again and confirm the request.",
    );

    // Rewrite V0 and run periodic sweep: P0 must NOT finish on its own while P1 is not merged!
    const i0 = await itemIdForRecord(p0, v0.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, i0, "keep", "Fiscale", "2031-08-01"),
    ).toBe(true);
    await withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_purpose_erasures()"));
    const mid = await sql<{ id: string; erased_at: string | null }>(
      "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
      [COMPANY, [p0, p1]],
    );
    expect(mid.every((r) => r.erased_at === null)).toBe(true);

    // Owner merges P1 back into P0, confirms/resolves, decides V1, and both finish cleanly.
    await mergeContacts(business, COMPANY, owner, p0, p1);
    await personRights(business, COMPANY, owner, p0, "resolve", 2);
    const openItems = await sql<{ id: string }>(
      `select i.id from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
       where i.company_id=$1 and e.subject_id=$2 and i.outcome='review'`,
      [COMPANY, p0],
    );
    for (const row of openItems) {
      expect(
        await decidePurposeItem(business, COMPANY, owner, row.id, "keep", "Fiscale", "2031-08-02"),
      ).toBe(true);
    }
    const done = await sql<{ id: string; erased_at: string | null }>(
      "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
      [COMPANY, [p0, p1]],
    );
    expect(done.every((r) => r.erased_at !== null)).toBe(true);
  });

  it("closes other kept items naming a sale when that sale is destroyed in live", async () => {
    const p0 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "CloseKept P0",
      siteId: milano,
    });
    const p1 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "CloseKept P1",
      siteId: milano,
    });
    const s0 = await importMultiRevisionSale([p0], "closekept-s0", "9401");
    const s1 = await importMultiRevisionSale([p1], "closekept-s1", "9402");
    await mergeContacts(business, COMPANY, owner, p0, p1);
    await personRights(business, COMPANY, owner, p0, "erase", 2);
    const p0S1 = await itemIdForRecord(p0, s1.rev1);
    const p0S0 = await itemIdForRecord(p0, s0.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, p0S1, "keep", "Su P0", "2031-09-01"),
    ).toBe(true);
    await unmergeContacts(business, COMPANY, owner, p0, p1);
    await personRights(business, COMPANY, owner, p1, "erase");
    await mergeContacts(business, COMPANY, owner, p0, p1);
    const p1S1 = await itemIdForRecord(p1, s1.rev1);
    // Erase s1 from P1's item -> destroys s1 and must also close P0's kept item on s1!
    expect(await decidePurposeItem(business, COMPANY, owner, p1S1, "erase", null)).toBe(true);
    const remainingKeptOnS1 = await sql<{ id: string; outcome: string }>(
      "select id, outcome from weft.purpose_erasure_items where company_id=$1 and record_id=$2 and outcome in ('review','kept')",
      [COMPANY, s1.rev1],
    );
    expect(remainingKeptOnS1).toEqual([]);
    // Clean up P0's remaining item so P0 does not stay open for later tests.
    expect(await decidePurposeItem(business, COMPANY, owner, p0S0, "erase", null)).toBe(true);
  });

  const cloneDatabase = async (source: TestDatabase, target: TestDatabase, pools: pg.Pool[]) => {
    for (const pool of pools) pool.on("error", () => undefined);
    const server = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await server.connect();
    try {
      await server.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname=$1",
        [source.name],
      );
      await server.query(`drop database ${target.name}`);
      await server.query(
        `create database ${target.name} template ${source.name} owner ${MIGRATOR_ROLE}`,
      );
    } finally {
      await server.end();
    }
  };

  it("reports contacts merged into an already-open erasure (confirmed, unconfirmed, or merged above) across template copies and keeps sweep from finishing", async () => {
    const liveDb = await createTestDatabase();
    const copyBeforeReq = await createTestDatabase({ migrate: false });
    const copyBetween = await createTestDatabase({ migrate: false });
    const copyUnconf = await createTestDatabase({ migrate: false });
    const copyAbove = await createTestDatabase({ migrate: false });
    const copyReversed = await createTestDatabase({ migrate: false });
    try {
      const co = randomUUID();
      const rt = liveDb.pool(RUNTIME_ROLE);
      const bus = liveDb.pool(BUSINESS_ROLE);
      const mig = liveDb.pool(MIGRATOR_ROLE);
      const jbs = liveDb.pool(JOBS_ROLE);
      await withCompany(rt, co, (c) =>
        c.query("insert into weft.companies (id, name) values ($1, 'Bottega Remerge')", [co]),
      );
      const ownerId = await createOwner(
        rt,
        co,
        {
          code: await issueInstallCode(rt, co),
          name: "Paolo",
          email: "paolo-rm@example.test",
        },
        async () => "hash-of-the-fixture-password",
      );
      const liveOwner = {
        kind: "user" as const,
        id: ownerId,
        credential: { kind: "web" as const, session: await openFullSession(liveDb, ownerId) },
      };
      const site = await createSite(bus, co, liveOwner, "Milano");
      const importLiveSale = async (subject: string, key: string, num: string) => {
        const sess = await openImportSession(bus, co, liveOwner, {
          source: "legacy",
          adapterKind: "sales",
          batchKey: `b-${key}`,
        });
        const base = sampleSalesRevision(liveOwner.id, [subject]);
        let rev1Id: string;
        let rev2Id: string;
        try {
          const rev1 = await importSalesRevision(bus, co, liveOwner, sess, {
            ...base,
            kind: "quote",
            sequence: 1,
            document: { ...base.document, number: `PRV-${num}`, revision: 1 },
            sourceTable: "sales",
            sourceKey: `${key}-q1`,
          });
          if (rev1.outcome !== "applied") throw new Error(rev1.outcome);
          rev1Id = rev1.targetId;
          const rev2 = await importSalesRevision(bus, co, liveOwner, sess, {
            ...base,
            kind: "order",
            sequence: 2,
            quoteId: rev1.targetId,
            evidence: "Signed on paper",
            document: { ...base.document, number: `ORD-${num}`, revision: 1 },
            sourceTable: "sales",
            sourceKey: `${key}-o2`,
          } as never);
          if (rev2.outcome !== "applied") throw new Error(rev2.outcome);
          rev2Id = rev2.targetId;
        } finally {
          await closeImportSession(bus, co, liveOwner, sess, "completed");
        }
        const paySess = await openImportSession(bus, co, liveOwner, {
          source: "legacy",
          adapterKind: "payments",
          batchKey: `bp-${key}`,
        });
        try {
          await importPayment(bus, co, liveOwner, paySess, {
            sourceTable: "ledger",
            sourceKey: `${key}-p1`,
            authorId: liveOwner.id,
            createdAt: "2025-05-02T10:00:00Z",
            revision: rev2Id,
            kind: "receipt",
            amount: "1102",
            means: "card",
            account: null,
            paidOn: "2025-05-02",
          } as never);
        } finally {
          await closeImportSession(bus, co, liveOwner, paySess, "completed");
        }
        return rev1Id;
      };
      const captureLive = async () => {
        let snapR: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
        const replica: RightsReplica = {
          async replicate(_, entries, declarations) {
            snapR = { entries, head: entries.length, declarations };
          },
          async verifiedSnapshot() {
            return snapR;
          },
        };
        await replicateRights(mig, co, replica);
        const [state, sales] = await withCompany(mig, co, async (c) => [
          await currentState(c),
          await currentSalesDecisions(c),
        ]);
        return { replica, state, sales };
      };
      const restoreCopy = async (
        target: TestDatabase,
        snap: Awaited<ReturnType<typeof captureLive>>,
      ) => {
        let notices: string[] = [];
        await replayRights(target.pool(MIGRATOR_ROLE), co, snap.replica, coreStores, new Map(), {
          keepReviews: true,
          async settle(c) {
            notices = [
              ...(await applyState(c, snap.state)),
              ...(await applySalesDecisions(c, snap.sales)),
            ];
          },
        });
        return notices;
      };

      // Case 1 (P2): Request first on P0, then merge P1 into P0, then confirm 2 with resolve.
      const p0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "PostReq P0",
        siteId: site,
      });
      const p1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "PostReq P1",
        siteId: site,
      });
      await importLiveSale(p0, "postreq-v0", "9501");
      await importLiveSale(p1, "postreq-v1", "9502");
      await cloneDatabase(liveDb, copyBeforeReq, [rt, bus, mig, jbs]);

      expect((await personRights(bus, co, liveOwner, p0, "erase"))?.review).toBe(true);
      await cloneDatabase(liveDb, copyBetween, [rt, bus, mig, jbs]);

      await mergeContacts(bus, co, liveOwner, p0, p1);
      expect((await personRights(bus, co, liveOwner, p0, "resolve", 2))?.review).toBe(true);
      const snapP2 = await captureLive();

      // Both pre-request copy and between-step-1-and-2 copy must emit the remerge notice
      // and periodic sweep must NOT auto-finish P0 while groups differ.
      for (const copy of [copyBeforeReq, copyBetween]) {
        const notices = await restoreCopy(copy, snapP2);
        expect(notices).toContain(
          "1 contact(s) were merged into an open erasure request after this backup. Merge them again and confirm the request.",
        );
        await withCompany(copy.pool(JOBS_ROLE), co, (c) =>
          c.query("select weft.sweep_purpose_erasures()"),
        );
        const copyAdm = await copy.connect("admin");
        try {
          const rows = (
            await copyAdm.query<{ id: string; erased_at: string | null }>(
              "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
              [co, [p0, p1]],
            )
          ).rows;
          expect(rows.every((r) => r.erased_at === null)).toBe(true);
        } finally {
          await copyAdm.end();
        }
      }

      // Case 2 (seed 310112): Merge P1 into an already-open request WITHOUT confirming yet.
      const u0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Unconf U0",
        siteId: site,
      });
      const u1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Unconf U1",
        siteId: site,
      });
      await importLiveSale(u0, "unconf-v0", "9503");
      expect((await personRights(bus, co, liveOwner, u0, "erase"))?.review).toBe(true);
      await cloneDatabase(liveDb, copyUnconf, [rt, bus, mig, jbs]);
      await mergeContacts(bus, co, liveOwner, u0, u1);
      const snapUnconf = await captureLive();
      const unconfNotices = await restoreCopy(copyUnconf, snapUnconf);
      expect(unconfNotices).toContain(
        "1 contact(s) were merged into an open erasure request after this backup. Merge them again and confirm the request.",
      );

      // Case 3 (P3-4): Another merge above (A1 merged under A0, then A0 merged under A2).
      const a0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Above A0",
        siteId: site,
      });
      const a1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Above A1",
        siteId: site,
      });
      const a2 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Above A2",
        siteId: site,
      });
      await importLiveSale(a0, "above-v0", "9504");
      expect((await personRights(bus, co, liveOwner, a0, "erase"))?.review).toBe(true);
      await cloneDatabase(liveDb, copyAbove, [rt, bus, mig, jbs]);
      await mergeContacts(bus, co, liveOwner, a0, a1);
      await mergeContacts(bus, co, liveOwner, a2, a0);
      const snapAbove = await captureLive();
      const aboveNotices = await restoreCopy(copyAbove, snapAbove);
      expect(aboveNotices).toContain(
        "1 contact(s) were merged into an open erasure request after this backup. Merge them again and confirm the request.",
      );

      // Case 4: the copy still has the merge the other way round. In live it was undone and
      // reversed, then confirmed for both: before the request (R) and after it (Q).
      const person = (name: string) =>
        createContact(bus, co, liveOwner, { kind: "person", name, siteId: site });
      const [r0, r1, q0, q1] = [
        await person("Reversed R0"),
        await person("Reversed R1"),
        await person("Reversed Q0"),
        await person("Reversed Q1"),
      ];
      await importLiveSale(r0, "reversed-r0", "9505");
      await importLiveSale(q0, "reversed-q0", "9506");
      await mergeContacts(bus, co, liveOwner, r1, r0);
      await mergeContacts(bus, co, liveOwner, q1, q0);
      await cloneDatabase(liveDb, copyReversed, [rt, bus, mig, jbs]);
      await unmergeContacts(bus, co, liveOwner, r1, r0);
      await mergeContacts(bus, co, liveOwner, r0, r1);
      expect((await personRights(bus, co, liveOwner, r0, "erase", 2))?.review).toBe(true);
      await unmergeContacts(bus, co, liveOwner, q1, q0);
      expect((await personRights(bus, co, liveOwner, q0, "erase"))?.review).toBe(true);
      await mergeContacts(bus, co, liveOwner, q0, q1);
      expect((await personRights(bus, co, liveOwner, q0, "resolve", 2))?.review).toBe(true);
      const reversedNotices = await restoreCopy(copyReversed, await captureLive());
      expect(reversedNotices).toContain(
        "2 contact(s) were merged into an open erasure request after this backup. Merge them again and confirm the request.",
      );
    } finally {
      await liveDb.drop();
      await copyBeforeReq.drop();
      await copyBetween.drop();
      await copyUnconf.drop();
      await copyAbove.drop();
      await copyReversed.drop();
    }
  }, 90_000);

  it("person_blocked checks the merge-root assignee so a subject in custody merged under an active owner finishes cleanly", async () => {
    const tech = (
      await sql<{ id: string }>("select id from weft_auth.users where technical limit 1")
    )[0];
    if (!tech) throw new Error("missing technical holder");
    const p0 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "TopCust P0",
      siteId: milano,
    });
    const p1 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "TopCust P1",
      siteId: milano,
    });
    const s1 = await importMultiRevisionSale([p1], "topcust-s1", "9601");
    expect((await personRights(business, COMPANY, owner, p1, "erase"))?.review).toBe(true);
    await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
      COMPANY,
      tech.id,
      p1,
    ]);
    await mergeContacts(business, COMPANY, owner, p0, p1);
    expect((await personRights(business, COMPANY, owner, p0, "erase", 2))?.review).toBe(true);
    const i1 = await itemIdForRecord(p1, s1.rev1);
    expect(
      await decidePurposeItem(business, COMPANY, owner, i1, "keep", "Legge", "2031-10-01"),
    ).toBe(true);
    expect((await personRights(business, COMPANY, owner, p0, "resolve", 2))?.review).toBe(false);
    const done = await sql<{ id: string; erased_at: string | null }>(
      "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
      [COMPANY, [p0, p1]],
    );
    expect(done.every((r) => r.erased_at !== null)).toBe(true);
    expect(await readRetainedSale(business, COMPANY, owner, i1, "Check")).not.toBeNull();
  });

  it("replays erasure of 2-contact and 3-contact reversed merges from an earlier copy without hitting guard_erased, while keeping guard_erased strict outside replay", async () => {
    const liveDb = await createTestDatabase();
    const copyDb = await createTestDatabase({ migrate: false });
    try {
      const co = randomUUID();
      const rt = liveDb.pool(RUNTIME_ROLE);
      const bus = liveDb.pool(BUSINESS_ROLE);
      const mig = liveDb.pool(MIGRATOR_ROLE);
      await withCompany(rt, co, (c) =>
        c.query("insert into weft.companies (id, name) values ($1, 'Bottega Inversione')", [co]),
      );
      const ownerId = await createOwner(
        rt,
        co,
        {
          code: await issueInstallCode(rt, co),
          name: "Paolo",
          email: "paolo-inv@example.test",
        },
        async () => "hash-of-the-fixture-password",
      );
      const liveOwner = {
        kind: "user" as const,
        id: ownerId,
        credential: { kind: "web" as const, session: await openFullSession(liveDb, ownerId) },
      };
      const site = await createSite(bus, co, liveOwner, "Milano");

      // 2-contact chain: a1 -> a0; 3-contact chain: b2 -> b1 -> b0.
      const a0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Inv A0",
        siteId: site,
      });
      const a1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Inv A1",
        phone: "+39 011 555 0501",
        siteId: site,
      });
      await mergeContacts(bus, co, liveOwner, a0, a1);

      const b0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Inv B0",
        siteId: site,
      });
      const b1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Inv B1",
        siteId: site,
      });
      const b2 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Inv B2",
        phone: "+39 011 555 0502",
        siteId: site,
      });
      await mergeContacts(bus, co, liveOwner, b1, b2);
      await mergeContacts(bus, co, liveOwner, b0, b1);

      // Copy the database before reversing the merges.
      await cloneDatabase(liveDb, copyDb, [rt, bus, mig]);

      // Reverse 2-contact merge (a0 -> a1) and erase a1 confirming both.
      await unmergeContacts(bus, co, liveOwner, a0, a1);
      await mergeContacts(bus, co, liveOwner, a1, a0);
      expect((await personRights(bus, co, liveOwner, a1, "erase", 2))?.review).toBe(false);

      // Reverse 3-contact merge (b0 -> b1 -> b2) and erase b2 confirming all three.
      await unmergeContacts(bus, co, liveOwner, b0, b1);
      await unmergeContacts(bus, co, liveOwner, b1, b2);
      await mergeContacts(bus, co, liveOwner, b1, b0);
      await mergeContacts(bus, co, liveOwner, b2, b1);
      expect((await personRights(bus, co, liveOwner, b2, "erase", 3))?.review).toBe(false);

      // Capture recovery material from live.
      let snapR: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
      const replica: RightsReplica = {
        async replicate(_, entries, declarations) {
          snapR = { entries, head: entries.length, declarations };
        },
        async verifiedSnapshot() {
          return snapR;
        },
      };
      await replicateRights(mig, co, replica);
      const [state, sales] = await withCompany(mig, co, async (c) => [
        await currentState(c),
        await currentSalesDecisions(c),
      ]);

      // Replay rights and recovery state in the earlier copy, where the merges can still be undone
      // and keep digests of the numbers they moved.
      const copyMig = copyDb.pool(MIGRATOR_ROLE);
      const digests = async () => {
        const reader = await copyDb.connect("admin");
        const { rows } = await reader.query<{ n: number }>(
          "select count(digest)::int as n from weft.contact_merge_moves where kind='channel'",
        );
        await reader.end();
        return rows[0]?.n;
      };
      expect(await digests()).toBe(3);
      await replayRights(copyMig, co, replica, coreStores, new Map(), {
        keepReviews: true,
        async settle(c) {
          await applyState(c, state);
          await applySalesDecisions(c, sales);
        },
      });

      expect(await digests()).toBe(0);

      const copyAdm = await copyDb.connect("admin");
      try {
        const erasedRows = (
          await copyAdm.query<{ id: string; erased_at: string | null }>(
            "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2) order by id",
            [co, [a0, a1, b0, b1, b2]],
          )
        ).rows;
        expect(erasedRows).toHaveLength(5);
        expect(erasedRows.every((r) => r.erased_at !== null)).toBe(true);
      } finally {
        await copyAdm.end();
      }

      // Negative guard check: outside replay, erasing a contact merged into an erased contact
      // MUST still be rejected by guard_erased with 42501.
      const c0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Guard C0",
        siteId: site,
      });
      const c1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Guard C1",
        siteId: site,
      });
      await mergeContacts(bus, co, liveOwner, c0, c1);
      const liveAdm = await liveDb.connect("admin");
      try {
        await liveAdm.query("set session_replication_role = replica");
        await liveAdm.query(
          "update weft.contacts set erased_at=clock_timestamp() where company_id=$1 and id=$2",
          [co, c0],
        );
        await liveAdm.query("set session_replication_role = origin");
        // The guard reads contacts under row security: without a company it sees none.
        await liveAdm.query("select set_config('weft.company_id',$1,false)", [co]);
        await expect(
          liveAdm.query(
            "update weft.contacts set erased_at=clock_timestamp(), name='—' where company_id=$1 and id=$2",
            [co, c1],
          ),
        ).rejects.toMatchObject({ code: "42501", message: "erased contact" });
      } finally {
        await liveAdm.query("set session_replication_role = origin").catch(() => {});
        await liveAdm.end();
      }
    } finally {
      await liveDb.drop();
      await copyDb.drop();
    }
  }, 60_000);

  it("checks a merge chain from its own contacts in a large company, and holds a contact under an erased one", async () => {
    const own = await createTestDatabase();
    const adm = await own.connect("admin");
    try {
      const co = randomUUID();
      const [root, child, gone, under, site] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      await adm.query("set session_replication_role = replica");
      await adm.query("insert into weft.companies(id,name) values($1,'Bottega Grande')", [co]);
      await adm.query(
        `insert into weft.contacts(company_id,id,site_id,assignee,created_by,status_id,kind,name)
         select $1,gen_random_uuid(),$2,$2,$2,$2,'person','Contact '||n from generate_series(1,20000) n`,
        [co, site],
      );
      await adm.query(
        `insert into weft.contacts(company_id,site_id,assignee,created_by,status_id,id,kind,name,merged_into,erased_at) values
           ($1,$6,$6,$6,$6,$2,'person','Root',null,null), ($1,$6,$6,$6,$6,$3,'person','Child',$2,null),
           ($1,$6,$6,$6,$6,$4,'person','Erased',null,now()), ($1,$6,$6,$6,$6,$5,'person','Under',$4,null)`,
        [co, root, child, gone, under, site],
      );
      await adm.query("set session_replication_role = origin");
      await adm.query("analyze weft.contacts");
      await withCompany(own.pool(MIGRATOR_ROLE), co, async (c) => {
        const modules = async (id: string) =>
          (await c.query<{ m: string[] }>("select weft.rights_modules($1) m", [id])).rows[0]?.m;
        const read = async () =>
          Number(
            (
              await c.query<{ n: string }>(
                `select seq_tup_read+coalesce(idx_tup_fetch,0) n from pg_stat_xact_user_tables
                 where relid='weft.contacts'::regclass`,
              )
            ).rows[0]?.n ?? 0,
          );
        await c.query(
          `insert into weft.purpose_erasures(company_id,subject_id,plugin_name,purpose,source,status,people)
           values($1,$2,'','*','owner','done',array[$2::uuid])`,
          [co, under],
        );
        const before = await read();
        expect(await modules(root)).toContain("merge");
        expect(await modules(child)).toContain("merge");
        expect((await read()) - before).toBeLessThan(20_000);
        expect(await modules(under)).toContain("merge");
      });
    } finally {
      await adm.end();
      await own.drop();
    }
  }, 60_000);

  it("holds erasure on 3- and 4-contact merge chains when a deeper living contact was separated after backup, with or without groups, and reaches live state after unmerge", async () => {
    const liveDb = await createTestDatabase();
    const copy3 = await createTestDatabase({ migrate: false });
    const copy3NoGroups = await createTestDatabase({ migrate: false });
    const copy3Sale = await createTestDatabase({ migrate: false });
    const copy3Moved = await createTestDatabase({ migrate: false });
    const copy4 = await createTestDatabase({ migrate: false });
    const copyRev = await createTestDatabase({ migrate: false });
    try {
      const co = randomUUID();
      const rt = liveDb.pool(RUNTIME_ROLE);
      const bus = liveDb.pool(BUSINESS_ROLE);
      const mig = liveDb.pool(MIGRATOR_ROLE);
      const jbs = liveDb.pool(JOBS_ROLE);
      await withCompany(rt, co, (c) =>
        c.query("insert into weft.companies (id, name) values ($1, 'Bottega Catena')", [co]),
      );
      const ownerId = await createOwner(
        rt,
        co,
        {
          code: await issueInstallCode(rt, co),
          name: "Paolo",
          email: "paolo-chain@example.test",
        },
        async () => "hash-of-the-fixture-password",
      );
      const liveOwner = {
        kind: "user" as const,
        id: ownerId,
        credential: { kind: "web" as const, session: await openFullSession(liveDb, ownerId) },
      };
      const site = await createSite(bus, co, liveOwner, "Milano");
      const roles = await readRoles(bus, co, liveOwner);
      const sellerRole = roles.find((r) => r.readyKey === "sales");
      if (!sellerRole) throw new Error("missing sales role");
      const sellerId = await createPerson(
        bus,
        co,
        liveOwner,
        { name: "Giulia", email: "giulia-chain@example.test" },
        async () => "hash-of-the-fixture-password",
      );
      await setPersonRoles(bus, co, liveOwner, sellerId, [sellerRole.id]);
      await setPersonSites(bus, co, liveOwner, sellerId, [site]);
      const liveSeller = {
        kind: "user" as const,
        id: sellerId,
        credential: { kind: "web" as const, session: await openFullSession(liveDb, sellerId) },
      };
      const importChainSale = async (subject: string, key: string, num: string) => {
        const sess = await openImportSession(bus, co, liveOwner, {
          source: "legacy",
          adapterKind: "sales",
          batchKey: `b-${key}`,
        });
        const base = sampleSalesRevision(liveOwner.id, [subject]);
        let rev1Id: string;
        let rev2Id: string;
        try {
          const rev1 = await importSalesRevision(bus, co, liveOwner, sess, {
            ...base,
            kind: "quote",
            sequence: 1,
            document: { ...base.document, number: `PRV-${num}`, revision: 1 },
            sourceTable: "sales",
            sourceKey: `${key}-q1`,
          });
          if (rev1.outcome !== "applied") throw new Error(rev1.outcome);
          rev1Id = rev1.targetId;
          const rev2 = await importSalesRevision(bus, co, liveOwner, sess, {
            ...base,
            kind: "order",
            sequence: 2,
            quoteId: rev1.targetId,
            evidence: "Signed on paper",
            document: { ...base.document, number: `ORD-${num}`, revision: 1 },
            sourceTable: "sales",
            sourceKey: `${key}-o2`,
          } as never);
          if (rev2.outcome !== "applied") throw new Error(rev2.outcome);
          rev2Id = rev2.targetId;
        } finally {
          await closeImportSession(bus, co, liveOwner, sess, "completed");
        }
        const paySess = await openImportSession(bus, co, liveOwner, {
          source: "legacy",
          adapterKind: "payments",
          batchKey: `bp-${key}`,
        });
        try {
          await importPayment(bus, co, liveOwner, paySess, {
            sourceTable: "ledger",
            sourceKey: `${key}-p1`,
            authorId: liveOwner.id,
            createdAt: "2025-05-02T10:00:00Z",
            revision: rev2Id,
            kind: "receipt",
            amount: "1102",
            means: "card",
            account: null,
            paidOn: "2025-05-02",
          } as never);
        } finally {
          await closeImportSession(bus, co, liveOwner, paySess, "completed");
        }
        return rev1Id;
      };
      const captureLive = async () => {
        let snapR: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
        const replica: RightsReplica = {
          async replicate(_, entries, declarations) {
            snapR = { entries, head: entries.length, declarations };
          },
          async verifiedSnapshot() {
            return snapR;
          },
        };
        await replicateRights(mig, co, replica);
        const [state, sales] = await withCompany(mig, co, async (c) => [
          await currentState(c),
          await currentSalesDecisions(c),
        ]);
        return { replica, state, sales };
      };
      const restoreAndReopen = async (
        target: TestDatabase,
        snap: Awaited<ReturnType<typeof captureLive>>,
        omitSales = false,
      ) => {
        let notices: string[] = [];
        await replayRights(target.pool(MIGRATOR_ROLE), co, snap.replica, coreStores, new Map(), {
          keepReviews: true,
          async settle(c) {
            notices = [
              ...(await applyState(c, snap.state)),
              ...(await applySalesDecisions(c, omitSales ? undefined : snap.sales)),
            ];
          },
        });
        const adm = await target.connect("admin");
        try {
          await adm.query(
            "update weft_auth.users set deactivated_at=null where id=any($1::uuid[])",
            [[ownerId, sellerId]],
          );
        } finally {
          await adm.end();
        }
        const copyOwner = {
          kind: "user" as const,
          id: ownerId,
          credential: { kind: "web" as const, session: await openFullSession(target, ownerId) },
        };
        const copySeller = {
          kind: "user" as const,
          id: sellerId,
          credential: { kind: "web" as const, session: await openFullSession(target, sellerId) },
        };
        return { notices, copyOwner, copySeller };
      };
      const releaseCustodyAndResolve = async (
        target: typeof liveDb,
        copyOwner: Parameters<typeof personRights>[2],
        ids: string[],
      ) => {
        const targetBus = target.pool(BUSINESS_ROLE);
        const adm = await target.connect("admin");
        try {
          const techId = (
            await adm.query<{ id: string }>(
              "select id from weft_auth.users where technical limit 1",
            )
          ).rows[0]?.id;
          if (techId) {
            for (const cid of ids) {
              const cur = (
                await adm.query<{ assignee: string }>(
                  "select assignee from weft.contacts where company_id=$1 and id=$2",
                  [co, cid],
                )
              ).rows[0]?.assignee;
              if (cur === techId) {
                await handOverContact(targetBus, co, copyOwner, cid, {
                  from: techId,
                  to: ownerId,
                  reason: "given",
                } as never);
              }
            }
          }
        } finally {
          await adm.end();
        }
        for (const cid of ids) {
          expect((await personRights(targetBus, co, copyOwner, cid, "resolve", 1))?.review).toBe(
            false,
          );
        }
      };

      // 1. 3-contact chain P2 -> P1 -> P0 (no sales); live unmerges both, re-merges P1 -> P0,
      // erases {P0, P1} while P2 stays alive alone. Tested both WITH groups and WITHOUT groups.
      const p0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Catena P0",
        siteId: site,
      });
      const p1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Catena P1",
        siteId: site,
      });
      const p2 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Catena P2",
        phone: "+39 02 555 0901",
        siteId: site,
      });
      await mergeContacts(bus, co, liveOwner, p1, p2);
      await mergeContacts(bus, co, liveOwner, p0, p1);
      await cloneDatabase(liveDb, copy3, [rt, bus, mig, jbs]);
      await cloneDatabase(liveDb, copy3NoGroups, [rt, bus, mig, jbs]);

      await unmergeContacts(bus, co, liveOwner, p0, p1);
      await unmergeContacts(bus, co, liveOwner, p1, p2);
      await mergeContacts(bus, co, liveOwner, p0, p1);
      expect((await personRights(bus, co, liveOwner, p0, "erase", 2))?.review).toBe(false);
      const snap3 = await captureLive();

      for (const [copy, omitSales] of [
        [copy3, false],
        [copy3NoGroups, true],
      ] as const) {
        const { notices, copyOwner, copySeller } = await restoreAndReopen(copy, snap3, omitSales);
        expect(notices.some((n) => n.includes("Unmerge the contacts first"))).toBe(true);
        const copyBus = copy.pool(BUSINESS_ROLE);
        await withCompany(copy.pool(JOBS_ROLE), co, (c) =>
          c.query("select weft.sweep_purpose_erasures()"),
        );
        // P0 and P1 are held (rights_pending, hidden from non-owners); P2 is alive with name & phone intact.
        expect(await readContact(copyBus, co, copySeller, p0)).toBeNull();
        expect(await readContact(copyBus, co, copySeller, p1)).toBeNull();
        const adm = await copy.connect("admin");
        try {
          const pre = (
            await adm.query<{ id: string; name: string | null; erased_at: string | null }>(
              "select id, name, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
              [co, [p0, p1, p2]],
            )
          ).rows;
          expect(pre.every((r) => r.erased_at === null)).toBe(true);
          expect(pre.find((r) => r.id === p2)?.name).toBe("Catena P2");
          const pend = await withCompany(copy.pool(MIGRATOR_ROLE), co, (c) =>
            c.query<{ p0: boolean; p1: boolean; p2: boolean }>(
              "select weft.rights_pending($1) p0, weft.rights_pending($2) p1, weft.rights_pending($3) p2",
              [p0, p1, p2],
            ),
          );
          expect(pend.rows[0]).toEqual({ p0: true, p1: true, p2: false });
        } finally {
          await adm.end();
        }
        // Owner unmerges top-down (P0<-P1, then P1<-P2) and resolves P0 & P1 -> P0 & P1 erase, P2 stays alive.
        await unmergeContacts(copyBus, co, copyOwner, p0, p1);
        await unmergeContacts(copyBus, co, copyOwner, p1, p2);
        await releaseCustodyAndResolve(copy, copyOwner, [p0, p1]);
        const adm2 = await copy.connect("admin");
        try {
          const post = (
            await adm2.query<{ id: string; name: string | null; erased_at: string | null }>(
              "select id, name, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
              [co, [p0, p1, p2]],
            )
          ).rows;
          expect(post.find((r) => r.id === p0)?.erased_at).not.toBeNull();
          expect(post.find((r) => r.id === p1)?.erased_at).not.toBeNull();
          expect(post.find((r) => r.id === p2)?.erased_at).toBeNull();
          expect(post.find((r) => r.id === p2)?.name).toBe("Catena P2");
        } finally {
          await adm2.end();
        }
      }

      // 2. 3-contact chain where P2 has a sale AND another assignee (seller).
      const s0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "SaleChain S0",
        siteId: site,
      });
      const s1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "SaleChain S1",
        siteId: site,
      });
      const s2 = await createContact(bus, co, liveSeller, {
        kind: "person",
        name: "SaleChain S2",
        phone: "+39 02 555 0902",
        siteId: site,
      });
      const s2Sale = await importChainSale(s2, "chain-s2", "9701");
      await mergeContacts(bus, co, liveOwner, s1, s2);
      await mergeContacts(bus, co, liveOwner, s0, s1);
      await cloneDatabase(liveDb, copy3Sale, [rt, bus, mig, jbs]);

      await unmergeContacts(bus, co, liveOwner, s0, s1);
      await unmergeContacts(bus, co, liveOwner, s1, s2);
      await mergeContacts(bus, co, liveOwner, s0, s1);
      expect((await personRights(bus, co, liveOwner, s0, "erase", 2))?.review).toBe(false);
      const snapSale = await captureLive();

      const { copyOwner: coSale, copySeller: csSale } = await restoreAndReopen(copy3Sale, snapSale);
      const busSale = copy3Sale.pool(BUSINESS_ROLE);
      await unmergeContacts(busSale, co, coSale, s0, s1);
      await unmergeContacts(busSale, co, coSale, s1, s2);
      await releaseCustodyAndResolve(copy3Sale, coSale, [s0, s1]);
      expect(await readContact(busSale, co, csSale, s2)).not.toBeNull();
      const admSale = await copy3Sale.connect("admin");
      try {
        const revCount = (
          await admSale.query<{ n: number }>(
            "select count(*)::int as n from weft.sales_revisions where company_id=$1 and id=$2",
            [co, s2Sale],
          )
        ).rows[0]?.n;
        expect(revCount).toBe(1);
        const s2Row = (
          await admSale.query<{ assignee: string; erased_at: string | null }>(
            "select assignee, erased_at::text from weft.contacts where company_id=$1 and id=$2",
            [co, s2],
          )
        ).rows[0];
        expect(s2Row).toEqual({ assignee: sellerId, erased_at: null });
      } finally {
        await admSale.end();
      }

      // 3. P2 re-merged elsewhere (M2 -> M3) after being separated from M1 -> M0.
      const m0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Moved M0",
        siteId: site,
      });
      const m1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Moved M1",
        siteId: site,
      });
      const m2 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Moved M2",
        siteId: site,
      });
      const m3 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Moved M3",
        siteId: site,
      });
      await mergeContacts(bus, co, liveOwner, m1, m2);
      await mergeContacts(bus, co, liveOwner, m0, m1);
      await cloneDatabase(liveDb, copy3Moved, [rt, bus, mig, jbs]);

      await unmergeContacts(bus, co, liveOwner, m0, m1);
      await unmergeContacts(bus, co, liveOwner, m1, m2);
      await mergeContacts(bus, co, liveOwner, m3, m2);
      await mergeContacts(bus, co, liveOwner, m0, m1);
      expect((await personRights(bus, co, liveOwner, m0, "erase", 2))?.review).toBe(false);
      const snapMoved = await captureLive();

      const { copyOwner: coMoved } = await restoreAndReopen(copy3Moved, snapMoved);
      const busMoved = copy3Moved.pool(BUSINESS_ROLE);
      await unmergeContacts(busMoved, co, coMoved, m0, m1);
      await unmergeContacts(busMoved, co, coMoved, m1, m2);
      await releaseCustodyAndResolve(copy3Moved, coMoved, [m0, m1]);
      const admMoved = await copy3Moved.connect("admin");
      try {
        const rows = (
          await admMoved.query<{ id: string; erased_at: string | null }>(
            "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
            [co, [m0, m1, m2, m3]],
          )
        ).rows;
        expect(rows.find((r) => r.id === m0)?.erased_at).not.toBeNull();
        expect(rows.find((r) => r.id === m1)?.erased_at).not.toBeNull();
        expect(rows.find((r) => r.id === m2)?.erased_at).toBeNull();
        expect(rows.find((r) => r.id === m3)?.erased_at).toBeNull();
      } finally {
        await admMoved.end();
      }

      // 4. 4-contact chain Q3 -> Q2 -> Q1 -> Q0; live keeps Q2 and Q3 alive, erases {Q0, Q1}.
      const q0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Chain4 Q0",
        siteId: site,
      });
      const q1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Chain4 Q1",
        siteId: site,
      });
      const q2 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Chain4 Q2",
        siteId: site,
      });
      const q3 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Chain4 Q3",
        siteId: site,
      });
      await mergeContacts(bus, co, liveOwner, q2, q3);
      await mergeContacts(bus, co, liveOwner, q1, q2);
      await mergeContacts(bus, co, liveOwner, q0, q1);
      await cloneDatabase(liveDb, copy4, [rt, bus, mig, jbs]);

      await unmergeContacts(bus, co, liveOwner, q0, q1);
      await unmergeContacts(bus, co, liveOwner, q1, q2);
      await unmergeContacts(bus, co, liveOwner, q2, q3);
      await mergeContacts(bus, co, liveOwner, q0, q1);
      expect((await personRights(bus, co, liveOwner, q0, "erase", 2))?.review).toBe(false);
      const snap4 = await captureLive();

      const { copyOwner: co4 } = await restoreAndReopen(copy4, snap4);
      const bus4 = copy4.pool(BUSINESS_ROLE);
      await unmergeContacts(bus4, co, co4, q0, q1);
      await unmergeContacts(bus4, co, co4, q1, q2);
      await unmergeContacts(bus4, co, co4, q2, q3);
      await releaseCustodyAndResolve(copy4, co4, [q0, q1]);
      const adm4 = await copy4.connect("admin");
      try {
        const rows = (
          await adm4.query<{ id: string; erased_at: string | null }>(
            "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
            [co, [q0, q1, q2, q3]],
          )
        ).rows;
        expect(rows.find((r) => r.id === q0)?.erased_at).not.toBeNull();
        expect(rows.find((r) => r.id === q1)?.erased_at).not.toBeNull();
        expect(rows.find((r) => r.id === q2)?.erased_at).toBeNull();
        expect(rows.find((r) => r.id === q3)?.erased_at).toBeNull();
      } finally {
        await adm4.end();
      }

      // 5. Seed 550185 pattern: 2-contact reversed merge (R1 -> R0 in copy; live reverses R0 -> R1 and erases both).
      const r0 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Rev R0",
        siteId: site,
      });
      const r1 = await createContact(bus, co, liveOwner, {
        kind: "person",
        name: "Rev R1",
        siteId: site,
      });
      await mergeContacts(bus, co, liveOwner, r0, r1);
      await cloneDatabase(liveDb, copyRev, [rt, bus, mig, jbs]);

      await unmergeContacts(bus, co, liveOwner, r0, r1);
      await mergeContacts(bus, co, liveOwner, r1, r0);
      expect((await personRights(bus, co, liveOwner, r1, "erase", 2))?.review).toBe(false);
      const snapRev = await captureLive();

      await restoreAndReopen(copyRev, snapRev);
      const admRev = await copyRev.connect("admin");
      try {
        const rows = (
          await admRev.query<{ id: string; erased_at: string | null }>(
            "select id, erased_at::text from weft.contacts where company_id=$1 and id=any($2)",
            [co, [r0, r1]],
          )
        ).rows;
        expect(rows.every((r) => r.erased_at !== null)).toBe(true);
      } finally {
        await admRev.end();
      }
    } finally {
      await liveDb.drop();
      await copy3.drop();
      await copy3NoGroups.drop();
      await copy3Sale.drop();
      await copy3Moved.drop();
      await copy4.drop();
      await copyRev.drop();
    }
  }, 120_000);

  it("0185 and 0186 compatibility: runs without error when 0187 functions and table are absent", async () => {
    const sales = await withCompany(migrator, COMPANY, currentSalesDecisions);
    await admin.query(
      "alter function weft.apply_sales_recovery(jsonb) rename to apply_sales_recovery_0187",
    );
    await admin.query(
      "alter function weft.sweep_sales_review_reminders() rename to sweep_sales_review_reminders_0187",
    );
    await admin.query(
      "alter table weft.sales_erasure_decisions rename to sales_erasure_decisions_0187",
    );
    try {
      expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(0);
      expect(await withCompany(migrator, COMPANY, currentSalesDecisions)).toEqual({
        decisions: [],
        groups: {},
      });
      expect(await withCompany(migrator, COMPANY, (c) => applySalesDecisions(c, sales))).toEqual(
        [],
      );
      await admin.query(
        "alter function weft.retained_sale_view(uuid,text) rename to retained_sale_view_0186",
      );
      try {
        expect(await readRetainedSale(business, COMPANY, owner, randomUUID(), "Check")).toBeNull();
        expect(await sweepSalesReviewReminders(jobs, COMPANY)).toBe(0);
      } finally {
        await admin.query(
          "alter function weft.retained_sale_view_0186(uuid,text) rename to retained_sale_view",
        );
      }
    } finally {
      await admin.query(
        "alter table weft.sales_erasure_decisions_0187 rename to sales_erasure_decisions",
      );
      await admin.query(
        "alter function weft.apply_sales_recovery_0187(jsonb) rename to apply_sales_recovery",
      );
      await admin.query(
        "alter function weft.sweep_sales_review_reminders_0187() rename to sweep_sales_review_reminders",
      );
    }
  });
});
