// SPDX-License-Identifier: AGPL-3.0-only

// Cover letter and supplier share (S103). Duration, open counts and the closed
// field list are owner settings. A free-text decision is bound to that text
// and that quote revision. Visit does not consume an open. Every request that
// starts from the beginning of the file consumes one open.
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  type MockInstance,
  onTestFinished,
  vi,
} from "vitest";
import * as healthModule from "../../src/ai/health.ts";
import { asViewer } from "../../src/contacts.ts";
import { dispatchReply } from "../../src/conversation-mail.ts";
import * as conversations from "../../src/conversations.ts";
import { performAction } from "../../src/core-actions.ts";
import {
  activateDirect,
  addQuoteLine,
  approveQuoteLetter,
  askLetterDraft,
  assistantSettings,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  cancelOrder,
  cancelQuote,
  capabilityTokenHash,
  changePlugin,
  changeShareSettings,
  closeQuoteLetterSend,
  configureMailbox,
  connectDirect,
  createContact,
  createCustomRole,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  deactivatePerson,
  decideShareText,
  defaultShareFields,
  directSettings,
  ensureDefaultConversationChannels,
  installOfficialPlugin,
  installPlugin,
  issueAssetLink,
  issueInstallCode,
  issueQuoteShare,
  letterAssistant,
  letterBodyHash,
  linkMail,
  listLetterMailTargets,
  listPrices,
  listShareFreeTexts,
  loadPrintFonts,
  MIGRATOR_ROLE,
  mergeContacts,
  openAssetDownload,
  openShareDownload,
  type PersonActor,
  personRights,
  previewLetterDraft,
  previewQuoteShare,
  previewQuoteShareDocument,
  printQuoteLetter,
  QuoteDeniedError,
  QuoteInputError,
  type QuoteLetter,
  QuoteSalesOffError,
  RUNTIME_ROLE,
  readContact,
  readOrderCancellation,
  readPrintedText,
  readQuoteLetter,
  readQuoteShare,
  readRoles,
  readShareSettings,
  receiveConversationMessage,
  removeDirect,
  reviseQuote,
  revokeQuoteShare,
  SHARE_FILE_NAME,
  saveQuoteLetter,
  selectRegime,
  sendQuoteLetter,
  setPersonRoles,
  setPersonSites,
  setPrice,
  simulateMail,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import {
  LETTER_SENT_REF,
  SHARE_ISSUED_REF,
  SHARE_SETTINGS_CHANGED_REF,
} from "../../src/quote-actions.ts";
import { type RightsReplica, replayRights, replicateRights } from "../../src/restore.ts";
import { coreStores } from "../../src/rights.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import * as webLines from "../../src/web-lines.ts";
import { beforeOrderSheets } from "./before-order-sheets.ts";
import { mutateDocument } from "./document.mutants.ts";
import { LETTER_MUTANTS } from "./letter.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";

interface Company {
  id: string;
  owner: PersonActor;
  milano: string;
  torino: string;
  anna: string;
  mailAnna: string;
  giulia: PersonActor;
  rita: PersonActor;
  priceId: string;
}

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Pool;
let first: Company;
let barrier: MockInstance<typeof gate.targetBarrierStatus>;

async function actor(id: string): Promise<PersonActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

async function role(key: string): Promise<string> {
  const found = (await readRoles(business, first.id, first.owner)).find(
    (item) => item.readyKey === key,
  );
  if (found === undefined) throw new Error(`${key} is missing`);
  return found.id;
}

async function member(name: string, roleId: string, siteId: string): Promise<PersonActor> {
  const id = await createPerson(
    business,
    first.id,
    first.owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    passwordHash,
  );
  await setPersonRoles(business, first.id, first.owner, id, [roleId]);
  await setPersonSites(business, first.id, first.owner, id, [siteId]);
  return actor(id);
}

async function company(name: string, ownerEmail: string): Promise<Company> {
  const id = randomUUID();
  await withCompany(runtime, id, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [id, name]),
  );
  const code = await issueInstallCode(runtime, id);
  const owner = await actor(
    await createOwner(runtime, id, { code, name: "Marco", email: ownerEmail }, passwordHash),
  );
  const milano = await createSite(business, id, owner, "Milano");
  const torino = await createSite(business, id, owner, "Torino");
  const anna = await createContact(business, id, owner, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  await installOfficialPlugin(business, id, owner, "com.weft.tax-it");
  await installOfficialPlugin(business, id, owner, VENDITE_ID);
  await selectRegime(business, id, owner, "it");
  const product = await createProduct(business, id, owner, CHAIR);
  const variant = await createVariant(business, id, owner, product, "Naturale");
  const list = await createPriceList(business, id, owner, "Listino", "EUR", true);
  await setPrice(business, id, owner, list, variant, 12_000n);
  const price = (await listPrices(business, id, owner)).find((row) => row.variantId === variant);
  if (price === undefined) throw new Error("the chair has no price");
  return {
    id,
    owner,
    milano,
    torino,
    anna,
    mailAnna: "",
    giulia: owner,
    rita: owner,
    priceId: price.id,
  };
}

async function chairs(
  target: Company,
  title = "Due sedie",
  contact = target.anna,
  who: PersonActor = target.owner,
  body = CHAIR,
): Promise<string> {
  const quote = await createQuote(business, target.id, who, contact, title);
  await addQuoteLine(business, target.id, who, quote, {
    kind: "vendite.product",
    priceId: target.priceId,
    category: "standard",
    body,
    quantity: 2,
  });
  return quote;
}

async function giuliaContact(name: string): Promise<string> {
  return createContact(business, first.id, first.giulia, {
    kind: "person",
    name,
    siteId: first.milano,
  });
}

async function shown(quote: string) {
  const letter = await readQuoteLetter(business, first.id, first.owner, quote);
  if (!letter) throw new Error("the letter is missing");
  return { revision: letter.revision, hash: letter.hash };
}

async function approveShown(quote: string, who: PersonActor = first.owner) {
  const letter = await readQuoteLetter(business, first.id, who, quote);
  if (!letter) throw new Error("the letter is missing");
  return approveQuoteLetter(business, first.id, who, quote, {
    revision: letter.revision,
    hash: letter.hash,
  });
}

async function decideAll(quote: string): Promise<void> {
  const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
  if (!listed) throw new Error("free texts missing");
  for (const item of listed.texts) {
    await decideShareText(business, first.id, first.owner, quote, {
      hash: item.hash,
      choice: "include",
    });
  }
}

async function issueShown(quote: string, who: PersonActor = first.owner) {
  const preview = await previewQuoteShareDocument(business, first.id, who, quote);
  return issueQuoteShare(business, first.id, who, quote, {
    revision: preview.revision,
    hash: preview.hash,
  });
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

function printed(bytes: Buffer, fonts: Awaited<ReturnType<typeof loadPrintFonts>>): string {
  return readPrintedText(bytes, fonts)
    .runs.map((run) => run.text)
    .join("\n");
}

function tokenOf(url: string): { asset: string; token: string } {
  const parsed = new URL(url, "https://weft.example.test");
  const asset = parsed.searchParams.get("file") ?? "";
  const token = parsed.hash.slice(1);
  return { asset, token };
}

let mailThread = "";

function mailScope() {
  return { business, companyId: first.id, actor: first.owner };
}

/** A new approved letter on a new quote of the contact with the mail thread. */
async function readyToSend(title: string) {
  const quote = await chairs(first, title, first.mailAnna);
  await saveQuoteLetter(business, first.id, first.owner, quote, `Lettera: ${title}.`);
  await approveShown(quote);
  const [target] = await listLetterMailTargets(business, first.id, first.owner, quote);
  if (!target) throw new Error("the mail target is missing");
  const input = {
    ...(await shown(quote)),
    threadId: target.threadId,
    recipient: target.recipient,
  };
  return { quote, target, input };
}

async function sentMessages(title: string): Promise<number> {
  const found = await admin.query(
    "select count(*)::int as n from weft.conversation_messages where thread_id=$1 and body=$2",
    [mailThread, `Lettera: ${title}.`],
  );
  return found.rows[0].n;
}

const letterState = async (quote: string) =>
  (await readQuoteLetter(business, first.id, first.owner, quote))?.state;

/** A person who is not the owner and may update every quote of the site. */
async function colleague(name: string): Promise<PersonActor> {
  const roleId = await createCustomRole(business, first.id, first.owner, {
    name: `Preventivi ${name}`,
    required: false,
    bundles: [
      { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "all" },
      { resource: "quote", operation: "update", fields: ["lines"], scope: "all" },
      { resource: "contact", operation: "read", fields: ["name", "files"], scope: "all" },
    ],
  });
  return member(name, roleId, first.milano);
}

/** A database fault on the reply itself, to choose where a send stops. */
async function withFault<T>(timing: string, statement: string, run: () => Promise<T>): Promise<T> {
  await admin.query(`create function weft.test_letter_fault() returns trigger
    language plpgsql security definer as $$ begin ${statement}; return new; end $$`);
  await admin.query(`create trigger zz_test_letter_fault ${timing} insert on weft.conversation_messages
    for each row execute function weft.test_letter_fault()`);
  try {
    return await run();
  } finally {
    await admin.query("drop trigger zz_test_letter_fault on weft.conversation_messages");
    await admin.query("drop function weft.test_letter_fault()");
  }
}

const HOLDERS = ["weft.private_assets", "weft.quote_letters", "weft.quote_share_texts"];
const NO_SHARE_ROWS = { letters: 0, texts: 0, shares: 0, downloads: 0, assets: 0, bound: 0 };

async function shareRows(quote: string, asset: string) {
  return (
    await admin.query(
      `select (select count(*) from weft.quote_letters where quote_id=$1)::int letters,
              (select count(*) from weft.quote_share_texts where quote_id=$1)::int texts,
              (select count(*) from weft.quote_shares where quote_id=$1)::int shares,
              (select count(*) from weft.quote_share_downloads d
                 where not exists(select from weft.quote_shares s where s.id=d.share_id))::int downloads,
              (select count(*) from weft.private_assets where id=$2)::int assets,
              (select count(*) from weft.record_subjects where record_id=$2)::int bound`,
      [quote, asset],
    )
  ).rows[0];
}

/** Every table that still holds one of the traces in any column, bytes as hex. */
async function tablesHolding(traces: readonly string[]): Promise<string[]> {
  const tables = await admin.query<{ name: string }>(
    `select format('%I.%I', schemaname, tablename) as name from pg_tables
      where schemaname not in ('pg_catalog','information_schema') order by 1`,
  );
  const holding: string[] = [];
  for (const { name } of tables.rows) {
    const found = await admin.query(
      `select 1 from ${name} t, unnest($1::text[]) trace where strpos(t::text, trace) > 0 limit 1`,
      [traces],
    );
    if (found.rowCount) holding.push(name);
  }
  return holding;
}

const SHARE_TABLES = [
  ["quotes", "id=$1"],
  ["private_assets", "id=$2"],
  ["record_subjects", "record_id=$2"],
  ["quote_letters", "quote_id=$1"],
  ["quote_share_texts", "quote_id=$1"],
  ["quote_shares", "quote_id=$1"],
  ["quote_share_downloads", "share_id in (select id from weft.quote_shares where quote_id=$1)"],
] as const;

async function snapshotShare(quote: string, asset: string): Promise<[string, string][]> {
  const kept: [string, string][] = [];
  for (const [table, where] of SHARE_TABLES) {
    const found = await admin.query<{ rows: string }>(
      `select coalesce(jsonb_agg(to_jsonb(t)), '[]')::text as rows from weft.${table} t
        where ${where} and $1::uuid is not null and $2::uuid is not null`,
      [quote, asset],
    );
    kept.push([table, found.rows[0]?.rows ?? "[]"]);
  }
  return kept;
}

/** Puts the copied rows back and forgets the journal entries of this person. */
async function restoreShare(kept: [string, string][], subject: string): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query("set session_replication_role = replica");
    for (const [table, rows] of kept) {
      await client.query(
        `insert into weft.${table} select * from jsonb_populate_recordset(null::weft.${table}, $1) on conflict do nothing`,
        [rows],
      );
    }
    await client.query(`update weft.contacts set erased_at = null where company_id=$1 and id=$2`, [
      first.id,
      subject,
    ]);
    await client.query(
      `delete from weft.person_rights where company_id=$1 and ordinal >=
         (select min(ordinal) from weft.person_rights where company_id=$1 and subject_id=$2)`,
      [first.id, subject],
    );
  } finally {
    await client.query("reset session_replication_role");
    client.release();
  }
}

/** Runs `change` after the send began and before the reply is recorded. */
function beforeReply(change: () => Promise<unknown>) {
  const real = conversations.sendConversationReply;
  return vi
    .spyOn(conversations, "sendConversationReply")
    .mockImplementationOnce(async (...args) => {
      await change();
      return real(...args);
    });
}

async function begin(
  quote: string,
  input: { revision: number; hash: string; threadId: string; recipient: string },
): Promise<string> {
  const started = await performAction<{ call: string }>(business, {
    companyId: first.id,
    actor: first.owner,
    via: "web",
    action: LETTER_SENT_REF,
    target: { kind: "quote", id: quote },
    input: {
      revision: input.revision,
      hash: Buffer.from(input.hash, "hex"),
      thread: input.threadId,
      recipient: input.recipient,
    },
  });
  return started.call;
}

const finish = (who: PersonActor, quote: string, attempt: string, outcome: string) =>
  asViewer(business, first.id, who, (client) =>
    client.query("select weft.quote_letter_finish_send($1,$2,$3)", [quote, attempt, outcome]),
  );

/** An administrator's change, in the company: the row policies apply to the triggers. */
async function change(statement: string, values: unknown[]) {
  const client = await admin.connect();
  try {
    await client.query("select set_config('weft.company_id',$1,false)", [first.id]);
    return await client.query(statement, values);
  } finally {
    await client.query("reset weft.company_id");
    client.release();
  }
}

const age = (quote: string) =>
  admin.query(
    "update weft.quote_letters set updated_at=clock_timestamp()-interval '6 minutes' where quote_id=$1",
    [quote],
  );

const addLine = (quote: string) =>
  addQuoteLine(business, first.id, first.owner, quote, {
    kind: "vendite.note",
    priceId: null,
    body: "Riga aggiunta",
    quantity: 1,
  });

const closing: Promise<void>[] = [];

function pool(connectionString: string, max: number): pg.Pool {
  const made = new pg.Pool({ connectionString, max });
  made.on("connect", (client) => {
    client.on("error", () => undefined);
    closing.push(new Promise<void>((resolve) => client.once("end", () => resolve())));
  });
  return made;
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = pool(database.urlFor(RUNTIME_ROLE), 10);
  business = pool(database.urlFor(BUSINESS_ROLE), 20);
  admin = pool(database.adminUrl, 10);
  await admin.query("drop index weft.companies_one_company");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  vi.stubEnv("WEFT_VAULT_KEY", "ab".repeat(32));
  first = await company("Bottega Esempio", "marco@example.test");
  first.giulia = await member("Giulia", await role("sales"), first.milano);
  first.rita = await member("Rita", await role("read_only"), first.milano);
  first.mailAnna = await createContact(business, first.id, first.owner, {
    kind: "person",
    name: "Anna Conti",
    siteId: first.milano,
    email: "anna.conti@example.test",
  });
  expect(await installOfficialPlugin(business, first.id, first.owner, CONVERSATIONS_ID)).toEqual({
    answer: "installed",
  });
  await ensureDefaultConversationChannels(business, first.id, first.owner);
  await receiveConversationMessage(business, first.id, first.owner, {
    kind: "email",
    lineKey: "default",
    externalId: "email-letter-1",
    contactId: first.mailAnna,
    subject: "Delivery question",
    body: "Ordinary operational email text.",
    origin: "email",
    label: "operational",
  });
  // The only mail that can leave: a mailbox thread the owner answers.
  await setPersonSites(business, first.id, first.owner, first.owner.id, [
    first.milano,
    first.torino,
  ]);
  expect(await installOfficialPlugin(business, first.id, first.owner, "com.weft.email")).toEqual({
    answer: "installed",
  });
  const scope = mailScope();
  await configureMailbox(scope, {
    address: "letters@example.test",
    operator: first.owner.id,
    site: first.milano,
    delegated: true,
    consentPurpose: "archive",
  });
  expect(
    await simulateMail(scope, {
      kind: "message",
      to: "letters@example.test",
      from: "anna.conti@example.test",
      authenticated: true,
      messageId: "<letter-one@example.test>",
      body: "Ordinary question about the delivery.",
      subject: "Delivery",
    }),
  ).toBe(true);
  const thread = (
    await admin.query<{ id: string }>(
      "select id from weft.conversation_threads where peer_address='anna.conti@example.test' and received_by is not null",
    )
  ).rows[0];
  if (!thread) throw new Error("the mail thread is missing");
  mailThread = thread.id;
  await linkMail(scope, mailThread, first.mailAnna);
  await applyMutant(admin, LETTER_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => {
  barrier?.mockRestore();
  vi.unstubAllEnvs();
  await admin?.end();
  await business?.end();
  await runtime?.end();
  await Promise.all(closing);
  await database?.drop();
});

describe("cover letter", () => {
  it("saves, approves and prints a handwritten letter bound to that revision", async () => {
    const quote = await chairs(first, "Lettera");
    const saved = await saveQuoteLetter(
      business,
      first.id,
      first.owner,
      quote,
      "Gentile fornitore,\nin allegato il preventivo.",
    );
    expect(saved).toMatchObject({ approved: false, sent: false, state: "draft" });
    expect(saved.hash).toBe(letterBodyHash(saved.body));
    const approved = await approveShown(quote);
    expect(approved.approved).toBe(true);
    const printedLetter = await printQuoteLetter(business, first.id, first.owner, quote);
    expect(printedLetter.fileName).toBe(SHARE_FILE_NAME);
    const fonts = await loadPrintFonts();
    const text = printed(printedLetter.bytes, fonts);
    expect(text).toContain("Bottega Esempio");
    expect(text).toContain("Gentile fornitore,");
    expect(text).not.toContain("12000");
    expect(text).not.toContain("Anna Bianchi");
    await expect(printQuoteLetter(business, first.id, first.owner, quote)).resolves.toMatchObject({
      fileName: SHARE_FILE_NAME,
    });
    const changed = await saveQuoteLetter(
      business,
      first.id,
      first.owner,
      quote,
      "Testo nuovo dopo l'approvazione.",
    );
    expect(changed.approved).toBe(false);
    await expect(printQuoteLetter(business, first.id, first.owner, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
  });

  it("refuses to print a letter that is not approved", async () => {
    const quote = await chairs(first, "Senza approvazione");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Bozza.");
    await expect(printQuoteLetter(business, first.id, first.owner, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
  });

  it("refuses to send a letter that is not approved", async () => {
    const quote = await chairs(first, "Invio senza approvazione", first.mailAnna);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Bozza da non inviare.");
    const mail = await listLetterMailTargets(business, first.id, first.owner, quote);
    expect(mail.length).toBeGreaterThan(0);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...(await shown(quote)),
        threadId: mail[0]!.threadId,
        recipient: mail[0]!.recipient,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("draft");
    expect(letter?.approved).toBe(false);
  });

  it("refuses to send a letter when the contact has no conversation", async () => {
    const quote = await chairs(first, "Senza conversazione");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo da inviare.");
    await approveShown(quote);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...(await shown(quote)),
        threadId: randomUUID(),
        recipient: "anna.conti@example.test",
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("approved");
    expect(letter?.approved).toBe(true);
  });

  it("refuses approval of a hash the page did not show", async () => {
    const quote = await chairs(first, "Hash visto");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo visto dal titolare.");
    const seen = await shown(quote);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo cambiato da altri.");
    await expect(
      approveQuoteLetter(business, first.id, first.owner, quote, seen),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.approved).toBe(false);
    expect(letter?.body).toBe("Testo cambiato da altri.");
  });

  it("refuses approval of a revision the page did not show", async () => {
    const quote = await chairs(first, "Revisione vista");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo.");
    const seen = await shown(quote);
    await expect(
      approveQuoteLetter(business, first.id, first.owner, quote, {
        revision: seen.revision + 1,
        hash: seen.hash,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("lets a reader print an approved letter and refuses every write", async () => {
    const quote = await chairs(first, "Sola lettura");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera da stampare.");
    await approveShown(quote);
    await expect(printQuoteLetter(business, first.id, first.rita, quote)).resolves.toMatchObject({
      fileName: SHARE_FILE_NAME,
    });
    await expect(
      saveQuoteLetter(business, first.id, first.rita, quote, "Scritta da sola lettura."),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    await expect(approveShown(quote, first.rita)).rejects.toBeInstanceOf(QuoteDeniedError);
    await decideAll(quote);
    await expect(issueShown(quote, first.rita)).rejects.toBeInstanceOf(QuoteDeniedError);
  });

  it("refuses a letter draft while the record assistant is off", async () => {
    const contact = await giuliaContact("Assistente Giulia");
    const quote = await chairs(first, "Assistente spento", contact, first.giulia);
    const view = await letterAssistant(business, first.id, first.giulia, quote);
    expect(view.enabled).toBe(false);
    expect(view.providers).toEqual([]);
    await expect(
      previewLetterDraft(business, first.id, first.giulia, quote, {
        question: "Bozza con testo sanitario possibile.",
        revision: "none",
        selected: [],
        source: null,
        stamp: view.stamp,
      }),
    ).rejects.toThrow(/assistant_changed|ai_policy/);
  });

  it("refuses writes on a superseded or cancelled quote", async () => {
    const quote = await chairs(first, "Superato");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera.");
    await approveShown(quote);
    const next = await reviseQuote(business, first.id, first.owner, quote);
    await expect(
      saveQuoteLetter(business, first.id, first.owner, quote, "Dopo la revisione."),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    await expect(approveShown(quote)).rejects.toBeInstanceOf(QuoteDeniedError);
    await saveQuoteLetter(business, first.id, first.owner, next, "Nuova revisione.");
    await cancelQuote(business, first.id, first.owner, next);
    await expect(
      saveQuoteLetter(business, first.id, first.owner, next, "Dopo l'annullo."),
    ).rejects.toBeDefined();
  });
});

describe("supplier share settings", () => {
  it("starts with thirty minutes, three opens and the closed field list", async () => {
    const settings = await readShareSettings(business, first.id, first.owner);
    expect(settings).toMatchObject({
      seconds: 1800,
      maxOpens: 3,
      warningAck: false,
      fields: defaultShareFields(),
    });
  });

  it("refuses an unknown field key and an off field without the owner warning", async () => {
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: { extra: true },
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: { customer_name: true },
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const saved = await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { customer_name: true },
      warning: true,
    });
    expect(saved.fields.customer_name).toBe(true);
    expect(saved.warningAck).toBe(true);
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: defaultShareFields(),
      warning: false,
    });
  });

  it("refuses a duration or an open count past the owner caps", async () => {
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 604801,
        opens: 3,
        fields: defaultShareFields(),
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 11,
        fields: defaultShareFields(),
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("lets the database refuse unknown keys and a missing warning around TypeScript", async () => {
    const run = (input: Record<string, unknown>) =>
      performAction(business, {
        companyId: first.id,
        actor: first.owner,
        via: "web",
        action: SHARE_SETTINGS_CHANGED_REF,
        target: { kind: "catalog", id: first.id },
        input: input as never,
      });
    await expect(
      run({ seconds: 1800, opens: 3, fields: { extra: false }, warning: false }),
    ).rejects.toBeDefined();
    await expect(
      run({ seconds: 1800, opens: 3, fields: { prices: true }, warning: false }),
    ).rejects.toBeDefined();
    await expect(
      run({ seconds: 1800, opens: 3, fields: { customer_name: true }, warning: false }),
    ).rejects.toBeDefined();
    // The function refuses the limits itself, before the table constraint.
    for (const limits of [
      { seconds: 604801, opens: 3 },
      { seconds: 1800, opens: 11 },
    ]) {
      await expect(run({ ...limits, fields: {}, warning: false })).rejects.toMatchObject({
        cause: { code: "22023" },
      });
    }
  });
});

describe("supplier document", () => {
  it("refuses generation until every free text of that revision is decided", async () => {
    const quote = await chairs(first, "Testi liberi");
    await expect(
      previewQuoteShareDocument(business, first.id, first.owner, quote),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    expect(listed?.texts.map((item) => item.original)).toEqual(["Testi liberi", CHAIR]);
    expect(listed?.texts.every((item) => item.choice === null)).toBe(true);
  });

  it("lists a repeated line body once, because the decision is bound to that text", async () => {
    const quote = await chairs(first, "Due sedie");
    await addQuoteLine(business, first.id, first.owner, quote, {
      kind: "vendite.product",
      priceId: first.priceId,
      category: "standard",
      body: CHAIR,
      quantity: 2,
    });
    await addQuoteLine(business, first.id, first.owner, quote, {
      kind: "vendite.note",
      priceId: null,
      body: "Nota a mano",
      quantity: 1,
    });
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    expect(listed?.texts.map((item) => item.original)).toEqual(["Due sedie", CHAIR, "Nota a mano"]);
  });

  it("issues one file, preview does not consume, a confirmed download counts once", async () => {
    const quote = await chairs(first, "Due sedie");
    await decideAll(quote);
    const preview = await previewQuoteShareDocument(business, first.id, first.owner, quote);
    expect(preview.fields.reference).toBe(true);
    expect(preview.pdf.length).toBeGreaterThan(0);
    const issued = await issueQuoteShare(business, first.id, first.owner, quote, {
      revision: preview.revision,
      hash: preview.hash,
    });
    expect(issued.url).toMatch(/^\/files\/s\?file=[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
    expect(issued.seconds).toBe(1800);
    const { asset, token } = tokenOf(issued.url);
    const publicPreview = await previewQuoteShare(business, first.id, asset, token);
    expect(publicPreview).toMatchObject({ company: "Bottega Esempio", fileName: SHARE_FILE_NAME });
    const afterPreview = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterPreview?.opensUsed).toBe(0);
    expect(afterPreview?.live).toBe(true);
    const download = randomUUID();
    const opened = await openShareDownload(business, first.id, asset, token, download);
    if (opened === undefined) throw new Error("the share cannot be downloaded");
    const bytes = await bytesOf(opened.body);
    expect(opened.displayName).toBe(SHARE_FILE_NAME);
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const fonts = await loadPrintFonts();
    const text = printed(bytes, fonts);
    expect(text).toContain("Bottega Esempio");
    expect(text).toContain(CHAIR);
    expect(text).not.toContain("Anna Bianchi");
    expect(text).not.toContain("12000");
    expect(text).not.toContain("120,00");
    const afterFirst = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterFirst?.opensUsed).toBe(1);
    const reused = await openShareDownload(business, first.id, asset, token, download);
    if (reused === undefined) throw new Error("a new start from the beginning cannot open");
    expect(await bytesOf(reused.body)).toEqual(bytes);
    const afterReuse = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterReuse?.opensUsed).toBe(2);
    expect(await previewQuoteShare(business, first.id, asset, "x".repeat(43))).toBeNull();
    expect(await previewQuoteShare(business, first.id, randomUUID(), token)).toBeNull();
    const third = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (third === undefined) throw new Error("the third download cannot open");
    await bytesOf(third.body);
    expect(await openShareDownload(business, first.id, asset, token, download)).toBeUndefined();
    const afterCap = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterCap?.opensUsed).toBe(3);
  });

  it("does not let concurrent confirmed downloads pass the open cap", async () => {
    const quote = await chairs(first, "Aperture concorrenti");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await Promise.all(
      [0, 1, 2, 3].map(() => openShareDownload(business, first.id, asset, token, randomUUID())),
    );
    const ok = opened.filter((row) => row !== undefined);
    expect(ok).toHaveLength(3);
    await Promise.all(ok.map((row) => bytesOf(row.body)));
    const share = await readQuoteShare(business, first.id, first.owner, quote);
    expect(share?.opensUsed).toBe(3);
  });

  it("includes the customer name only after the owner enables that field", async () => {
    const quote = await chairs(first, "Nome cliente");
    await decideAll(quote);
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { customer_name: true },
      warning: true,
    });
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (opened === undefined) throw new Error("the named share cannot be downloaded");
    const fonts = await loadPrintFonts();
    const text = printed(await bytesOf(opened.body), fonts);
    expect(text).toContain("Anna Bianchi");
    expect(text).not.toContain("12000");
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: defaultShareFields(),
      warning: false,
    });
  });

  it("refuses a new revision until its free texts are decided again", async () => {
    const quote = await chairs(first, "Revisione");
    await decideAll(quote);
    const next = await reviseQuote(business, first.id, first.owner, quote);
    await expect(
      previewQuoteShareDocument(business, first.id, first.owner, next),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await decideAll(next);
    const issued = await issueShown(next);
    expect(issued.url).toMatch(/^\/files\/s\?file=[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
  });

  it("stops a live share when the quote is cancelled", async () => {
    const quote = await chairs(first, "Annullato");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await cancelQuote(business, first.id, first.owner, quote);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
  });

  it("stops a live share when the quote is superseded", async () => {
    const quote = await chairs(first, "Revisione chiusa");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await reviseQuote(business, first.id, first.owner, quote);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
  });

  it("revokes immediately, and a missing or revoked code looks the same", async () => {
    const quote = await chairs(first, "Revoca");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await revokeQuoteShare(business, first.id, first.owner, quote)).toBe(true);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
    const share = await readQuoteShare(business, first.id, first.owner, quote);
    expect(share?.live).toBe(false);
  });

  it("refuses a contact field the issuer cannot see, without naming the value", async () => {
    const roleId = await createCustomRole(business, first.id, first.owner, {
      name: "Preventivi senza recapiti",
      required: false,
      bundles: [
        { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "all" },
        { resource: "quote", operation: "update", fields: ["lines"], scope: "all" },
        { resource: "contact", operation: "read", fields: ["name", "files"], scope: "all" },
      ],
    });
    const nora = await member("Nora", roleId, first.milano);
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Verdi Tre",
      siteId: first.milano,
      address: "Via Nascosta 7",
      phone: "+39 333 000 1111",
    });
    const seen = await readContact(business, first.id, nora, subject);
    expect(seen?.address).toBeNull();
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { delivery_address: true, delivery_phone: true },
      warning: true,
    });
    try {
      const quote = await chairs(first, "Recapiti", subject);
      await decideAll(quote);
      await expect(
        previewQuoteShareDocument(business, first.id, nora, quote),
      ).rejects.toMatchObject({
        message: expect.stringContaining("share field refused"),
      });
      try {
        await previewQuoteShareDocument(business, first.id, nora, quote);
      } catch (error) {
        expect(String(error)).not.toContain("Via Nascosta 7");
        expect(String(error)).not.toContain("333");
      }
    } finally {
      await changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: defaultShareFields(),
        warning: false,
      });
    }
  });

  it("refuses an internal file link on a supplier share file", async () => {
    const quote = await chairs(first, "Seconda via");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await issueAssetLink(business, first.id, first.owner, asset)).toBeUndefined();
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    expect(await openAssetDownload(business, first.id, first.owner, asset, token)).toBeUndefined();
  });

  it("closes every layer of a share on its own", async () => {
    const quote = await chairs(first, "Strati");
    await decideAll(quote);
    const one = tokenOf((await issueShown(quote)).url);
    const open = () => previewQuoteShare(business, first.id, one.asset, one.token);
    const link = async (asset: string) =>
      (await admin.query("select link_hash from weft.private_assets where id=$1", [asset])).rows[0]
        ?.link_hash;
    // Each change is made alone, with the triggers off, so no other layer closes it.
    const alone = async (statement: string, undo: string, id: string) => {
      const client = await admin.connect();
      try {
        await client.query("set session_replication_role = replica");
        await client.query(statement, [id]);
        expect(await open()).toBeNull();
        await client.query(undo, [id]);
      } finally {
        await client.query("reset session_replication_role");
        client.release();
      }
      expect(await open()).not.toBeNull();
    };
    await alone(
      "update weft.quote_shares set revoked_at=clock_timestamp() where quote_id=$1",
      "update weft.quote_shares set revoked_at=null where quote_id=$1",
      quote,
    );
    await alone(
      "update weft.quotes set status='superseded' where id=$1",
      "update weft.quotes set status='draft' where id=$1",
      quote,
    );
    // The generic download never hands out a supplier file: it counts no open.
    const hash = capabilityTokenHash(one.token);
    const whole = await withCompany(business, first.id, (client) =>
      client.query("select * from weft.asset_download($1,$2)", [one.asset, hash]),
    );
    expect(whole.rows).toEqual([]);
    const two = tokenOf((await issueShown(quote)).url);
    expect(await link(one.asset)).toBeNull();
    expect(await link(two.asset)).not.toBeNull();
    expect(await revokeQuoteShare(business, first.id, first.owner, quote)).toBe(true);
    expect(await link(two.asset)).toBeNull();
  });

  it("refuses issue when the shown PDF hash does not match", async () => {
    const quote = await chairs(first, "Anteprima");
    await decideAll(quote);
    const preview = await previewQuoteShareDocument(business, first.id, first.owner, quote);
    await expect(
      issueQuoteShare(business, first.id, first.owner, quote, {
        revision: preview.revision,
        hash: "0".repeat(64),
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("exports letter, share and text facts", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Luca Verdi",
      siteId: first.milano,
    });
    const quote = await createQuote(business, first.id, first.owner, subject, "Diritti");
    await addQuoteLine(business, first.id, first.owner, quote, {
      kind: "vendite.product",
      priceId: first.priceId,
      category: "standard",
      body: CHAIR,
      quantity: 2,
    });
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera per i diritti.");
    await approveShown(quote);
    await decideAll(quote);
    const issued = await issueShown(quote);
    const exported = await personRights(business, first.id, first.owner, subject, "export");
    const quotes = (
      exported as {
        data?: {
          quotes?: Array<{
            title?: string;
            letter?: { body?: string; state?: string } | null;
            shares?: Array<{ revoked?: boolean; opens?: number }>;
            texts?: Array<{ original?: string; choice?: string }>;
          }>;
        };
      } | null
    )?.data?.quotes;
    expect(quotes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Diritti",
          letter: expect.objectContaining({
            body: "Lettera per i diritti.",
            state: "approved",
          }),
          shares: [expect.objectContaining({ revoked: false, opens: 0 })],
          texts: expect.arrayContaining([
            expect.objectContaining({ original: "Diritti", choice: "include" }),
          ]),
        }),
      ]),
    );
  });

  it("erases letter, decisions, link and file while the quote stays under review", async () => {
    const letterMark = "MARKLETTER7f3a";
    const textMark = "MARKTEXT9c1e";
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Marco Esempio",
      siteId: first.milano,
    });
    const quote = await chairs(first, "Da cancellare", subject);
    await saveQuoteLetter(business, first.id, first.owner, quote, `Lettera ${letterMark}.`);
    await approveShown(quote);
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    for (const item of listed?.texts ?? []) {
      await decideShareText(business, first.id, first.owner, quote, {
        hash: item.hash,
        choice: "correct",
        corrected: `${textMark} ${item.original}`,
      });
    }
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (!opened) throw new Error("the share cannot be downloaded");
    const file = await bytesOf(opened.body);
    const traces = [
      letterMark,
      textMark,
      Buffer.from(letterMark).toString("hex"),
      Buffer.from(textMark).toString("hex"),
      capabilityTokenHash(token).toString("hex"),
      file.subarray(0, 512).toString("hex"),
    ];
    // The journal is copied out before the request, as a backup would be.
    const backup = await snapshotShare(quote, asset);
    expect(await tablesHolding(traces)).toEqual(HOLDERS);

    expect(await personRights(business, first.id, first.owner, subject, "erase")).toMatchObject({
      review: false,
    });
    expect(await tablesHolding(traces)).toEqual([]);
    expect(await shareRows(quote, asset)).toEqual(NO_SHARE_ROWS);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();

    // An older backup: the rows are back and the journal does not know the request.
    const migrator = database.pool(MIGRATOR_ROLE);
    let journal: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
    const replica: RightsReplica = {
      async replicate(_, entries) {
        journal = { entries, head: entries.length };
      },
      async verifiedSnapshot() {
        return journal;
      },
    };
    await replicateRights(migrator, first.id, replica);
    await restoreShare(backup, subject);
    expect(await tablesHolding(traces)).toEqual(HOLDERS);
    await replayRights(migrator, first.id, replica, coreStores, new Map());
    expect(await tablesHolding(traces)).toEqual([]);
    expect(await shareRows(quote, asset)).toEqual(NO_SHARE_ROWS);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
  });
});

describe("letter send and share guards", () => {
  it("sends only by mail, shows the recipient, and refuses a changed recipient", async () => {
    const { quote, input } = await readyToSend("Invio posta");
    const mail = await listLetterMailTargets(business, first.id, first.owner, quote);
    // The earlier email conversation has no mailbox behind it, so it is not offered.
    expect(mail).toEqual([
      {
        threadId: mailThread,
        channel: "letters@example.test",
        recipient: "anna.conti@example.test",
      },
    ]);
    // What the page showed is no longer where the mail would go.
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...input,
        recipient: "altra@example.test",
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("recipient") });
    // A thread that can no longer be answered is not offered.
    const state = (value: string) =>
      admin.query("update weft.conversation_threads set state=$2 where id=$1", [mailThread, value]);
    await state("closed");
    try {
      expect(await listLetterMailTargets(business, first.id, first.owner, quote)).toEqual([]);
    } finally {
      await state("open");
    }
    expect(await letterState(quote)).toBe("approved");
    expect(await sentMessages("Invio posta")).toBe(0);
  });

  it("records a sent letter once, and keeps its text", async () => {
    const { quote, input } = await readyToSend("Invio riuscito");
    const transport = vi.fn(async () => true);
    const sent = await sendQuoteLetter(business, first.id, first.owner, quote, input, {
      transport,
    });
    expect(sent).toMatchObject({ state: "sent", sent: true, body: "Lettera: Invio riuscito." });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await sentMessages("Invio riuscito")).toBe(1);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, input, { transport }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      saveQuoteLetter(business, first.id, first.owner, quote, "Riscritta."),
    ).rejects.toBeInstanceOf(QuoteInputError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("keeps an unknown outcome uncertain until the owner, and only the owner, closes it", async () => {
    const { quote, input } = await readyToSend("Esito ignoto");
    const sent = await sendQuoteLetter(business, first.id, first.owner, quote, input, {
      transport: async () => false,
    });
    expect(sent).toMatchObject({ state: "uncertain", canClose: true });
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, input),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const luca = await colleague("Luca");
    expect((await readQuoteLetter(business, first.id, luca, quote))?.canClose).toBe(false);
    await expect(
      closeQuoteLetterSend(business, first.id, luca, quote, sent.attempt, "approved"),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    expect(await letterState(quote)).toBe("uncertain");
    const closed = await closeQuoteLetterSend(
      business,
      first.id,
      first.owner,
      quote,
      sent.attempt,
      "sent",
    );
    expect(closed.state).toBe("sent");
  });

  const sign = async (quote: string) => {
    const db = await admin.connect();
    try {
      await db.query("begin");
      await db.query("set local session_replication_role=replica");
      await db.query(
        `update weft.quotes set status='accepted',accepted_by=$2,accepted_at=now(),signed_upload=gen_random_uuid(),
        signed_sha256=sha256('fixture'),signed_size=1,signed_type='application/pdf' where id=$1`,
        [quote, first.owner.id],
      );
      await db.query("commit");
    } finally {
      await db.query("rollback");
      db.release();
    }
  };
  /** Makes the order of a quote and cancels it, each step in its own session. */
  const cancel = async (quote: string) => {
    await sign(quote);
    await createOrder(business, first.id, first.owner, quote);
    const asked = await readOrderCancellation(business, first.id, first.owner, quote);
    await cancelOrder(business, first.id, first.owner, quote, {
      seen: asked?.seen as string,
      reason: "Il cliente ha cambiato idea",
    });
  };

  /** The message that a send of the letter recorded. */
  const messageOf = async (title: string) =>
    (
      await admin.query<{ id: string; delivery_status: string; web_failure: string | null }>(
        "select id,delivery_status,web_failure from weft.conversation_messages where thread_id=$1 and body=$2",
        [mailThread, `Lettera: ${title}.`],
      )
    ).rows;
  /** Runs `change` after the reply is recorded and before anybody takes it for the transport. */
  const beforeClaim = (change: () => Promise<unknown>) => {
    const real = webLines.sendWebReply;
    return vi.spyOn(webLines, "sendWebReply").mockImplementationOnce(async (...args) => {
      await change();
      return real(...args);
    });
  };

  it("withdraws a letter that waits when another person cancels the order", async () => {
    const { quote, input } = await readyToSend("Ordine annullato in coda");
    const transport = vi.fn(async () => true);
    const held = beforeClaim(() => cancel(quote));
    let sent: QuoteLetter;
    try {
      sent = await sendQuoteLetter(business, first.id, first.owner, quote, input, { transport });
    } finally {
      held.mockRestore();
    }
    expect(transport, "the transport").not.toHaveBeenCalled();
    expect(sent.state, "not sent").toBe("approved");
    expect(await messageOf("Ordine annullato in coda"), "withdrawn").toEqual([
      { id: expect.any(String), delivery_status: "failed", web_failure: "order_cancelled" },
    ]);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, input, { transport }),
    ).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  it("waits for a cancellation that is not finished before it takes the letter", async () => {
    const { quote, input } = await readyToSend("Annullo e invio insieme");
    // The cancellation stops for a moment after its row, with the letter still in the queue.
    await admin.query(`create function weft.test_slow_cancel() returns trigger
      language plpgsql as $$ begin perform pg_sleep(1.5); return new; end $$`);
    await admin.query(`create trigger zz_test_slow_cancel after insert on weft.order_cancellations
      for each row execute function weft.test_slow_cancel()`);
    const transport = vi.fn(async () => true);
    let cancelled: Promise<unknown> | undefined;
    const held = beforeClaim(async () => {
      cancelled = cancel(quote);
      const asleep = `select from pg_stat_activity
        where datname=current_database() and wait_event='PgSleep'`;
      await vi.waitFor(
        async () => expect((await admin.query(asleep)).rowCount).toBeGreaterThan(0),
        { timeout: 20_000, interval: 20 },
      );
    });
    try {
      const sent = await sendQuoteLetter(business, first.id, first.owner, quote, input, {
        transport,
      });
      await cancelled;
      expect(transport, "the transport").not.toHaveBeenCalled();
      expect(sent.state).toBe("approved");
    } finally {
      held.mockRestore();
      await cancelled?.catch(() => undefined);
      await admin.query("drop trigger zz_test_slow_cancel on weft.order_cancellations");
      await admin.query("drop function weft.test_slow_cancel()");
    }
    expect(await messageOf("Annullo e invio insieme")).toMatchObject([
      { delivery_status: "failed", web_failure: "order_cancelled" },
    ]);
  });

  it("takes no letter of a cancelled order, even one that came back to the queue", async () => {
    const { quote, input } = await readyToSend("Rimessa in coda");
    const transport = vi.fn(async () => true);
    const held = beforeClaim(async () => {
      await cancel(quote);
      await admin.query(
        "update weft.conversation_messages set delivery_status='queued',web_failure=null where body=$1",
        ["Lettera: Rimessa in coda."],
      );
    });
    try {
      await sendQuoteLetter(business, first.id, first.owner, quote, input, { transport });
    } finally {
      held.mockRestore();
    }
    expect(transport, "the transport").not.toHaveBeenCalled();
  });

  /** The last check of a recorded message, as the mail connector asks it. */
  const lastCheck = async () => {
    const { rows: plugins } = await admin.query<{ id: string }>(
      "select id from weft.plugins where company_id=$1 and plugin_id=$2",
      [first.id, "com.weft.email"],
    );
    const key = randomUUID();
    await admin.query(
      `insert into weft.connector_keys(company_id,plugin,connector,id,origin,key_id,sealed)
       values($1,$2,'conversation_mail',$3,'https://mail.example.test',$4,$5)`,
      [first.id, plugins[0]?.id, key, "a".repeat(32), Buffer.alloc(40)],
    );
    onTestFinished(async () => {
      await admin.query("delete from weft.connector_keys where id=$1", [key]);
    });
    return async (id: string | undefined) => {
      const { rows } = await asViewer(business, first.id, first.owner, (client) =>
        client.query<{ ok: boolean }>("select weft.mail_live($1,$2) as ok", [id, key]),
      );
      return rows[0]?.ok;
    };
  };

  it("keeps the unknown result of a letter that was already taken, and refuses it at the last check", async () => {
    const { quote, input } = await readyToSend("Annullato dopo la presa");
    const live = await lastCheck();
    // A failure inside the transport would only make the result unknown.
    const checks: unknown[] = [];
    const sent = await sendQuoteLetter(business, first.id, first.owner, quote, input, {
      transport: async () => {
        const [taken] = await messageOf("Annullato dopo la presa");
        checks.push(await live(taken?.id));
        await cancel(quote);
        checks.push(await live(taken?.id));
        return false;
      },
    });
    expect(checks, "the last check").toEqual([true, false]);
    expect(sent.state, "unknown").toBe("uncertain");
    expect(await messageOf("Annullato dopo la presa")).toMatchObject([
      { delivery_status: "uncertain", web_failure: null },
    ]);
    const close = await closeQuoteLetterSend(
      business,
      first.id,
      first.owner,
      quote,
      sent.attempt,
      "approved",
    );
    expect(close.state, "the owner closes it").toBe("approved");
  });

  /** The owner closes the open send as not sent, once it is old enough to be unknown. */
  const closeAsNotSent = async (quote: string) => {
    await age(quote);
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    const attempt = letter?.attempt as string;
    const by = [business, first.id, first.owner, quote] as const;
    return (await closeQuoteLetterSend(...by, attempt, "approved")).state;
  };
  /** A certain refusal: the letter is recorded, and its conversation closes before anybody takes it. */
  const refuseSend = async (
    quote: string,
    input: Awaited<ReturnType<typeof readyToSend>>["input"],
  ) => {
    const sent = await withFault(
      "after",
      "update weft.conversation_threads set state='closed' where id=new.thread_id",
      () =>
        sendQuoteLetter(business, first.id, first.owner, quote, input, {
          transport: async () => true,
        }),
    );
    await admin.query("update weft.conversation_threads set state='open' where id=$1", [
      mailThread,
    ]);
    return sent.state;
  };

  it("refuses a letter closed as not sent when its slow sender goes on, and lets the next one leave", async () => {
    const title = "Chiusa come non inviata";
    const { quote, input } = await readyToSend(title);
    const live = await lastCheck();
    const checks: unknown[] = [];
    await sendQuoteLetter(business, first.id, first.owner, quote, input, {
      transport: async () => {
        const [old] = await messageOf(title);
        checks.push(await live(old?.id));
        checks.push(await closeAsNotSent(quote));
        checks.push(await live(old?.id));
        // The letter goes again while the first sender still holds the old one.
        await sendQuoteLetter(business, first.id, first.owner, quote, input, {
          transport: async () => {
            const next = (await messageOf(title)).find(({ id }) => id !== old?.id);
            checks.push(await live(next?.id));
            await cancel(quote);
            checks.push(await live(next?.id), await live(old?.id));
            return false;
          },
        });
        return false;
      },
    }).catch(() => undefined);
    expect(checks, "the last check").toEqual([true, "approved", false, true, false, false]);
  });

  it("withdraws a letter that waits when the owner closes it as not sent", async () => {
    const title = "Chiusa mentre era in coda";
    const { quote, input } = await readyToSend(title);
    const transport = vi.fn(async () => true);
    const held = beforeClaim(() => closeAsNotSent(quote));
    try {
      await sendQuoteLetter(business, first.id, first.owner, quote, input, { transport });
    } finally {
      held.mockRestore();
    }
    expect(transport, "the transport").not.toHaveBeenCalled();
    expect(await messageOf(title), "withdrawn").toMatchObject([
      { delivery_status: "failed", web_failure: null },
    ]);
    expect(await letterState(quote)).toBe("approved");
  });

  it("withdraws a letter in the queue at a certain refusal", async () => {
    const title = "Rifiutata in coda";
    const { quote, input } = await readyToSend(title);
    expect(await refuseSend(quote, input)).toBe("approved");
    expect(await messageOf(title), "withdrawn").toMatchObject([
      { delivery_status: "failed", web_failure: null },
    ]);
  });

  it("never sends an attempt that an older version left in the queue, also when its audit record expired", async () => {
    const title = "Tentativo di una versione precedente";
    const { quote, input } = await readyToSend(title);
    await refuseSend(quote, input);
    const [left] = await messageOf(title);
    const again = async () => {
      await admin.query(
        "update weft.conversation_messages set delivery_status='queued',web_failure=null where id=$1",
        [left?.id],
      );
      const transport = vi.fn(async () => true);
      await dispatchReply(
        { business, companyId: first.id, actor: first.owner },
        left?.id as string,
        undefined,
        transport,
      );
      return transport.mock.calls.length;
    };
    const { rows } = await admin.query<{ id: string }>(
      "select replace(client_key,'quote-letter:','') as id from weft.conversation_messages where id=$1",
      [left?.id],
    );
    const db = await admin.connect();
    try {
      await db.query("begin");
      await db.query("set local session_replication_role=replica");
      await db.query(
        `update weft.audit_facts set occurred_at=occurred_at-interval '13 months'
           where id=$1`,
        [rows[0]?.id],
      );
      await db.query("delete from weft.audit_retention where company_id=$1", [first.id]);
      await db.query("commit");
      await db.query("begin");
      await db.query("select set_config('weft.company_id',$1,true)", [first.id]);
      await db.query("select weft.sweep_audit_retention()");
      await db.query("commit");
    } finally {
      await db.query("rollback");
      db.release();
    }
    const effect = "select from weft.team_effects where id=$1";
    expect((await admin.query(effect, [rows[0]?.id])).rowCount, "the record expired").toBe(0);
    expect(await again(), "before the cancellation").toBe(0);
    await cancel(quote);
    expect(await again(), "after the cancellation").toBe(0);
  });

  it("sends nothing for a cancelled order, closes its link, and can still close an unknown send", async () => {
    const ready = await readyToSend("Ordine annullato");
    await decideAll(ready.quote);
    const { asset, token } = tokenOf((await issueShown(ready.quote)).url);
    expect(await previewQuoteShare(business, first.id, asset, token), "in force").not.toBeNull();
    await cancel(ready.quote);
    expect(await previewQuoteShare(business, first.id, asset, token), "the link").toBeNull();
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
    await expect(issueShown(ready.quote), "a new link").rejects.toThrow();
    const transport = vi.fn(async () => true);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, ready.quote, ready.input, { transport }),
    ).rejects.toThrow();
    expect(transport, "the letter").not.toHaveBeenCalled();
    await expect(
      saveQuoteLetter(business, first.id, first.owner, ready.quote, "Riscritta."),
    ).rejects.toThrow();

    const unknown = await readyToSend("Ordine annullato, esito ignoto");
    const sent = await sendQuoteLetter(
      business,
      first.id,
      first.owner,
      unknown.quote,
      unknown.input,
      { transport: async () => false },
    );
    await cancel(unknown.quote);
    const close = () =>
      closeQuoteLetterSend(business, first.id, first.owner, unknown.quote, sent.attempt, "sent");
    expect((await close()).state, "the owner closes it").toBe("sent");
  });

  it("returns a certain refusal to approved, and it can be tried again", async () => {
    const { quote, input } = await readyToSend("Rifiuto certo");
    const transport = vi.fn(async () => true);
    const send = () =>
      sendQuoteLetter(business, first.id, first.owner, quote, input, { transport });
    // Refused while the reply is recorded: nothing left.
    const refused = await withFault("before", "raise exception 'no' using errcode='42501'", send);
    expect(refused.state).toBe("approved");
    // Recorded but never claimed for transport: it stayed queued, nothing left.
    const queued = await withFault(
      "after",
      "update weft.conversation_threads set state='closed' where id=new.thread_id",
      send,
    );
    expect(queued.state).toBe("approved");
    expect(transport).not.toHaveBeenCalled();
    await admin.query("update weft.conversation_threads set state='open' where id=$1", [
      mailThread,
    ]);
    expect((await send()).state).toBe("sent");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("refuses send of a hash the page did not show, and a second send", async () => {
    const quote = await chairs(first, "Hash invio", first.mailAnna);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo approvato.");
    await approveShown(quote);
    const mail = await listLetterMailTargets(business, first.id, first.owner, quote);
    const seen = await shown(quote);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        revision: seen.revision,
        hash: "0".repeat(64),
        threadId: mail[0]!.threadId,
        recipient: mail[0]!.recipient,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const sent = await sendQuoteLetter(business, first.id, first.owner, quote, {
      ...seen,
      threadId: mail[0]!.threadId,
      recipient: mail[0]!.recipient,
    });
    expect(["sent", "uncertain"]).toContain(sent.state);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...seen,
        threadId: mail[0]!.threadId,
        recipient: mail[0]!.recipient,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      saveQuoteLetter(business, first.id, first.owner, quote, "Dopo l'invio."),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      approveQuoteLetter(business, first.id, first.owner, quote, seen),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("refuses send when the stored hash no longer matches the approved hash", async () => {
    const { quote, input } = await readyToSend("Hash approvato");
    const changed = "Testo cambiato in archivio.";
    await admin.query(
      "update weft.quote_letters set body=$2, body_hash=decode($3,'hex') where quote_id=$1",
      [quote, changed, letterBodyHash(changed)],
    );
    const seen = await shown(quote);
    expect(seen.hash).toBe(letterBodyHash(changed));
    await expect(begin(quote, { ...input, ...seen })).rejects.toBeDefined();
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("approved");
    expect(letter?.approved).toBe(false);
  });

  it("turns a stopped send into uncertain, and only the owner close leaves that state", async () => {
    const { quote, input } = await readyToSend("Invio fermo");
    const attempt = await begin(quote, input);
    await expect(finish(first.giulia, quote, attempt, "sent")).rejects.toBeDefined();
    // A send that may still be running is left alone by every reader.
    expect((await readQuoteLetter(business, first.id, first.rita, quote))?.state).toBe("sending");
    const close = (id: string) =>
      closeQuoteLetterSend(business, first.id, first.owner, quote, id, "approved");
    await expect(close(attempt)).rejects.toBeInstanceOf(QuoteInputError);
    await age(quote);
    const recovered = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(recovered).toMatchObject({ state: "uncertain", attempt });
    // The close names the attempt it closes.
    await expect(close(randomUUID())).rejects.toBeInstanceOf(QuoteInputError);
    expect((await close(attempt)).state).toBe("approved");
    const audit = await admin.query(
      "select action_id from weft.audit_facts where company_id=$1 and action_id='core.quote.letter_send_closed' order by occurred_at desc limit 1",
      [first.id],
    );
    expect(audit.rowCount).toBe(1);
  });

  it("lets only the person and the attempt that began a send finish it", async () => {
    const { quote, input } = await readyToSend("Chiusura altrui");
    const attempt = await begin(quote, input);
    const sara = await colleague("Sara");
    // Sara may update this quote, so only the sender rule refuses her.
    await saveQuoteLetter(business, first.id, sara, await chairs(first, "Di Sara"), "Ok.");
    await expect(finish(sara, quote, attempt, "sent")).rejects.toMatchObject({ code: "22023" });
    // Another session of the same person, without the attempt, changes nothing.
    await expect(
      finish(await actor(first.owner.id), quote, randomUUID(), "sent"),
    ).rejects.toMatchObject({ code: "22023" });
    expect(await letterState(quote)).toBe("sending");
    await finish(first.owner, quote, attempt, "sent");
    expect(await letterState(quote)).toBe("sent");
  });

  it("delivers to nobody else when the recipient changes after the send began", async () => {
    const { quote, input } = await readyToSend("Destinatario cambiato");
    const transport = vi.fn(async () => true);
    // The address moves on the thread and on the contact, so the thread stays visible.
    const move = async (address: string) => {
      await change("update weft.conversation_threads set peer_address=$2 where id=$1", [
        mailThread,
        address,
      ]);
      await change(
        "update weft.contact_channels set value=$2 where contact_id=$1 and kind='email'",
        [first.mailAnna, address],
      );
    };
    const held = beforeReply(() => move("other-recipient@example.test"));
    try {
      await expect(
        sendQuoteLetter(business, first.id, first.owner, quote, input, { transport }),
      ).rejects.toMatchObject({ message: "letter send refused: recipient" });
    } finally {
      held.mockRestore();
      await move("anna.conti@example.test");
    }
    expect(transport).not.toHaveBeenCalled();
    expect(await sentMessages("Destinatario cambiato")).toBe(0);
    expect(await letterState(quote)).toBe("approved");
  });

  it("sends nothing for a quote cancelled after the send began", async () => {
    const { quote, input } = await readyToSend("Annullato in volo");
    const transport = vi.fn(async () => true);
    const held = beforeReply(() => cancelQuote(business, first.id, first.owner, quote));
    try {
      await expect(
        sendQuoteLetter(business, first.id, first.owner, quote, input, { transport }),
      ).rejects.toMatchObject({ message: "letter send refused: quote" });
    } finally {
      held.mockRestore();
    }
    expect(transport).not.toHaveBeenCalled();
    expect(await sentMessages("Annullato in volo")).toBe(0);
    // A cancelled quote shows no letter: read the row.
    expect(
      (
        await admin.query(
          "select send_state, approved_hash, send_call from weft.quote_letters where quote_id=$1",
          [quote],
        )
      ).rows[0],
    ).toEqual({ send_state: "draft", approved_hash: null, send_call: null });
  });

  it("sends nothing and returns to draft when a line changes after the send began", async () => {
    const { quote, input } = await readyToSend("Riga in volo");
    const transport = vi.fn(async () => true);
    const held = beforeReply(async () => {
      await addLine(quote);
      // The change does not reset an open send: the attempt decides.
      expect(await letterState(quote)).toBe("sending");
    });
    try {
      await expect(
        sendQuoteLetter(business, first.id, first.owner, quote, input, { transport }),
      ).rejects.toMatchObject({ message: "letter send refused: quote" });
    } finally {
      held.mockRestore();
    }
    expect(transport).not.toHaveBeenCalled();
    expect(await letterState(quote)).toBe("draft");
  });

  it("ends the approval of an uncertain send closed as not sent after a change", async () => {
    const { quote, input } = await readyToSend("Incerta poi cambiata");
    const sent = await sendQuoteLetter(business, first.id, first.owner, quote, input, {
      transport: async () => false,
    });
    await addLine(quote);
    expect(await letterState(quote)).toBe("uncertain");
    const closed = await closeQuoteLetterSend(
      business,
      first.id,
      first.owner,
      quote,
      sent.attempt,
      "approved",
    );
    expect(closed).toMatchObject({ state: "draft", approved: false });
  });

  it("never sends twice when a stalled attempt resumes after it was closed", async () => {
    const { quote, input } = await readyToSend("Ripresa tardiva");
    const transport = vi.fn(async () => true);
    const send = () =>
      sendQuoteLetter(business, first.id, first.owner, quote, input, { transport });
    const held = beforeReply(async () => {
      await age(quote);
      const stale = await readQuoteLetter(business, first.id, first.owner, quote);
      await closeQuoteLetterSend(
        business,
        first.id,
        first.owner,
        quote,
        stale?.attempt,
        "approved",
      );
      expect((await send()).state).toBe("sent");
    });
    try {
      // The first process wakes up now. Its attempt is over.
      expect((await send()).state).toBe("sent");
    } finally {
      held.mockRestore();
    }
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await sentMessages("Ripresa tardiva")).toBe(1);
  });

  it("records nothing for an attempt that already ended as uncertain", async () => {
    const { quote, input } = await readyToSend("Ripresa incerta");
    const transport = vi.fn(async () => true);
    const held = beforeReply(async () => {
      await age(quote);
      expect(await letterState(quote)).toBe("uncertain");
    });
    try {
      const sent = await sendQuoteLetter(business, first.id, first.owner, quote, input, {
        transport,
      });
      expect(sent.state).toBe("uncertain");
    } finally {
      held.mockRestore();
    }
    expect(transport).not.toHaveBeenCalled();
    expect(await sentMessages("Ripresa incerta")).toBe(0);
  });

  it("creates one message when the same attempt is repeated", async () => {
    const { quote, input } = await readyToSend("Ripetuta");
    const transport = vi.fn(async () => true);
    const real = conversations.sendConversationReply;
    const held = vi
      .spyOn(conversations, "sendConversationReply")
      .mockImplementationOnce(async (...args) => {
        await real(...args);
        return real(...args);
      });
    try {
      await sendQuoteLetter(business, first.id, first.owner, quote, input, { transport });
    } finally {
      held.mockRestore();
    }
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await sentMessages("Ripetuta")).toBe(1);
  });

  it("refuses a reply that names the attempt and carries another text", async () => {
    const { quote, input } = await readyToSend("Testo sostituito");
    const transport = vi.fn(async () => true);
    const real = conversations.sendConversationReply;
    const held = vi
      .spyOn(conversations, "sendConversationReply")
      .mockImplementationOnce((pool, company, actor, reply) =>
        real(pool, company, actor, { ...reply, body: "Un altro testo." }),
      );
    try {
      await expect(
        sendQuoteLetter(business, first.id, first.owner, quote, input, { transport }),
      ).rejects.toMatchObject({ message: "letter send refused: quote" });
    } finally {
      held.mockRestore();
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses an unapproved send before anything is prepared", async () => {
    const { quote, input } = await readyToSend("Non approvata");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera: Non approvata bis.");
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...input,
        ...(await shown(quote)),
      }),
    ).rejects.toMatchObject({ message: "letter refused" });
  });

  it("asks quote update before preparing a draft", async () => {
    const quote = await chairs(first, "Bozza da lettore");
    const input = { question: "Bozza.", revision: "none", selected: [], source: null, stamp: "" };
    await expect(letterAssistant(business, first.id, first.rita, quote)).rejects.toBeInstanceOf(
      QuoteDeniedError,
    );
    await expect(
      previewLetterDraft(business, first.id, first.rita, quote, input),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    await expect(
      askLetterDraft(
        business,
        first.id,
        first.rita,
        quote,
        { ...input, request: randomUUID(), token: "0" },
        AbortSignal.timeout(5000),
      ),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    expect(await listLetterMailTargets(business, first.id, first.rita, quote)).toEqual([]);
  });

  it("closes a live share when sales is off, the issuer is gone, or the file expires", async () => {
    const quote = await chairs(first, "Guardie apertura");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    await admin.query(
      "update weft.quote_shares set expires_at = clock_timestamp() - interval '1 second' where asset_id=$1",
      [asset],
    );
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    const expiredFile = await chairs(first, "File scaduto");
    await decideAll(expiredFile);
    const expiredIssued = await issueShown(expiredFile);
    const expired = tokenOf(expiredIssued.url);
    await admin.query(
      "update weft.private_assets set expires_at = clock_timestamp() - interval '1 second' where id=$1",
      [expired.asset],
    );
    expect(await previewQuoteShare(business, first.id, expired.asset, expired.token)).toBeNull();
    expect((await readQuoteShare(business, first.id, first.owner, expiredFile))?.live).toBe(false);
    const again = await chairs(first, "File vivo");
    await decideAll(again);
    const live = await issueShown(again);
    const opened = tokenOf(live.url);
    await admin.query("update weft.private_assets set revoked_at = clock_timestamp() where id=$1", [
      opened.asset,
    ]);
    expect(await previewQuoteShare(business, first.id, opened.asset, opened.token)).toBeNull();
    expect((await readQuoteShare(business, first.id, first.owner, again))?.live).toBe(false);
  });

  it("closes a live share when the issuer is deactivated or moved", async () => {
    const contact = await giuliaContact("Emittente Giulia");
    const quote = await chairs(first, "Emittente", contact, first.giulia);
    const listed = await listShareFreeTexts(business, first.id, first.giulia, quote);
    if (!listed) throw new Error("free texts missing");
    for (const item of listed.texts) {
      await decideShareText(business, first.id, first.giulia, quote, {
        hash: item.hash,
        choice: "include",
      });
    }
    const preview = await previewQuoteShareDocument(business, first.id, first.giulia, quote);
    const issued = await issueQuoteShare(business, first.id, first.giulia, quote, {
      revision: preview.revision,
      hash: preview.hash,
    });
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await setPersonSites(business, first.id, first.owner, first.giulia.id, [first.torino]);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    await setPersonSites(business, first.id, first.owner, first.giulia.id, [first.milano]);
    const nextContact = await giuliaContact("Emittente spento Giulia");
    const next = await chairs(first, "Emittente spento", nextContact, first.giulia);
    const nextListed = await listShareFreeTexts(business, first.id, first.giulia, next);
    if (!nextListed) throw new Error("free texts missing");
    for (const item of nextListed.texts) {
      await decideShareText(business, first.id, first.giulia, next, {
        hash: item.hash,
        choice: "include",
      });
    }
    const other = await previewQuoteShareDocument(business, first.id, first.giulia, next);
    const second = await issueQuoteShare(business, first.id, first.giulia, next, {
      revision: other.revision,
      hash: other.hash,
    });
    const again = tokenOf(second.url);
    await deactivatePerson(business, first.id, first.owner, first.giulia.id);
    expect(await previewQuoteShare(business, first.id, again.asset, again.token)).toBeNull();
    first.giulia = await member("GiuliaDue", await role("sales"), first.milano);
  });

  it("closes a live share when the issuer can read the quote but cannot update it", async () => {
    const contact = await giuliaContact("Emittente sola lettura");
    const quote = await chairs(first, "Sola lettura dopo emissione", contact, first.giulia);
    const listed = await listShareFreeTexts(business, first.id, first.giulia, quote);
    if (!listed) throw new Error("free texts missing");
    for (const item of listed.texts) {
      await decideShareText(business, first.id, first.giulia, quote, {
        hash: item.hash,
        choice: "include",
      });
    }
    const preview = await previewQuoteShareDocument(business, first.id, first.giulia, quote);
    const issued = await issueQuoteShare(business, first.id, first.giulia, quote, {
      revision: preview.revision,
      hash: preview.hash,
    });
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await setPersonRoles(business, first.id, first.owner, first.giulia.id, [
      await role("read_only"),
    ]);
    try {
      expect((await readQuoteShare(business, first.id, first.giulia, quote))?.live).toBe(false);
      expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    } finally {
      await setPersonRoles(business, first.id, first.owner, first.giulia.id, [await role("sales")]);
    }
  });

  it("closes a live share when a rights hold is recorded and the file is still open", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Pendente file vivo",
      siteId: first.milano,
    });
    const quote = await chairs(first, "Diritti senza revoca file", subject);
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await admin.query(
      `insert into weft.person_rights (company_id, ordinal, operation, subject_id)
       select $1, coalesce(max(ordinal), 0) + 1, 5, $2 from weft.person_rights where company_id=$1`,
      [first.id, subject],
    );
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await readQuoteShare(business, first.id, first.owner, quote)).toBeNull();
  });

  it("closes a live share when rights are pending or the contact is merged", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Pendente Uno",
      siteId: first.milano,
    });
    const quote = await chairs(first, "Diritti aperti", subject);
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await personRights(business, first.id, first.owner, subject, "erase")).toMatchObject({
      review: false,
    });
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    const survivor = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Superstite",
      siteId: first.milano,
    });
    const absorbed = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Assorbito",
      siteId: first.milano,
    });
    const mergedQuote = await chairs(first, "Fusione", absorbed);
    await decideAll(mergedQuote);
    const merged = await issueShown(mergedQuote);
    const link = tokenOf(merged.url);
    await mergeContacts(business, first.id, first.owner, survivor, absorbed);
    expect(await previewQuoteShare(business, first.id, link.asset, link.token)).toBeNull();
    const erased = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Cancellato",
      siteId: first.milano,
    });
    const erasedQuote = await chairs(first, "Cancellato", erased);
    await decideAll(erasedQuote);
    const erasedShare = await issueShown(erasedQuote);
    const erasedLink = tokenOf(erasedShare.url);
    expect(
      await previewQuoteShare(business, first.id, erasedLink.asset, erasedLink.token),
    ).not.toBeNull();
    await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [erased]);
    expect(
      await previewQuoteShare(business, first.id, erasedLink.asset, erasedLink.token),
    ).toBeNull();
  });

  it("refuses a later chunk without a recorded download of this open", async () => {
    const quote = await chairs(first, "Pezzo");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (opened === undefined) throw new Error("the share cannot be downloaded");
    await bytesOf(opened.body);
    const hash = capabilityTokenHash(token);
    const missing = await withCompany(business, first.id, async (client) => {
      const result = await client.query("select * from weft.asset_chunk($1,$2,$3,$4)", [
        asset,
        hash,
        1,
        randomUUID(),
      ]);
      return result.rowCount;
    });
    expect(missing).toBe(0);
  });

  it("refuses a download whose stored type is not the file type", async () => {
    const quote = await chairs(first, "Tipo file");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    await admin.query("alter table weft.private_assets disable trigger immutable_original");
    try {
      await admin.query("update weft.private_assets set media_type='image/png' where id=$1", [
        asset,
      ]);
      expect(
        await openShareDownload(business, first.id, asset, token, randomUUID()),
      ).toBeUndefined();
    } finally {
      await admin.query("alter table weft.private_assets enable trigger immutable_original");
    }
  });

  it("keeps excluded and corrected texts out of the original wording", async () => {
    const quote = await chairs(
      first,
      "Testo da togliere",
      first.anna,
      first.owner,
      "Descrizione originale",
    );
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    if (!listed) throw new Error("free texts missing");
    for (const item of listed.texts) {
      await decideShareText(business, first.id, first.owner, quote, {
        hash: item.hash,
        choice: item.original === "Testo da togliere" ? "exclude" : "correct",
        corrected: item.original === "Testo da togliere" ? undefined : "Sedia corretta",
      });
    }
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (opened === undefined) throw new Error("the share cannot be downloaded");
    const fonts = await loadPrintFonts();
    const text = printed(await bytesOf(opened.body), fonts);
    expect(text).not.toContain("Testo da togliere");
    expect(text).toContain("Sedia corretta");
    expect(text).not.toContain("Descrizione originale");
  });

  it("includes address and phone only when those fields are on", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Recapito Uno",
      siteId: first.milano,
      address: "Via Aperta 3",
      phone: "+39 333 111 2222",
    });
    const quote = await chairs(first, "Senza recapito", subject);
    await decideAll(quote);
    const closed = await issueShown(quote);
    const closedLink = tokenOf(closed.url);
    const closedFile = await openShareDownload(
      business,
      first.id,
      closedLink.asset,
      closedLink.token,
      randomUUID(),
    );
    if (closedFile === undefined) throw new Error("the closed share cannot be downloaded");
    const fonts = await loadPrintFonts();
    const hidden = printed(await bytesOf(closedFile.body), fonts);
    expect(hidden).not.toContain("Via Aperta 3");
    expect(hidden).not.toContain("333");
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { delivery_address: true, delivery_phone: true },
      warning: true,
    });
    try {
      const openQuote = await chairs(first, "Con recapito", subject);
      await decideAll(openQuote);
      const issued = await issueShown(openQuote);
      const link = tokenOf(issued.url);
      const opened = await openShareDownload(
        business,
        first.id,
        link.asset,
        link.token,
        randomUUID(),
      );
      if (opened === undefined) throw new Error("the open share cannot be downloaded");
      const shownText = printed(await bytesOf(opened.body), fonts);
      expect(shownText).toContain("Via Aperta 3");
      expect(shownText).toContain("333");
    } finally {
      await changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: defaultShareFields(),
        warning: false,
      });
    }
  });

  it("refuses a description that has no decision", async () => {
    const quote = await chairs(first, "Senza decisione");
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    if (!listed) throw new Error("free texts missing");
    await decideShareText(business, first.id, first.owner, quote, {
      hash: listed.texts[0]!.hash,
      choice: "include",
    });
    await expect(
      previewQuoteShareDocument(business, first.id, first.owner, quote),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("refuses letter reads when rights are pending, the contact is merged, or the person is off", async () => {
    const pending = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Pendente Due",
      siteId: first.milano,
    });
    const pendingQuote = await chairs(first, "Lettera pendente", pending);
    await saveQuoteLetter(business, first.id, first.owner, pendingQuote, "Lettera.");
    expect(await personRights(business, first.id, first.owner, pending, "erase")).toMatchObject({
      review: false,
    });
    expect(await readQuoteLetter(business, first.id, first.owner, pendingQuote)).toBeNull();
    const survivor = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Superstite Due",
      siteId: first.milano,
    });
    const absorbed = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Assorbito Due",
      siteId: first.milano,
    });
    const mergedQuote = await chairs(first, "Lettera fusa", absorbed);
    await saveQuoteLetter(business, first.id, first.owner, mergedQuote, "Lettera.");
    await mergeContacts(business, first.id, first.owner, survivor, absorbed);
    expect((await readQuoteLetter(business, first.id, first.owner, mergedQuote))?.body).toBe(
      "Lettera.",
    );
    await admin.query("update weft.quotes set contact_id=$2 where id=$1", [mergedQuote, absorbed]);
    expect(await readQuoteLetter(business, first.id, first.owner, mergedQuote)).toBeNull();
    await admin.query("update weft.quotes set contact_id=$2 where id=$1", [mergedQuote, survivor]);
    await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [
      survivor,
    ]);
    expect(await readQuoteLetter(business, first.id, first.owner, mergedQuote)).toBeNull();
    const offContact = await giuliaContact("Persona spenta Giulia");
    const quote = await chairs(first, "Persona spenta", offContact, first.giulia);
    await saveQuoteLetter(business, first.id, first.giulia, quote, "Lettera.");
    await deactivatePerson(business, first.id, first.owner, first.giulia.id);
    await expect(readQuoteLetter(business, first.id, first.giulia, quote)).resolves.toBeNull();
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('weft.company_id',$1,true)", [first.id]);
      await expect(
        client.query("select weft.quote_letter_ready($1,$2)", [first.giulia.id, quote]),
      ).rejects.toThrow(/the quote does not exist/);
      await client.query("rollback");
    } finally {
      client.release();
    }
    first.giulia = await member("GiuliaTre", await role("sales"), first.milano);
  });

  it("refuses letter reads on a cancelled quote", async () => {
    const quote = await chairs(first, "Lettera annullata");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera.");
    await cancelQuote(business, first.id, first.owner, quote);
    expect(await readQuoteLetter(business, first.id, first.owner, quote)).toBeNull();
  });

  it("closes a live share when sales is turned off", async () => {
    const quote = await chairs(first, "Vendite spente");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    expect(await changePlugin(business, first.id, first.owner, "disable", VENDITE_ID)).toEqual({
      answer: "disabled",
    });
    try {
      expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
      expect(await readQuoteLetter(business, first.id, first.owner, quote)).not.toBeNull();
      await expect(
        saveQuoteLetter(business, first.id, first.owner, quote, "Dopo spegnimento."),
      ).rejects.toBeInstanceOf(QuoteSalesOffError);
      await expect(
        previewQuoteShareDocument(business, first.id, first.owner, quote),
      ).rejects.toBeInstanceOf(QuoteSalesOffError);
    } finally {
      expect(await changePlugin(business, first.id, first.owner, "enable", VENDITE_ID)).toEqual({
        answer: "enabled",
      });
    }
  });

  it("refuses issue when the shown revision is not the source revision", async () => {
    const quote = await chairs(first, "Revisione sorgente");
    await decideAll(quote);
    const preview = await previewQuoteShareDocument(business, first.id, first.owner, quote);
    await expect(
      issueQuoteShare(business, first.id, first.owner, quote, {
        revision: preview.revision + 1,
        hash: preview.hash,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });
});

describe("letter draft and health consent", () => {
  const manifest = {
    format: 2,
    id: "com.example.consents",
    publisher: "example",
    version: "0.1.0",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    actions: [],
    data: {
      grants: [],
      export: false,
      search: [],
      adds: { companyRecordTypes: ["shared.proof", "shared.state"] },
      companySchemas: {
        "shared.proof": { immutable: true },
        "shared.state": { publicFields: { use: "text", ref: "text", withdrawn: "boolean" } },
      },
      consentEvidence: {
        proof: "shared.proof",
        state: "shared.state",
        purposes: ["health", "mistral"],
        healthPurposes: ["health"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn" },
        ai: {
          health: "health",
          providers: { mistral: "mistral" },
          actions: {
            describe: {
              instruction: "Describe.",
              fields: [{ name: "side", values: ["left", "right"] }],
            },
          },
        },
      },
    },
  };
  let installation = "";
  let revision = "";
  let calls = 0;
  let during: (() => Promise<unknown>) | undefined;

  async function evidence(subject: string, purpose: "health" | "mistral") {
    const client = await admin.connect();
    try {
      await client.query("select set_config('weft.company_id',$1,false)", [first.id]);
      const record = async (resource: string, key: string, value: object) => {
        const id: string = (
          await client.query(
            "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,$3,$4,'state',$5) returning id",
            [first.id, installation, resource, key, value],
          )
        ).rows[0].id;
        await client.query(
          "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'email','uncertain',true)",
          [first.id, id, subject],
        );
        return id;
      };
      const ref = randomUUID();
      await record("shared.proof", ref, {});
      return await record("shared.state", randomUUID(), { use: purpose, ref, withdrawn: false });
    } finally {
      await client.query("reset weft.company_id");
      client.release();
    }
  }
  const withdraw = (state: string) =>
    change(
      "update weft.plugin_company_records set value=jsonb_set(value,'{withdrawn}','true') where id=$1",
      [state],
    );

  async function draft(purposes: readonly ("health" | "mistral")[]) {
    const contact = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: `Consenso ${randomUUID().slice(0, 8)}`,
      siteId: first.milano,
    });
    const states = new Map<string, string>();
    for (const purpose of purposes) states.set(purpose, await evidence(contact, purpose));
    const quote = await chairs(first, "Bozza sanitaria", contact);
    const view = await letterAssistant(business, first.id, first.owner, quote);
    const input = {
      question: "Scrivi una lettera di accompagnamento.",
      revision,
      selected: [],
      source: null,
      stamp: view.stamp,
    };
    return { quote, view, input, states };
  }
  const preview = (made: Awaited<ReturnType<typeof draft>>) =>
    previewLetterDraft(business, first.id, first.owner, made.quote, made.input);
  const ask = (
    made: Awaited<ReturnType<typeof draft>>,
    shownPreview: { request: string; token: string },
  ) =>
    askLetterDraft(
      business,
      first.id,
      first.owner,
      made.quote,
      { ...made.input, request: shownPreview.request, token: shownPreview.token },
      AbortSignal.timeout(20_000),
    );

  beforeAll(async () => {
    const scope = mailScope();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, options: RequestInit) => {
        if (!options.body) return Response.json({ data: [{ id: "fixture" }] });
        if (!String(options.body).includes("Reply with OK.")) {
          calls += 1;
          await during?.();
        }
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        });
      }),
    );
    expect(await installPlugin(business, first.id, first.owner, JSON.stringify(manifest))).toEqual({
      answer: "installed",
    });
    await changePlugin(business, first.id, first.owner, "enable", manifest.id);
    installation = (
      await admin.query("select id from weft.plugins where company_id=$1 and plugin_id=$2", [
        first.id,
        manifest.id,
      ])
    ).rows[0].id;
    const owner = await role("owner");
    await assistantSettings(scope, { revision: null, hours: 24, roles: [owner] });
    expect(await connectDirect(scope, null, "mistral", "synthetic-secret-0001", true)).toBe(true);
    const pending = await directSettings(scope);
    const config = { model: "fixture", limit: 32, roles: [owner], health: true };
    expect(await activateDirect(scope, pending?.revision ?? "", config)).toBe(true);
    revision = (await directSettings(scope))?.revision ?? "";
  });

  afterAll(async () => {
    const scope = mailScope();
    await removeDirect(scope, revision);
    await assistantSettings(scope, { revision: null, hours: 24, roles: [] });
    vi.unstubAllGlobals();
  });

  it.each([
    ["no consent", []],
    ["only the health consent", ["health"]],
    ["only the provider consent", ["mistral"]],
  ] as const)("offers and sends nothing with %s", async (_name, purposes) => {
    const before = calls;
    const made = await draft(purposes);
    expect(made.view.enabled).toBe(true);
    expect(made.view.providers).toEqual([]);
    await expect(preview(made)).rejects.toThrow("ai_policy");
    await expect(ask(made, { request: randomUUID(), token: "0".repeat(64) })).rejects.toThrow(
      "ai_policy",
    );
    expect(calls).toBe(before);
  });

  it("sends once when the contact gave both consents", async () => {
    const before = calls;
    const made = await draft(["health", "mistral"]);
    expect(made.view.providers).toEqual([
      expect.objectContaining({ revision, route: "direct", payer: "key" }),
    ]);
    const shownPreview = await preview(made);
    expect(calls).toBe(before);
    expect(await ask(made, shownPreview)).toBe("answered");
    expect(calls).toBe(before + 1);
  });

  it.each(["health", "mistral"] as const)(
    "sends nothing when the %s consent is withdrawn between preview and request",
    async (purpose) => {
      const before = calls;
      const made = await draft(["health", "mistral"]);
      const shownPreview = await preview(made);
      await withdraw(made.states.get(purpose) ?? "");
      await expect(ask(made, shownPreview)).rejects.toThrow("ai_policy");
      expect(calls).toBe(before);
    },
  );

  it("checks the consent again right before the call", async () => {
    const before = calls;
    const made = await draft(["health", "mistral"]);
    const shownPreview = await preview(made);
    const real = healthModule.healthConsent;
    let asked = 0;
    // The offer and the adapter's opening check pass; then the consent goes.
    const spy = vi.spyOn(healthModule, "healthConsent").mockImplementation(async (...args) => {
      const held = await real(...args);
      asked += 1;
      if (asked === 2) await withdraw(made.states.get("health") ?? "");
      return held;
    });
    try {
      await expect(ask(made, shownPreview)).rejects.toThrow("ai_unavailable");
    } finally {
      spy.mockRestore();
    }
    expect(asked).toBeGreaterThan(2);
    expect(calls).toBe(before);
  });

  it("drops the answer when the consent goes while the provider works", async () => {
    const before = calls;
    const made = await draft(["health", "mistral"]);
    const shownPreview = await preview(made);
    during = () => withdraw(made.states.get("mistral") ?? "");
    try {
      expect(await ask(made, shownPreview)).toBe("uncertain");
    } finally {
      during = undefined;
    }
    expect(calls).toBe(before + 1);
  });
});

describe("what was shown and what goes out", () => {
  const share = async (quote: string, asset: string) =>
    (
      await admin.query(
        `select s.revoked_at is not null as revoked, a.link_hash is null as unlinked
           from weft.quote_shares s join weft.private_assets a on a.id=s.asset_id
          where s.quote_id=$1 and s.asset_id=$2`,
        [quote, asset],
      )
    ).rows[0];
  const CLOSED = { revoked: true, unlinked: true };

  async function approvedAndShared(title: string, contact = first.anna) {
    const quote = await chairs(first, title, contact);
    await saveQuoteLetter(business, first.id, first.owner, quote, `  Lettera ${title}.\n\n`);
    await approveShown(quote);
    await decideAll(quote);
    const link = tokenOf((await issueShown(quote)).url);
    const open = () => previewQuoteShare(business, first.id, link.asset, link.token);
    expect(await open()).not.toBeNull();
    return { quote, ...link, open };
  }

  it("keeps the trimmed text the person approved", async () => {
    const { quote } = await approvedAndShared("Spazi");
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter).toMatchObject({ body: "Lettera Spazi.", approved: true });
  });

  it.each([
    ["an added line", "insert"],
    ["a changed line", "update weft.quote_lines set quantity=quantity+1 where quote_id=$1"],
    ["a removed line", "delete from weft.quote_lines where quote_id=$1"],
    ["a changed title", "update weft.quotes set title='Altro titolo' where id=$1"],
  ])("ends the approval and closes the link after %s", async (name, statement) => {
    const made = await approvedAndShared(`Modifica ${name}`);
    if (statement === "insert") await addLine(made.quote);
    else expect((await change(statement, [made.quote])).rowCount).toBeGreaterThan(0);
    const letter = await readQuoteLetter(business, first.id, first.owner, made.quote);
    expect(letter).toMatchObject({ state: "draft", approved: false });
    expect(await made.open()).toBeNull();
    expect(await share(made.quote, made.asset)).toEqual(CLOSED);
  });

  it.each([
    ["the contact name", "update weft.contacts set name=name||' Due' where id=$1", "contact"],
    ["the address", "update weft.contacts set address='Via Nuova 2' where id=$1", "contact"],
    [
      "the phone",
      "update weft.contact_channels set value='+39 333 222 1100' where contact_id=$1 and kind='phone'",
      "contact",
    ],
    ["the product name", "update weft.products set name=name||' due' where company_id=$1", ""],
    [
      "the variant name",
      "update weft.product_variants set name=name||' due' where company_id=$1",
      "",
    ],
    ["the company name", "update weft.companies set name=name||' due' where id=$1", ""],
    [
      "a text decision",
      "update weft.quote_share_texts set choice='exclude' where quote_id=$1",
      "quote",
    ],
  ])("does not open a file that no longer matches %s", async (name, statement, target) => {
    const contact = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: `Stampato ${name}`,
      siteId: first.milano,
      address: "Via Esempio 1",
      phone: "+39 333 222 0000",
    });
    const fields = { customer_name: true, delivery_address: true, delivery_phone: true };
    const settings = (value: object, warning: boolean) =>
      changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: value,
        warning,
      });
    await settings(fields, true);
    try {
      const made = await approvedAndShared(`Dati ${name}`, contact);
      const id = target === "contact" ? contact : target === "quote" ? made.quote : first.id;
      const values = async () =>
        (
          await admin.query(
            "select (select name from weft.companies where id=$1) company, (select name from weft.products where company_id=$1 limit 1) product, (select name from weft.product_variants where company_id=$1 limit 1) variant",
            [first.id],
          )
        ).rows[0];
      const before = await values();
      expect((await admin.query(statement, [id])).rowCount).toBeGreaterThan(0);
      try {
        expect(await made.open()).toBeNull();
        expect(
          await openShareDownload(business, first.id, made.asset, made.token, randomUUID()),
        ).toBeUndefined();
      } finally {
        await admin.query("update weft.companies set name=$2 where id=$1", [
          first.id,
          before.company,
        ]);
        await admin.query("update weft.products set name=$2 where company_id=$1", [
          first.id,
          before.product,
        ]);
        await admin.query("update weft.product_variants set name=$2 where company_id=$1", [
          first.id,
          before.variant,
        ]);
      }
    } finally {
      await settings(defaultShareFields(), false);
    }
  });

  it("does not read a used download again from the start", async () => {
    const made = await approvedAndShared("Da capo");
    const used = randomUUID();
    for (const download of [used, randomUUID(), randomUUID()]) {
      const opened = await openShareDownload(business, first.id, made.asset, made.token, download);
      if (!opened) throw new Error("the share cannot be downloaded");
      expect((await bytesOf(opened.body)).length).toBe(opened.byteSize);
    }
    const hash = capabilityTokenHash(made.token);
    for (const offset of [0, -1, 1]) {
      const rows = await withCompany(business, first.id, (client) =>
        client.query("select * from weft.asset_chunk($1,$2,$3,$4)", [
          made.asset,
          hash,
          offset,
          used,
        ]),
      );
      expect(rows.rows).toEqual([]);
    }
  });

  it("refuses to issue a file built from other fields, data or revision", async () => {
    const quote = await chairs(first, "Sorgente vecchia");
    await decideAll(quote);
    const source = () =>
      asViewer(
        business,
        first.id,
        first.owner,
        async (client) =>
          (await client.query("select weft.quote_share_source($1) s", [quote])).rows[0].s,
      );
    const issue = (built: { revision: number; fields: object; source: string }) =>
      performAction(business, {
        companyId: first.id,
        actor: first.owner,
        via: "web",
        action: SHARE_ISSUED_REF,
        target: { kind: "quote", id: quote },
        input: {
          bytes: Buffer.from("%PDF-1.7\n"),
          hash: capabilityTokenHash("x".repeat(43)),
          revision: built.revision,
          fields: built.fields,
          source: Buffer.from(built.source, "hex"),
        },
      });
    const built = await source();
    const changed = { cause: { message: "share changed" } };
    await expect(issue({ ...built, revision: built.revision + 1 })).rejects.toMatchObject(changed);
    await expect(
      issue({ ...built, fields: { ...built.fields, customer_name: true } }),
    ).rejects.toMatchObject(changed);
    // The settings changed after the file was built.
    const limits = { seconds: 1800, opens: 3 };
    await changeShareSettings(business, first.id, first.owner, {
      ...limits,
      fields: { quantity: false },
      warning: false,
    });
    try {
      await expect(issue(built)).rejects.toMatchObject(changed);
    } finally {
      await changeShareSettings(business, first.id, first.owner, {
        ...limits,
        fields: defaultShareFields(),
        warning: false,
      });
    }
    await addLine(quote);
    await decideAll(quote);
    await expect(issue(built)).rejects.toMatchObject(changed);
    await expect(issue(await source())).resolves.toBeDefined();
  });

  it("closes the link when the issuer loses sight of a printed field", async () => {
    const custom = async (name: string, fields: string[]) =>
      createCustomRole(business, first.id, first.owner, {
        name,
        required: false,
        bundles: [
          { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "all" },
          { resource: "quote", operation: "update", fields: ["lines"], scope: "all" },
          { resource: "contact", operation: "read", fields, scope: "all" },
        ],
      });
    const sees = await custom("Vede indirizzo", ["name", "files", "address"]);
    const blind = await custom("Senza indirizzo", ["name", "files"]);
    const ada = await member("Ada", sees, first.milano);
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { delivery_address: true },
      warning: true,
    });
    try {
      const quote = await chairs(first, "Indirizzo perso");
      await decideAll(quote);
      const link = tokenOf((await issueShown(quote, ada)).url);
      const open = () => previewQuoteShare(business, first.id, link.asset, link.token);
      expect(await open()).not.toBeNull();
      await setPersonRoles(business, first.id, first.owner, ada.id, [blind]);
      expect(await open()).toBeNull();
    } finally {
      await changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: defaultShareFields(),
        warning: false,
      });
    }
  });

  it.each([
    ["cancel", (quote: string) => cancelQuote(business, first.id, first.owner, quote)],
    ["revise", (quote: string) => reviseQuote(business, first.id, first.owner, quote)],
  ])("revokes the link and unlinks the file on %s", async (name, close) => {
    const made = await approvedAndShared(`Chiusura ${name}`);
    await close(made.quote);
    expect(await share(made.quote, made.asset)).toEqual(CLOSED);
  });

  it("says who may write, and names the catalogue fields in the preview", async () => {
    const quote = await chairs(first, "Permessi visibili");
    await decideAll(quote);
    expect((await readQuoteLetter(business, first.id, first.owner, quote))?.canWrite).toBe(true);
    expect((await readQuoteLetter(business, first.id, first.rita, quote))?.canWrite).toBe(false);
    const shownPreview = await previewQuoteShareDocument(business, first.id, first.owner, quote);
    expect(shownPreview.catalogue).toEqual([CHAIR, "Naturale"]);
  });
});

// A reviewed link is indivisible. A rights event for either participant
// destroys it, and later changes to the other person cannot revive it.
// Roll back each history against the same issued files to isolate the guards.
async function checkDocumentHistories(quote: string, people: string[], assets: string[]) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await db.query("select set_config('weft.company_id',$1,true)", [first.id]);
    const routines = await db.query(
      `select proname,has_function_privilege('weft_business',p.oid,'execute') allowed,
        exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where grantee=0 and privilege_type='EXECUTE') public_exec
        from pg_proc p where p.pronamespace='weft'::regnamespace and proname=any($1::text[])`,
      [
        [
          "freeze_document_case",
          "document_freeze",
          "document_bound",
          "document_contact_family",
          "document_forget",
          "hold_subject",
          "document_close",
          "document_context",
          "document_readable",
          "plugin_document",
          "withdraw_evidence",
          "document_purpose_close",
          "document_access_changed",
        ],
      ],
    );
    expect(routines.rows).toHaveLength(13);
    for (const row of routines.rows)
      expect(row, row.proname).toMatchObject({
        allowed: row.proname === "plugin_document",
        public_exec: false,
      });
    // pg_trigger stores INSERT, DELETE and UPDATE as bits 4, 8 and 16.
    const triggers = await db.query(`select tgname,relname,(tgtype::int & 28) events,
      array(select attname::text from pg_attribute where attrelid=tgrelid and attnum=any(tgattr) order by attname) columns from pg_trigger join pg_class on tgrelid=pg_class.oid
      where relnamespace='weft'::regnamespace and (tgname like 'document_%' or tgname='z_document_case' or
        (tgname='rights_lock' and relname in ('plugin_documents','order_document_checks')))`);
    for (const [name, events] of Object.entries({
      z_document_case: 4,
      document_freeze: 4,
      document_order: 4,
      document_sheet: 4,
      document_sheet_access: 16,
      document_owner: 16,
      document_contact: 16,
      document_purpose: 20,
      document_move: 16,
      document_relation: 24,
      document_membership: 24,
      document_sites: 24,
      document_grants: 24,
      document_provider: 16,
      document_provider_removed: 8,
    })) {
      expect(triggers.rows).toContainEqual(expect.objectContaining({ tgname: name, events }));
    }
    for (const [tgname, columns] of Object.entries({
      document_sheet_access: ["target"],
      document_owner: ["removed_at"],
      document_contact: ["erased_at", "merged_into"],
      document_purpose: ["source"],
      document_move: ["assignee", "site_id"],
      document_relation: ["type"],
    }))
      expect(triggers.rows).toContainEqual(expect.objectContaining({ tgname, columns }));
    expect(triggers.rows.filter((r) => r.tgname === "rights_lock" && r.events === 28)).toHaveLength(
      2,
    );
    const operations = ["withdraw", "hold", "erase", "merge", "replay", "purpose"] as const;
    const evidence = new Map<string, string>();
    for (const who of people) {
      const id = randomUUID();
      evidence.set(who, id);
      await db.query(
        "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'consent','archive',true)",
        [first.id, id, who],
      );
    }
    const live = async () =>
      (
        await db.query(
          "select asset_id from weft.quote_shares s where quote_id=$1 and weft.quote_share_live(s)",
          [quote],
        )
      ).rows
        .map((r) => String(r.asset_id))
        .sort();
    const stored = async () =>
      (await db.query("select id from weft.private_assets where id=any($1::uuid[])", [assets])).rows
        .map((r) => String(r.id))
        .sort();
    const event = async (who: string, op: (typeof operations)[number]) => {
      switch (op) {
        case "purpose":
          return db.query(
            "select weft.enqueue_purpose_erasure($1,plugin,'archive','owner',null,null) from weft.plugin_sheets where target->>'quote'=$2::text limit 1",
            [who, quote],
          );
        case "withdraw":
          return db.query("select weft.withdraw_evidence($1,true)", [evidence.get(who)]);
        case "hold":
          return db.query("select weft.hold_subject($1)", [who]);
        case "erase":
          return db.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [
            who,
          ]);
        case "merge":
          return db.query("update weft.contacts set merged_into=$2 where id=$1", [
            who,
            first.mailAnna,
          ]);
        case "replay":
          return db.query(
            "select weft.replay_right(gen_random_uuid(),coalesce(max(ordinal),0)+1,5,$2) from weft.person_rights where company_id=$1",
            [first.id, who],
          );
      }
    };
    for (const table of ["plugin_documents", "order_document_checks", "plugin_document_events"]) {
      const guards = await db.query(
        `select relrowsecurity,relforcerowsecurity,has_table_privilege('weft_business',oid,'select,insert,update,delete') direct
          from pg_class where oid=$1::regclass`,
        ["weft." + table],
      );
      expect(guards.rows).toEqual([
        { relrowsecurity: true, relforcerowsecurity: true, direct: false },
      ]);
    }
    for (const [sql, code] of [
      ["update weft.plugin_documents set original=''::bytea where quote_id=$1", "23514"],
      [
        "update weft.plugin_documents set original=repeat('a',8388609)::bytea where quote_id=$1 and issued_at is not null",
        "23514",
      ],
      [
        "update weft.order_document_checks set identifiers='[]' where revision_id in (select id from weft.order_revisions where quote_id=$1)",
        "23514",
      ],
      [
        "update weft.order_document_checks set identifiers=jsonb_build_object('value',repeat('x',8193)) where revision_id in (select id from weft.order_revisions where quote_id=$1)",
        "23514",
      ],
      ["update weft.plugin_document_events set decision='invented' where quote_id=$1", "23514"],
      ["update weft.plugin_documents set quote_id=gen_random_uuid() where quote_id=$1", "23503"],
      [
        "update weft.order_document_checks set revision_id=gen_random_uuid() where revision_id in (select id from weft.order_revisions where quote_id=$1)",
        "23503",
      ],
      [
        "update weft.quote_shares set line_id=null where quote_id=$1 and revoked_at is null",
        "23505",
      ],
    ] as const) {
      await db.query("savepoint invalid");
      await expect(db.query(sql, [quote]), sql).rejects.toMatchObject({ code });
      await db.query("rollback to invalid");
    }
    // These are corrupt or stale bindings, not writes through application roles.
    // Suppress close triggers to isolate the open check from invalidation.
    await db.query("savepoint replacement");
    await db.query(
      "update weft.plugin_sheets set target=target||jsonb_build_object('access','owner') where target->>'quote'=$1::text",
      [quote],
    );
    expect(await live()).toEqual([]);
    await db.query("rollback to replacement");
    const replaceSheet = async (payload: object = {}) =>
      (
        await db.query(
          `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
       select company_id,plugin,plugin_name,generation,subject_id,resource,target,version+1,gen_random_uuid(),fingerprint,actor,serial+1,
         jsonb_set(payload,'{values,second}','null')||$2::jsonb from weft.plugin_sheets where target->>'quote'=$1::text limit 1
       returning purchase,purchase_people`,
          [quote, payload],
        )
      ).rows[0];
    await expect(replaceSheet()).resolves.toMatchObject({ purchase_people: [people[0]] });
    expect(await live()).toEqual([]);
    await db.query("rollback to replacement");
    await db.query("set local session_replication_role=replica");
    await db.query(
      "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records,0,erase}',to_jsonb('record'::text)) where context_revision=(select generation from weft.quote_shares where quote_id=$1 limit 1)",
      [quote],
    );
    await db.query("set local session_replication_role=origin");
    expect((await replaceSheet()).purchase.choices).toEqual({});
    await db.query("rollback to replacement");
    await db.query("set local session_replication_role=replica");
    await db.query(
      "update weft.plugin_sheets set target=target||jsonb_build_object('access','owner') where target->>'quote'=$1::text",
      [quote],
    );
    expect(await live()).toHaveLength(2);
    await db.query(
      "update weft.roles set ready_key=null,name='Former owner' where company_id=$1 and ready_key='owner'",
      [first.id],
    );
    expect(await live()).toEqual([]);
    await db.query("rollback to replacement");
    // Exercise the freeze trigger independently from manifest validation. Old
    // sheets may carry a different template or malformed selections.
    const options = ["Oak", "Ash"];
    const blocks = [
      { component: "side", side: "left" },
      { component: "choice", name: "finish", options, multiple: true },
      { component: "step" },
      { component: "choice", name: "after", options },
      { component: "choice", name: "extra", options },
      { component: "choice", name: "bad", options },
      { component: "choice", name: "single", options },
      { component: "choice", name: "invalid", options, multiple: true },
      { component: "note", name: "secret", required: true, protected: true },
      { component: "text", name: "blank", required: true },
      { component: "text", name: "optional" },
      { component: "choice", name: "requiredChoice", required: true, options },
    ];
    await db.query("set local session_replication_role=replica");
    await db.query(
      `update weft.plugins set manifest=jsonb_set(jsonb_set(manifest,'{ui,0,content,flow,blocks}',$2),'{documents,purchaseFields}',$3)
      where context_revision=(select generation from weft.quote_shares where quote_id=$1 limit 1)`,
      [
        quote,
        JSON.stringify(blocks),
        JSON.stringify(["after", "finish", "bad", "single", "invalid"]),
      ],
    );
    await db.query("set local session_replication_role=origin");
    expect(
      (
        await replaceSheet({
          template: { blocks },
          values: {
            finish: ["Oak", "Ash"],
            after: "Oak",
            extra: "Ash",
            bad: "Unknown",
            single: ["Ash"],
            invalid: ["Oak", "Missing"],
            secret: "Hidden",
            blank: " ",
            optional: "abc",
            requiredChoice: "Oak",
          },
        })
      ).purchase,
    ).toMatchObject({
      requiredText: false,
      choices: {
        finish: { side: "left", value: ["Oak", "Ash"] },
        after: { side: null, value: "Oak" },
      },
      excluded: [
        "extra",
        "bad",
        "single",
        "invalid",
        "secret",
        "blank",
        "optional",
        "requiredChoice",
      ],
    });
    await db.query("rollback to replacement");
    for (const change of [
      "manifest=manifest-'documents'",
      "manifest=jsonb_set(manifest,'{ui,0,content,flow,resource}','\"other\"')",
      "manifest=jsonb_set(manifest,'{ui,0,content,flow,blocks}','[]')",
      "context_revision=gen_random_uuid()",
    ]) {
      await db.query("set local session_replication_role=replica");
      await db.query(
        `update weft.plugins set ${change} where context_revision=(select generation from weft.quote_shares where quote_id=$1 limit 1)`,
        [quote],
      );
      await db.query("set local session_replication_role=origin");
      expect((await replaceSheet()).purchase, change).toBeNull();
      await db.query("rollback to replacement");
    }
    await db.query(
      "insert into weft.plugin_sheet_owners(company_id,sheet,subject_id,purpose,fields) select company_id,id,$2,'archive',array['medical'] from weft.plugin_sheets where target->>'quote'=$1::text",
      [quote, people[1]],
    );
    await db.query("update weft.plugin_sheet_owners set removed_at=now() where subject_id=$1", [
      people[1],
    ]);
    expect(await stored()).toEqual([]);
    await db.query("rollback to replacement");
    await db.query("set local session_replication_role=replica");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [
      first.mailAnna,
      people[1],
    ]);
    await db.query("select weft.rights_append(5,$1)", [first.mailAnna]);
    expect(await live()).toEqual([]);
    expect(
      (
        await db.query(
          "select id from weft.plugin_documents d where quote_id=$1 and weft.document_readable($2,$3,d)",
          [quote, first.owner.id, people[0]],
        )
      ).rows,
    ).toEqual([]);
    await db.query("rollback to replacement");
    for (const change of [
      "update weft.plugins set state='disabled' where context_revision=(select generation from weft.quote_shares where quote_id=$1 limit 1)",
      "update weft.plugin_sheets set target=target||jsonb_build_object('line',gen_random_uuid()) where target->>'quote'=$1::text",
    ]) {
      await db.query("set local session_replication_role=replica");
      await db.query(change, [quote]);
      expect(await live(), change).toEqual([]);
      await db.query("rollback to replacement");
    }
    await db.query("set local session_replication_role=replica");
    await db.query(
      "update weft.plugin_sheets set purchase_people=array[$2::uuid] where target->>'quote'=$1::text",
      [quote, people[1]],
    );
    await db.query("update weft.quote_shares set participants=array[$2::uuid] where quote_id=$1", [
      quote,
      people[1],
    ]);
    expect(await live()).toEqual([]);
    await db.query("rollback to replacement");
    // A pre-upgrade ordinary share can have a matching commercial
    // fingerprint. Its technical sheet still disqualifies it.
    await db.query("set local session_replication_role=replica");
    await db.query(
      "update weft.quote_shares s set line_id=null,participants=null,source_hash=weft.quote_share_fingerprint(q,s.fields) from weft.quotes q where q.id=s.quote_id and q.id=$1 and s.asset_id=$2",
      [quote, assets[0]],
    );
    expect(await live()).toEqual([assets[1]]);
    await db.query("rollback to replacement");
    const pending = async () =>
      (
        await db.query(
          "select id from weft.plugin_documents where quote_id=$1 and issued_at is null",
          [quote],
        )
      ).rows;
    expect((await pending()).length).toBeGreaterThanOrEqual(2);
    // Construct a pre-upgrade chain with a sibling. A request on a leaf
    // must reach the root. Erasing that leaf must not redact the root.
    const [buyer, second] = people;
    const leaf = first.mailAnna;
    await db.query("set local session_replication_role=replica");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [leaf, buyer]);
    await db.query("set local session_replication_role=origin");
    await db.query("savepoint family");
    await event(leaf, "erase");
    expect(await stored()).toEqual([]);
    expect(await pending()).toEqual([]);
    expect(
      (
        await db.query(
          "select purchase_owners,purchase_current,purchase->'choices' choices from weft.plugin_sheets where target->>'quote'=$1::text",
          [quote],
        )
      ).rows,
    ).toEqual(
      Array(2).fill({
        purchase_owners: { finish: buyer },
        purchase_current: true,
        choices: { finish: { side: null, value: "Oak" } },
      }),
    );
    await db.query("rollback to family");
    await db.query("set local session_replication_role=replica");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [second, buyer]);
    const family = async () =>
      (await db.query("select weft.document_contact_family($1) ids", [leaf])).rows[0].ids;
    expect(await family()).toEqual([...people, leaf].sort());
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [leaf, second]);
    expect(await family()).toEqual([...people, leaf].sort());
    await db.query("set local statement_timeout='5s'");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [buyer, leaf]);
    expect(await family()).toEqual([...people, leaf].sort());
    await db.query("rollback to family");
    await db.query("set local session_replication_role=replica");
    await db.query(
      "update weft.quote_shares set participants=case when asset_id=$2 then array[$3::uuid] else array[$4::uuid] end where quote_id=$1",
      [quote, assets[0], buyer, second],
    );
    await db.query("set local session_replication_role=origin");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [leaf, second]);
    expect(await stored()).toEqual([]);
    await db.query("rollback to family");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [leaf, second]);
    expect(await pending()).toEqual([]);
    expect(await stored()).toEqual([]);
    await db.query("rollback to replacement");
    // A pre-upgrade link blocked solely by a merged participant must
    // disappear before that participant regains access on undo.
    await db.query("set local session_replication_role=replica");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [second, leaf]);
    expect(await live()).toEqual([]);
    expect(await stored()).toHaveLength(2);
    await db.query("set local session_replication_role=origin");
    await db.query("update weft.contacts set merged_into=null where id=$1", [second]);
    expect(await live()).toEqual([]);
    expect(await stored()).toEqual([]);
    expect(await pending()).toEqual([]);
    await db.query("rollback to replacement");
    // A real ordinary link has neither participants nor a sheet. The
    // buyer and its family must still be checked on every open.
    await db.query("set local session_replication_role=replica");
    await db.query(
      "update weft.plugin_sheets set target=target-'quote' where target->>'quote'=$1::text",
      [quote],
    );
    await db.query(
      "update weft.quote_shares s set line_id=null,participants=null,source_hash=weft.quote_share_fingerprint(q,s.fields) from weft.quotes q where q.id=s.quote_id and q.id=$1 and s.asset_id=$2",
      [quote, assets[0]],
    );
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [leaf, buyer]);
    expect(await live()).toEqual([assets[0]]);
    await db.query("select weft.rights_append(5,$1)", [leaf]);
    expect(await live()).toEqual([]);
    await db.query("set local session_replication_role=origin");
    await db.query("select weft.document_forget($1)", [leaf]);
    expect(await stored()).toEqual([]);
    await db.query("rollback to replacement");
    // Simulate a pre-upgrade merge, with no document triggers installed yet.
    for (const legacy of [false, true]) {
      await db.query("set local session_replication_role=replica");
      await db.query("update weft.contacts set merged_into=$2 where id=$1", [
        people[1],
        first.mailAnna,
      ]);
      if (legacy)
        await db.query(
          "update weft.quote_shares set line_id=null,participants=null,revoked_at=now() where quote_id=$1",
          [quote],
        );
      await db.query("set local session_replication_role=origin");
      await db.query("select weft.document_forget($1)", [first.mailAnna]);
      expect(await stored()).toEqual([]);
      expect(
        (
          await db.query(
            "select id from weft.plugin_documents where quote_id=$1 and issued_at is null",
            [quote],
          )
        ).rows,
      ).toEqual([]);
      await db.query("rollback to replacement");
    }
    // An event on the destination must also remove commercial choices
    // owned by a merged child, even on an incomplete historical binding.
    await db.query("set local session_replication_role=replica");
    await db.query("update weft.contacts set merged_into=$2 where id=$1", [
      people[1],
      first.mailAnna,
    ]);
    await db.query(
      "update weft.plugin_sheets set purchase_people=array[subject_id],purchase_owners=jsonb_build_object('finish',$2::text) where target->>'quote'=$1::text",
      [quote, people[1]],
    );
    await db.query("set local session_replication_role=origin");
    await db.query("savepoint merged");
    await db.query("update weft.contacts set assignee=$2 where id=$1", [
      first.mailAnna,
      first.giulia.id,
    ]);
    expect(
      (
        await db.query(
          "select id from weft.plugin_documents where quote_id=$1 and issued_at is null",
          [quote],
        )
      ).rows,
    ).toEqual([]);
    await db.query("rollback to merged");
    await event(first.mailAnna, "erase");
    const clean = await db.query(
      "select purchase_owners,purchase->'choices' choices from weft.plugin_sheets where target->>'quote'=$1::text",
      [quote],
    );
    expect(clean.rows).toEqual(Array(2).fill({ purchase_owners: {}, choices: {} }));
    await db.query("rollback to replacement");
    for (const change of [
      "update weft.plugin_sheets set purchase_current=false where target->>'quote'=$1::text",
      "update weft.plugin_sheets set generation=gen_random_uuid() where target->>'quote'=$1::text",
      "update weft.plugin_sheets set purchase_people=array_append(purchase_people,gen_random_uuid()) where target->>'quote'=$1::text",
      "update weft.quote_shares set recipient='Disabled' where quote_id=$1",
      "update weft.quote_share_settings set document_settings=document_settings-'generation' where company_id=(select company_id from weft.quotes where id=$1)",
      "update weft.plugins set integrity_failed=true where context_revision=(select generation from weft.quote_shares where quote_id=$1 limit 1)",
      "update weft.quotes set status='draft',accepted_at=null,accepted_by=null,signed_upload=null,signed_sha256=null,signed_size=null,signed_type=null where id=$1",
    ]) {
      await db.query("savepoint stale");
      await db.query("set local session_replication_role=replica");
      expect((await db.query(change, [quote])).rowCount).toBeGreaterThan(0);
      expect(await live(), change).toEqual([]);
      expect(await stored()).toHaveLength(2);
      await db.query("rollback to stale");
    }
    for (const change of [
      "update weft.contact_relations set type=null,from_first=null where first_id=least($1::uuid,$2::uuid) and second_id=greatest($1::uuid,$2::uuid)",
      "update weft.plugins set integrity_failed=true where context_revision=(select generation from weft.quote_shares where quote_id=$1 limit 1)",
      "delete from weft.plugins where context_revision=(select generation from weft.quote_shares where quote_id=$1 limit 1)",
      "delete from weft.role_grants where resource='quote' and role_id in (select role_id from weft.user_roles where user_id=$1)",
      "delete from weft.user_sites where user_id=$1",
      "delete from weft.user_roles where user_id=$1",
    ]) {
      await db.query("savepoint authority");
      const args = change.includes("relations")
        ? people
        : [change.includes("plugins") ? quote : first.owner.id];
      expect((await db.query(change, args)).rowCount).toBeGreaterThan(0);
      expect(await live()).toEqual([]);
      expect(
        (
          await db.query(
            "select id from weft.quote_shares where quote_id=$1 and revoked_at is null",
            [quote],
          )
        ).rows,
      ).toEqual([]);
      await db.query("rollback to authority");
    }
    for (const who of people) {
      for (const firstEvent of operations)
        for (const secondEvent of operations) {
          await db.query("savepoint history");
          const eligible = new Set(people);
          for (const [person, op] of [
            [who, firstEvent],
            [people.find((p) => p !== who)!, secondEvent],
          ] as const) {
            await event(person, op);
            eligible.delete(person);
            const expected = eligible.size === people.length ? [...assets].sort() : [];
            expect(await live(), op).toEqual(expected);
            expect(await stored(), op).toEqual(expected);
          }
          await db.query("rollback to history");
        }
      await db.query("savepoint move");
      for (const assignee of [first.giulia.id, first.owner.id]) {
        await db.query("update weft.contacts set assignee=$2 where id=$1", [who, assignee]);
        expect(await live()).toEqual([]);
      }
      await db.query("rollback to move");
      // With the close triggers absent the read path must still check each person.
      await db.query("savepoint access");
      await db.query("set local session_replication_role=replica");
      await db.query("update weft.contacts set assignee=$2 where id=$1", [who, first.giulia.id]);
      expect(await live()).toEqual([]);
      expect(await stored()).toHaveLength(2);
      await db.query("rollback to access");
    }
    expect(await live()).toEqual([...assets].sort());
  } finally {
    await db.query("rollback");
    db.release();
  }
}

it("freezes purchase choices and issues one preview per supplier line, bound to both people", async () => {
  await mutateDocument(admin);
  const { readFileSync } = await import("node:fs");
  const docs = await import("../../src/plugin-documents.ts");
  const plugin = await import("../../src/plugins.ts");
  const runner = await import("../../src/plugin-runner/index.ts");
  const client = { pool: business, actor: first.owner, companyId: first.id };
  const subject = await createContact(business, first.id, first.owner, {
    kind: "person",
    name: "First reader",
    siteId: first.milano,
  });
  const other = await createContact(business, first.id, first.owner, {
    kind: "person",
    name: "Second reader",
    siteId: first.milano,
  });
  const quote = await chairs(first, "Two panels", subject);
  await addQuoteLine(business, first.id, first.owner, quote, {
    kind: "vendite.product",
    priceId: first.priceId,
    category: "standard",
    body: CHAIR,
    quantity: 1,
  });
  const manifest = JSON.parse(
    readFileSync(new URL("../../../../examples/workshop/manifest.json", import.meta.url), "utf8"),
  );
  manifest.actions.push(
    { id: "workshop.supplier", version: 1, risk: "read", effects: [] },
    { id: "workshop.order", version: 1, risk: "read", effects: [] },
  );
  manifest.documents = {
    supplierDocument: "workshop.supplier@1",
    orderDocument: "workshop.order@1",
    purchaseFields: ["finish", "medical", "note", "survey_value"],
    supplierRows: ["Oak"],
  };
  manifest.data.purposeErasure = {
    version: 1,
    records: [
      {
        resource: "workshop.sheet",
        purpose: "archive",
        erase: "parts",
        parts: [{ path: "survey_value" }],
      },
    ],
  };
  const generation = randomUUID(),
    installation = randomUUID();
  const blocks = [
    { component: "choice", name: "finish", options: ["Oak"] },
    { component: "choice", name: "medical", protected: true, options: ["private"] },
    { component: "choice", name: "survey_value", options: ["private"] },
    { component: "note", name: "note", required: true },
    { component: "person", name: "second" },
  ];
  const lines = (
    await admin.query("select id from weft.quote_lines where quote_id=$1", [quote])
  ).rows.map((l) => String(l.id));
  const setup = await admin.connect();
  try {
    await setup.query("begin");
    await setup.query("select set_config('weft.company_id',$1,true)", [first.id]);
    await setup.query(
      "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2::uuid,$3::uuid),'family')",
      [first.id, subject, other],
    );
    await setup.query(
      "insert into weft.plugins(company_id,id,plugin_id,manifest,state,context_revision) values($1,$2,$3,$4,'enabled',$5)",
      [
        first.id,
        installation,
        manifest.id,
        {
          ...manifest,
          ui: [
            { slot: "sales.quote.line", content: { flow: { resource: "workshop.sheet", blocks } } },
          ],
        },
        generation,
      ],
    );
    for (const line of lines) {
      const sheet = randomUUID();
      await setup.query(
        `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,id,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
        select company_id,$2,$3,$4,$5,contact_id,'workshop.sheet',jsonb_build_object('slot','sales.quote.line','quote',id,'line',$6::text,'revision',revision),
        1,gen_random_uuid(),'fixture',$7,1,$8 from weft.quotes where id=$1`,
        [
          quote,
          installation,
          manifest.id,
          generation,
          sheet,
          line,
          first.owner.id,
          {
            template: { blocks },
            values: {
              finish: "Oak",
              medical: "private",
              survey_value: "private",
              note: "secret",
              second: other,
            },
            output: { summary: ["private"] },
          },
        ],
      );
      await setup.query(
        "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) select $1,'plugin',$2,x,'plugin','restricted',true from unnest($3::uuid[]) x",
        [first.id, sheet, [subject, other]],
      );
    }
    await setup.query("set local session_replication_role=replica");
    await setup.query(
      `update weft.quotes set status='accepted',accepted_by=$2,accepted_at=now(),signed_upload=gen_random_uuid(),
      signed_sha256=sha256('fixture'),signed_size=1,signed_type='application/pdf' where id=$1`,
      [quote, first.owner.id],
    );
    await setup.query("commit");
  } finally {
    await setup.query("rollback");
    setup.release();
  }
  const load = vi.spyOn(plugin, "loadPrivatePlugin").mockResolvedValue({
    answer: "verified",
    manifest,
    revision: generation,
    digest: "code",
    publisherKey: "key",
    packageDigest: "package",
  });
  const run = vi.spyOn(runner, "runHostedPlugin").mockImplementation(async (_pool, _jobs, work) => {
    if (!("interaction" in work)) throw Error();
    expect(JSON.stringify(work.interaction?.context)).not.toMatch(/secret|private|medical|second/);
    expect(JSON.stringify(work.interaction?.context)).not.toContain(other);
    expect(JSON.stringify(work.interaction?.context)).not.toContain("First term");
    if (work.operation === "workshop.order@1") {
      expect(work.interaction?.context).toMatchObject({
        tax: { verified: true, identifiers: [{ label: "Buyer code", value: "ABC" }] },
        order: { revision: 1 },
      });
      work.interaction?.result({ pages: [["Order terms"], ["Page two"]] });
      return "complete";
    }
    expect(work.interaction?.context).toMatchObject({
      sheet: { payload: { requiredText: true, choices: { finish: { value: "Oak" } } } },
    });
    work.interaction?.result({ pages: [["Oak"]] });
    return "complete";
  });
  try {
    await docs.saveDocumentSettings(client, {
      plugin: manifest.id,
      generation,
      suppliers: ["Joinery"],
    });
    await expect(
      previewQuoteShareDocument(business, first.id, first.owner, quote),
    ).rejects.toThrow();
    await expect(
      asViewer(business, first.id, first.owner, (db) =>
        db.query("select weft.quote_share_source($1)", [quote]),
      ),
    ).rejects.toMatchObject({ code: "P0002" });
    const { reviseOrder } = await import("../../src/quotes.ts");
    await admin.query(
      "update weft.plugins set manifest=manifest||jsonb_build_object('fiscalIdentifiers',array['Buyer code']) where company_id=$1 and plugin_id=$2",
      [first.id, "com.weft.tax-it"],
    );
    const orderId = await createOrder(business, first.id, first.owner, quote);
    const orderPreview = () =>
      docs.previewPluginDocument(client, business, quote, "en", { orderId });
    await expect(orderPreview()).rejects.toThrow("unverified case");
    const settings = {
      plugin: manifest.id,
      generation,
      suppliers: ["Joinery"],
      company: {
        company: "Example",
        address: "Main",
        privacyEmail: "office@example.test",
        bank: "Example bank",
      },
    };
    await docs.saveDocumentSettings(client, settings);
    const seller = { ...client, actor: first.giulia };
    await expect(docs.saveDocumentSettings(seller, settings)).rejects.toThrow();
    const fixture = async (sql: string, args: unknown[]) => {
      const db = await admin.connect();
      try {
        await db.query("begin");
        await db.query("set local session_replication_role=replica");
        const changed = await db.query(sql, args);
        expect(changed.rowCount, sql).toBeGreaterThan(0);
        await db.query("commit");
        return changed.rows[0];
      } finally {
        await db.query("rollback");
        db.release();
      }
    };
    const integrity = (failed: boolean) =>
      fixture("update weft.plugins set integrity_failed=$2 where id=$1", [installation, failed]);
    await integrity(true);
    await expect(docs.saveDocumentSettings(client, settings)).rejects.toThrow();
    const available = await asViewer(business, first.id, first.owner, (db) =>
      db.query("select weft.plugin_document('settings',null,'{}',null) result"),
    );
    expect(JSON.stringify(available.rows[0].result.available)).not.toContain(generation);
    await integrity(false);
    for (const invalid of [
      { suppliers: undefined },
      { company: "a".repeat(262145) },
      { extra: 1 },
      { generation: randomUUID() },
      { suppliers: null },
      { suppliers: [" "] },
      { suppliers: [1] },
      { suppliers: Array(101).fill("a") },
      { suppliers: ["a".repeat(121)] },
    ]) {
      await expect(
        docs.saveDocumentSettings(client, { ...settings, ...invalid }),
      ).rejects.toThrow();
    }
    // Simulate older snapshots and a pack explicitly declaring no identifiers.
    const labels = async (value: string[] | null) => {
      const fixture = await admin.connect();
      try {
        await fixture.query("begin");
        await fixture.query("set local session_replication_role=replica");
        await fixture.query(
          "update weft.order_revisions set document_case=jsonb_set(document_case,'{labels}',$2::jsonb) where quote_id=$1",
          [quote, JSON.stringify(value)],
        );
        await fixture.query("commit");
      } finally {
        await fixture.query("rollback");
        fixture.release();
      }
    };
    await labels(null);
    expect((await docs.documentList(client, quote)).fiscal).toBeNull();
    await expect(orderPreview()).rejects.toThrow("missing identifiers");
    await labels([]);
    await expect(orderPreview()).rejects.toThrow("unverified case");
    await labels(["Buyer code"]);
    await expect(docs.verifyDocumentCase(client, quote, orderId, {})).rejects.toThrow(
      "unverified case",
    );
    await expect(
      docs.verifyDocumentCase({ ...client, actor: first.giulia }, quote, orderId, {
        "Buyer code": "ABC",
      }),
    ).rejects.toThrow();
    await docs.verifyDocumentCase(client, quote, orderId, { "Buyer code": "ABC" });
    const source = (opts: object) =>
      asViewer(business, first.id, first.owner, (db) =>
        db.query("select weft.plugin_document('source',$1,$2,null)", [
          quote,
          { lang: "en", orderId, ...opts },
        ]),
      );
    await expect(source({ orderId: randomUUID() })).rejects.toThrow("stale document");
    await expect(source({ lang: "xx" })).rejects.toThrow();
    await expect(source({ line: lines[0], supplier: "Joinery" })).rejects.toThrow();
    const setProvider = (id: string) =>
      fixture(
        "update weft.quote_share_settings set document_settings=jsonb_set(document_settings,'{plugin}',to_jsonb($2::text)) where company_id=$1",
        [first.id, id],
      );
    const setGeneration = (id: string) =>
      fixture(
        "update weft.quote_share_settings set document_settings=jsonb_set(document_settings,'{generation}',to_jsonb($2::text)) where company_id=$1",
        [first.id, id],
      );
    await setGeneration(randomUUID());
    await expect(source({})).rejects.toThrow();
    expect((await docs.documentList(client, quote)).lines).toEqual([]);
    await setGeneration(generation);
    await setProvider("org.example.other");
    await expect(source({})).rejects.toThrow();
    await setProvider(settings.plugin);
    const card = (await admin.query("select * from weft.plugins where id=$1", [installation]))
      .rows[0];
    await fixture(
      "update weft.plugins set manifest=manifest #- '{documents,orderDocument}' where id=$1",
      [installation],
    );
    await expect(source({})).rejects.toThrow();
    expect(await docs.documentList(client, quote)).toMatchObject({
      active: true,
      orderPreview: false,
    });
    await fixture("update weft.plugins set manifest=$2 where id=$1", [installation, card.manifest]);
    expect(await docs.documentList(client, quote)).toMatchObject({ orderPreview: true });
    for (const [key, value] of [
      ["integrity_failed", true],
      ["state", "disabled"],
      ["context_revision", randomUUID()],
      ["manifest", { ...card.manifest, documents: undefined }],
    ] as const) {
      await fixture(`update weft.plugins set ${key}=$2 where id=$1`, [installation, value]);
      await expect(source({}), key).rejects.toThrow();
      await expect(docs.saveDocumentSettings(client, settings), key).rejects.toThrow();
      await fixture(`update weft.plugins set ${key}=$2 where id=$1`, [installation, card[key]]);
    }
    await fixture("update weft.contacts set merged_into=$2 where id=$1", [first.mailAnna, other]);
    const pending = await fixture(
      "insert into weft.person_rights(company_id,ordinal,operation,subject_id) select $1,coalesce(max(ordinal),0)+1,5,$2 from weft.person_rights where company_id=$1 returning id",
      [first.id, first.mailAnna],
    );
    await expect(source({})).rejects.toThrow();
    await fixture("update weft.contacts set merged_into=$2 where id=$1", [first.mailAnna, subject]);
    await expect(
      docs.verifyDocumentCase(client, quote, orderId, { "Buyer code": "ABC" }),
    ).rejects.toThrow();
    await fixture("delete from weft.person_rights where id=$1", [pending.id]);
    await fixture("update weft.contacts set merged_into=null where id=$1", [first.mailAnna]);
    const snapshot = (
      await admin.query("select tax_snapshot from weft.order_revisions where id=$1", [orderId])
    ).rows[0].tax_snapshot;
    const setTax = (value: object) =>
      fixture("update weft.order_revisions set tax_snapshot=$2 where id=$1", [orderId, value]);
    for (const key of ["regimeId", "version"]) {
      await setTax({ ...snapshot, [key]: "stale" });
      await expect(source({})).rejects.toThrow("unverified case");
    }
    await setTax(snapshot);
    const lineId = lines[0]!;
    const setKinds = (kinds: string[]) =>
      fixture(
        "update weft.plugins set manifest=jsonb_set(manifest,'{documents,technicalKinds}',$2) where id=$1",
        [installation, JSON.stringify(kinds)],
      );
    await setKinds(["vendite.product"]);
    await fixture(
      "update weft.plugin_sheets set target=target||jsonb_build_object('quote',$2::text) where target->>'line'=$1::text",
      [lineId, other],
    );
    await expect(source({})).rejects.toThrow("missing sheet");
    await fixture(
      "update weft.plugin_sheets set target=target||jsonb_build_object('quote',$2::text) where target->>'line'=$1::text",
      [lineId, quote],
    );
    await setKinds([]);
    const sheet = (
      await admin.query("select * from weft.plugin_sheets where target->>'line'=$1::text", [lineId])
    ).rows[0];
    for (const [key, value] of [
      ["generation", randomUUID()],
      ["plugin", randomUUID()],
      ["purchase", null],
      ["target", { ...sheet.target, revision: -1 }],
      ["subject_id", other],
      ["purchase_people", null],
      ["purchase_people", [subject, randomUUID()]],
      ["purchase_owners", { finish: randomUUID() }],
      ["purchase", { ...sheet.purchase, choices: {} }],
      ["resource", "unknown"],
      ["purchase_current", false],
    ] as const) {
      await fixture(`update weft.plugin_sheets set ${key}=$2 where id=$1`, [sheet.id, value]);
      await expect(source({}), key).rejects.toThrow();
      await fixture(`update weft.plugin_sheets set ${key}=$2 where id=$1`, [sheet.id, sheet[key]]);
    }
    const salesState = (state: string) =>
      fixture("update weft.plugins set state=$2 where company_id=$1 and plugin_id=$3", [
        first.id,
        state,
        VENDITE_ID,
      ]);
    await salesState("disabled");
    try {
      await expect(source({})).rejects.toThrow();
      await expect(docs.saveDocumentSettings(client, settings)).rejects.toThrow();
      expect((await docs.documentList(client, quote)).fiscal).toBeNull();
    } finally {
      await salesState("enabled");
    }
    await expect(
      asViewer(business, first.id, first.owner, (db) =>
        db.query("select weft.plugin_document('configure',null,null,null)"),
      ),
    ).rejects.toMatchObject({ code: "P0002" });
    await expect(
      docs.saveDocumentSettings(client, { ...settings, plugin: "org.example.other" }),
    ).rejects.toThrow();
    await labels([]);
    await expect(
      asViewer(business, first.id, first.owner, (db) =>
        db.query("select weft.plugin_document('verify',$1,$2,null)", [
          quote,
          { revision: orderId },
        ]),
      ),
    ).rejects.toThrow("unverified case");
    await labels(["Buyer code"]);
    const taxState = (state: string) =>
      fixture(
        "update weft.plugins set state=$2 where company_id=$1 and plugin_id='com.weft.tax-it'",
        [first.id, state],
      );
    await taxState("disabled");
    await expect(source({})).rejects.toThrow("unverified case");
    await expect(
      docs.verifyDocumentCase(client, quote, orderId, { "Buyer code": "ABC" }),
    ).rejects.toThrow("unverified case");
    await taxState("enabled");
    const setProof = (values: object) =>
      fixture("update weft.order_document_checks set identifiers=$2 where revision_id=$1", [
        orderId,
        values,
      ]);
    for (const value of [12, " "]) {
      await setProof({ "Buyer code": value });
      await expect(source({})).rejects.toThrow("unverified case");
    }
    await setProof({ "Buyer code": "ABC" });
    const lineSource = { line: lineId, supplier: "Joinery", reference: randomUUID() };
    await fixture("update weft.plugin_sheets set target=$2 where id=$1", [
      sheet.id,
      { ...sheet.target, slot: "other" },
    ]);
    await expect(source(lineSource)).rejects.toMatchObject({ code: "P0002" });
    await fixture("update weft.plugin_sheets set target=$2 where id=$1", [sheet.id, sheet.target]);
    // Isolate quote update permission from the participant grants.
    const grant = await fixture(
      "delete from weft.role_grants where id=(select id from weft.role_grants where resource='quote' and operation='update' and role_id in (select role_id from weft.user_roles where user_id=$1) limit 1) returning *",
      [first.owner.id],
    );
    await expect(source(lineSource)).rejects.toMatchObject({ code: "P0002" });
    await fixture(
      "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
      [grant],
    );
    await expect(
      performAction(business, {
        companyId: first.id,
        actor: first.owner,
        via: "web",
        action: SHARE_ISSUED_REF,
        target: { kind: "quote", id: quote },
        input: {
          bytes: Buffer.from("%PDF-1.7\n"),
          hash: capabilityTokenHash("x".repeat(43)),
          revision: 1,
          fields: {},
          source: Buffer.alloc(32),
        },
      }),
    ).rejects.toMatchObject({ cause: { code: "P0002" } });

    const order = (
      await admin.query("select document from weft.order_revisions where id=$1", [orderId])
    ).rows[0].document;
    const setOrder = (value: object) =>
      fixture("update weft.order_revisions set document=$2 where id=$1", [orderId, value]);
    await setOrder({ ...order, lines: [] });
    await expect(source(lineSource)).rejects.toThrow();
    await setOrder(order);
    await fixture(
      "update weft.plugin_sheets set target=target||jsonb_build_object('line',$2::text) where id=$1",
      [sheet.id, randomUUID()],
    );
    await expect(source(lineSource)).rejects.toThrow();
    await fixture("update weft.plugin_sheets set target=$2 where id=$1", [sheet.id, sheet.target]);
    const removeBuyer = await fixture(
      "delete from weft.record_subjects where kind='plugin' and record_id=$1 and subject_id=$2 returning *",
      [sheet.id, subject],
    );
    await fixture(
      "update weft.plugin_sheets set purchase_people=array[$2::uuid],purchase_owners=jsonb_build_object('finish',$2::text) where id=$1",
      [sheet.id, other],
    );
    await expect(source({})).rejects.toThrow();
    await fixture(
      "insert into weft.record_subjects select * from jsonb_populate_record(null::weft.record_subjects,$1)",
      [removeBuyer],
    );
    await fixture(
      "update weft.plugin_sheets set purchase_people=$2,purchase_owners=$3 where id=$1",
      [sheet.id, sheet.purchase_people, sheet.purchase_owners],
    );
    const originalCase = (
      await admin.query("select document_case from weft.order_revisions where id=$1", [orderId])
    ).rows[0].document_case;
    const setCase = (value: object) =>
      fixture("update weft.order_revisions set document_case=$2 where id=$1", [orderId, value]);
    for (const field of [{ kind: "unknown" }, { date: null }, { labels: ["Missing"] }]) {
      await setCase({ ...originalCase, ...field });
      await expect(source({})).rejects.toThrow("unverified case");
    }
    await setCase(originalCase);
    for (const values of [
      { "Buyer code": " " },
      { "Buyer code": "0".repeat(201) },
      { "Buyer code": 1 },
      { "Buyer code": "ABC", extra: "x" },
    ]) {
      await expect(
        docs.verifyDocumentCase(client, quote, orderId, values as Record<string, string>),
      ).rejects.toThrow("unverified case");
    }
    await expect(
      docs.verifyDocumentCase(client, quote, randomUUID(), { "Buyer code": "ABC" }),
    ).rejects.toThrow();
    await expect(
      asViewer(business, first.id, first.owner, (db) =>
        db.query("select weft.plugin_document('preview',$1,$2,$3)", [
          quote,
          { orderId, lang: "en", digest: "stale" },
          Buffer.from("x"),
        ]),
      ),
    ).rejects.toThrow();
    const expire = (id: string) =>
      fixture(
        "update weft.plugin_documents set created_at=now()-interval '16 minutes' where id=$1",
        [id],
      );
    // Migration 0166 reads the checked lines too. This order has none: the source, what the plugin
    // reads, the list of the page and the PDF are the ones of before, for the supplier too.
    if (!process.env.WEFT_DOCUMENT_MUTANT) {
      const made = async () => {
        run.mockClear();
        const { pdf } = await orderPreview();
        await docs.previewPluginDocument(client, business, quote, "en", {
          line: lines[0]!,
          supplier: "Joinery",
        });
        const read = run.mock.calls.map(([, , work]) => "interaction" in work && work.interaction);
        const { production, ...list } = await docs.documentList(client, quote);
        expect(production ?? null, "nothing to check").toBeNull();
        return {
          pdf,
          source: (await source({})).rows,
          supplier: (await source({ ...lineSource, orderId: undefined })).rows,
          read: read.map((one) => one && one.context),
          list,
        };
      };
      const after = await made();
      expect(printed(Buffer.from(after.pdf, "base64"), await loadPrintFonts())).toContain(
        "See the signed sheet for the terms of sale.",
      );
      expect(after.read, "both documents").toHaveLength(2);
      expect(await beforeOrderSheets(admin, made), "as before 0166").toEqual(after);
      // The link too, from its issue to its end: 0167 gives links to other documents.
      const linked = async () => {
        const give = async () => {
          const preview = await docs.previewPluginDocument(client, business, quote, "en", {
            line: lineId,
            supplier: "Joinery",
          });
          const given = await docs.confirmPluginDocument(client, quote, preview.id, true);
          if (!("url" in given)) throw Error("no link");
          return { ...preview, ...tokenOf(given.url) };
        };
        const look = async ({ asset, token }: { asset: string; token: string }) => {
          const page = await previewQuoteShare(business, first.id, asset, token);
          const file = await openShareDownload(business, first.id, asset, token, randomUUID());
          return [
            page && { ...page, expiresAt: null },
            // The size changes with the characters of the random reference.
            file && [file.byteSize > 0, file.displayName, file.mediaType],
          ];
        };
        const one = await give();
        const opened = await look(one);
        const two = await give();
        const { rows } = await admin.query(
          `select to_jsonb(s)-array['id','asset_id','source_hash','expires_at','revoked_at','created_at','reference','document_id'] share,
            s.revoked_at is null live,a.original from weft.quote_shares s join weft.private_assets a on a.id=s.asset_id
            where s.asset_id=any($1) order by s.created_at`,
          [[one.asset, two.asset]],
        );
        const fonts = await loadPrintFonts();
        const words = rows.map(({ original }, i) =>
          printed(original, fonts).replace([one, two][i]?.reference ?? "", "reference"),
        );
        const { links } = await docs.documentList(client, quote);
        const replaced = [await look(one), await look(two)];
        // The triggers that close a link work inside a company.
        const inside = await admin.connect();
        await inside.query("begin");
        await inside.query("select set_config('weft.company_id',$1,true)", [first.id]);
        for (const access of ["owner", null])
          await inside.query(
            "update weft.plugin_sheets set target=jsonb_strip_nulls(target||jsonb_build_object('access',$2::text)) where target->>'line'=$1::text",
            [lineId, access],
          );
        await inside.query("commit");
        inside.release();
        const closed = await look(two);
        // Nothing stays for the erasure at the end of this test.
        for (const gone of [
          "weft.quote_share_downloads where share_id in (select id from weft.quote_shares where asset_id=any($1))",
          "weft.quote_shares where asset_id=any($1)",
          "weft.record_subjects where kind='asset' and record_id=any($1)",
          "weft.private_assets where id=any($1)",
        ])
          await fixture(`delete from ${gone}`, [[one.asset, two.asset]]);
        return {
          opened,
          shares: rows.map(({ share, live }) => ({ share, live })),
          words,
          links: links.map((link) => ({ ...link, reference: link.reference === two.reference })),
          replaced,
          closed,
        };
      };
      const link = await linked();
      expect(link, "a link that works, is replaced and is closed").toMatchObject({
        opened: [{ company: expect.any(String) }, [true, "document.pdf", "application/pdf"]],
        links: [{ line: lineId, recipient: "Joinery", reference: true }],
        replaced: [
          [null, undefined],
          [{ fileName: "document.pdf" }, [true, "document.pdf", "application/pdf"]],
        ],
        closed: [null, undefined],
      });
      expect(await beforeOrderSheets(admin, linked), "the link of before").toEqual(link);
    }
    // This fixture accepted on paper with triggers disabled. Supply the
    // snapshot explicitly after checking the original short document above.
    await fixture("update weft.quotes set paper_terms=$2 where id=$1", [
      quote,
      "First term\n" + "è".repeat(59_950) + "\nLast term",
    ]);
    await fixture("update weft.quotes set paper_extras=$2 where id=$1", [
      quote,
      { privacy: "Frozen notice", privacyVersion: "June" },
    ]);
    const oldOrder = await orderPreview();
    expect((await docs.documentList(client, quote)).originals).not.toContain(oldOrder.id);
    await expire(oldOrder.id);
    await expect(docs.confirmPluginDocument(client, quote, oldOrder.id, false)).rejects.toThrow();
    const stale = await orderPreview();
    expect(
      (await admin.query("select id from weft.plugin_documents where id=$1", [oldOrder.id])).rows,
    ).toEqual([]);
    await docs.verifyDocumentCase(client, quote, orderId, { "Buyer code": "ABC" });
    await expect(docs.confirmPluginDocument(client, quote, stale.id, false)).rejects.toThrow();
    const previewOrder = await orderPreview();
    const orderPdf = readPrintedText(
      Buffer.from(previewOrder.pdf, "base64"),
      await loadPrintFonts(),
    );
    expect(orderPdf.runs.find((r) => r.text === "First term")?.page).toBe(3);
    expect(orderPdf.runs.find((r) => r.text === "Last term")?.page).toBe(orderPdf.pages - 1);
    expect(orderPdf.runs.find((r) => r.text === "Privacy notice · June")?.page).toBe(
      orderPdf.pages,
    );
    expect(orderPdf.runs.find((r) => r.text === "Frozen notice")?.page).toBe(orderPdf.pages);
    expect(orderPdf.runs.filter((r) => r.text === "Terms of sale")).toHaveLength(
      orderPdf.pages - 3,
    );
    expect(
      orderPdf.runs
        .filter((r) => r.text.startsWith("è"))
        .map((r) => r.text)
        .join(""),
    ).toBe("è".repeat(59_950));
    expect(orderPdf.runs.map((r) => r.text)).toContain(`Page 3 of ${orderPdf.pages}`);
    await docs.confirmPluginDocument(client, quote, previewOrder.id, false);
    await expect(
      docs.confirmPluginDocument(client, quote, previewOrder.id, false),
    ).rejects.toThrow();
    const pendingOrder = await orderPreview();
    await expect(docs.originalDocument(client, quote, pendingOrder.id)).rejects.toThrow();
    await expect(
      docs.confirmPluginDocument(client, quote, pendingOrder.id, true),
    ).rejects.toThrow();
    const supplierPreview = () =>
      docs.previewPluginDocument(client, business, quote, "en", {
        line: lines[0]!,
        supplier: "Joinery",
      });
    await expect(
      docs.previewPluginDocument(client, business, quote, "en", {
        line: lines[0]!,
        supplier: "Unknown",
      }),
    ).rejects.toThrow();
    await expect(
      docs.previewPluginDocument(client, business, quote, "en", {
        line: randomUUID(),
        supplier: "Joinery",
      }),
    ).rejects.toThrow();
    await fixture(
      "update weft.quotes set status='draft',accepted_at=null,accepted_by=null,signed_upload=null,signed_sha256=null,signed_size=null,signed_type=null where id=$1",
      [quote],
    );
    await expect(source({})).rejects.toMatchObject({ code: "P0002" });
    const draftPreview = await supplierPreview();
    await expect(
      docs.confirmPluginDocument(client, quote, draftPreview.id, true),
    ).rejects.toThrow();
    await fixture(
      "update weft.quotes set status='accepted',accepted_by=$2,accepted_at=now(),signed_upload=gen_random_uuid(),signed_sha256=sha256('fixture'),signed_size=1,signed_type='application/pdf' where id=$1",
      [quote, first.owner.id],
    );
    const formerlyIssued = await supplierPreview();
    await fixture("update weft.plugin_documents set issued_at=now() where id=$1", [
      formerlyIssued.id,
    ]);
    await expect(
      docs.confirmPluginDocument(client, quote, formerlyIssued.id, true),
    ).rejects.toThrow();
    await fixture("delete from weft.plugin_documents where id=$1", [formerlyIssued.id]);
    for (const supplier of [false, true]) {
      const foreign = await (supplier ? supplierPreview() : orderPreview());
      await fixture("update weft.plugin_documents set actor=$2 where id=$1", [
        foreign.id,
        first.giulia.id,
      ]);
      await expect(
        docs.confirmPluginDocument(client, quote, foreign.id, supplier),
      ).rejects.toThrow();
    }
    const assign = (actor: string, ids = [subject, other]) =>
      fixture("update weft.contacts set assignee=$2 where id=any($1::uuid[])", [ids, actor]);
    const restrict = (yes: boolean) =>
      fixture(
        "update weft.plugin_sheets set target=case when $2 then target||jsonb_build_object('access','owner') else target-'access' end where target->>'line'=$1::text",
        [lineId, yes],
      );
    const refused = async (id: string) => {
      expect((await docs.documentList(seller, quote)).originals).not.toContain(id);
      await expect(docs.originalDocument(seller, quote, id)).rejects.toThrow();
    };
    await assign(first.giulia.id, [subject]);
    await expect(
      docs.previewPluginDocument(seller, business, quote, "en", { orderId }),
    ).rejects.toThrow();
    await refused(previewOrder.id);
    await assign(first.giulia.id);
    expect((await docs.originalDocument(seller, quote, previewOrder.id)).pdf).toBeTruthy();
    await restrict(true);
    const replacementId = randomUUID();
    await fixture("update weft.plugin_sheets set id=$2 where id=$1", [sheet.id, replacementId]);
    await refused(previewOrder.id);
    await fixture("update weft.plugin_sheets set id=$2 where id=$1", [replacementId, sheet.id]);
    await refused(previewOrder.id);
    await expect(
      docs.previewPluginDocument(seller, business, quote, "en", { orderId }),
    ).rejects.toThrow();
    await assign(first.owner.id);
    const restricted = await orderPreview();
    await docs.confirmPluginDocument(client, quote, restricted.id, false);
    await restrict(false);
    await assign(first.giulia.id);
    await refused(restricted.id);
    // Who may update the order records the case. The right to read it is not enough.
    const verify = () => docs.verifyDocumentCase(seller, quote, orderId, { "Buyer code": "ABC" });
    const update = await fixture(
      "delete from weft.role_grants where resource='quote' and operation='update' and role_id in (select role_id from weft.user_roles where user_id=$1) returning *",
      [first.giulia.id],
    );
    await expect(verify(), "without the right to update").rejects.toThrow();
    expect((await docs.documentList(seller, quote)).fiscal).toBeNull();
    await fixture(
      "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
      [update],
    );
    await verify();
    expect((await docs.documentList(seller, quote)).fiscal?.checked).toBe(true);
    expect(
      (
        await admin.query("select id from weft.private_assets where id=$1 or original=$2", [
          restricted.id,
          Buffer.from(restricted.pdf, "base64"),
        ])
      ).rows,
    ).toEqual([]);

    expect((await docs.documentList(seller, quote)).originals).toContain(previewOrder.id);
    const sold = await docs.previewPluginDocument(seller, business, quote, "en", {
      line: lineId,
      supplier: "Joinery",
    });
    await docs.confirmPluginDocument(seller, quote, sold.id, true);
    const seen = async (who: typeof client) => (await docs.documentList(who, quote)).links;
    expect(await seen(seller)).toEqual([
      { line: lineId, recipient: "Joinery", reference: sold.reference },
    ]);
    // The people of the sheet are assigned to the seller now: the owner sees no link of
    // them, as for the original, and can still close them all.
    expect(await seen(client)).toEqual([]);
    await revokeQuoteShare(business, first.id, first.owner, quote);
    expect(await seen(seller)).toEqual([]);
    await assign(first.owner.id);
    run.mockResolvedValueOnce("wall_timeout");
    await expect(supplierPreview()).rejects.toThrow("unavailable");
    for (const value of ["private", "<em>Oak</em>", 3, "X".repeat(65536)]) {
      run.mockImplementationOnce(async (_pool, _jobs, work) => {
        if ("interaction" in work) work.interaction?.result({ pages: [[value]] });
        return "complete";
      });
      await expect(supplierPreview()).rejects.toThrow();
    }
    const pendingSupplier = await supplierPreview();
    await expect(
      docs.confirmPluginDocument(client, quote, pendingSupplier.id, false),
    ).rejects.toThrow();
    const altered = await supplierPreview();
    await admin.query("update weft.plugin_documents set context_hash=sha256('other') where id=$1", [
      altered.id,
    ]);
    await expect(docs.confirmPluginDocument(client, quote, altered.id, true)).rejects.toThrow();
    const expired = await supplierPreview();
    await admin.query(
      "update weft.plugin_documents set created_at=now()-interval '16 minutes' where id=$1",
      [expired.id],
    );
    await expect(docs.confirmPluginDocument(client, quote, expired.id, true)).rejects.toThrow();
    const links = [];
    for (const line of lines) {
      const preview = await docs.previewPluginDocument(client, business, quote, "en", {
        line,
        supplier: "Joinery",
      });
      expect(preview.excluded).toEqual(["medical", "survey_value", "note", "second"]);
      const result = await docs.confirmPluginDocument(client, quote, preview.id, true);
      if (!("url" in result)) throw Error();
      const link = tokenOf(result.url);
      links.push(link);
      const bytes = (
        await admin.query("select original from weft.private_assets where id=$1", [link.asset])
      ).rows[0].original;
      expect(bytes.toString("base64")).toBe(preview.pdf);
      expect(printed(bytes, await loadPrintFonts())).toContain(preview.reference);
      expect(printed(bytes, await loadPrintFonts())).not.toContain("First term");
      expect(printed(bytes, await loadPrintFonts())).not.toContain("Frozen notice");
      await expect(docs.confirmPluginDocument(client, quote, preview.id, true)).rejects.toThrow();
    }
    expect((await docs.documentList(client, quote)).links).toHaveLength(2);
    const reader = { ...client, actor: first.rita };
    expect(await docs.documentList(reader, quote)).toMatchObject({ suppliers: null, links: [] });
    await expect(
      docs.previewPluginDocument(reader, business, quote, "en", {
        line: lineId,
        supplier: "Joinery",
      }),
    ).rejects.toThrow();
    const pendingRevision = await supplierPreview();
    await checkDocumentHistories(
      quote,
      [subject, other],
      links.map((l) => l.asset),
    );
    for (const { asset, token } of links)
      expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    const firstLink = links[0]!;
    const concurrent = await Promise.all(
      Array.from({ length: 4 }, () =>
        openShareDownload(business, first.id, firstLink.asset, firstLink.token, randomUUID()),
      ),
    );
    const started = concurrent.filter((entry) => entry !== undefined);
    expect(started).toHaveLength(3);
    await Promise.all(started.map((entry) => bytesOf(entry.body)));
    const exported = await personRights(business, first.id, first.owner, other, "export");
    expect(JSON.stringify(exported)).not.toContain(restricted.pdf);
    expect(exported).toMatchObject({
      data: {
        documentShares: Array(3).fill({ recipient: "Joinery" }),
        purchaseChoices: [],
      },
    });
    await reviseOrder(business, first.id, first.owner, quote, orderId, {
      kind: "vendite.product",
      priceId: first.priceId,
      category: "standard",
      body: CHAIR,
      quantity: 1,
    });
    for (const { asset, token } of links)
      expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(
      Buffer.from((await docs.originalDocument(client, quote, previewOrder.id)).pdf, "base64"),
    ).toEqual(Buffer.from(previewOrder.pdf, "base64"));
    expect(
      (await admin.query("select id from weft.plugin_documents where id=$1", [pendingRevision.id]))
        .rows,
    ).toEqual([]);
    const decisions = await admin.query(
      "select distinct decision from weft.plugin_document_events where company_id=$1 order by decision",
      [first.id],
    );
    expect(decisions.rows.map((row) => row.decision)).toEqual([
      "configure",
      "issue",
      "original",
      "preview",
      "verify",
    ]);
    const { mergeContacts, unmergeContacts } = await import("../../src/index.ts");
    const absorbed = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Additional reader",
      siteId: first.milano,
    });
    for (const action of ["merge", "undo", "configure", "revoke"]) {
      const pair = [];
      for (const line of lines) {
        const preview = await docs.previewPluginDocument(client, business, quote, "en", {
          line,
          supplier: "Joinery",
        });
        const result = await docs.confirmPluginDocument(client, quote, preview.id, true);
        if (!("url" in result)) throw Error();
        pair.push(tokenOf(result.url));
      }
      const previews = [(await supplierPreview()).id, (await supplierPreview()).id];
      expect((await docs.documentList(client, quote)).links).toHaveLength(2);
      if (action === "merge") await mergeContacts(business, first.id, first.owner, other, absorbed);
      if (action === "undo")
        await unmergeContacts(business, first.id, first.owner, other, absorbed);
      if (action === "configure") await docs.saveDocumentSettings(client, settings);
      if (action === "revoke") await revokeQuoteShare(business, first.id, first.owner, quote);
      if (action !== "revoke")
        expect(
          (
            await admin.query("select id from weft.plugin_documents where id=any($1::uuid[])", [
              previews,
            ])
          ).rows,
          action,
        ).toEqual([]);
      expect(
        (
          await admin.query(
            "select id from weft.quote_shares where quote_id=$1 and revoked_at is null",
            [quote],
          )
        ).rows,
        action,
      ).toEqual([]);
      for (const link of pair)
        expect(
          await previewQuoteShare(business, first.id, link.asset, link.token),
          action,
        ).toBeNull();
    }
    const race = await supplierPreview();
    const competed = await Promise.allSettled(
      [true, true].map(() => docs.confirmPluginDocument(client, quote, race.id, true)),
    );
    expect(competed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await revokeQuoteShare(business, first.id, first.owner, quote);
    expect((await docs.documentList(client, quote)).links).toHaveLength(0);
    const fresh = await docs.previewPluginDocument(client, business, quote, "en", {
      line: lines[0]!,
      supplier: "Joinery",
    });
    const replacement = await docs.confirmPluginDocument(client, quote, fresh.id, true);
    if (!("url" in replacement)) throw Error();
    links.push(tokenOf(replacement.url));
    await fixture(
      "update weft.plugin_sheets set purchase_owners=purchase_owners||jsonb_build_object('trim',$2::text), purchase=jsonb_set(purchase,'{choices,trim}',to_jsonb('Blue'::text)) where target->>'quote'=$1::text",
      [quote, other],
    );
    await personRights(business, first.id, first.owner, other, "erase");
    for (const { asset, token } of links) {
      expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
      expect(
        (await admin.query("select id from weft.private_assets where id=$1", [asset])).rows,
      ).toHaveLength(0);
    }
    // Release the reviewed plugin links, then use the normal whole-person eraser.
    await admin.query("delete from weft.record_subjects where kind='plugin' and subject_id=$1", [
      other,
    ]);
    expect(await personRights(business, first.id, first.owner, other, "resolve")).toMatchObject({
      review: false,
    });
    const redacted = await admin.query(
      "select purchase,purchase_people,purchase_owners,purchase_current from weft.plugin_sheets where target->>'quote'=$1::text",
      [quote],
    );
    expect(redacted.rows).toHaveLength(2);
    for (const row of redacted.rows) {
      expect(row.purchase_people).toEqual([subject]);
      expect(row.purchase_owners).toEqual({ finish: subject });
      expect(row.purchase.choices).toEqual({ finish: { side: null, value: "Oak" } });
      expect(row.purchase_current).toBe(false);
    }
    const latest = (
      await admin.query(
        "select id from weft.order_revisions where quote_id=$1 order by revision desc limit 1",
        [quote],
      )
    ).rows[0].id;
    await docs.verifyDocumentCase(client, quote, latest, { "Buyer code": "ABC" });
    await expect(source({ orderId: latest })).rejects.toMatchObject({ code: "P0002" });
    await expect(source(lineSource)).rejects.toMatchObject({ code: "P0002" });
    await expect(supplierPreview()).rejects.toThrow();
    expect(
      (
        await admin.query("select original from weft.plugin_documents where id=$1", [
          previewOrder.id,
        ])
      ).rows[0].original,
    ).toEqual(Buffer.from(previewOrder.pdf, "base64"));
  } finally {
    load.mockRestore();
    run.mockRestore();
    await docs.saveDocumentSettings(client, {});
  }
}, 120_000);
