// SPDX-License-Identifier: AGPL-3.0-only
// The sheets of an order from its checked lines: the document of the customer, the check of the
// shop and the production sheet. The plugin is the workshop of the examples, and its own program
// answers here. Only the sandbox around it is replaced. Synthetic data only.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProductionDocumentOutput } from "@weft/plugin-sdk";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { withSheets, withShelf, workshopFiles } from "../../../../examples/workshop/package.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  acceptQuote,
  addQuoteLine,
  BUSINESS_ROLE,
  checkOrder,
  completeOrderPart,
  confirmPluginDocument,
  createContact,
  createCustomRole,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createPrivatePluginPackage,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  decideShareText,
  documentList,
  documentSettings,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  linkPrice,
  listPrices,
  listShareFreeTexts,
  originalDocument,
  type PersonActor,
  parsePrivateTrustConfig,
  personRights,
  previewCheckedQuoteLine,
  previewPluginDocument,
  previewProductionSheet,
  previewQuoteShareDocument,
  RUNTIME_ROLE,
  readOrder,
  readOrderProduction,
  readRoles,
  reviseOrder,
  saveDocumentSettings,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  verifyDocumentCase,
  withCompany,
  withdrawOrderCheck,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import * as runner from "../../src/plugin-runner/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { ORDER_SHEET_MUTANTS } from "./order-sheets.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

// These limits only end a test that hangs. A slow machine must not decide a result.
vi.setConfig({ testTimeout: 60_000 });

const WORKSHOP = path.join(import.meta.dirname, "../../../../examples/workshop");
const PLUGIN = "com.example.workshop";
const NAME = "Nives Riservata";
const TAX_CODE = "RSSMRA80A01H501U";
const company = randomUUID();
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trust = parsePrivateTrustConfig(
  encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  }),
);
const hash = async () => "hash-of-the-fixture-password";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

let db: TestDatabase;
let business: pg.Pool;
let runtime: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let root: string;
let site: string;
let owner: PersonActor;
let seller: PersonActor;
let other: PersonActor;
let reader: PersonActor;
let contact: string;
let shelf: string;
let delivery: string;
/** What the program of the plugin read and answered, call by call. */
const calls: { operation: string; context: unknown; result: unknown }[] = [];
/** Changes the answer of the program before Weft reads it. */
let twist: (result: ProductionDocumentOutput) => unknown;

const client = (actor: PersonActor) => ({ pool: business, companyId: company, actor });
const options = () => ({ store: root, trust });

beforeAll(async () => {
  db = await createTestDatabase();
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  root = await mkdtemp(path.join(tmpdir(), "weft-sheets-"));
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  vi.spyOn(runner, "runHostedPlugin").mockImplementation(async (_pool, _jobs, work) => {
    if (!("interaction" in work) || !work.interaction) throw Error("not interactive");
    const { operation, values, interaction } = work;
    const frame = { token: "t", input: { operation, values, context: interaction.context } };
    const ran = spawnSync(process.execPath, [path.join(WORKSHOP, "plugin.mjs")], {
      input: `${JSON.stringify(frame)}\n`,
      encoding: "utf8",
    });
    if (ran.status !== 0) throw Error(ran.stderr);
    const { result } = JSON.parse(ran.stdout);
    calls.push({ operation, context: interaction.context, result });
    interaction.result(operation === "workshop.production@1" ? twist(result) : result);
    return "complete";
  });
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await withCompany(runtime, company, (c) =>
    c.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const actor = async (id: string): Promise<PersonActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  });
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marta", email: "marta@example.test" }, hash),
  );
  site = await createSite(business, company, owner, "Laboratorio");
  await setPersonSites(business, company, owner, owner.id, [site]);
  for (const id of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(business, company, owner, id);
  await selectRegime(business, company, owner, "it");
  await admin.query(
    `update weft.plugins set manifest=manifest||'{"fiscalIdentifiers":["Codice fiscale"]}' where plugin_id='com.weft.tax-it'`,
  );
  const person = async (name: string, role: string) => {
    const email = `${name.toLowerCase()}@example.test`;
    const id = await createPerson(business, company, owner, { name, email }, hash);
    await setPersonRoles(business, company, owner, id, [role]);
    await setPersonSites(business, company, owner, id, [site]);
    return actor(id);
  };
  const ready = await readRoles(business, company, owner);
  const role = (key: string) => ready.find((r) => r.readyKey === key)?.id as string;
  seller = await person("Giulia", role("sales"));
  // Paolo may update the orders of the shop, also for customers that are not assigned to them.
  other = await person("Paolo", role("site_manager"));
  const reads = await createCustomRole(business, company, owner, {
    name: "Showroom",
    required: false,
    bundles: [
      { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
      { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "site" },
    ],
  } as never);
  reader = await person("Luca", reads);
  contact = await buyer();

  const files = withSheets(withShelf(WORKSHOP, workshopFiles(WORKSHOP)));
  const manifest = JSON.parse(files["manifest.json"]);
  // The finish can wait until production.
  manifest.data.adds.lineKinds[0].check.rows[1].is = "production";
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { ...files, "manifest.json": JSON.stringify(manifest) },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!seen.ok) throw Error(JSON.stringify(seen));
  expect(
    await installPrivatePlugin(
      business,
      company,
      owner,
      raw,
      seen.preview.consentDigest,
      options(),
    ),
  ).toEqual({ answer: "installed" });

  const product = await createProduct(business, company, owner, "Mensola");
  const list = await createPriceList(business, company, owner, "Listino", "EUR", true);
  const priced = async (name: string, amount: bigint) => {
    const variant = await createVariant(business, company, owner, product, name);
    await setPrice(business, company, owner, list, variant, amount);
    const found = (await listPrices(business, company, owner)).find((p) => p.variantId === variant);
    if (!found) throw Error("missing price");
    return found;
  };
  delivery = (await priced("Consegna", 3_000n)).id;
  const article = await priced("oak 95", 20_000n);
  shelf = article.id;
  await linkPrice(
    business,
    company,
    owner,
    shelf,
    "workshop.shelf",
    { model: "oak", width: 95 },
    article,
  );
  await approve();
  await applyMutant(admin, ORDER_SHEET_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

beforeEach(() => {
  calls.length = 0;
  twist = (result) => result;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
  if (root) await rm(root, { recursive: true, force: true });
});

/** The owner approves the plugin of the documents, as it is now. */
const approve = async () => {
  const [plugin] = (await documentSettings(client(owner))).available;
  if (!plugin) throw Error("missing plugin");
  await saveDocumentSettings(client(owner), {
    plugin: plugin.plugin,
    generation: plugin.generation,
    suppliers: [],
    company: {
      company: "Bottega",
      address: "Via Prova 1",
      privacyEmail: "p@example.test",
      bank: "Banca",
    },
  });
};
const buyer = (name = NAME, by = seller) =>
  createContact(business, company, by, { kind: "person", name, siteId: site });
interface Made {
  quote: string;
  order: string;
  line: string;
}
/** An order with one shelf, an oak of 95 cm, and one line without checked data. */
async function sold(right = "raw", who = contact, by = seller): Promise<Made> {
  const quote = await createQuote(business, company, by, who, "Mensole");
  const line = {
    kind: "workshop.shelf",
    data: {
      model: "oak",
      width: 95,
      parts: [
        { part: "left", finish: "oil" },
        { part: "right", finish: right },
      ],
    },
    quantity: 2,
    category: "standard",
    language: "it" as const,
  };
  const seen = await previewCheckedQuoteLine(business, company, by, quote, line);
  await addQuoteLine(business, company, by, quote, { ...line, seen });
  await addQuoteLine(business, company, by, quote, {
    kind: "vendite.product",
    priceId: delivery,
    category: "standard",
    body: "Consegna al piano",
    quantity: 1,
  });
  await accept(quote, by);
  const order = await createOrder(business, company, by, quote);
  const lines = (await readOrder(business, company, by, quote))?.document?.lines;
  return { quote, order, line: lines?.[0]?.id as string };
}
const accept = (quote: string, by: PersonActor) =>
  acceptQuote(
    runtime,
    business,
    company,
    by,
    quote,
    (async function* () {
      yield Buffer.concat([
        Buffer.from(
          '--sheet\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n',
        ),
        PDF,
        Buffer.from("\r\n--sheet--\r\n"),
      ]);
    })(),
    "multipart/form-data; boundary=sheet",
    root,
  );
const view = async (quote: string, by = other) =>
  (await documentList(client(by), quote)).production;
const check = async (made: Made, notes: object[] = [], more: object = {}, by = seller) =>
  checkOrder(client(by), made.quote, {
    order: made.order,
    after: null,
    notes: notes as never,
    ...more,
  });
/** The refusal in short, or "done". */
const answer = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error: pg.DatabaseError) =>
      error.code === "P3941" ? "waits" : error.code === "P0002" ? "none" : error.message,
  );
const preview = async (made: Made, by = seller, lang: "it" | "en" = "it") =>
  previewProductionSheet(
    client(by),
    jobs,
    made.quote,
    lang,
    { orderId: made.order, check: (await view(made.quote))?.checks[0]?.id ?? randomUUID() },
    options(),
  );
const issue = async (made: Made, by = seller) =>
  confirmPluginDocument(client(by), made.quote, (await preview(made, by)).id, false);
const fill = async (made: Made, finish = "raw") => ({
  ...made,
  order: await completeOrderPart(business, company, seller, {
    ...made,
    part: "right",
    values: { finish },
    confirmedBy: "Zelda Conferma",
    via: "phone",
    on: (await readOrderProduction(business, company, seller, made.quote))?.window?.to as string,
  }),
});
/** Words added to the order as a new revision. */
const extra = async (made: Made) => ({
  ...made,
  order: await reviseOrder(business, company, seller, made.quote, made.order, {
    kind: "vendite.product",
    priceId: delivery,
    category: "standard",
    body: "Seconda consegna",
    quantity: 1,
    discountBps: 0,
  } as never),
});
/** The words of a PDF: Weft writes it without compression, with the characters of its own font. */
const evidence = async (quote: string) =>
  (
    await admin.query(
      "select evidence,original from weft.plugin_documents where quote_id=$1 and issued_at is not null order by issued_at",
      [quote],
    )
  ).rows;

it("gives the document of the customer the checked data of the line, with the parts filled later", async () => {
  const made = await sold("later");
  await verifyDocumentCase(client(seller), made.quote, made.order, { "Codice fiscale": TAX_CODE });
  const pages = async (one: Made) => {
    await previewPluginDocument(
      client(seller),
      jobs,
      one.quote,
      "it",
      { orderId: one.order },
      options(),
    );
    return calls.at(-1);
  };
  const first = await pages(made);
  const side = (part: string, finish: string) => ({ part, values: { finish } });
  const line = (right: string) => ({
    technical: "not_applicable",
    checked: {
      kind: "workshop.shelf",
      values: { model: "oak", width: 95 },
      parts: [side("left", "oil"), side("right", right)],
    },
  });
  expect(first?.context, "signed").toMatchObject({ order: { lines: [line("later"), {}] } });
  const [, plain] =
    (first?.context as { order?: { lines: object[] } } | undefined)?.order?.lines ?? [];
  expect(Object.keys(plain ?? {}), "a line without rules").toEqual(["text", "technical"]);
  const later = await fill(made);
  await verifyDocumentCase(client(seller), made.quote, later.order, { "Codice fiscale": TAX_CODE });
  const second = await pages(later);
  expect(second?.context, "filled").toMatchObject({ order: { lines: [line("raw"), {}] } });
  expect(second?.result, "answer").toMatchObject({
    pages: [[expect.any(String), "95 left oil", "95 right raw"]],
  });
});

it("lets who may update the order fill the tax identifiers, and nobody who only reads it", async () => {
  const made = await sold();
  const values = { "Codice fiscale": TAX_CODE };
  expect((await documentList(client(seller), made.quote)).fiscal, "labels").toMatchObject({
    labels: ["Codice fiscale"],
    checked: false,
  });
  expect((await documentList(client(reader), made.quote)).fiscal, "reader").toBeNull();
  const by = (who: PersonActor) =>
    answer(verifyDocumentCase(client(who), made.quote, made.order, values));
  expect(await by(reader), "refused").toBe("none");
  expect(await by(seller), "seller").toBe("done");
  expect((await documentList(client(seller), made.quote)).fiscal?.checked, "saved").toBe(true);
  // The identifiers never go to the plugin of the production sheet.
  await check(made);
  await preview(made);
  expect(JSON.stringify(calls), "not for production").not.toContain(TAX_CODE);
});

it("checks an order only after the signature and with every side complete", async () => {
  const quote = await createQuote(business, company, seller, contact, "Bozza");
  expect(await view(quote), "draft").toBeNull();
  expect(await answer(check({ quote, order: randomUUID(), line: "" })), "unsigned").toBe("none");
  const made = await sold("later");
  expect(await view(made.quote), "waits").toMatchObject({ open: true, waits: true, checks: [] });
  expect(await answer(check(made)), "open part").toBe("waits");
  expect(await answer(preview(made)), "no sheet").toBe("the check changed");
  const ready = await fill(made);
  expect(await answer(check(made)), "old page").toBe("the check changed");
  expect(await answer(check(ready)), "ready").toBe("done");
  expect(await view(made.quote), "who and when").toMatchObject({
    waits: false,
    parts: [
      { line: made.line, position: 1, part: "left", name: { it: "Sinistra", en: "Left" } },
      { part: "right" },
    ],
    checks: [
      {
        revision: 2,
        current: true,
        by: "Giulia",
        at: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d$/),
        sheet: null,
      },
    ],
  });
});

it("shows the check and the sheets only to who may update the order", async () => {
  const made = await sold();
  await check(made);
  const { id } = (await issue(made)) as { id: string };
  expect(await view(made.quote, reader), "reader").toBeNull();
  const list = await documentList(client(reader), made.quote);
  expect(list.originals, "not listed").toEqual([]);
  expect(await answer(originalDocument(client(reader), made.quote, id)), "not opened").toBe("none");
  expect(await answer(originalDocument(client(other), made.quote, id)), "colleague").toBe("done");
  const next = await extra(made);
  expect(await answer(check(next, [], {}, reader)), "no check").toBe("none");
  await check(next);
  expect(await answer(preview(next, reader)), "no preview").toBe("none");
  const mine = await preview(next);
  expect(
    await answer(confirmPluginDocument(client(other), made.quote, mine.id, false)),
    "a preview is of one person",
  ).toBe("none");
});

it("prints numbers, units and notes by side, and names the lines that it does not cover", async () => {
  const made = await sold();
  await check(made, [{ line: made.line, part: "right", text: "Spigolo arrotondato" }]);
  await issue(made);
  const production = calls.at(-1);
  expect(production?.context, "input").toEqual({
    lang: "it",
    order: { number: expect.any(String), revision: 1 },
    lines: [
      {
        id: made.line,
        quantity: 2,
        text: "Mensola Rovere 95 cm; Sinistra: Olio; Destra: Grezza",
        kind: "workshop.shelf",
        values: { model: "oak", width: 95 },
        parts: [
          { part: "left", values: { finish: "oil" } },
          { part: "right", values: { finish: "raw" } },
        ],
      },
    ],
  });
  const groups = (production?.result as ProductionDocumentOutput | undefined)?.groups;
  const [sheet] = await evidence(made.quote);
  // The checked data and the answer stay beside the file.
  expect(sheet.evidence, "kept").toMatchObject({
    plugin: PLUGIN,
    version: "1.0.0",
    shop: {
      version: 1,
      by: "Giulia",
      checked: [{ line: made.line, values: { model: "oak", width: 95 } }],
      lines: [{ quantity: 2 }, { quantity: 1, text: "Consegna al piano" }],
      notes: [{ line: made.line, part: "right", text: "Spigolo arrotondato" }],
    },
    answer: groups,
  });
  expect(sheet.original.subarray(0, 5).toString()).toBe("%PDF-");
});

it("never gives the notes or the customer to a plugin or to a supplier", async () => {
  const made = await sold();
  const note = `${NAME} ${TAX_CODE}`;
  await check(made, [{ line: made.line, part: "left", text: note }]);
  await issue(made);
  await verifyDocumentCase(client(seller), made.quote, made.order, { "Codice fiscale": TAX_CODE });
  const production = JSON.stringify(calls.filter((c) => c.operation === "workshop.production@1"));
  expect(production, "plugin").not.toMatch(new RegExp(`${NAME}|${TAX_CODE}|${contact}`));
  // The sheet cannot leave with a supplier link, and the link of the quote does not read a note.
  for (const { hash } of (await listShareFreeTexts(business, company, seller, made.quote))?.texts ??
    [])
    await decideShareText(business, company, seller, made.quote, { hash, choice: "include" });
  const link = await previewQuoteShareDocument(business, company, seller, made.quote);
  expect(link.lines, "title and two lines").toHaveLength(3);
  const source = await asViewer(business, company, seller, (c) =>
    c.query("select weft.quote_share_source($1) s", [made.quote]),
  );
  expect(JSON.stringify([link.lines, source.rows]), "supplier").not.toMatch(
    new RegExp(`${NAME}|${TAX_CODE}`),
  );
  const next = await extra(made);
  await check(next);
  const pending = await preview(next);
  expect(
    await answer(confirmPluginDocument(client(seller), made.quote, pending.id, true)),
    "no link",
  ).toMatch(/share_issued@1 failed and nothing of it was kept.*no_data_found$/);
});

it("withdraws a check until the sheet is issued, and closes its preview", async () => {
  const made = await sold();
  await check(made, [{ line: made.line, part: "left", text: "Nome per errore" }]);
  const pending = await preview(made);
  const id = (await view(made.quote))?.checks[0]?.id as string;
  expect(await answer(withdrawOrderCheck(client(reader), made.quote, id)), "reader").toBe("none");
  expect(await answer(withdrawOrderCheck(client(seller), made.quote, randomUUID())), "id").toBe(
    "the check changed",
  );
  await withdrawOrderCheck(client(other), made.quote, id);
  expect(await view(made.quote), "withdrawn").toMatchObject({
    checks: [{ current: false, withdrawnBy: "Paolo", withdrawnAt: expect.any(String) }],
  });
  expect(
    await answer(confirmPluginDocument(client(seller), made.quote, pending.id, false)),
    "preview",
  ).toBe("none");
  expect(await answer(preview(made)), "no sheet").toBe("the check changed");
  // The words of a check without a sheet go away with the next check.
  await check(made);
  expect(
    (await view(made.quote))?.checks.map((c) => c.notes),
    "emptied",
  ).toEqual([[], []]);
  await issue(made);
  const issued = (await view(made.quote))?.checks[0]?.id as string;
  expect(await answer(withdrawOrderCheck(client(seller), made.quote, issued)), "issued").toBe(
    "the check changed",
  );
});

it("takes the check away with a change of the order, and keeps the old sheet readable", async () => {
  const made = await sold();
  await check(made);
  const pending = await preview(made);
  const changed = await extra(made);
  expect((await view(made.quote))?.checks, "fallen").toMatchObject([
    { current: false, sheet: null },
  ]);
  expect(await answer(preview(changed)), "no sheet").toBe("the check changed");
  expect(
    await answer(confirmPluginDocument(client(seller), made.quote, pending.id, false)),
    "old preview",
  ).toBe("none");
  await check(changed);
  const first = (await issue(changed)) as { id: string };
  const before = await originalDocument(client(seller), made.quote, first.id);
  const again = await extra(changed);
  expect((await view(made.quote))?.checks[0], "outdated").toMatchObject({
    current: false,
    sheet: { version: 1 },
  });
  await check(again);
  await issue(again);
  expect((await view(made.quote))?.checks, "two versions").toMatchObject([
    { current: true, revision: 3, sheet: { version: 2 } },
    { current: false, revision: 2, sheet: { version: 1, id: first.id } },
    { sheet: null },
  ]);
  expect(await originalDocument(client(seller), made.quote, first.id), "same bytes").toEqual(
    before,
  );
});

it("takes the check away when the checked data change under the same revision", async () => {
  const made = await sold();
  await check(made);
  // No function of Weft does this: a part is always filled in a new revision.
  await admin.query("begin");
  await admin.query("set local session_replication_role=replica");
  await admin.query(
    "update weft.quote_lines set data=jsonb_set(data,'{parts,1,finish}','\"oil\"') where id=$1",
    [made.line],
  );
  await admin.query("commit");
  expect((await view(made.quote))?.checks, "digest").toMatchObject([{ current: false }]);
  expect(await answer(preview(made)), "no sheet").toBe("the check changed");
  expect(await answer(check(made)), "again").toBe("done");
});

it("makes a second version of the same order only from a new check", async () => {
  const made = await sold();
  await check(made, [{ line: made.line, part: "left", text: "Prima" }]);
  await issue(made);
  const after = (await view(made.quote))?.checks[0]?.id;
  expect(await answer(preview(made)), "one sheet for a check").toBe("the check changed");
  expect(await answer(check(made)), "old page").toBe("the check changed");
  await check(made, [{ line: made.line, part: "left", text: "Seconda" }], { after });
  await issue(made);
  expect((await view(made.quote))?.checks, "versions").toMatchObject([
    { current: true, sheet: { version: 2 }, notes: [{ text: "Seconda" }] },
    { current: false, sheet: { version: 1 }, notes: [{ text: "Prima" }] },
  ]);
});

it("saves one check and one sheet when two people act at the same moment", async () => {
  const made = await sold();
  const both = await Promise.all([answer(check(made)), answer(check(made, [], {}, other))]);
  expect(both.sort(), "checks").toEqual(["done", "the check changed"]);
  const mine = await preview(made);
  const theirs = await preview(made, other);
  const issued = await Promise.all([
    answer(confirmPluginDocument(client(seller), made.quote, mine.id, false)),
    answer(confirmPluginDocument(client(other), made.quote, theirs.id, false)),
  ]);
  expect(issued.sort(), "sheets").toEqual(["done", "the check changed"]);
  expect(await evidence(made.quote), "one version").toHaveLength(1);
  await expect(
    admin.query(
      "update weft.plugin_documents set issued_at=now() where quote_id=$1 and issued_at is null",
      [made.quote],
    ),
    "index",
  ).rejects.toMatchObject({ code: "23505" });
});

it("keeps the sheet of an order that ended, and issues no other", async () => {
  const made = await sold();
  await check(made);
  const { id } = (await issue(made)) as { id: string };
  let order = made.order;
  const lines = (await readOrder(business, company, seller, made.quote))?.document?.lines ?? [];
  for (const line of lines)
    order = await reviseOrder(business, company, seller, made.quote, order, { remove: line.id });
  expect(await view(made.quote), "no lines").toMatchObject({ ended: true, open: false });
  expect(await answer(check({ ...made, order })), "no check").toBe("none");
  expect(await answer(originalDocument(client(seller), made.quote, id)), "readable").toBe("done");
  // Weft cannot cancel an accepted quote today. If it ever does, nothing new is issued.
  const second = await sold();
  await check(second);
  await admin.query("begin");
  await admin.query("set local session_replication_role=replica");
  await admin.query("alter table weft.quotes drop constraint quotes_signed");
  await admin.query("update weft.quotes set status='cancelled' where id=$1", [second.quote]);
  await admin.query("commit");
  expect(await view(second.quote), "cancelled").toMatchObject({ ended: true, open: false });
  expect(await answer(preview(second)), "no sheet").toBe("none");
});

it("refuses an answer of the plugin without a side, or with one that the order does not have", async () => {
  const made = await sold();
  await check(made);
  const refused = async (change: typeof twist) => {
    twist = change;
    return answer(preview(made));
  };
  expect(await refused(({ groups }) => ({ groups: groups.slice(0, 2) })), "missing").toBe(
    "invalid document",
  );
  expect(
    await refused(({ groups }) => ({ groups: [...groups, { ...groups[1], part: "top" }] })),
    "unknown",
  ).toBe("invalid document");
  expect(await refused((result) => result), "whole").toBe("done");
});

it("refuses a note that no sheet can hold", async () => {
  const made = await sold();
  const note = (change: object) =>
    answer(check(made, [{ line: made.line, part: "left", text: "Va bene", ...change }]));
  for (const change of [
    { line: randomUUID() },
    { part: "top" },
    { part: null },
    { text: "x".repeat(501) },
    { text: " " },
    { text: 3 },
    { more: 1 },
  ])
    expect(await note(change), "note").toMatch(/^invalid note$|value/);
  expect(await note({ text: "🙂" }), "no glyph").toBe("unprintable note");
  const same = { line: made.line, part: "left", text: "Due" };
  expect(await answer(check(made, [same, same])), "twice").toBe("invalid note");
  expect(await note({}), "good").toBe("done");
});

it("offers nothing while Sales or the plugin is off, and still opens what was issued", async () => {
  const made = await sold();
  await check(made);
  const { id } = (await issue(made)) as { id: string };
  const later = await sold();
  await check(later);
  await admin.query("update weft.plugins set state='disabled' where plugin_id=$1", [PLUGIN]);
  try {
    expect(await view(made.quote), "off").toMatchObject({ open: false, parts: [] });
    expect(await answer(preview(later)), "no sheet").toBe("none");
    expect(await answer(originalDocument(client(seller), made.quote, id)), "readable").toBe("done");
  } finally {
    await admin.query("update weft.plugins set state='enabled' where plugin_id=$1", [PLUGIN]);
    expect(await view(made.quote), "not approved again").toMatchObject({ open: false });
    await approve();
  }
});

it("refuses a sheet when the plugin chosen after the check has none of the lines", async () => {
  const made = await sold();
  await check(made);
  const { rows } = await admin.query("select manifest from weft.plugins where plugin_id=$1", [
    PLUGIN,
  ]);
  // Another card has another generation, and the owner approves it.
  const declare = async (manifest: object) => {
    await admin.query(
      "update weft.plugins set manifest=$2,integrity_failed=false,state='enabled' where plugin_id=$1",
      [PLUGIN, manifest],
    );
    await approve();
  };
  const other = structuredClone(rows[0].manifest);
  other.data.adds.lineKinds[0].key = "workshop.board";
  await declare(other);
  try {
    expect(await view(made.quote), "no lines").toMatchObject({ open: false, parts: [] });
    expect(await answer(preview(made)), "no sheet").toBe("none");
  } finally {
    await declare(rows[0].manifest);
  }
  expect(await answer(preview(made)), "again").toBe("done");
});

it("never changes a check after its sheet, not even by hand", async () => {
  const made = await sold();
  await check(made, [{ line: made.line, part: "left", text: "Resta" }]);
  const direct = (sql: string) => answer(admin.query(sql, [made.quote]));
  const fixed = "a check of the shop does not change";
  expect(await direct("delete from weft.order_shop_checks where quote_id=$1"), "delete").toBe(
    fixed,
  );
  for (const change of ["checker=gen_random_uuid()", `notes='[{"text":"x"}]'`])
    expect(
      await direct(`update weft.order_shop_checks set ${change} where quote_id=$1`),
      change,
    ).toBe(fixed);
  await issue(made);
  expect(
    await direct("update weft.order_shop_checks set notes='[]' where quote_id=$1"),
    "after the sheet",
  ).toBe(fixed);
});

it("exports the checks of a person, and the order stops the erasure of that person", async () => {
  const who = await buyer("Olga Prova", owner);
  const made = await sold("raw", who, owner);
  await check(made, [{ line: made.line, part: "left", text: "Nota di Olga" }], {}, owner);
  await issue(made, owner);
  const elsewhere = await sold();
  await check(elsewhere, [{ line: elsewhere.line, part: "left", text: "Nota di altri" }]);
  const exported = await personRights(business, company, owner, who, "export");
  expect((exported as { data: Record<string, unknown> }).data.shopChecks, "export").toEqual([
    {
      order: expect.any(String),
      revision: 1,
      date: expect.any(String),
      notes: [{ line: made.line, part: "left", text: "Nota di Olga" }],
      withdrawn: null,
      sheetIssued: expect.any(String),
    },
  ]);
  expect(await personRights(business, company, owner, who, "erase"), "erasure").toMatchObject({
    review: true,
  });
  expect((await evidence(made.quote)).length, "nothing went").toBe(1);
});
