// SPDX-License-Identifier: AGPL-3.0-only
// Stage S93: a quote signed on a tablet with a code sent by SMS. Synthetic
// data and a simulated provider only.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  ActionDeniedError,
  ActionFailedError,
  addQuoteLine,
  BUSINESS_ROLE,
  changePlugin,
  changePrintSettings,
  changeQuoteEditions,
  changeSignerRule,
  checkRegime,
  closeSignature,
  confirmSignature,
  createContact,
  createDeal,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  downloadSignedCopy,
  handOverContact,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  loadPrintFonts,
  openSignature,
  type PersonActor,
  performAction,
  personRights,
  RUNTIME_ROLE,
  readOrder,
  readPayments,
  readPrintedText,
  readQuoteEditions,
  readRoles,
  reviseQuote,
  SignatureUnavailableError,
  SMS_ID,
  type SmsTransport,
  saveSmsSettings,
  saveSmsTemplate,
  selectRegime,
  sendSignatureCode,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  setPrice,
  signatureDocument,
  signatureEvidence,
  signatureOptions,
  signerRule,
  smsCodeDigest,
  smsPhoneKey,
  startQuoteSignature,
  VENDITE_ID,
  venditeUserDisable,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";
import { installIncluded } from "./included-pack.ts";
import { expectNoCode } from "./plaintext.ts";
import { SIGNER_MUTANTS } from "./quote-signature.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Pool;
let root: string;
let company: string;
let owner: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let milano: string;
let torino: string;
let priceId: string;
let anna: string;
let marco: string;
let lia: string;
let teo: string;
let stranger: string;
let barrier: MockInstance<typeof gate.targetBarrierStatus>;
let previousVault: string | undefined;

/** Every message the simulated provider received, newest last. */
const sent: { to: string; text: string }[] = [];
let seq = 0;
const transport: SmsTransport = async (req) => {
  const body = JSON.parse(req.body) as { to: string; text: string };
  sent.push({ to: body.to, text: body.text });
  seq++;
  return {
    status: 200,
    body: JSON.stringify({
      success: "100",
      total_price: 0.08,
      messages: [{ id: `sim-msg-${seq}`, parts: 1, price: 0.08, success: true }],
    }),
  };
};

function lastCode(): string {
  const match = sent.at(-1)?.text.match(/\b([0-9]{6})\b/);
  if (!match?.[1]) throw new Error("no code in the last message");
  return match[1];
}

function wrong(code: string): string {
  return code === "000000" ? "111111" : "000000";
}

async function actor(id: string): Promise<PersonActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(database, id) },
  };
}

async function member(name: string, siteId: string): Promise<PersonActor> {
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role) throw new Error("sales role missing");
  const id = await createPerson(
    business,
    company,
    owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    passwordHash,
  );
  await setPersonRoles(business, company, owner, id, [role.id]);
  await setPersonSites(business, company, owner, id, [siteId]);
  return actor(id);
}

/** A contact Giulia added, so her sales role may quote for it. */
async function person(name: string, phone: string) {
  return createContact(business, company, giulia, { kind: "person", name, siteId: milano, phone });
}

/** The approved code template the signature needs. */
function approveTemplate() {
  return saveSmsTemplate(
    { business, companyId: company, actor: owner },
    {
      key: "quote_signature",
      kind: "verification_code",
      body: "Codice per firmare il preventivo: {{code}}.",
    },
  );
}

async function family(a: string, b: string) {
  await setContactRelation(business, company, owner, a, {
    relatedId: b,
    expectedRevision: null,
    type: "family",
    direction: null,
  });
}

/** A minor, as a consent receipt records it. Inserted directly: a fixture only. */
async function markMinor(contact: string) {
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    await client.query(
      `insert into weft.consent_receipts(company_id, subject, responder, proof, state, majority, body, digest)
       values ($1, $2, $2, gen_random_uuid(), gen_random_uuid(), current_date + 3650, '\\x00', sha256('\\x00'))`,
      [company, contact],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function chairs(contact = anna, who = giulia): Promise<string> {
  const quote = await createQuote(business, company, who, contact, "Due sedie");
  await addQuoteLine(business, company, who, quote, {
    kind: "vendite.product",
    priceId,
    category: "standard",
    body: CHAIR,
    quantity: 2,
  });
  return quote;
}

async function channelOf(contact: string, last4: string): Promise<string> {
  const row = (
    await admin.query(
      "select id from weft.contact_channels where contact_id = $1 and kind = 'phone' and right(value, 4) = $2",
      [contact, last4],
    )
  ).rows[0];
  if (!row) throw new Error("no such phone");
  return row.id;
}

async function start(quote: string, signer = anna, last4 = "2233", who = giulia, adult = true) {
  return startQuoteSignature(business, company, who, {
    quote,
    signer,
    phone: await channelOf(signer, last4),
    locale: "it",
    adultConfirmed: adult,
  });
}

async function reason(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof SignatureUnavailableError)) throw error ?? new Error("it started");
  return error.reason;
}

const signatureTables = [
  "audit_facts",
  "audit_content",
  "team_effects",
  "sms_deliveries",
  "sms_codes",
  "quote_signatures",
  "quote_signing_requests",
  "jobs",
];

async function count(sql: string, values: unknown[]): Promise<number> {
  return (await admin.query<{ n: number }>(sql, values)).rows[0]!.n;
}

const orders = (quote: string) =>
  count("select count(*)::int as n from weft.order_revisions where quote_id = $1", [quote]);

async function status(quote: string): Promise<string> {
  return (await admin.query("select status from weft.quotes where id = $1", [quote])).rows[0]
    .status;
}

/** Sends a code to the screen and returns it, as the provider received it. */
async function codeFor(token: string): Promise<string> {
  // The hourly and daily send limits count the earlier sends of this file: a
  // fixture moves them back two days, so each test starts with none.
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    await client.query(
      "update weft.sms_deliveries set created_at = created_at - interval '2 days' where company_id = $1 and created_at > now() - interval '1 day'",
      [company],
    );
    await client.query("commit");
  } finally {
    client.release();
  }
  expect(await sendSignatureCode(business, company, token, transport)).toEqual({
    ok: true,
    uncertain: false,
  });
  return lastCode();
}

/** Runs work as the business role under the signing proof of a screen, then rolls back. */
async function underSigning<T>(token: string, work: (client: pg.PoolClient) => Promise<T>) {
  const client = await business.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('weft.company_id', $1, true)", [company]);
    await client.query("select weft.prove_signing($1)", [token]);
    return await work(client);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release(true);
  }
}

/** A raw change in the company's context, as the app's own functions make it. */
async function asCompany(sql: string, values: unknown[]) {
  return withCompany(admin, company, (client) => client.query(sql, values));
}

/** A new adult of the quote contact's family, with one number. */
let relatives = 0;
async function relative(): Promise<{ id: string; last4: string }> {
  relatives++;
  const last4 = String(1000 + relatives);
  const id = await person(`Parente ${relatives} Bianchi`, `+39 338 400 ${last4}`);
  await family(anna, id);
  return { id, last4 };
}

/** A pending person rights request on a contact, as the rights log records it. A fixture only. */
async function pendingRights<T>(subject: string, work: () => Promise<T>): Promise<T> {
  const client = await admin.connect();
  let row: string | undefined;
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    row = (
      await client.query(
        `insert into weft.person_rights(company_id, ordinal, operation, subject_id)
         select $1, coalesce(max(ordinal), 0) + 1, 1, $2 from weft.person_rights where company_id = $1
         returning id`,
        [company, subject],
      )
    ).rows[0].id;
    await client.query("commit");
    return await work();
  } finally {
    if (row) {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query("delete from weft.person_rights where id = $1", [row]);
      await client.query("commit");
    }
    client.release();
  }
}

const requestState = async (request: string) =>
  (
    await admin.query(
      "select state, closed_reason from weft.quote_signing_requests where id = $1",
      [request],
    )
  ).rows[0] as { state: string; closed_reason: string | null };

beforeAll(async () => {
  previousVault = process.env.WEFT_VAULT_KEY;
  process.env.WEFT_VAULT_KEY = randomBytes(32).toString("hex");
  database = await createTestDatabase();
  runtime = database.pool(RUNTIME_ROLE, 10);
  business = database.pool(BUSINESS_ROLE, 20);
  admin = new pg.Pool({ connectionString: database.adminUrl, max: 5 });
  admin.on("error", () => undefined);
  await applyMutant(admin, SIGNER_MUTANTS, process.env.WEFT_RECORD_MUTANT);
  root = await mkdtemp(path.join(tmpdir(), "weft-sign-"));
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  company = randomUUID();
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(
      runtime,
      company,
      { code, name: "Marta", email: "marta@example.test" },
      passwordHash,
    ),
  );
  milano = await createSite(business, company, owner, "Milano");
  torino = await createSite(business, company, owner, "Torino");
  await installOfficialPlugin(business, company, owner, "com.weft.tax-it");
  await installOfficialPlugin(business, company, owner, VENDITE_ID);
  await selectRegime(business, company, owner, "it");
  const product = await createProduct(business, company, owner, CHAIR);
  const variant = await createVariant(business, company, owner, product, "Naturale");
  const list = await createPriceList(business, company, owner, "Listino", "EUR", true);
  await setPrice(business, company, owner, list, variant, 12_000n);
  const price = (await listPrices(business, company, owner)).find((r) => r.variantId === variant);
  if (!price) throw new Error("no price");
  priceId = price.id;
  giulia = await member("Giulia", milano);
  luca = await member("Luca", torino);
  anna = await person("Anna Bianchi", "+39 340 111 2233");
  await admin.query(
    "insert into weft.contact_channels(company_id, contact_id, kind, value) values ($1,$2,'phone',$3)",
    [company, anna, "+39 347 555 0101"],
  );
  marco = await person("Marco Bianchi", "+39 333 222 4455");
  lia = await person("Lia Bianchi", "+39 333 222 6677");
  teo = await person("Teo Bianchi", "+39 333 222 8899");
  stranger = await person("Carla Neri", "+39 333 999 0000");
  await family(anna, marco);
  await family(anna, lia);
  await family(anna, teo);
  await markMinor(lia);
  expect((await installOfficialPlugin(business, company, owner, SMS_ID)).answer).toBe("installed");
  expect(
    await saveSmsSettings(
      { business, companyId: company, actor: owner },
      {
        provider: "seven",
        apiKey: "simulated-api-key-123456",
        webhookSecret: "simulated-webhook-secret-123456",
        allowedCountries: ["IT"],
        dailySpendCapCents: 10_000,
        estimatedCostCents: 10,
        maxPerActorHour: 200,
        maxPerPhoneHour: 20,
        maxPerPhoneDay: 50,
        maxPerActorDay: 500,
        maxPerSiteHour: 200,
        maxPerCompanyHour: 200,
        phoneCooldownSeconds: 0,
        codeTtlSeconds: 300,
        maxCodeAttempts: 3,
      },
    ),
  ).toBe(true);
  expect(await approveTemplate()).toBe(true);
}, 180_000);

afterAll(async () => {
  barrier?.mockRestore();
  await admin?.end();
  await database?.drop();
  if (root) await rm(root, { recursive: true, force: true });
  if (previousVault === undefined) delete process.env.WEFT_VAULT_KEY;
  else process.env.WEFT_VAULT_KEY = previousVault;
});

describe("availability", () => {
  it("offers only paper, with a reason, until an approved code template exists", async () => {
    await admin.query(
      "delete from weft.sms_templates where company_id = $1 and template_key = 'quote_signature'",
      [company],
    );
    const quote = await chairs();
    expect((await signatureOptions(business, company, giulia, quote))?.problem).toBe(
      "sms_template",
    );
    expect(await reason(start(quote))).toBe("sms_template");
    expect(await approveTemplate()).toBe(true);
    expect((await signatureOptions(business, company, giulia, quote))?.problem).toBeNull();
  });

  it("lists the quote contact and its family with masked numbers, and a known minor as refused", async () => {
    const quote = await chairs();
    const options = await signatureOptions(business, company, giulia, quote);
    expect(options?.revision).toBe(1);
    const byId = new Map(options?.candidates.map((c) => [c.id, c]));
    expect([...byId.keys()].sort()).toEqual([anna, marco, lia, teo].sort());
    expect(byId.get(anna)).toMatchObject({ quoteContact: true, problem: null });
    expect(
      byId
        .get(anna)
        ?.phones.map((p) => p.last4)
        .sort(),
    ).toEqual(["0101", "2233"]);
    expect(byId.get(lia)?.problem).toBe("minor");
    expect(byId.get(teo)?.problem).toBeNull();
    expect(JSON.stringify(options)).not.toContain("111 2233");
    // A salesperson of another site sees nothing to sign.
    expect(await signatureOptions(business, company, luca, quote)).toBeNull();
  });

  it("refuses a known minor, another contact's number, an outsider and another site", async () => {
    const quote = await chairs();
    expect(await reason(start(quote, lia, "6677"))).toBe("minor");
    const strangers = await channelOf(stranger, "0000");
    expect(
      await reason(
        startQuoteSignature(business, company, giulia, {
          quote,
          signer: anna,
          phone: strangers,
          locale: "it",
          adultConfirmed: true,
        }),
      ),
    ).toBe("phone");
    expect(await reason(start(quote, stranger, "0000"))).toBe("signer");
    expect(await reason(start(quote, anna, "2233", luca))).toBe("denied");
    expect(
      await count("select count(*)::int n from weft.quote_signing_requests where quote_id=$1", [
        quote,
      ]),
    ).toBe(0);
  });

  it("requires the adult confirmation in the database, whatever the caller sends", async () => {
    const quote = await chairs();
    expect(await reason(start(quote, teo, "8899", giulia, false))).toBe("adult");
    const error = await performAction(business, {
      companyId: company,
      actor: giulia,
      via: "web",
      action: "core.quote.signature_started@1",
      target: { kind: "quote", id: quote },
      input: {
        request: randomUUID(),
        signer: teo,
        phone: await channelOf(teo, "8899"),
        locale: "it",
        adult: false,
        tokenHash: randomBytes(32).toString("hex"),
        phoneKey: smsPhoneKey(company, "+393332228899").toString("hex"),
        country: "IT",
        last4: "8899",
      },
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ cause: { code: "P3931", detail: "adult" } });
  });
});

describe("signing", () => {
  it("signs the included total after a regime change without adding a split", async () => {
    const viewer = [business, company, owner] as const;
    await installIncluded(...viewer);
    await selectRegime(...viewer, "fy");
    try {
      await checkRegime(...viewer, "com.example.tax-fy");
      const quote = await chairs();
      const { token } = await start(quote);
      const view = await openSignature(business, company, token);
      if (view?.state !== "open") throw new Error("not open");
      expect(JSON.stringify(view.document)).toContain("included_only");
      expect(JSON.stringify(view.document)).not.toMatch(/rateBps|vatMinor|netMinor/);
      await selectRegime(...viewer, "it");
      const code = await codeFor(token);
      expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: true });
      expect((await signatureEvidence(business, company, giulia, quote))?.document).toEqual(
        view.document,
      );
      expect((await readOrder(business, company, giulia, quote))?.document?.totals).toEqual({
        grossMinor: 24000n,
        payableMinor: 24000n,
      });
    } finally {
      await selectRegime(...viewer, "it");
    }
  });

  it("signs with the code, writes the evidence and one order, and leaves no code anywhere", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const view = await openSignature(business, company, token);
    expect(view).toMatchObject({
      state: "open",
      locale: "it",
      signer: "Anna Bianchi",
      last4: "2233",
      codeSent: false,
    });
    if (view?.state !== "open") throw new Error("not open");
    expect(view.text).toContain("firma elettronica");
    expect(view.text).toContain("SMS");
    expect(view.text.toLowerCase()).not.toContain("qualificat");
    expect(JSON.stringify(view.document)).toContain(CHAIR);
    expect(JSON.stringify(view)).not.toContain("340 111");

    const before = sent.length;
    const code = await codeFor(token);
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)?.to).toBe("+393401112233");
    expect((await openSignature(business, company, token)) as { codeSent: boolean }).toMatchObject({
      codeSent: true,
    });

    expect(await confirmSignature(business, company, token, wrong(code))).toMatchObject({
      ok: false,
    });
    expect(await status(quote)).toBe("draft");
    const done = await confirmSignature(business, company, token, code);
    if (!done.ok) throw new Error(`not signed: ${done.reason}`);
    expect(done.order).toMatch(/\S/);
    expect(await status(quote)).toBe("accepted");
    expect(await orders(quote)).toBe(1);

    const evidence = await signatureEvidence(business, company, giulia, quote);
    expect(evidence).toMatchObject({
      method: "sms_code",
      revision: 1,
      signer: "Anna Bianchi",
      adultConfirmedBy: "Giulia",
      phone: "****2233",
      salesperson: "Giulia",
      locale: "it",
      text: view.text,
    });
    expect(evidence?.deliveryReference).toMatch(/^sim-msg-/);
    expect(evidence?.documentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(evidence?.document).toEqual(view.document);
    // A salesperson of another site cannot read it.
    expect(await signatureEvidence(business, company, luca, quote)).toBeNull();

    // The screen now says signed, and its signing session is gone.
    expect(await openSignature(business, company, token)).toMatchObject({
      state: "signed",
      order: done.order,
    });
    expect(
      await count(
        "select count(*)::int n from weft_auth.sessions where signing_request is not null",
        [],
      ),
    ).toBe(0);

    // The record names the signature, the order and the salesperson.
    const facts = await admin.query<{ action_id: string; actor_id: string; via: string }>(
      `select action_id, actor_name as actor_id, via from weft.audit_facts
        where company_id = $1 and target_id = $2 and outcome = 'succeeded'`,
      [company, quote],
    );
    const actions = facts.rows.map((f) => f.action_id);
    expect(actions).toEqual(
      expect.arrayContaining([
        "core.quote.signature_started",
        "core.quote.signed",
        "core.order.created",
      ]),
    );
    expect(facts.rows.find((f) => f.action_id === "core.quote.signed")).toMatchObject({
      actor_id: giulia.id,
      via: "web",
    });

    // The code is in no table, no history and no queue.
    for (const table of signatureTables) {
      expectNoCode(table, await admin.query(`select * from weft.${table}`), code);
    }
  });

  it("sends to the number the salesperson chose among the contact's numbers", async () => {
    const quote = await chairs();
    const { token } = await start(quote, anna, "0101");
    const code = await codeFor(token);
    expect(sent.at(-1)?.to).toBe("+393475550101");
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: true });
    expect((await signatureEvidence(business, company, giulia, quote))?.phone).toBe("****0101");
  });

  it("checks the named signer again after a company rule change", async () => {
    const quote = await chairs();
    expect(await signerRule(business, company, owner)).toBe(false);
    const { token } = await start(quote, marco, "4455");
    const code = await codeFor(token);
    expect(await signerRule(business, company, giulia), "read settings").toBeNull();
    const changed = await changeSignerRule(business, company, giulia, true).then(
      () => true,
      () => false,
    );
    expect(changed, "settings").toBe(false);
    await changeSignerRule(business, company, owner, true);
    try {
      const audit = await admin.query(
        `select c.body from weft.audit_facts f
        join weft.audit_content c on c.company_id=f.company_id and c.fact_id=f.id
        where f.company_id=$1 and f.action_id='core.catalog.signer_rule_changed' and f.outcome='succeeded'`,
        [company],
      );
      expect(audit.rows).toEqual([{ body: { previous: ["false", "true"] } }]);
      expect(
        (await signatureOptions(business, company, giulia, quote))?.candidates.map((c) => c.id),
        "options",
      ).toEqual([anna]);
      expect((await confirmSignature(business, company, token, code)).ok, "pending").toBe(false);
      expect(await reason(start(quote, marco, "4455")), "start").toBe("signer");
      expect(await orders(quote)).toBe(0);
    } finally {
      await changeSignerRule(business, company, owner, false);
    }
  });

  it("lets an adult of the family sign, and refuses one later known to be a minor", async () => {
    const adult = await chairs();
    const first = await start(adult, marco, "4455");
    expect(
      await confirmSignature(business, company, first.token, await codeFor(first.token)),
    ).toMatchObject({ ok: true });
    expect((await signatureEvidence(business, company, giulia, adult))?.signer).toBe(
      "Marco Bianchi",
    );
    const quote = await chairs();
    const { token } = await start(quote, teo, "8899");
    const code = await codeFor(token);
    await markMinor(teo);
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
    expect(await status(quote)).toBe("draft");
    expect(await orders(quote)).toBe(0);
  });

  it("gives one order to two confirmations at the same time and to a retry", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const code = await codeFor(token);
    const [one, two] = await Promise.all([
      confirmSignature(business, company, token, code),
      confirmSignature(business, company, token, code),
    ]);
    if (!one.ok || !two.ok) throw new Error("not signed");
    expect(two.order).toBe(one.order);
    expect(await confirmSignature(business, company, token, code)).toEqual({
      ok: true,
      order: one.order,
    });
    expect(await orders(quote)).toBe(1);
    expect(
      await count("select count(*)::int n from weft.quote_signatures where quote_id=$1", [quote]),
    ).toBe(1);
  });

  it.each(["the hand-over", "the customer"] as const)(
    "keeps one outcome when the contact passes while the customer signs: %s first",
    async (first) => {
      const colleague = await member(`Elena${first.length}`, milano);
      const contact = await person("Bruna Neri", `+39 338 500 ${7000 + first.length}`);
      const quote = await chairs(contact);
      const { token } = await start(quote, contact, String(7000 + first.length));
      const code = await codeFor(token);
      const give = () =>
        handOverContact(business, company, giulia, contact, {
          from: giulia.id,
          to: colleague.id,
          reason: "given",
        });
      const sign = () => confirmSignature(business, company, token, code);
      // Another connection holds the contact: both calls really wait, in this order.
      const holder = await admin.connect();
      const waiting = () =>
        count(
          "select count(*)::int n from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'",
          [database.name],
        );
      let given: Promise<void>;
      let signed: ReturnType<typeof sign>;
      try {
        await holder.query("begin");
        await holder.query("select weft.lock_team($1)", [company]);
        await holder.query("select 1 from weft.quotes where id = $1 for update", [quote]);
        if (first === "the hand-over") {
          given = give();
          await expect.poll(waiting, { timeout: 20_000 }).toBe(1);
          signed = sign();
        } else {
          signed = sign();
          await expect.poll(waiting, { timeout: 20_000 }).toBe(1);
          given = give();
        }
        await expect.poll(waiting, { timeout: 20_000 }).toBe(2);
        await holder.query("commit");
      } finally {
        holder.release();
      }
      await given;
      const result = await signed;
      const holds = await count(
        "select count(*)::int n from weft.contacts where id = $1 and assignee = $2",
        [contact, colleague.id],
      );
      expect(holds, "passed").toBe(1);
      const won = first === "the customer";
      expect(result.ok, "signed").toBe(won);
      expect(await orders(quote)).toBe(won ? 1 : 0);
      expect(await status(quote)).toBe(won ? "accepted" : "draft");
    },
  );

  it("gives one order when a paper acceptance comes at the same time", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const code = await codeFor(token);
    const sheet = Buffer.from("%PDF-1.7\nsigned sheet");
    async function* upload() {
      yield Buffer.from(
        '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n',
      );
      yield sheet;
      yield Buffer.from("\r\n--sheet--\r\n");
    }
    const [paper, electronic] = await Promise.allSettled([
      acceptQuoteFixture(
        runtime,
        business,
        company,
        giulia,
        quote,
        upload(),
        "multipart/form-data; boundary=sheet",
        root,
      ),
      confirmSignature(business, company, token, code),
    ]);
    const signed = electronic.status === "fulfilled" && electronic.value.ok;
    expect(paper.status === "fulfilled").toBe(!signed);
    expect(await status(quote)).toBe("accepted");
    if (!signed) await createOrder(business, company, giulia, quote);
    await expect(createOrder(business, company, giulia, quote)).rejects.toThrow();
    expect(await orders(quote)).toBe(1);
  });
});

describe("binding", () => {
  it("closes the screen and expires the code when a line changes", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    await addQuoteLine(business, company, giulia, quote, {
      kind: "vendite.product",
      priceId,
      category: "standard",
      body: CHAIR,
      quantity: 1,
    });
    expect(await openSignature(business, company, token)).toMatchObject({ state: "unavailable" });
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
    expect(await sendSignatureCode(business, company, token, transport)).toMatchObject({
      ok: false,
    });
    expect(await status(quote)).toBe("draft");
    expect(
      (await admin.query("select status from weft.sms_codes where target_ref = $1", [request]))
        .rows[0].status,
    ).toBe("expired");
  });

  it("closes the screen when a new revision is made", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const code = await codeFor(token);
    await reviseQuote(business, company, giulia, quote);
    expect(await openSignature(business, company, token)).toMatchObject({ state: "unavailable" });
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
    expect(await orders(quote)).toBe(0);
  });

  it("closes the screen and expires the code when the quote itself changes", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    await admin.query("update weft.quotes set title = 'Due sedie e un tavolo' where id = $1", [
      quote,
    ]);
    expect(
      (await admin.query("select state from weft.quote_signing_requests where id = $1", [request]))
        .rows[0].state,
    ).toBe("closed");
    expect(
      (await admin.query("select status from weft.sms_codes where target_ref = $1", [request]))
        .rows[0].status,
    ).toBe("expired");
    expect(
      await count("select count(*)::int n from weft_auth.sessions where signing_request = $1", [
        request,
      ]),
    ).toBe(0);
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
    expect(await status(quote)).toBe("draft");
  });

  it("refuses a confirmation when the signer's name no longer matches the text", async () => {
    // The signer is not the quote contact, so the document itself keeps its digest.
    const quote = await chairs();
    const { token } = await start(quote, marco, "4455");
    const code = await codeFor(token);
    await admin.query("update weft.contacts set name = 'Marco Rossi' where id = $1", [marco]);
    try {
      expect(await confirmSignature(business, company, token, code)).toEqual({
        ok: false,
        reason: "changed",
      });
    } finally {
      await admin.query("update weft.contacts set name = 'Marco Bianchi' where id = $1", [marco]);
    }
    expect(await status(quote)).toBe("draft");
  });

  it("refuses an expired code", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    await admin.query(
      "update weft.sms_codes set expires_at = now() - interval '1 second' where target_ref = $1",
      [request],
    );
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
    expect(await status(quote)).toBe("draft");
  });

  it("refuses a code that expired after it was checked", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    const tokenHash = createHash("sha256").update(token).digest();
    const checked = await withCompany(
      business,
      company,
      async (client) =>
        (
          await client.query("select weft.quote_sign_verify($1,$2,$3) as value", [
            tokenHash,
            smsPhoneKey(company, "+393401112233"),
            smsCodeDigest(company, "remote_signature", request, "+393401112233", code),
          ])
        ).rows[0].value,
    );
    expect(checked).toMatchObject({ ok: true });
    await admin.query(
      "update weft.sms_codes set expires_at = now() - interval '1 second' where target_ref = $1",
      [request],
    );
    // The confirmation itself, without the check before it.
    const late = await performAction(business, {
      companyId: company,
      actor: { kind: "user", id: giulia.id, credential: { kind: "signing", token } },
      via: "web",
      action: "core.quote.signed@1",
      target: { kind: "quote", id: quote },
      input: { request },
    }).catch((caught: unknown) => caught);
    expect(late).toBeInstanceOf(Error);
    expect(await status(quote)).toBe("draft");
    expect(await orders(quote)).toBe(0);
  });

  it("locks the code after the allowed attempts", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const code = await codeFor(token);
    for (let i = 0; i < 3; i++) {
      expect(await confirmSignature(business, company, token, wrong(code))).toMatchObject({
        ok: false,
      });
    }
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
    expect(await status(quote)).toBe("draft");
  });

  it("checks the salesperson again at confirmation", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const code = await codeFor(token);
    await setPersonSites(business, company, owner, giulia.id, [torino]);
    try {
      expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
      expect(await status(quote)).toBe("draft");
    } finally {
      await setPersonSites(business, company, owner, giulia.id, [milano]);
    }
  });

  it("ends the screen on request: no code goes out afterwards", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    await closeSignature(business, company, token);
    expect(await openSignature(business, company, token)).toMatchObject({ state: "unavailable" });
    expect(await sendSignatureCode(business, company, token, transport)).toMatchObject({
      ok: false,
    });
  });
});

describe("identities", () => {
  it("lets the signing session run only the signature, and never a web sign-in", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const cancel = await performAction(business, {
      companyId: company,
      actor: { kind: "user", id: giulia.id, credential: { kind: "signing", token } },
      via: "web",
      action: "core.quote.cancelled@1",
      target: { kind: "quote", id: quote },
      input: {},
    }).catch((caught: unknown) => caught);
    expect(cancel).toBeInstanceOf(Error);
    expect(await status(quote)).toBe("draft");
    const session = (
      await admin.query(
        "select s.token from weft_auth.sessions s join weft.quote_signing_requests r on r.session_id = s.id where r.quote_id = $1",
        [quote],
      )
    ).rows[0].token as string;
    await expect(
      withCompany(business, company, (client) =>
        client.query("select weft.prove_session($1)", [session]),
      ),
    ).rejects.toThrow();
    // The screen's token proves nothing once its request is closed.
    await closeSignature(business, company, token);
    await expect(
      withCompany(business, company, (client) =>
        client.query("select weft.prove_signing($1)", [token]),
      ),
    ).rejects.toThrow();
  });

  it("refuses under a signing proof any other effect and any web-only function", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const cancel = await performAction(business, {
      companyId: company,
      actor: { kind: "user", id: giulia.id, credential: { kind: "signing", token } },
      via: "web",
      action: "core.quote.cancelled@1",
      target: { kind: "quote", id: quote },
      input: {},
    }).catch((caught: unknown) => caught);
    // Refused when the call is admitted, before any effect.
    expect(cancel).toBeInstanceOf(ActionDeniedError);
    await expect(
      withCompany(business, company, async (client) => {
        await client.query("select weft.prove_signing($1)", [token]);
        await client.query("select weft.quote_sign_options($1)", [quote]);
      }),
    ).rejects.toThrow("web credential required");
    expect(await status(quote)).toBe("draft");
  });

  it("refuses a start whose shown digits are not those of the chosen number", async () => {
    const quote = await chairs();
    const request = randomUUID();
    const started = await performAction(business, {
      companyId: company,
      actor: giulia,
      via: "web",
      action: "core.quote.signature_started@1",
      target: { kind: "quote", id: quote },
      input: {
        request,
        signer: anna,
        phone: await channelOf(anna, "2233"),
        locale: "it",
        adult: true,
        tokenHash: randomBytes(32).toString("hex"),
        phoneKey: smsPhoneKey(company, "+393401112233").toString("hex"),
        country: "IT",
        last4: "0101",
      },
    }).catch((caught: unknown) => caught);
    expect(started).toBeInstanceOf(Error);
    expect(
      await count("select count(*)::int n from weft.quote_signing_requests where id = $1", [
        request,
      ]),
    ).toBe(0);
  });

  // S93-b: the customer functions refuse a staff identity.
  it("refuses to send a customer code under a staff identity", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const tokenHash = createHash("sha256").update(token).digest();
    const result = await asViewer(
      business,
      company,
      giulia,
      async (client) =>
        (
          await client.query("select weft.quote_sign_send($1,$2,$3,$4,$5,$6) as value", [
            tokenHash,
            `sms_${randomUUID().replace(/-/g, "")}`,
            smsPhoneKey(company, "+393401112233"),
            "IT",
            "2233",
            smsCodeDigest(company, "remote_signature", request, "+393401112233", "123456"),
          ])
        ).rows[0].value,
    );
    expect(result).toEqual({ ok: false, error: "actor_inactive" });
    expect(
      await count("select count(*)::int n from weft.sms_codes where target_ref = $1", [request]),
    ).toBe(0);
  });

  it("refuses to check a customer code under a staff identity", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    const tokenHash = createHash("sha256").update(token).digest();
    const result = await asViewer(
      business,
      company,
      giulia,
      async (client) =>
        (
          await client.query("select weft.quote_sign_verify($1,$2,$3) as value", [
            tokenHash,
            smsPhoneKey(company, "+393401112233"),
            smsCodeDigest(company, "remote_signature", request, "+393401112233", code),
          ])
        ).rows[0].value,
    );
    expect(result).toMatchObject({ ok: false, reason: "actor_inactive" });
    expect(
      (await admin.query("select status from weft.sms_codes where target_ref = $1", [request]))
        .rows[0].status,
    ).toBe("active");
    // The same code still signs from the customer screen.
    expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: true });
  });

  it("grants no application role the SMS customer functions or the reservation", async () => {
    for (const role of ["weft_business", "weft_runtime", "weft_jobs", "weft_assistant"]) {
      const granted = await admin.query<{ fn: string }>(
        `select p.oid::regprocedure::text as fn from pg_proc p
          where p.pronamespace = 'weft'::regnamespace
            and p.proname in ('sms_customer_start','sms_code_verify','sms_reserve','sms_finish','sms_recipient')
            and has_function_privilege($1, p.oid, 'execute')`,
        [role],
      );
      expect(granted.rows).toEqual([]);
    }
    const definer = await admin.query<{ proname: string; prosecdef: boolean }>(
      `select proname, prosecdef from pg_proc where pronamespace = 'weft'::regnamespace
         and proname in ('sms_customer_start','sms_code_verify') order by proname`,
    );
    expect(definer.rows).toEqual([
      { proname: "sms_code_verify", prosecdef: true },
      { proname: "sms_customer_start", prosecdef: true },
    ]);
  });
});

describe("evidence", () => {
  it("keeps the evidence from any edit or deletion, by the owner or the migrator", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    expect(await confirmSignature(business, company, token, await codeFor(token))).toMatchObject({
      ok: true,
    });
    const id = (
      await admin.query("select id from weft.quote_signatures where quote_id=$1", [quote])
    ).rows[0].id;
    await expect(
      admin.query("update weft.quote_signatures set signer_name = 'x' where id = $1", [id]),
    ).rejects.toThrow();
    await expect(
      admin.query("delete from weft.quote_signatures where id = $1", [id]),
    ).rejects.toThrow();
    // TRUNCATE skips the row triggers: the statement trigger refuses it, even with CASCADE.
    const held = await admin.connect();
    try {
      await held.query("begin");
      await expect(held.query("truncate weft.quote_signatures cascade")).rejects.toThrow(
        "signature evidence is immutable",
      );
    } finally {
      await held.query("rollback");
      held.release();
    }
    const migrator = await database.connect("weft_migrator");
    // Row security applies to the owner too: name the company so the rows are seen.
    await migrator.query("select set_config('weft.company_id', $1, false)", [company]);
    expect(
      (
        await migrator.query("select count(*)::int n from weft.quote_signatures where id = $1", [
          id,
        ])
      ).rows[0].n,
    ).toBe(1);
    await expect(
      migrator.query("update weft.quote_signatures set signer_name = 'x' where id = $1", [id]),
    ).rejects.toThrow();
    await expect(
      migrator.query("delete from weft.quote_signatures where id = $1", [id]),
    ).rejects.toThrow();
    // The signed quote keeps its state and its signature.
    await expect(
      admin.query("update weft.quotes set signature_id = null where id = $1", [quote]),
    ).rejects.toThrow();
  });

  it("refuses confirmation when just the last terms character changed", async () => {
    const terms = "X".repeat(59_999) + "Z";
    await changePrintSettings(business, company, owner, { terms, companyDetails: "" });
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    // Leave the request open to exercise confirmation's own digest check,
    // independently of the settings trigger that normally closes it.
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query(
        "update weft.sales_print_settings set terms=left(terms,59999) || 'Y' where company_id=$1",
        [company],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
    expect(
      (await admin.query("select state from weft.quote_signing_requests where id=$1", [request]))
        .rows[0].state,
    ).toBe("open");
    expect(await confirmSignature(business, company, token, code)).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(await status(quote)).toBe("draft");
  });

  it("prints the signed copy from the frozen document, with the evidence", async () => {
    const terms = "Inizio\n" + "è".repeat(59_988) + "\nFine";
    await changePrintSettings(business, company, owner, { terms, companyDetails: "" });
    const quote = await chairs();
    const { token } = await start(quote);
    const view = await openSignature(business, company, token);
    if (view?.state !== "open") throw new Error("not open");
    const shown = await signatureDocument(view.document, "it");
    expect(shown.lines.map((line) => line.text)).toEqual([CHAIR]);
    expect(shown.sums?.rows.at(-1)?.value).toMatch(/€/);
    expect(await confirmSignature(business, company, token, await codeFor(token))).toMatchObject({
      ok: true,
    });
    expect(shown.terms).toBe(terms);
    const before = await downloadSignedCopy(business, company, giulia, quote);
    // A later change of the print settings does not change the signed copy.
    await admin.query(
      "update weft.sales_print_settings set terms = 'Nuove condizioni' where company_id = $1",
      [company],
    );
    const copy = await downloadSignedCopy(business, company, giulia, quote);
    expect(Buffer.from(copy!.body.subarray(0, 5)).toString("latin1")).toBe("%PDF-");
    expect(copy?.fileName).toMatch(/-r1-signed\.pdf$/);
    expect(await downloadSignedCopy(business, company, luca, quote)).toBeUndefined();
    const evidence = await signatureEvidence(business, company, giulia, quote);
    expect(await signatureDocument(evidence?.document, "it")).toEqual(shown);
    expect((await readPayments(business, company, giulia, quote))?.source).toMatchObject({ terms });
    const { rows } = await admin.query(
      `select encode(sha256(convert_to(document::text,'UTF8')), 'hex') digest
        from weft.quote_signatures where quote_id=$1`,
      [quote],
    );
    expect(rows[0].digest).toBe(evidence?.documentDigest);
    expect(Buffer.from(copy!.body).equals(Buffer.from(before!.body))).toBe(true);
    const pdf = readPrintedText(copy!.body, await loadPrintFonts());
    expect(
      pdf.runs
        .filter((r) => r.text.startsWith("è"))
        .map((r) => r.text)
        .join(""),
    ).toBe("è".repeat(59_988));
    const last = pdf.runs.filter((r) => r.page === pdf.pages).map((r) => r.text);
    expect(last).toContain("Prova della firma");
    expect(last.join("")).toContain(evidence?.documentDigest);
    expect(pdf.runs.find((r) => r.text === "Fine")?.page).toBe(pdf.pages - 1);
  });

  it("leaves an English signature without a notice when only Italian has one", async () => {
    const quote = await chairs();
    const settings = {
      terms: "Condizioni",
      termsVersion: "IT1",
      privacy: "Informativa",
      privacyVersion: "IT2",
      companyDetails: "",
      english: { terms: "English sale terms" },
    };
    await changePrintSettings(business, company, owner, settings);
    const en = async () =>
      startQuoteSignature(business, company, giulia, {
        quote,
        signer: anna,
        phone: await channelOf(anna, "2233"),
        locale: "en",
        adultConfirmed: true,
      });
    const { token } = await en();
    const view = await openSignature(business, company, token);
    if (view?.state !== "open") throw new Error("not open");
    expect(view.document).toMatchObject(settings.english);
    for (const key of ["privacy", "privacyVersion", "termsVersion", "english"])
      expect(view.document).not.toHaveProperty(key);
    expect(view.text).not.toMatch(/privacy/i);
    await changePrintSettings(business, company, owner, { ...settings, requireTexts: true });
    expect(await reason(en())).toBe("missing_texts");
    await changePrintSettings(business, company, owner, { terms: "", companyDetails: "" });
  });

  it("signs only the chosen language and acknowledges delivery separately", async () => {
    const quote = await chairs();
    const settings = {
      terms: "Condizioni",
      companyDetails: "",
      requireTexts: true,
      english: {
        terms: "Sale",
        termsVersion: "S1",
        privacy: "Delivery notice",
        privacyVersion: "P2",
      },
    };
    await changePrintSettings(business, company, owner, settings);
    expect(await reason(start(quote))).toBe("missing_texts");
    const en = async () =>
      startQuoteSignature(business, company, giulia, {
        quote,
        signer: anna,
        phone: await channelOf(anna, "2233"),
        locale: "en",
        adultConfirmed: true,
      });
    const first = await en();
    const view = await openSignature(business, company, first.token);
    if (view?.state !== "open") throw Error("not open");
    expect(view.document).toMatchObject(settings.english);
    expect(view.document).not.toHaveProperty("english");
    expect(view.text).toContain("I have received the privacy notice.");
    expect(view.text).not.toMatch(/accept[^.]*privacy/i);
    const changed = { ...settings, english: { ...settings.english, privacy: "Delivery notice!" } };
    await changePrintSettings(business, company, owner, changed);
    expect((await openSignature(business, company, first.token))?.state).not.toBe("open");
    const { token } = await en();
    expect(await confirmSignature(business, company, token, await codeFor(token))).toMatchObject({
      ok: true,
    });
    const before = await downloadSignedCopy(business, company, giulia, quote);
    await changePrintSettings(business, company, owner, { terms: "", companyDetails: "" });
    const after = await downloadSignedCopy(business, company, giulia, quote);
    expect(Buffer.from(before!.body).equals(Buffer.from(after!.body))).toBe(true);
    const lines = readPrintedText(after!.body, await loadPrintFonts()).runs.map((r) => r.text);
    expect(lines).toContain("Terms of sale · S1");
    expect(lines).toContain("Privacy notice · P2");
    expect(lines.indexOf("Evidence of the signature")).toBeGreaterThan(
      lines.indexOf("Delivery notice!"),
    );
    expect((await readPayments(business, company, giulia, quote))?.source).toMatchObject(
      changed.english,
    );
  });

  it("holds the signer's erasure for a privacy review and keeps the evidence", async () => {
    await changePrintSettings(business, company, owner, {
      terms: "T",
      privacy: "Notice for export",
      privacyVersion: "P2",
      companyDetails: "",
    });
    const quote = await chairs(marco);
    const { token } = await start(quote, marco, "4455");
    expect(await confirmSignature(business, company, token, await codeFor(token))).toMatchObject({
      ok: true,
    });
    await changePrintSettings(business, company, owner, { terms: "", companyDetails: "" });
    // Person rights are asked by the owner, for a contact the owner holds.
    await admin.query("update weft.contacts set assignee = $1 where id = $2", [owner.id, marco]);
    const exported = await personRights(business, company, owner, marco, "export");
    if (!exported || !("data" in exported)) throw new Error("no export");
    const rows = (exported.data as { quoteSignatures?: { phone: string }[] }).quoteSignatures;
    expect(rows?.map((row) => row.phone)).toContain("****4455");
    expect(rows).toContainEqual(
      expect.objectContaining({ privacy: "Notice for export", privacyVersion: "P2" }),
    );
    expect(await personRights(business, company, owner, marco, "erase")).toMatchObject({
      review: true,
    });
    expect(
      await count("select count(*)::int n from weft.quote_signatures where signer_id=$1", [marco]),
    ).toBeGreaterThan(0);
  });
});

describe("the signature chain", () => {
  const signingActor = (token: string) =>
    ({ kind: "user", id: giulia.id, credential: { kind: "signing", token } }) as const;

  it("admits under a signing proof only its own quote, and no follow before the signature", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const other = await chairs(stranger);
    const deal = await createDeal(business, company, giulia, stranger, "Tavolo");
    const tries: [string, string, string][] = [
      ["core.contact.became_customer@1", "contact", stranger],
      ["core.contact.became_customer@1", "contact", anna],
      ["core.deal.moved@1", "deal", deal],
      ["core.quote.signed@1", "quote", other],
      ["core.order.created@1", "quote", quote],
    ];
    const since = (await admin.query<{ at: string }>("select clock_timestamp()::text as at"))
      .rows[0]!.at;
    for (const [action, kind, id] of tries) {
      const refused = await performAction(business, {
        companyId: company,
        actor: signingActor(token),
        via: "web",
        action,
        target: { kind, id },
        input: action === "core.order.created@1" ? { previous: null, change: null } : {},
      }).catch((caught: unknown) => caught);
      expect(refused, `${action} ${kind}`).toBeInstanceOf(ActionDeniedError);
    }
    expect(await status(other)).toBe("draft");
    expect(await orders(quote)).toBe(0);
    expect(
      await count(
        "select count(*)::int n from weft.audit_facts where target_id = any($1::uuid[]) and occurred_at >= $2::timestamptz",
        [[stranger, anna, deal, other, quote], since],
      ),
    ).toBe(0);
  });

  it("refuses under a signing proof every full-person read of the salesperson", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const other = await chairs(stranger);
    for (const sql of [
      "select count(*) from weft.my_bundles()",
      "select weft.quote_print_source($1)",
      "select weft.quote_signature_for($1)",
    ]) {
      await expect(
        underSigning(token, (client) => client.query(sql, sql.includes("$1") ? [other] : [])),
      ).rejects.toThrow("a signing proof runs only the signature");
    }
  });

  it("refuses under a signing proof the cover letter, the supplier link and the file functions", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    for (const sql of [
      "select weft.quote_letter_for($1)",
      "select weft.quote_share_source($1)",
      "select weft.asset_link($1, sha256('x'), 60)",
      "select weft.asset_authorized($1, sha256('x'))",
      "select * from weft.asset_chunk($1, sha256('x'), null)",
    ]) {
      await expect(
        underSigning(token, (client) => client.query(sql, [quote])),
        sql,
      ).rejects.toThrow("a signing proof runs only the signature");
    }
  });

  it("leaves no step open after the admission of the signature, for the next statement", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const other = await chairs(stranger);
    for (const sql of [
      "select count(*) from weft.my_bundles()",
      "select weft.quote_print_source($1)",
    ]) {
      await expect(
        underSigning(token, async (client) => {
          await client.query(
            "select weft.admit_person_action('core.quote.signed', 1, 'quote', $1)",
            [quote],
          );
          return client.query(sql, sql.includes("$1") ? [other] : []);
        }),
      ).rejects.toThrow("a signing proof runs only the signature");
    }
  });

  it("lets no application role hold a signing proof, write its depth or run a held body", async () => {
    const roles = ["weft_business", "weft_runtime", "weft_jobs", "weft_assistant", "weft_indexer"];
    const held = (
      await admin.query<{ fn: string }>(
        `select p.oid::regprocedure::text as fn from pg_proc p
          where p.pronamespace = 'weft'::regnamespace
            and (p.proname in ('signing_hold', 'signing_release') or p.proname like '%\\_held')`,
      )
    ).rows.map((row) => row.fn);
    expect(held).toHaveLength(8);
    const granted = (
      await admin.query<{ grant: string }>(
        `select r.rolname || ' ' || f as grant from unnest($1::text[]) f, pg_roles r
          where r.rolname = any($2) and has_function_privilege(r.oid, f::regprocedure, 'execute')
         union all
         select r.rolname || ' writes session_proofs' from pg_roles r
          where r.rolname = any($2)
            and has_table_privilege(r.oid, 'weft.session_proofs', 'insert, update, delete, truncate')`,
        [held, roles],
      )
    ).rows.map((row) => row.grant);
    expect(granted).toEqual([]);
  });

  // Every function an application role may run: under a signing proof, each
  // answers as it does with no proof at all, with no arguments, with the id of
  // another customer's quote and with the id of another customer. A function
  // added later is held to it too, unless it is listed here on purpose.
  it("gives a signing proof outside its signature nothing that no proof gives, in any function", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const walk = await catalogue(await chairs(stranger));
    const plain = await withoutProof(walk.answers);
    expect(
      differences("after prove_signing", plain, await underSigning(token, walk.answers)),
    ).toEqual([]);
    // The check before a code is sent ends its own transaction's work: after it, nothing.
    const recheck = await underSigning(token, async (client) => {
      const checked = await client.query("select weft.quote_sign_recheck($1) as value", [
        createHash("sha256").update(token).digest(),
      ]);
      expect(checked.rows[0].value).toBeNull();
      return walk.answers(client);
    });
    expect(differences("after quote_sign_recheck", plain, recheck)).toEqual([]);
  }, 180_000);

  // The same walk after every statement of a real confirmation, in its own
  // transaction: after the proof, after the admission of the signature and
  // after each step of the call, of the signature and of what follows it, up
  // to the last statement before the commit. Between two statements no
  // function of the chain runs, so no step may be open.
  it("leaves no step open between any two statements of a confirmation", async () => {
    // One quote of a deal, so the deal follows the order, and one quote of a
    // new contact, so the contact becomes a customer.
    const withDeal = await chairs(anna);
    const deal = await createDeal(business, company, giulia, anna, "Sala firmata");
    const fixture = await admin.connect();
    try {
      await fixture.query("begin");
      await fixture.query("set local session_replication_role = replica");
      await fixture.query("update weft.quotes set deal_id = $1 where id = $2", [deal, withDeal]);
      await fixture.query("commit");
    } finally {
      fixture.release();
    }
    const newcomer = await person("Nora Nuova", "+39 333 777 4545");
    const cases = [
      { quote: withDeal, signer: anna, last4: "2233" },
      { quote: await chairs(newcomer), signer: newcomer, last4: "4545" },
    ];
    const walk = await catalogue(await chairs(stranger));
    const plain = await withoutProof(walk.answers);
    const found: string[] = [];
    const points: string[] = [];
    for (const { quote, signer, last4 } of cases) {
      const { token, request } = await start(quote, signer, last4);
      const code = await codeFor(token);
      let refused = false;
      const spy = watchSigning(business, async (client, statement) => {
        points.push(statement);
        found.push(...differences(statement, plain, await walkHere(client, walk.answers)));
        if (/admit_person_action/.test(statement) && !refused) {
          // A refused call of the chain, caught in a savepoint, leaves nothing open either.
          refused = true;
          points.push("refused");
          await client.query("savepoint refused");
          await client
            .query("select weft.quote_sign(gen_random_uuid(), $1, gen_random_uuid())", [quote])
            .then(
              () => found.push("refused: quote_sign of a wrong request answered"),
              () => undefined,
            );
          await client.query("rollback to savepoint refused");
          found.push(
            ...differences("after a refused call", plain, await walkHere(client, walk.answers)),
          );
        }
      });
      expect(await confirmSignature(spy, company, token, code)).toMatchObject({ ok: true });
      expect(await requestState(request)).toMatchObject({ state: "signed" });
    }
    // The walk ran after the proof, the admissions, the signature, the order,
    // the deal, the customer and the end of every call.
    for (const needed of [
      "prove_signing",
      "admit_person_action",
      "open_person_attempt",
      "touch_person_attempt",
      "quote_sign",
      "order_write",
      "deal_move",
      "contact_become_customer",
      "finish_person_call",
    ]) {
      expect(
        points.some((point) => point.includes(`weft.${needed}(`)),
        needed,
      ).toBe(true);
    }
    expect(points.filter((point) => point === "refused")).toHaveLength(2);
    expect(found).toEqual([]);
  }, 600_000);

  it("keeps the depth of a signing proof from going below zero", async () => {
    const quote = await chairs();
    const { request } = await start(quote);
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('weft.company_id', $1, true)", [company]);
      await client.query(
        `insert into weft.session_proofs(company_id, xact, person, session_id, signing)
         values ($1, pg_current_xact_id(), $2, gen_random_uuid(), $3)`,
        [company, giulia.id, request],
      );
      await expect(client.query("select weft.signing_release()")).rejects.toThrow("session_proofs");
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  });

  it("lets a signing proof open, touch or finish no attempt of another action or quote", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const other = await chairs(stranger);
    // A pending call of the salesperson herself, opened without a signing proof.
    const pending = randomUUID();
    await asCompany(
      `insert into weft.action_attempts(company_id, id, actor_kind, actor_name, via, action_id,
         action_version, target_kind, target_id, state, lease_owner, lease_expires_at)
       values ($1, $2, 'user', $3, 'web', 'core.quote.cancelled', 1, 'quote', $4, 'pending',
         'fixture', now() + interval '1 hour')`,
      [company, pending, giulia.id, other],
    );
    // The same action as the signature, on a quote that is not the request's.
    const elsewhere = randomUUID();
    await asCompany(
      `insert into weft.action_attempts(company_id, id, actor_kind, actor_name, via, action_id,
         action_version, target_kind, target_id, state, lease_owner, lease_expires_at)
       values ($1, $2, 'user', $3, 'web', 'core.quote.signed', 1, 'quote', $4, 'pending',
         'fixture', now() + interval '1 hour')`,
      [company, elsewhere, giulia.id, other],
    );
    const opened = [randomUUID(), randomUUID(), randomUUID()];
    const tries: [string, unknown[]][] = [
      [
        "select weft.open_person_attempt($1, 'web', 'core.quote.cancelled', 1, 'quote', $2, 'x', 60)",
        [opened[0], other],
      ],
      [
        "select weft.open_person_attempt($1, 'web', 'core.quote.signed', 1, 'quote', $2, 'x', 60)",
        [opened[1], other],
      ],
      [
        "select weft.open_person_attempt($1, 'web', 'core.order.created', 1, 'quote', $2, 'x', 60)",
        [opened[2], quote],
      ],
      ["select weft.touch_person_attempt($1, 60)", [pending]],
      ["select weft.finish_person_call($1, '{}'::jsonb)", [pending]],
      ["select weft.touch_person_attempt($1, 60)", [elsewhere]],
      ["select weft.finish_person_call($1, '{}'::jsonb)", [elsewhere]],
    ];
    await underSigning(token, async (client) => {
      for (const [sql, values] of tries) {
        await client.query("savepoint attempt");
        const refused = await client.query(sql, values).then(
          () => null,
          (caught: { code?: string; message?: string }) => caught,
        );
        await client.query("rollback to savepoint attempt");
        expect(refused?.code, sql).toBe("42501");
        expect(refused?.message, sql).toBe("a signing proof runs only the signature");
      }
    });
    expect(
      await count("select count(*)::int n from weft.action_attempts where id = any($1::uuid[])", [
        opened,
      ]),
    ).toBe(0);
    const left = await admin.query<{ state: string; lease_expires_at: string }>(
      "select state, lease_expires_at::text from weft.action_attempts where id = $1",
      [pending],
    );
    expect(left.rows[0]?.state).toBe("pending");
    expect(
      await count("select count(*)::int n from weft.audit_facts where id = $1", [pending]),
    ).toBe(0);
  });

  it("deadlocks with no close, session revoke or quote write while a signing proof is held", async () => {
    // The hold writes only the proof row this transaction inserted, which no
    // other transaction can see or lock. A close, a revoke of the signing
    // session and a normal write of the same quote start at each point of the
    // chain and wait at most for the confirmation, never the other way round.
    // The second proof and admission, and the first touch, are those of the
    // signature's own transaction, before it takes the team lock.
    const points: [string, number][] = [
      ["prove_signing", 1],
      ["prove_signing", 2],
      ["admit_person_action", 2],
      ["touch_person_attempt", 1],
      ["quote_sign", 1],
      ["order_write", 1],
      ["contact_become_customer", 1],
    ];
    for (const [name, nth] of points) {
      const point = `${name} ${nth}`;
      let seen = 0;
      const quote = await chairs();
      const { token, request } = await start(quote);
      const code = await codeFor(token);
      let others: Promise<unknown>[] = [];
      let waits: number | undefined;
      const spy = watchSigning(business, async (client, statement) => {
        if (others.length > 0 || !statement.includes(`weft.${name}(`) || ++seen < nth) return;
        const self = (await client.query<{ pid: number }>("select pg_backend_pid() as pid"))
          .rows[0]!.pid;
        others = [
          closeSignature(business, company, token),
          runtime.query(
            `delete from weft_auth.sessions where id in (select id from weft_auth.sessions
               where signing_request = $1 for update skip locked)`,
            [request],
          ),
          addQuoteLine(business, company, giulia, quote, {
            kind: "vendite.product",
            priceId,
            category: "standard",
            body: CHAIR,
            quantity: 1,
          }),
        ];
        // One may be refused before the confirmation ends; all are checked below.
        for (const other of others) other.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 600));
        waits = (
          await admin.query<{ n: number }>(
            `select count(*)::int n from pg_locks
              where locktype = 'tuple' and relation = 'weft.session_proofs'::regclass and pid <> $1`,
            [self],
          )
        ).rows[0]!.n;
      });
      const [confirmed] = await Promise.allSettled([confirmSignature(spy, company, token, code)]);
      const settled = await Promise.allSettled(others);
      expect(others, point).toHaveLength(3);
      expect(waits, point).toBe(0);
      for (const outcome of [confirmed, ...settled]) {
        if (outcome.status === "rejected") {
          const caught = outcome.reason as { code?: string; message?: string; cause?: unknown };
          expect(caught.code, point).not.toBe("40P01");
          expect(String(caught.message), point).not.toMatch(/deadlock/i);
          expect(JSON.stringify(caught.cause ?? null), point).not.toMatch(/40P01|deadlock/i);
        }
      }
      expect(confirmed.status, point).toBe("fulfilled");
      const signed = confirmed.status === "fulfilled" && confirmed.value.ok;
      expect(await orders(quote), point).toBe(signed ? 1 : 0);
    }
  }, 120_000);
});

/** The functions an application role may run, and how to call each without effect on the test. */
async function catalogue(otherQuote: string) {
  const role = (await business.query<{ role: string }>("select current_user as role")).rows[0]!
    .role;
  const functions = (
    await admin.query<{ call: string; returns_set: boolean }>(
      `select format('%I.%I(%s)', n.nspname, p.proname,
                coalesce((select string_agg(case when p.provariadic <> 0 and a.n = p.pronargs
                  then 'variadic ' else '' end || 'null::' || format_type(a.t, null), ', ' order by a.n)
                  from unnest(p.proargtypes::oid[]) with ordinality a(t, n)), '')) as call,
              p.proretset as returns_set
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname like 'weft%' and p.prokind = 'f'
          and p.prorettype <> 'trigger'::regtype and p.prorettype <> 'event_trigger'::regtype
          and has_function_privilege($1, p.oid, 'execute')
        order by 1`,
      [role],
    )
  ).rows;
  expect(functions.length).toBeGreaterThan(100);
  // Each function with no arguments, then with every uuid naming another
  // customer's quote, then naming that customer.
  const calls = functions.flatMap((fn) => {
    const select = (call: string) =>
      fn.returns_set ? `select count(*) as n from ${call} x` : `select ${call} as v`;
    const base = [{ key: fn.call, sql: select(fn.call) }];
    if (!fn.call.includes("null::uuid")) return base;
    return [
      ...base,
      ...[otherQuote, stranger].map((id) => ({
        key: `${fn.call} with ${id === stranger ? "another contact" : "another quote"}`,
        sql: select(fn.call.replaceAll("null::uuid", `'${id}'::uuid`)),
      })),
    ];
  });
  const answers = async (client: pg.ClientBase) => {
    const out = new Map<string, string>();
    await client.query("savepoint walk");
    await client.query("set local statement_timeout = '5s'");
    await client.query("set local lock_timeout = '1s'");
    for (const call of calls) {
      await client.query("savepoint probe");
      try {
        const result = await client.query(call.sql);
        out.set(call.key, `ok ${JSON.stringify(result.rows[0])}`);
      } catch (error) {
        out.set(call.key, `error ${(error as { code?: string }).code}`);
      }
      await client.query("rollback to savepoint probe");
    }
    await client.query("rollback to savepoint walk");
    return out;
  };
  return { answers };
}

/** The answers of a walk with no proof at all. */
async function withoutProof(answers: (client: pg.ClientBase) => Promise<Map<string, string>>) {
  const client = await business.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('weft.company_id', $1, true)", [company]);
    return await answers(client);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release(true);
  }
}

/** Walks inside the transaction of the chain, which the walk leaves as it found it. */
function walkHere(
  client: pg.ClientBase,
  answers: (client: pg.ClientBase) => Promise<Map<string, string>>,
) {
  return answers(client);
}

/**
 * Every answer a signing proof got that no proof gets, at one point of the
 * chain. A refusal where no proof answers gives nothing, so it is no finding.
 */
function differences(point: string, plain: Map<string, string>, signing: Map<string, string>) {
  // Listed on purpose: what the clock makes differ each call.
  const clock = (answer: string | undefined) =>
    answer?.replace(/"database_ms":[0-9.]+/g, '"database_ms":0');
  return [...signing.entries()]
    .filter(([call, answer]) => clock(plain.get(call)) !== clock(answer))
    .filter(([, answer]) => !answer.startsWith("error 42501"))
    .map(([call, answer]) => `${point}: ${call}: ${plain.get(call)} -> ${answer}`);
}

/**
 * The pool, with a hook after each statement of a transaction that proved a
 * signing screen, until that transaction ends.
 */
function watchSigning(
  pool: pg.Pool,
  after: (client: pg.ClientBase, statement: string) => Promise<void>,
): pg.Pool {
  const wrap = (client: pg.PoolClient): pg.PoolClient => {
    // The client goes back to the shared pool as it came.
    const own = client.query;
    const release = client.release;
    client.release = ((...args: Parameters<typeof release>) => {
      client.query = own;
      client.release = release;
      return release.apply(client, args);
    }) as typeof release;
    const query = own.bind(client) as (...args: unknown[]) => Promise<unknown>;
    let signing = false;
    let busy = false;
    const plainClient = { query } as unknown as pg.ClientBase;
    (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
      const first = args[0] as string | { text?: string };
      const text = typeof first === "string" ? first : (first?.text ?? "");
      const result = await query(...args);
      if (busy) return result;
      if (/^\s*(commit|rollback|begin)\b/i.test(text)) signing = false;
      if (text.includes("weft.prove_signing")) signing = true;
      if (signing) {
        busy = true;
        try {
          await after(plainClient, text.replace(/\s+/g, " ").trim());
        } finally {
          busy = false;
        }
      }
      return result;
    };
    return client;
  };
  return new Proxy(pool, {
    get(target, key) {
      if (key === "connect") return async () => wrap(await target.connect());
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("each guard of a screen", () => {
  /** A raw fixture change with the triggers off, for a state no screen could reach. */
  async function fixture(sql: string, values: unknown[]) {
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query(sql, values);
      await client.query("commit");
    } finally {
      client.release();
    }
  }
  const hashOf = (token: string) => createHash("sha256").update(token).digest();

  // V1, the active salesperson in quote_sign_problem, is kept but cannot act
  // first: every path that asks it proves the salesperson before, and each
  // proof refuses a deactivated person (prove_session at start, the session
  // check of quote_sign_live when a code is sent and at confirmation).
  it("closes the screen of a salesperson deactivated after the start, before any code", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    await fixture("update weft_auth.users set deactivated_at = now() where id = $1", [giulia.id]);
    try {
      const before = sent.length;
      expect(await sendSignatureCode(business, company, token, transport)).toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect(sent.length).toBe(before);
    } finally {
      await fixture("update weft_auth.users set deactivated_at = null where id = $1", [giulia.id]);
    }
    expect(await status(quote)).toBe("draft");
  });

  it("refuses a quote whose contact was merged away (V2)", async () => {
    const somebody = await person("Ada Unita", "+39 333 222 1212");
    const quote = await chairs(somebody);
    await fixture("update weft.contacts set merged_into = $1 where id = $2", [anna, somebody]);
    expect((await signatureOptions(business, company, giulia, quote))?.problem).toBe("contact");
  });

  it("refuses a quote that is no longer a draft (V3)", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    expect(await confirmSignature(business, company, token, await codeFor(token))).toMatchObject({
      ok: true,
    });
    expect((await signatureOptions(business, company, giulia, quote))?.problem).toBe("state");
  }, 30_000);

  it("refuses a family member merged into another contact as signer (V4)", async () => {
    const signer = await relative();
    const quote = await chairs(anna);
    await fixture("update weft.contacts set merged_into = $1 where id = $2", [marco, signer.id]);
    expect(await reason(start(quote, signer.id, signer.last4))).toBe("signer");
  });

  it("refuses a number of a country the SMS settings do not allow (V5)", async () => {
    const signer = await person("Luisa Bianchi", "+41 79 555 0102");
    await family(anna, signer);
    const quote = await chairs(anna);
    expect(await reason(start(quote, signer, "0102"))).toBe("sms_country");
  });

  it("closes the earlier screen of the same revision when a new one starts (V6)", async () => {
    const quote = await chairs();
    const first = await start(quote);
    const second = await start(quote);
    expect(await requestState(first.request)).toEqual({
      state: "closed",
      closed_reason: "replaced",
    });
    expect(await requestState(second.request)).toEqual({ state: "open", closed_reason: null });
    expect((await openSignature(business, company, first.token))?.state).not.toBe("open");
  });

  it("gives the number of a screen to no staff identity (V7)", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const sql = "select weft.quote_sign_channel($1) as value";
    expect(
      (await withCompany(business, company, (client) => client.query(sql, [hashOf(token)]))).rows[0]
        .value,
    ).toMatchObject({ phone: "+39 340 111 2233" });
    expect(
      (await asViewer(business, company, giulia, (client) => client.query(sql, [hashOf(token)])))
        .rows[0].value,
    ).toBeNull();
  });

  it("lets no staff identity close the delivery of a screen's code (V8)", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    await codeFor(token);
    const delivery = (
      await admin.query<{ id: string }>(
        "select id from weft.sms_deliveries where target_ref = $1 order by created_at desc limit 1",
        [request],
      )
    ).rows[0]!.id;
    await fixture("update weft.sms_deliveries set delivery_status = 'pending' where id = $1", [
      delivery,
    ]);
    const sql = "select weft.quote_sign_sent($1, $2, 'rejected', null, null, null, 'x') as value";
    expect(
      (
        await asViewer(business, company, giulia, (client) =>
          client.query(sql, [hashOf(token), delivery]),
        )
      ).rows[0].value,
    ).toBe(false);
    expect(
      (
        await admin.query("select delivery_status from weft.sms_deliveries where id = $1", [
          delivery,
        ])
      ).rows[0].delivery_status,
    ).toBe("pending");
    expect(
      await count(
        "select count(*)::int n from weft.sms_codes where target_ref = $1 and status = 'active'",
        [request],
      ),
    ).toBe(1);
  });

  it("ends the screen and its code when the signer is erased (V9)", async () => {
    const signer = await relative();
    const quote = await chairs(anna);
    const { token, request } = await start(quote, signer.id, signer.last4);
    await codeFor(token);
    await admin.query("update weft.contacts set assignee = $1 where id = $2", [
      owner.id,
      signer.id,
    ]);
    expect(await personRights(business, company, owner, signer.id, "erase")).not.toMatchObject({
      review: true,
    });
    expect(
      await count(
        "select count(*)::int n from weft.sms_codes where target_ref = $1 and status = 'active'",
        [request],
      ),
    ).toBe(0);
    expect(
      await count("select count(*)::int n from weft_auth.sessions where signing_request = $1", [
        request,
      ]),
    ).toBe(0);
    expect((await openSignature(business, company, token))?.state).not.toBe("open");
  });

  it("ends the open signing screen and erases the contact of an unaccepted draft quote", async () => {
    const holder = await person("Elsa Erasa", "+39 338 500 6161");
    const signer = await person("Ugo Erasa", "+39 338 500 6262");
    await family(holder, signer);
    const quote = await chairs(holder);
    const { token } = await start(quote, signer, "6262");
    await codeFor(token);
    await admin.query("update weft.contacts set assignee = $1 where id = $2", [owner.id, holder]);
    expect(await personRights(business, company, owner, holder, "erase")).toMatchObject({
      review: false,
    });
    expect(
      await count(
        "select count(*)::int n from weft.contacts where id = $1 and erased_at is not null",
        [holder],
      ),
    ).toBe(1);
    expect(
      await count("select count(*)::int n from weft.quote_signing_requests where quote_id = $1", [
        quote,
      ]),
    ).toBe(0);
  });
});

describe("confirmations at the same time", () => {
  it("answers every confirmation of the same code with the same order, round after round", async () => {
    for (let round = 0; round < 8; round++) {
      const quote = await chairs();
      const { token, request } = await start(quote);
      const code = await codeFor(token);
      const answers = await Promise.allSettled(
        Array.from({ length: 5 }, () => confirmSignature(business, company, token, code)),
      );
      const values = answers.map((answer) =>
        answer.status === "fulfilled" ? answer.value : { rejected: String(answer.reason) },
      );
      const first = values[0] as { ok: boolean; order?: string | null };
      expect(first.ok, `round ${round}`).toBe(true);
      expect(values, `round ${round}`).toEqual(values.map(() => first));
      expect(await orders(quote)).toBe(1);
      // The signing session ended with the signature, in its transaction.
      expect(
        await count("select count(*)::int n from weft_auth.sessions where signing_request = $1", [
          request,
        ]),
      ).toBe(0);
      expect(
        (
          await admin.query("select session_id from weft.quote_signing_requests where id=$1", [
            request,
          ])
        ).rows[0].session_id,
      ).toBeNull();
    }
  }, 120_000);

  it("never deadlocks a confirmation with a close of the same screen", async () => {
    for (let round = 0; round < 8; round++) {
      const quote = await chairs();
      const { token } = await start(quote);
      const code = await codeFor(token);
      const [confirmed, closed] = await Promise.allSettled([
        confirmSignature(business, company, token, code),
        closeSignature(business, company, token),
      ]);
      expect(closed.status, `round ${round}`).toBe("fulfilled");
      expect(confirmed.status, `round ${round}`).toBe("fulfilled");
      const signed = confirmed.status === "fulfilled" && confirmed.value.ok;
      expect(await orders(quote)).toBe(signed ? 1 : 0);
    }
  }, 120_000);
});

describe("changes before a code leaves", () => {
  async function opened() {
    const signer = await relative();
    const quote = await chairs(anna);
    const started = await start(quote, signer.id, signer.last4);
    return { quote, signer, ...started };
  }
  const nothingSent = async (token: string, work: () => Promise<unknown>) => {
    const before = sent.length;
    await work();
    expect(await sendSignatureCode(business, company, token, transport)).toEqual({
      ok: false,
      // The request is closed and its session ended: the screen is gone.
      reason: "unavailable",
    });
    expect(sent.length).toBe(before);
  };

  it("closes the screen when the terms of sale change, and the salesperson sees why", async () => {
    const { quote, token, request } = await opened();
    await nothingSent(token, () =>
      asCompany(
        `insert into weft.sales_print_settings(company_id, terms) values ($1, 'Pagamento a 60 giorni')
         on conflict (company_id) do update set terms = excluded.terms || ' ' || gen_random_uuid()`,
        [company],
      ),
    );
    expect(await requestState(request)).toEqual({ state: "closed", closed_reason: "changed" });
    expect((await signatureOptions(business, company, giulia, quote))?.last).toEqual({
      state: "closed",
      reason: "changed",
    });
  });

  it("closes the screen when the company name changes", async () => {
    const { token, request } = await opened();
    try {
      await nothingSent(token, () =>
        asCompany("update weft.companies set name = 'Bottega Nuova' where id = $1", [company]),
      );
    } finally {
      await asCompany("update weft.companies set name = 'Bottega Esempio' where id = $1", [
        company,
      ]);
    }
    expect(await requestState(request)).toMatchObject({
      state: "closed",
      closed_reason: "changed",
    });
  });

  it("closes the screen when the signer's name or the chosen number changes", async () => {
    const first = await opened();
    await nothingSent(first.token, () =>
      asCompany("update weft.contacts set name = 'Parente Rossi' where id = $1", [first.signer.id]),
    );
    expect(await requestState(first.request)).toMatchObject({ closed_reason: "changed" });
    const second = await opened();
    const channel = await channelOf(second.signer.id, second.signer.last4);
    await nothingSent(second.token, () =>
      asCompany("update weft.contact_channels set value = '+39 338 499 9999' where id = $1", [
        channel,
      ]),
    );
    expect(await requestState(second.request)).toMatchObject({ closed_reason: "changed" });
  });

  it("checks the document again before a code leaves, beyond what the triggers see", async () => {
    const { token, request } = await opened();
    // A change made with triggers off: only the comparison of the document sees it.
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query("update weft.companies set name = 'Bottega Altra' where id = $1", [
        company,
      ]);
      await client.query("commit");
    } finally {
      client.release();
    }
    try {
      const before = sent.length;
      expect(await sendSignatureCode(business, company, token, transport)).toEqual({
        ok: false,
        reason: "changed",
      });
      expect(sent.length).toBe(before);
      expect(await requestState(request)).toMatchObject({ closed_reason: "changed" });
    } finally {
      await admin.query("update weft.companies set name = 'Bottega Esempio' where id = $1", [
        company,
      ]);
    }
  });

  it("closes the screen when a confirmation is refused as changed", async () => {
    const { quote, signer, token, request } = await opened();
    const code = await codeFor(token);
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query("update weft.contacts set name = 'Parente Verdi' where id = $1", [
        signer.id,
      ]);
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await confirmSignature(business, company, token, code)).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(await requestState(request)).toEqual({ state: "closed", closed_reason: "changed" });
    expect(await status(quote)).toBe("draft");
  });
});

describe("guards at each step", () => {
  it("refuses a start, a code and a confirmation while a rights request is pending", async () => {
    const signer = await relative();
    for (const subject of [anna, signer.id]) {
      const quote = await chairs(anna);
      const { token } = await start(quote, signer.id, signer.last4);
      const code = await codeFor(token);
      await pendingRights(subject, async () => {
        expect([subject, await reason(start(await chairs(anna), signer.id, signer.last4))]).toEqual(
          [subject, "rights"],
        );
        expect(await sendSignatureCode(business, company, token, transport)).toMatchObject({
          ok: false,
          reason: "unavailable",
        });
        expect(await confirmSignature(business, company, token, code)).toMatchObject({
          ok: false,
        });
      });
      expect(await status(quote)).toBe("draft");
    }
  });

  it("refuses a screen past its time, even with its session still alive", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    await admin.query(
      "update weft.quote_signing_requests set expires_at = now() - interval '1 second' where id = $1",
      [request],
    );
    expect(await openSignature(business, company, token)).toMatchObject({ state: "unavailable" });
    expect(await sendSignatureCode(business, company, token, transport)).toMatchObject({
      ok: false,
    });
  });

  it("sends only to the number bound to the screen", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const tokenHash = createHash("sha256").update(token).digest();
    const other = await withCompany(
      business,
      company,
      async (client) =>
        (
          await client.query("select weft.quote_sign_send($1,$2,$3,$4,$5,$6) as value", [
            tokenHash,
            `sms_${randomUUID().replace(/-/g, "")}`,
            smsPhoneKey(company, "+393475550101"),
            "IT",
            "0101",
            smsCodeDigest(company, "remote_signature", request, "+393475550101", "123456"),
          ])
        ).rows[0].value,
    );
    expect(other).toEqual({ ok: false, error: "phone" });
  });

  it("refuses a retry of a verified code under a staff identity", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    const args = [
      createHash("sha256").update(token).digest(),
      smsPhoneKey(company, "+393401112233"),
      smsCodeDigest(company, "remote_signature", request, "+393401112233", code),
    ];
    const sql = "select weft.quote_sign_verify($1,$2,$3) as value";
    expect(
      (await withCompany(business, company, (client) => client.query(sql, args))).rows[0].value,
    ).toMatchObject({ ok: true });
    expect(
      (await asViewer(business, company, giulia, (client) => client.query(sql, args))).rows[0]
        .value,
    ).toMatchObject({ ok: false });
  });

  it("shows the screen to no staff identity", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const tokenHash = createHash("sha256").update(token).digest();
    expect(
      (
        await asViewer(business, company, giulia, (client) =>
          client.query("select weft.quote_sign_view($1) as value", [tokenHash]),
        )
      ).rows[0].value,
    ).toBeNull();
  });

  it("refuses a confirmation whose document or text no longer has its digest", async () => {
    for (const column of ["document_digest", "text_digest"]) {
      const quote = await chairs();
      const { token, request } = await start(quote);
      const code = await codeFor(token);
      await admin.query(
        `update weft.quote_signing_requests set ${column} = sha256('other') where id = $1`,
        [request],
      );
      expect(await confirmSignature(business, company, token, code)).toEqual({
        ok: false,
        reason: "changed",
      });
      expect(await status(quote)).toBe("draft");
    }
    const quote = await chairs();
    const { token, request } = await start(quote);
    const code = await codeFor(token);
    await admin.query(
      "update weft.quote_signing_requests set consent_text = consent_text || ' ', text_digest = sha256(convert_to(consent_text || ' ', 'UTF8')) where id = $1",
      [request],
    );
    expect(await confirmSignature(business, company, token, code)).toEqual({
      ok: false,
      reason: "changed",
    });
  });

  it("refuses a code and a confirmation once Sales is off", async () => {
    const quote = await chairs();
    const { token } = await start(quote);
    const code = await codeFor(token);
    const silent = await chairs();
    const later = await start(silent);
    expect((await venditeUserDisable(business, company, owner)).answer).toBe("disabled");
    try {
      const before = sent.length;
      expect(await sendSignatureCode(business, company, later.token, transport)).toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect(sent.length).toBe(before);
      expect(await confirmSignature(business, company, token, code)).toMatchObject({ ok: false });
      expect(await status(quote)).toBe("draft");
    } finally {
      expect(await changePlugin(business, company, owner, "enable", VENDITE_ID)).toEqual({
        answer: "enabled",
      });
    }
  });

  it("refuses an accepted state that points at a signature of another quote", async () => {
    const signedQuote = await chairs();
    const { token } = await start(signedQuote);
    expect(await confirmSignature(business, company, token, await codeFor(token))).toMatchObject({
      ok: true,
    });
    const signature = (
      await admin.query("select id from weft.quote_signatures where quote_id = $1", [signedQuote])
    ).rows[0].id;
    const quote = await chairs();
    await expect(
      admin.query(
        "update weft.quotes set status = 'accepted', signature_id = $2, accepted_by = $3, accepted_at = now() where id = $1",
        [quote, signature, giulia.id],
      ),
    ).rejects.toThrow("a verified electronic signature is required");
  });

  it("holds the erasure of a family member who signed, with no quote of their own", async () => {
    const signer = await relative();
    const teo = signer.id;
    const quote = await chairs(anna);
    const { token } = await start(quote, teo, signer.last4);
    expect(await confirmSignature(business, company, token, await codeFor(token))).toMatchObject({
      ok: true,
    });
    expect(
      await count("select count(*)::int n from weft.quotes where contact_id = $1", [teo]),
    ).toBe(0);
    await admin.query("update weft.contacts set assignee = $1 where id = $2", [owner.id, teo]);
    expect(await personRights(business, company, owner, teo, "erase")).toMatchObject({
      review: true,
    });
    expect(
      (await admin.query("select erased_at from weft.contacts where id = $1", [teo])).rows[0]
        .erased_at,
    ).toBeNull();
  });
});

describe("the signed copy", () => {
  it("prints in the language of the signature, whoever downloads it", async () => {
    const quote = await chairs();
    const started = await startQuoteSignature(business, company, giulia, {
      quote,
      signer: anna,
      phone: await channelOf(anna, "2233"),
      locale: "en",
      adultConfirmed: true,
    });
    expect(
      await confirmSignature(business, company, started.token, await codeFor(started.token)),
    ).toMatchObject({ ok: true });
    const copy = await downloadSignedCopy(business, company, giulia, quote);
    const text = readPrintedText(copy!.body, await loadPrintFonts())
      .runs.map((run) => run.text)
      .join(" ");
    expect(text).toContain("Evidence of the signature");
    expect(text).toContain("Electronic signature with a code sent by SMS");
    expect(text).not.toContain("Prova della firma");
  });

  it("refuses at the start a document its print fonts cannot print", async () => {
    const quote = await chairs(anna);
    const signer = await relative();
    await asCompany("update weft.contacts set name = 'Parente 🙂 Bianchi' where id = $1", [
      signer.id,
    ]);
    expect(await reason(start(quote, signer.id, signer.last4))).toBe("print");
    expect(
      await count("select count(*)::int n from weft.quote_signing_requests where quote_id = $1", [
        quote,
      ]),
    ).toBe(0);
  });
});

describe("the steps of a signing proof, in the database", () => {
  /** A signed quote with a deal, and its request. */
  async function signedWithDeal() {
    const quote = await chairs(anna);
    const started = await start(quote);
    expect(
      await confirmSignature(business, company, started.token, await codeFor(started.token)),
    ).toMatchObject({ ok: true });
    const deal = await createDeal(business, company, giulia, anna, "Sala");
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query("update weft.quotes set deal_id = $1 where id = $2", [deal, quote]);
      await client.query("commit");
    } finally {
      client.release();
    }
    return { quote, deal, request: started.request };
  }

  /** Asks each step under a proof of the request at the given step, in one transaction. */
  async function steps(request: string, step: string | null, asks: [string, string][]) {
    const client = await admin.connect();
    const answers: string[] = [];
    try {
      await client.query("begin");
      await client.query("select set_config('weft.company_id', $1, true)", [company]);
      await client.query(
        `insert into weft.session_proofs(company_id, xact, person, session_id, signing, signing_step)
         values ($1, pg_current_xact_id(), $2, gen_random_uuid(), $3, $4)`,
        [company, giulia.id, request, step],
      );
      for (const [action, target] of asks) {
        await client.query("savepoint ask");
        try {
          await client.query("select weft.quote_sign_step($1, $2)", [action, target]);
          answers.push("admitted");
        } catch (error) {
          answers.push((error as Error).message);
        }
        await client.query("rollback to savepoint ask");
      }
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
    return answers;
  }

  const refused = "a signing proof runs only the signature";

  it("admits after the signature only the order, the deal and the customer of its own quote", async () => {
    const { quote, deal, request } = await signedWithDeal();
    const otherDeal = await createDeal(business, company, giulia, stranger, "Altro");
    expect(
      await steps(request, "signed", [
        ["core.order.created", quote],
        ["core.deal.moved", deal],
        ["core.contact.became_customer", anna],
        ["core.order.created", await chairs(stranger)],
        ["core.deal.moved", otherDeal],
        ["core.contact.became_customer", stranger],
        ["core.quote.cancelled", quote],
      ]),
    ).toEqual(["admitted", "admitted", "admitted", refused, refused, refused, refused]);
    // Before the step of the signature, nothing that follows it.
    expect(
      await steps(request, null, [
        ["core.order.created", quote],
        ["core.deal.moved", deal],
        ["core.contact.became_customer", anna],
      ]),
    ).toEqual([refused, refused, refused]);
  });

  it("refuses in an effect another action than the one its step admitted", async () => {
    const quote = await chairs();
    const { request } = await start(quote);
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('weft.company_id', $1, true)", [company]);
      await client.query(
        `insert into weft.session_proofs(company_id, xact, person, session_id, signing, signing_step)
         values ($1, pg_current_xact_id(), $2, gen_random_uuid(), $3, 'signing')`,
        [company, giulia.id, request],
      );
      await expect(
        client.query(
          "select weft.team_effect(gen_random_uuid(), 'core.quote.cancelled', 'quote', $1)",
          [quote],
        ),
      ).rejects.toThrow(refused);
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  });
});

describe("locks of a screen", () => {
  /** Holds the signing session of a request, as a confirmation does, until release. */
  async function holdSession(request: string) {
    const client = await admin.connect();
    await client.query("begin");
    const held = await client.query(
      "select id from weft_auth.sessions where signing_request = $1 for update",
      [request],
    );
    expect(held.rowCount).toBe(1);
    return async () => {
      await client.query("commit");
      client.release();
    };
  }

  it("makes a close wait for the confirmation that holds the session", async () => {
    const quote = await chairs();
    const { token, request } = await start(quote);
    const release = await holdSession(request);
    let settled = false;
    const closing = closeSignature(business, company, token).finally(() => {
      settled = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(settled).toBe(false);
    } finally {
      await release();
    }
    await closing;
    expect(await requestState(request)).toMatchObject({
      state: "closed",
      closed_reason: "cancelled",
    });
  });

  it("lets the sweep end an expired screen without waiting for a session a confirmation holds", async () => {
    const quote = await chairs();
    const { request } = await start(quote);
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query(
        "update weft.quote_signing_requests set expires_at = now() - interval '1 minute' where id = $1",
        [request],
      );
      await client.query("commit");
    } finally {
      client.release();
    }
    const release = await holdSession(request);
    try {
      await withCompany(admin, company, async (sweeper) => {
        await sweeper.query("set local lock_timeout = '1s'");
        await sweeper.query("select weft.quote_sign_sweep($1)", [company]);
      });
      expect(await requestState(request)).toMatchObject({
        state: "closed",
        closed_reason: "expired",
      });
    } finally {
      await release();
    }
  });
});

it("expires codes across first scope and reapproval and verifies the inserted evidence in quote_fixed", async () => {
  const at = [business, company, owner] as const;
  const pair = { terms: "Sample", termsVersion: "T1", privacy: "Notice", privacyVersion: "P1" };
  await changePrintSettings(...at, { ...pair, companyDetails: "" });
  const q = await chairs();
  const prior = await start(q);
  const oldCode = await codeFor(prior.token);
  const scoped = await changeQuoteEditions(...at, {
    operation: "scope",
    counter: 0,
    kinds: ["vendite.product"],
  });
  expect(await reason(start(q))).toBe("missing_texts");
  expect(await requestState(prior.request)).toMatchObject({
    state: "closed",
    closed_reason: "changed",
  });
  const approve = (counter: number) =>
    changeQuoteEditions(...at, {
      operation: "approve",
      locale: "it",
      counter,
      expected: null,
      reviewed: pair,
    });
  const first = await approve(scoped.counter);
  expect((await confirmSignature(business, company, prior.token, oldCode)).ok).toBe(false);
  if (!first.it) throw new Error("Missing approval");
  const pending = await start(q);
  const code = await codeFor(pending.token);
  const revoked = await changeQuoteEditions(...at, {
    operation: "revoke",
    locale: "it",
    counter: first.counter,
    expected: first.it,
  });
  const renewed = await approve(revoked.counter);
  expect(renewed.it).not.toBe(first.it);
  const before = sent.length;
  expect((await sendSignatureCode(business, company, pending.token, transport)).ok).toBe(false);
  expect(sent).toHaveLength(before);
  expect((await confirmSignature(business, company, pending.token, code)).ok).toBe(false);
  expect(await orders(q)).toBe(0);
  const { token } = await start(q);
  const current = await codeFor(token);
  const confirm = () => confirmSignature(business, company, token, current);
  // Inject a change after the INSERT, before the quote transition. Only
  // quote_fixed can observe it here. The whole effect must roll back.
  await admin.query(`create function weft.test_edition() returns trigger language plpgsql as $$
    begin
      update weft.quote_edition_profiles set scope_revision=scope_revision+1,counter=counter+1 where company_id=new.company_id;
      return new;
    end $$;
    create trigger test_edition after insert on weft.quote_signatures for each row execute function weft.test_edition()`);
  try {
    expect(await confirm()).toMatchObject({ ok: false, reason: "changed" });
    expect(await status(q)).toBe("draft");
    expect(await orders(q)).toBe(0);
    expect(
      await count("select count(*)::int n from weft.quote_signatures where quote_id=$1", [q]),
    ).toBe(0);
    expect(await readQuoteEditions(...at)).toEqual(renewed);
  } finally {
    await admin.query(
      "drop trigger test_edition on weft.quote_signatures; drop function weft.test_edition()",
    );
  }
  const signed = await confirm();
  expect(signed.ok).toBe(true);
  const copy = await downloadSignedCopy(...at, q);
  expect(copy).toBeDefined();
  const evidence = await admin.query(
    "select document->'edition' as edition from weft.quote_signatures where quote_id=$1",
    [q],
  );
  expect(evidence.rows[0].edition).toMatchObject({ quote: q, approval: renewed.it, locale: "it" });
  await changePrintSettings(...at, { ...pair, companyDetails: "", privacy: "Updated" });
  expect((await readQuoteEditions(...at))?.it).toBeNull();
  expect(await confirm()).toEqual(signed);
  expect(await orders(q)).toBe(1);
  expect((await downloadSignedCopy(...at, q))?.body).toEqual(copy?.body);
}, 60000);
