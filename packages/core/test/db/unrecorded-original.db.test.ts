// SPDX-License-Identifier: AGPL-3.0-only
// The original file of an older system that does not say who produced it (0178). Weft says that the
// author was not recorded, and never names the person who imports.
//
// The database starts one version before, with an imported original, and is upgraded. Only invented
// people of "Bottega Esempio" appear, at example.test.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import { writeOriginal } from "../../src/import/assets.ts";
import { hashImportToken } from "../../src/import/session.ts";
import {
  BUSINESS_ROLE,
  closeImportSession,
  createContact,
  createOwner,
  createSite,
  importAsset,
  importSalesRevision,
  issueInstallCode,
  listContactPrivateAssets,
  MIGRATOR_ROLE,
  openImportSession,
  personRights,
  RUNTIME_ROLE,
  readSalesRevision,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleSalesRevision,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { ORIGINAL_MUTANTS } from "./unrecorded-original.mutants.ts";

const COMPANY = randomUUID();
type Values = Record<string, unknown>;
type Kind = "sales" | "private_assets" | "conversations";
let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let site = "";
let open: { kind: Kind; session: Awaited<ReturnType<typeof openImportSession>> } | undefined;
/** Written before the upgrade. */
const old = {
  contact: "",
  row: {} as Values,
  id: "",
  listed: [] as unknown[],
  /** Written with both forms, past the library: that version read only the author. */
  both: {} as Values,
  refused: {} as Values,
};

const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
/** A company has one open import at a time, so another kind of rows closes the last one. */
async function session(kind: Kind) {
  if (open?.kind !== kind) {
    if (open) await closeImportSession(business, COMPANY, owner, open.session, "completed");
    const input = { source: "old", adapterKind: kind, batchKey: randomUUID() };
    open = { kind, session: await openImportSession(business, COMPANY, owner, input) };
  }
  return open.session;
}
const person = (name = "Anna Bianchi") =>
  createContact(business, COMPANY, owner, {
    kind: "person",
    name,
    siteId: site,
  });
const original = (contact: string, values: Values = {}): Values => {
  const bytes = Buffer.from(`%PDF-1.7\n% ${randomUUID()}\n%%EOF\n`);
  return {
    sourceTable: "files",
    sourceKey: randomUUID(),
    authorId: owner.id,
    createdAt: "2019-11-02T08:00:00Z",
    subjects: [contact],
    purpose: "operational",
    displayName: "quote-7.pdf",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes,
    ...values,
  };
};
const nobody = { authorId: undefined, authorNotRecorded: true };
// The rows of these tests are also wrong on purpose, so the database answers and not the types.
const write = async (row: Values) =>
  importAsset(business, COMPANY, owner, await session("private_assets"), row as never);
const applied = async (row: Values) => {
  const answer = await write(row);
  if (answer.outcome !== "applied") throw new Error(answer.outcome);
  return answer.targetId;
};
const said = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error) => (error as Error).message,
  );
/** The row as the database gets it, past the checks of the library. */
const direct = async (adapter: "asset" | "conversation_attachment", row: Values) => {
  const kind = adapter === "asset" ? "private_assets" : "conversations";
  const { sessionId, token, batchKey } = await session(kind);
  const { sourceTable, sourceKey, bytes, ...rest } = row;
  const sent = { ...rest, mediaType: "application/pdf" };
  return asViewer(business, COMPANY, owner, async (client) => {
    const answer = await client.query(
      `select weft.import_${adapter}($1,$2,$3,$4,$5,$6,$7) answer`,
      [
        sessionId,
        hashImportToken(token),
        batchKey,
        sourceTable,
        sourceKey,
        JSON.stringify(sent),
        bytes,
      ],
    );
    return answer.rows[0]?.answer as { outcome: string; targetId: string };
  });
};
const stored = async (id: string) =>
  (
    await sql(
      `select a.author_not_recorded, a.receipt_id is not null and a.receipt_id=r.id receipt, r.original_author
        from weft.private_assets a join weft.import_records r on r.target_id=a.id where a.id=$1`,
      [id],
    )
  )[0];
const listed = async (contact: string, id: string) =>
  (await listContactPrivateAssets(business, COMPANY, owner, contact)).find((row) => row.id === id);
const exported = async (contact: string) =>
  (
    (await personRights(business, COMPANY, owner, contact, "export")) as never as {
      data: { originals: Values[] };
    }
  ).data.originals;
const count = async () =>
  (
    await sql<{ n: number }>(
      `select ((select count(*) from weft.private_assets)+(select count(*) from weft.import_records)
        +(select count(*) from weft.record_subjects))::int n`,
    )
  )[0]?.n;

const OLDER = "imports no declaration that the database of the version before would lose";
const BEFORE = "keeps the author of an original imported before the upgrade";
const UNKNOWN = "imports an original without its author, and says so in the list and in the export";
const WRONG = "refuses an original that has neither the author nor the declaration, or has both";
const MESSAGE = "still needs the author of a file that came with a message";
const CONSTRAINT = "refuses in the database the declaration on an original that was not imported";
const FIXED = "never changes the declaration or the receipt of an original";
const LATER =
  "takes an original in a later run than its document, and leaves the document as it is";

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");
  const runtime = database.pool(RUNTIME_ROLE);
  const migrator = await database.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  const to = shipped.findIndex(({ name }) => name === "0178_unrecorded_original");
  await migrate(migrator, to < 0 ? shipped : shipped.slice(0, to));
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  const id = await createOwner(
    runtime,
    COMPANY,
    { code, name: "Paolo", email: "paolo@example.test" },
    async () => "scrypt:test-only-hash",
  );
  owner = {
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(database, id) },
  };
  site = await createSite(business, COMPANY, owner, "Milano");
  await setPersonSites(business, COMPANY, owner, owner.id, [site]);
  old.contact = await person();
  old.row = original(old.contact);
  old.id = await applied(old.row);
  old.both = original(await person(), { authorNotRecorded: true });
  await direct("asset", old.both);
  const written = await count();
  old.refused = {
    declared: await said(write(original(old.contact, nobody))),
    both: await said(write(original(old.contact, { authorNotRecorded: true }))),
    "nothing written": (await count()) === written,
  };
  // The program reads this list also on a database one version older.
  old.listed = await listContactPrivateAssets(business, COMPANY, owner, old.contact);
  const kept = "select * from weft.private_assets order by id";
  const before = await sql(kept);
  await migrate(migrator, shipped.slice(0, to + 1));
  expect(await said(write(original(old.contact, { salesRevisionId: randomUUID() })))).toContain(
    "invalid import input (salesRevisionId): this database is older than the field",
  );
  expect(await count()).toBe(written);
  await migrate(migrator, shipped);
  expect(await sql(kept)).toEqual(before.map((row) => expect.objectContaining(row)));
  await applyMutant(admin, ORIGINAL_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

afterAll(async () => {
  await database?.drop();
});

it(OLDER, async () => {
  const older =
    "invalid import input (authorNotRecorded): this database is older than the field. Update Weft, then import the row again";
  expect(old.refused).toEqual({ declared: older, both: older, "nothing written": true });
});

it(BEFORE, async () => {
  expect(old.listed, "list before").toEqual([
    {
      id: old.id,
      displayName: "quote-7.pdf",
      mediaType: "application/pdf",
      byteSize: (old.row.bytes as Buffer).length,
    },
  ]);
  expect(await write(old.row), "again").toMatchObject({ outcome: "skipped", targetId: old.id });
  // Both forms together are a mistake, also on a row that is already there.
  expect(await said(write({ ...old.row, authorNotRecorded: true })), "both").toBe("file_malformed");
  expect(await said(direct("asset", old.both)), "both, again").toBe("invalid asset import");
  expect(await write({ ...old.row, ...nobody }), "another row").toEqual({ outcome: "conflict" });
  expect(await stored(old.id)).toMatchObject({
    author_not_recorded: false,
    original_author: owner.id,
  });
  expect(await listContactPrivateAssets(business, COMPANY, owner, old.contact)).toEqual(old.listed);
  for (const file of await exported(old.contact))
    expect(file, "export").not.toHaveProperty("authorNotRecorded");
});

it(UNKNOWN, async () => {
  const contact = await person("Bruno Neri");
  const row = original(contact, nobody);
  const id = await applied(row);
  const signed = await applied(original(contact, { displayName: "signed.pdf" }));
  expect(await stored(id), "stored").toEqual({
    author_not_recorded: true,
    receipt: true,
    original_author: null,
  });
  expect(await stored(signed), "stored author").toEqual({
    author_not_recorded: false,
    receipt: true,
    original_author: owner.id,
  });
  expect(await listed(contact, id), "listed").toMatchObject({ authorNotRecorded: true });
  expect(await listed(contact, signed), "listed author").not.toHaveProperty("authorNotRecorded");
  const files = await exported(contact);
  const file = (name: string) => files.find((entry) => entry.name === name);
  expect(file("quote-7.pdf"), "exported").toMatchObject({ authorNotRecorded: true });
  expect(file("signed.pdf"), "exported author").toBeDefined();
  expect(file("signed.pdf"), "exported author").not.toHaveProperty("authorNotRecorded");
  expect(JSON.stringify(files), "who imports").not.toContain(owner.id);
  const written = await count();
  expect(await write(row), "again").toMatchObject({ outcome: "skipped", targetId: id });
  expect(await said(write({ ...row, authorId: owner.id })), "both, again").toBe("file_malformed");
  expect(await count(), "nothing written").toBe(written);
});

it(WRONG, async () => {
  const contact = await person("Carla Verdi");
  const written = await count();
  const wrong: [string, Values][] = [
    ["neither", { authorId: undefined }],
    ["null author", { authorId: null }],
    ["both", { authorNotRecorded: true }],
    ["null and declared", { authorId: null, authorNotRecorded: true }],
    ["false", { ...nobody, authorNotRecorded: false }],
    ["word", { ...nobody, authorNotRecorded: "true" }],
    ["stranger", { authorId: randomUUID() }],
  ];
  for (const [name, values] of wrong) {
    const row = original(contact, values);
    expect(await said(write(row)), `library, ${name}`).not.toBe("done");
    expect(await said(direct("asset", row)), `database, ${name}`).toBe("invalid asset import");
  }
  expect(await count(), "nothing written").toBe(written);
});

it(MESSAGE, async () => {
  const row = original(await person("Dario Blu"), nobody);
  const message = "invalid asset import";
  expect(await said(direct("conversation_attachment", row)), "database").toBe(message);
  const conversations = await session("conversations");
  expect(
    await said(
      asViewer(business, COMPANY, owner, (client) =>
        writeOriginal(client, conversations, row as never, "conversations"),
      ),
    ),
    "library",
  ).toContain("authorId");
  const both = original(await person(), { authorNotRecorded: true });
  expect(
    await said(
      asViewer(business, COMPANY, owner, (client) =>
        writeOriginal(client, conversations, both as never, "conversations"),
      ),
    ),
    "library, both",
  ).toContain("authorNotRecorded");
});

it(CONSTRAINT, async () => {
  const imported = await applied(original(await person("Elena Rosa"), nobody));
  const [receipt] = await sql<{ id: string }>(
    "select id from weft.import_records where target_id=$1",
    [imported],
  );
  const add = async (columns: Values) => {
    const row = {
      company_id: COMPANY,
      purpose: "operational",
      media_type: "application/pdf",
      display_name: "native.pdf",
      original: Buffer.from("a"),
      fingerprint: createHash("sha256").update("a").digest(),
      id: randomUUID(),
      ...columns,
    };
    const names = Object.keys(row);
    try {
      await admin.query(
        `insert into weft.private_assets(${names}) values(${names.map((_, i) => `$${i + 1}`)})`,
        Object.values(row),
      );
      return "done";
    } catch (error) {
      return (error as { constraint?: string }).constraint ?? String(error);
    }
  };
  expect(await add({ author_not_recorded: true }), "no receipt").toBe(
    "private_assets_author_recorded",
  );
  expect(await add({ author_not_recorded: true, receipt_id: receipt?.id }), "of another").toBe(
    "private_assets_receipt",
  );
  expect(await add({ sales_revision_id: randomUUID() }), "native link").toBe("original_import");
  expect(await add({}), "native").toBe("done");
});

it(FIXED, async () => {
  const contact = await person("Fabio Viola");
  const unknown = await applied(original(contact, nobody));
  const signed = await applied(original(contact));
  const change = (id: string, set: string) =>
    said(admin.query(`update weft.private_assets set ${set} where id=$1`, [id]));
  for (const id of [unknown, signed])
    expect(await change(id, "author_not_recorded=not author_not_recorded"), "declaration").toBe(
      "immutable original",
    );
  expect(await change(signed, "receipt_id=null"), "receipt").toBe("immutable original");
  expect(await change(old.id, `receipt_id=gen_random_uuid()`), "old receipt").toBe(
    "immutable original",
  );
});

it(LATER, async () => {
  const contact = await person("Gina Gialli");
  const base = sampleSalesRevision(owner.id, [contact]);
  const { authorId: _author, ...document } = base;
  const row = {
    ...document,
    authorNotRecorded: true,
    sequence: 1,
    sourceTable: "orders",
    sourceKey: "1",
    document: { ...base.document, number: "ORD-1" },
  };
  const importSale = async () =>
    importSalesRevision(business, COMPANY, owner, await session("sales"), row as never);
  const sale = (await importSale()) as { outcome: string; targetId: string };
  expect(sale.outcome).toBe("applied");
  const state = () =>
    sql(
      `select to_jsonb(s) sale,to_jsonb(r) receipt,
          (select jsonb_agg(to_jsonb(l) order by l.id) from weft.record_subjects l where l.record_id=s.id) links
        from weft.sales_revisions s join weft.import_records r on r.target_id=s.id where s.id=$1`,
      [sale.targetId],
    );
  const before = await state();
  // Another run: the session of the documents is closed.
  const linked = original(contact, { ...nobody, salesRevisionId: sale.targetId });
  const id = await applied(linked);
  const read = (revision = sale.targetId) =>
    readSalesRevision(business, COMPANY, owner, revision, { originals: true });
  expect((await read())?.originals, "linked").toMatchObject([
    { id, revision: 1, authorNotRecorded: true },
  ]);
  expect(await write(linked)).toMatchObject({ outcome: "skipped" });
  expect(await write({ ...linked, salesRevisionId: undefined })).toMatchObject({
    outcome: "conflict",
  });
  expect(await exported(contact)).toContainEqual(
    expect.objectContaining({ salesRevisionId: sale.targetId }),
  );
  expect(await personRights(business, COMPANY, owner, contact, "export")).toMatchObject({
    data: { salesRevisions: [{ id: sale.targetId }] },
  });
  await expect(
    direct("conversation_attachment", original(contact, { salesRevisionId: sale.targetId })),
  ).rejects.toThrow("invalid asset import");
  const wrong = await write(original(await person(), { salesRevisionId: sale.targetId })).catch(
    () => null,
  );
  expect(wrong, "subjects").toBeNull();
  await expect(
    write(original(contact, { purpose: "consent", salesRevisionId: sale.targetId })),
    "purpose",
  ).rejects.toThrow();
  expect(await state(), "document").toEqual(before);
  expect(await importSale(), "document again").toMatchObject({
    outcome: "skipped",
    targetId: sale.targetId,
  });
  expect(await state(), "document after its second run").toEqual(before);
  expect(await listed(contact, id), "listed").toMatchObject({ authorNotRecorded: true });
  const second = await importSalesRevision(business, COMPANY, owner, await session("sales"), {
    ...row,
    sourceKey: "2",
    previousId: sale.targetId,
    document: { ...row.document, revision: 2 },
  } as never);
  if (second.outcome !== "applied") throw new Error("Missing revision");
  expect((await read(second.targetId))?.originals, "earlier revision").toMatchObject([
    { id, revision: 1 },
  ]);
  await expect(
    sql("update weft.private_assets set sales_revision_id=null where id=$1", [id]),
  ).rejects.toThrow("immutable original revision");
  if (open) await closeImportSession(business, COMPANY, owner, open.session, "completed");
  open = undefined;
  const other = await openImportSession(business, COMPANY, owner, {
    source: "other",
    adapterKind: "private_assets",
    batchKey: randomUUID(),
  });
  try {
    expect(
      await said(importAsset(business, COMPANY, owner, other, linked as never)),
      "source",
    ).toBe("file_malformed");
  } finally {
    await closeImportSession(business, COMPANY, owner, other, "completed");
  }
  await sql("update weft.private_assets set revoked_at=now() where id=$1", [id]);
  expect((await read())?.originals, "hidden").toBeUndefined();
});
