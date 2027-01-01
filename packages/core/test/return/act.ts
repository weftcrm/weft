// SPDX-License-Identifier: AGPL-3.0-only
// The people of the rehearsal. It runs inside the image of the release under test, so what it
// imports from Weft is that release's own code, against its running web app, MCP server and worker.
//
//   node act.ts barrier DIRECTORY   a signed barrier report for this image (see below)
//   node act.ts open                tries the door of the database, and says what it found
//   node act.ts seed                the company, then everything one visit writes
//   node act.ts visit LABEL         reads what every earlier visit wrote, changes it, writes more
//   node act.ts read                reads only
//
// The driver always mounts the candidate's copy, so both programs are asked for the same. Use only
// what the previous release exports too: otherwise its run stops here, and never passes.
//
// The facts of the visits stay in REHEARSAL_FACTS. The results are the last line of the output.
// A failed check is a result, not a crash: rehearse.ts names it together with the migration.
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { withShelf, workshopFiles } from "../../../../examples/workshop/package.ts";
import { fixtureCredential } from "../../src/assistant-demo.ts";
import {
  addContactNote,
  addQuoteLine,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  changeContactDetails,
  changeDeliveryDays,
  changePrintSettings,
  checkContactDuplicates,
  createContact,
  createContactFileCapability,
  createOrder,
  createOwner,
  createPool,
  createPriceList,
  createPrivatePluginPackage,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  encodePrivateTrustConfig,
  enqueuePing,
  ensureDefaultConversationChannels,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  listQuotePrints,
  type PersonActor,
  personRights,
  postPayment,
  printQuote,
  publishContactFields,
  type QuoteDocument,
  quotePrintRow,
  readContact,
  readContactCustomSettings,
  readContacts,
  readContractRecord,
  readConversationThread,
  readOrder,
  readPayments,
  readPrintSettings,
  readQuoteDocument,
  readQuoteEmailView,
  readReceivables,
  readRecordHistory,
  readRecordTypes,
  receiveConversationMessage,
  requestContactIndex,
  reviseOrder,
  searchContactIndex,
  selectRegime,
  sendConversationReply,
  setContactCustomValue,
  setPersonSites,
  setPrice,
  signedPrintChoices,
  signedSheet,
  VENDITE_ID,
  writeRecordContract,
} from "../../src/index.ts";
import { MIGRATIONS } from "../../src/manifest.ts";
import { type BarrierReport, runnerFingerprint } from "../../src/plugin-runner/gate.ts";
import { REPORT_PROBES } from "../../src/plugin-runner/report-probes.ts";
import {
  TARGET_BASE,
  TARGET_DEADLINES,
  TARGET_LIMITS,
} from "../../src/plugin-runner/target-profile.ts";
import { repositoryRoot } from "../../src/repository-root.ts";
import { replicateRights } from "../../src/restore.ts";
import { returnApproval } from "../../src/return-approval.ts";
import { ISOLATION, isolationDigest } from "../../src/return-check.ts";
import { returnInventoryProblems, UnsafeConnectionError } from "../../src/session.ts";
import { openFullSession, type TestDatabase } from "../../src/testing.ts";
import { returnRequested } from "../../src/version.ts";
import { publicConfig, signReport } from "../barrier/sign-report.ts";
import type { Check, Result } from "./checks.ts";
import type { Door } from "./door.ts";
import { paperProtocol, submitPaper } from "./paper.ts";

const PLUGIN = "com.example.workshop";
/** 120.00 with 22% VAT included. */
const UNIT = 12_000;
const NOTICE = "Prodotto di prova";
const DELIVERY_DAYS = 30;

/** A line of the only product: how many, and the discount in hundredths of a percent. */
type Line = readonly [quantity: number, discountBps: number];
interface Print {
  id: string;
  sha: string;
}
interface Visit {
  label: string;
  contact: string;
  name: string;
  firm: { id: string; name: string; email: string; phone: string; address: string; note: string };
  /** Found by the phone number alone. */
  caller: { id: string; name: string; phone: string };
  file: { id: string; sha: string };
  /** `linked` are the records it is linked to, in order. */
  record: { id: string; room: string; amount: number; linked: string[] };
  signed: { quote: string; title: string; lines: Line[]; print: Print; sheet: string };
  order: { number: string; revisions: { id: string; lines: Line[] }[] };
  payments: { id: string; amount: string; means: "card" | "cash"; paidOn: string }[];
  open: { quote: string; title: string; lines: Line[]; prints: Print[] };
  thread: { id: string; messages: ["inbound" | "outbound", string][] };
  millimetres: number;
  custom: string;
  note: string;
  erased: string;
  ping: string;
}
interface Facts {
  owner: string;
  site: string;
  price: string;
  session: string;
  assistant: string;
  field: string;
  recordType: string;
  terms: string;
  audit: number;
  visits: Visit[];
}

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
function must<T>(value: T | null | undefined | false, what: string): T {
  if (value === null || value === undefined || value === false) throw new Error(what);
  return value;
}

/**
 * The barrier of code plugins has its own workflow on a real host. Here the report only opens the
 * gate, so that a signed plugin runs through the whole web app: it is signed with a key made for
 * this image and mounted over the report of the repository, on this disposable stack alone.
 */
async function barrier(directory: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const report: BarrierReport = {
    schema: 1,
    environment: "target",
    commit: need("WEFT_VERSION"),
    fingerprint: await runnerFingerprint(repositoryRoot()),
    host: {
      os: "rehearsal",
      kernel: "rehearsal",
      arch: "x64",
      docker: "rehearsal",
      compose: "rehearsal",
      cgroup: "rehearsal",
      controllers: "rehearsal",
      apparmor: "rehearsal",
      seccomp: "rehearsal",
      noNewPrivileges: "rehearsal",
      yama: "1",
      unprivilegedUserns: "1",
      node: process.versions.node,
    },
    runtimeBase: TARGET_BASE,
    image: `sha256:${"0".repeat(64)}`,
    brokerUid: 61000,
    limits: TARGET_LIMITS,
    deadlines: TARGET_DEADLINES,
    status: "passed",
    failed_check: null,
    results: {
      ...Object.fromEntries(REPORT_PROBES.map((probe) => [probe, "not measured"])),
      wall_deadline: "wall_timeout",
      aggregate_memory: "oom_kill",
      aggregate_pids: "limit_hit",
      aggregate_cpu: "throttled",
      broker_network: "isolated",
      core_death: "lease_recovered_empty_cgroup",
      settings_deviations: "verified",
    },
  };
  await writeFile(join(directory, "target.json"), signReport(report, privateKey));
  await writeFile(join(directory, "target-key.json"), publicConfig(privateKey));
}

const [command, argument = ""] = process.argv.slice(2);
if (command === "barrier") {
  await barrier(argument);
  process.exit(0);
}

/**
 * The door of the database, as every process of this release finds it. The pool decides, and this
 * says why it refused, from the parts of the release that decide and never from their words. An
 * approval that is not valid, a database that does not answer or anything else is an error.
 */
async function door(): Promise<Door> {
  const url = need("WEFT_DATABASE_URL");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const approval = returnRequested() ? await returnApproval() : undefined;
    const pool = createPool(url);
    const refusal = await pool
      .query("select 1")
      .then(() => undefined)
      .catch((error: unknown) => error);
    await pool.end();
    if (refusal === undefined) return { answer: "opened" };
    if (approval) {
      if ((await isolationDigest(client, approval)) !== ISOLATION)
        return { answer: "refused", because: "catalog" };
      const grants = await returnInventoryProblems(client, "weft_runtime", approval);
      if (grants.length && refusal instanceof UnsafeConnectionError)
        return { answer: "refused", because: "grants" };
      throw refusal;
    }
    const { rows } = await client.query(
      "select count(*)::int as known from weft_meta.schema_migrations",
    );
    if (
      refusal instanceof UnsafeConnectionError &&
      refusal.problems.length === 1 &&
      rows[0].known > MIGRATIONS.length
    )
      return { answer: "refused", because: "newer" };
    throw refusal;
  } finally {
    await client.end();
  }
}
if (command === "open") {
  process.stdout.write(`${JSON.stringify(await door())}\n`);
  process.exit(0);
}
const protocol = paperProtocol(MIGRATIONS);
if (protocol !== need("REHEARSAL_PAPER")) throw new Error("Unexpected paper acceptance protocol");
const FACTS = need("REHEARSAL_FACTS");
const company = need("WEFT_COMPANY_ID");
const base = need("WEFT_BASE_URL");
const adminUrl = need("WEFT_ADMIN_DATABASE_URL");
const admin = new pg.Pool({ connectionString: adminUrl, max: 2 });
const runtime = createPool(need("WEFT_DATABASE_URL"), { max: 2 });
const business = createPool(need("WEFT_BUSINESS_DATABASE_URL"), { role: BUSINESS_ROLE, max: 3 });
const edge = {
  "x-weft-edge-secret": need("WEFT_EDGE_SECRET"),
  "x-weft-client-ip": "192.0.2.10",
  "x-forwarded-proto": "https",
  "x-forwarded-host": new URL(base).host,
};

const results: Result[] = [];
/** The error and what is under it: an action hides the database error that stopped it. */
function said(error: unknown): string {
  const parts: string[] = [];
  for (let at = error; at instanceof Error && parts.length < 5; at = at.cause)
    if (!parts.includes(at.message)) parts.push(at.message);
  return parts.join(": ") || String(error);
}
async function check<T>(check: Check, visit: string | undefined, work: () => Promise<T>) {
  const start = performance.now();
  const done = (problem?: string) =>
    results.push({
      check,
      ...(visit !== undefined && { visit }),
      seconds: (performance.now() - start) / 1000,
      ...(problem !== undefined && { problem }),
    });
  try {
    const value = await work();
    done();
    return value;
  } catch (error) {
    done(said(error));
    return undefined;
  }
}

/** A request as the edge passes it on. The session is the cookie of a browser. */
async function ask(path: string, session?: string, init: RequestInit = {}) {
  const cookie =
    session &&
    `__Secure-weft.session_token=${encodeURIComponent(
      `${session}.${createHmac("sha256", need("WEFT_AUTH_SECRET")).update(session).digest("base64")}`,
    )}`;
  return fetch(`${need("REHEARSAL_APP")}${path}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
    ...init,
    headers: {
      ...edge,
      origin: base,
      "accept-language": "en",
      ...(cookie && { cookie }),
      ...(init.headers as Record<string, string>),
    },
  });
}
async function page(path: string, session: string) {
  const answer = await ask(path, session);
  if (answer.status !== 200)
    throw new Error(`${path.replace(/[0-9a-f-]{36}/g, "…")} answered ${answer.status}`);
  return answer.text();
}
const plain = (html: string) =>
  html
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
/** Fills in a form of a page as a browser without scripts does, server action included. */
async function submit(
  path: string,
  session: string,
  field: string,
  values: Record<string, string>,
) {
  const html = await page(path, session);
  const form = must(
    html.match(/<form[\s\S]*?<\/form>/g)?.find((part) => part.includes(`name="${field}"`)),
    `no form with ${field} on ${path}`,
  );
  const data = new FormData();
  for (const [input] of form.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
    const name = /name="([^"]*)"/.exec(input)?.[1];
    if (name) data.append(plain(name), plain(/value="([^"]*)"/.exec(input)?.[1] ?? ""));
  }
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  const answer = await ask(path, session, { method: "POST", body: data });
  await answer.body?.cancel();
  if (answer.status !== 303) throw new Error(`the form of ${path} answered ${answer.status}`);
  return must(answer.headers.get("location"), "no address after the form");
}
async function upload(path: string, session: string, name: string, bytes: string, type: string) {
  const data = new FormData();
  data.append("file", new Blob([bytes], { type }), name);
  const answer = await ask(path, session, { method: "POST", body: data });
  await answer.body?.cancel();
  return `${answer.status} ${answer.headers.get("location")}`;
}
async function download(path: string, session: string, values: Record<string, string>) {
  const answer = await ask(path, session, { method: "POST", body: new URLSearchParams(values) });
  if (answer.status !== 200) throw new Error(`the download answered ${answer.status}`);
  return sha(new Uint8Array(await answer.arrayBuffer()));
}
async function plugin(session: string, contactId: string, operation: string, input: object) {
  const answer = await ask(`/plugins/${PLUGIN}/interactive`, session, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contactId,
      operation,
      input,
      ...(operation === "workshop.estimate@1" && { key: randomUUID() }),
    }),
  });
  const body = (await answer.json()) as { status: string; output?: { millimetres?: number } };
  if (body.status !== "ok") throw new Error(`the plugin answered ${body.status}`);
  return body.output?.millimetres;
}
const PROTOCOL = "2026-07-28";
async function mcp(token: string, name: string, args: object) {
  const answer = await fetch(`${need("REHEARSAL_MCP")}/mcp`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      ...edge,
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "rehearsal", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = (await answer.json()) as {
    result?: { isError?: boolean; content?: { text: string }[] };
    error?: { message: string };
  };
  const reply = body.result?.content?.[0]?.text;
  if (answer.status !== 200 || !reply || body.result?.isError)
    throw new Error(`MCP ${name} answered ${answer.status} ${body.error?.message ?? ""}`);
  return reply;
}
async function until(what: string, seconds: number, ready: () => Promise<boolean>) {
  const end = Date.now() + seconds * 1000;
  while (!(await ready().catch(() => false))) {
    if (Date.now() > end) throw new Error(`${what} is not there after ${seconds} seconds`);
    await delay(250);
  }
}
const one = async (sql: string, values: unknown[] = []) =>
  (await admin.query(sql, values)).rows[0]?.value;
const auditFacts = () => one("select count(*)::int as value from weft.audit_facts");

function actor(facts: Pick<Facts, "owner">, session: string): PersonActor {
  return { kind: "user", id: facts.owner, credential: { kind: "web", session } };
}

async function seed(): Promise<Facts> {
  const code = await issueInstallCode(runtime, company);
  const owner = await createOwner(
    runtime,
    company,
    { code, name: "Marta", email: "marta@example.test" },
    async () => "no-password-in-the-rehearsal",
  );
  const session = await openFullSession({ adminUrl } as TestDatabase, owner);
  const who = actor({ owner }, session);
  const context = [business, company, who] as const;
  const site = await createSite(...context, "Bottega");
  await setPersonSites(...context, owner, [site]);
  for (const id of ["com.weft.tax-it", VENDITE_ID, CONVERSATIONS_ID]) {
    const { answer } = await installOfficialPlugin(...context, id);
    if (answer !== "installed") throw new Error(`${id} answered ${answer}`);
  }
  await selectRegime(...context, "it");
  const product = await createProduct(...context, "Sedia in faggio");
  const variant = await createVariant(...context, product, "Naturale");
  await setPrice(
    ...context,
    await createPriceList(...context, "Listino", "EUR", true),
    variant,
    BigInt(UNIT),
  );
  const price = must((await listPrices(...context))[0], "no price").id;
  await changeDeliveryDays(...context, DELIVERY_DAYS);
  await ensureDefaultConversationChannels(...context);
  const recordType = await writeRecordContract(...context, {
    operation: "define",
    name: "Misura",
    schema: JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      properties: { ambiente: { type: "string" }, importo: { type: "number" } },
    }),
  });

  // A signed private plugin, installed on the settings page.
  const [publisher, reviewer] = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
  await writeFile(
    need("WEFT_PRIVATE_PLUGIN_KEYS"),
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const sample = join(repositoryRoot(), "examples/workshop");
  const signed = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: withShelf(sample, workshopFiles(sample)),
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const settings = async (values: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(values)) data.append(name, value);
    data.append("privatePackage", new Blob([signed], { type: "application/json" }), "plugin.json");
    const answer = await ask("/settings/plugins/private", session, { method: "POST", body: data });
    return (await answer.json()) as { answer?: string; preview?: { consentDigest: string } };
  };
  const { preview, ...refused } = await settings({ operation: "inspect" });
  const { answer } = await settings({
    operation: "install",
    consent: "yes",
    consentDigest: must(preview, `the package was refused: ${JSON.stringify(refused)}`)
      .consentDigest,
  });
  if (answer !== "installed") throw new Error(`the private plugin answered ${answer}`);

  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    properties: { tessera: { type: "string", title: "Tessera", maxLength: 60 } },
  };
  await publishContactFields(...context, JSON.stringify(schema), "team", 0);
  const field = must(
    (await readContactCustomSettings(...context))?.indexes.at(0),
    "no custom field to index",
  ).id;
  await requestContactIndex(...context, field, "search");

  await admin.query("update weft.companies set assistants_enabled = true");
  await admin.query("update weft.roles set assistants_allowed = true where ready_key = 'owner'");
  const client = await admin.connect();
  try {
    const { token } = await fixtureCredential(client, company, owner);
    return {
      owner,
      site,
      price,
      session,
      assistant: token,
      field,
      recordType,
      terms: "",
      audit: 0,
      visits: [],
    };
  } finally {
    client.release(true);
  }
}

/** Half up, as a price of the list is split. All amounts are whole cents. */
const split = ([quantity, discountBps]: Line) => {
  const gross = Math.round((quantity * UNIT * (10_000 - discountBps)) / 10_000);
  const net = Math.round((gross * 100) / 122);
  return { net, vat: gross - net, gross };
};
const sum = (lines: readonly Line[]) =>
  lines.map(split).reduce(
    (all, line) => ({
      net: all.net + line.net,
      vat: all.vat + line.vat,
      gross: all.gross + line.gross,
    }),
    { net: 0, vat: 0, gross: 0 },
  );
/** As the pages write it in English: under 1000.00, so without a separator to agree on. */
const shown = (minor: number) => (minor / 100).toFixed(2);

function same(actual: unknown, wanted: unknown, what: string) {
  // The amounts are bigint in the release and whole numbers here.
  const text = (value: unknown) =>
    JSON.stringify(value, (_, part) => (typeof part === "bigint" ? Number(part) : part));
  if (text(actual) !== text(wanted))
    throw new Error(
      `${what} is not what was written: ${text(actual)?.slice(0, 600)}, not ${text(wanted)?.slice(0, 600)}`,
    );
}
/** The lines and amounts of a quote or an order, against what this file works out by itself. */
function sameDocument(document: QuoteDocument | null, lines: readonly Line[], what: string) {
  const { totals, tax } = must(document, `${what} has no document`);
  same(
    document?.lines.map(({ kind, body, quantity, priceId, money }) => ({
      kind,
      body,
      quantity,
      priced: priceId !== null,
      category: money?.category,
      rateBps: money?.rateBps,
      discountBps: money?.discountBps,
      net: Number(money?.netMinor),
      vat: Number(money?.vatMinor),
      gross: Number(money?.grossMinor),
    })),
    lines.map((line) => ({
      kind: "vendite.product",
      body: NOTICE,
      quantity: line[0],
      priced: true,
      category: "standard",
      rateBps: 2200,
      discountBps: line[1],
      ...split(line),
    })),
    `${what}: the lines`,
  );
  const { net, vat, gross } = sum(lines);
  same(
    [tax?.currency, totals?.netMinor, totals?.vatMinor, totals?.grossMinor, totals?.payableMinor],
    ["EUR", net, vat, gross, gross],
    `${what}: the totals`,
  );
}
function shows(html: string, ...texts: string[]) {
  const text = plain(html);
  for (const part of texts) if (!text.includes(part)) throw new Error(`the page lacks ${part}`);
}

type Context = readonly [pg.Pool, string, PersonActor];
const product = (facts: Facts, [quantity, discountBps]: Line) => ({
  kind: "vendite.product",
  priceId: facts.price,
  category: "standard",
  body: NOTICE,
  quantity,
  discountBps,
});
const stamp = () => randomBytes(4).toString("hex");
/** For an address: the search also reads the digits of a word as part of a phone number. */
const letters = () => stamp().replace(/\d/g, (digit) => "ghijklmnop".charAt(Number(digit)));
/** Another phone number every time, so that it belongs to one contact. */
const number = () => `+39011${String(randomBytes(4).readUInt32BE() % 10_000_000).padStart(7, "0")}`;
const today = () => new Date().toISOString().slice(0, 10);
const printed = (session: string, quote: string, print: string) =>
  download("/vendite/quotes/print", session, { quote, print });

async function newRecord(facts: Facts, context: Context, room: string, amount: number) {
  const types = await readRecordTypes(...context, facts.recordType);
  return writeRecordContract(...context, {
    operation: "create",
    versionId: must(types?.selected?.versions[0], "no type of record").id,
    siteId: facts.site,
    data: JSON.stringify({ ambiente: room, importo: amount }),
  });
}
/** Links the record to a new one, and gives the identifier of that one. */
async function newLink(facts: Facts, context: Context, record: string) {
  const otherId = await newRecord(facts, context, `Ripostiglio ${stamp()}`, 10);
  await writeRecordContract(...context, { operation: "link", target: record, otherId });
  return otherId;
}

async function newPrint(context: Context, session: string, quote: string): Promise<Print> {
  const { id } = await printQuote(...context, quote, "it");
  return { id, sha: await printed(session, quote, id) };
}
async function newQuote(facts: Facts, context: Context, contact: string, title: string) {
  const quote = await createQuote(...context, contact, title);
  const line: Line = [2, 1000];
  await addQuoteLine(...context, quote, product(facts, line));
  return { quote, title, lines: [line] };
}
async function pay(context: Context, visit: Pick<Visit, "signed" | "order">, amount: number) {
  const id = randomUUID();
  const payment = { id, amount: String(amount), means: "card", paidOn: today() } as const;
  await postPayment(...context, visit.signed.quote, id, {
    kind: "receipt",
    account: null,
    revision: must(visit.order.revisions.at(-1), "no order to pay").id,
    amount: payment.amount,
    means: payment.means,
    paidOn: payment.paidOn,
    confirmed: true,
  });
  return payment;
}

/** Everything one visit writes. Without all of it there is no visit to read again. */
async function write(facts: Facts, session: string, label: string): Promise<Visit | undefined> {
  const context: Context = [business, company, actor(facts, session)];
  const step = <T>(name: Check, work: () => Promise<T>) => check(name, label, work);
  const name = `Visitatore ${label}`;
  const contact = await step("new contact", async () => {
    const values = { kind: "person", name, site: facts.site, source: "walk_in" };
    const at = await submit("/contacts/new", session, "name", values);
    return must(/\/contacts\/([0-9a-f-]{36})/.exec(at)?.[1], `the contact form went to ${at}`);
  });
  const firm = await step("new company contact", async () => {
    const made = {
      name: `Bottega ${label} ${stamp()}`,
      email: `${letters()}@example.test`,
      phone: number(),
      address: "Via di Prova 1, Torino",
    };
    const id = await createContact(...context, {
      kind: "company",
      ...made,
      siteId: facts.site,
      source: "walk_in",
    });
    return { id, ...made, note: "" };
  });
  const caller = await step("new contact with a phone number", async () => {
    const made = { name: `Chiamante ${label} ${stamp()}`, phone: number() };
    const id = await createContact(...context, {
      kind: "person",
      ...made,
      siteId: facts.site,
      source: "phone_call",
    });
    return { id, ...made };
  });
  const record = await step("new record", async () => {
    const [room, amount] = [`Cucina ${stamp()}`, 1234.56];
    const id = await newRecord(facts, context, room, amount);
    return { id, room, amount, linked: [await newLink(facts, context, id)] };
  });
  const erased = await step("new erasure", async () => {
    // A person who asks to be forgotten: an entry of the rights journal.
    const id = await createContact(...context, {
      kind: "person",
      name: `Da cancellare ${label}`,
      siteId: facts.site,
      source: "walk_in",
    });
    must(await personRights(...context, id, "erase"), "the erasure was refused");
    return id;
  });
  const ping = await step("new job", () => enqueuePing(runtime, company));

  const buyer = () => must(contact, "there is no contact to write to");
  const file = await step("new attached file", async () => {
    const bytes = `%PDF-1.7\nallegato ${label} ${stamp()}`;
    const answer = await upload(
      `/contacts/${buyer()}/files`,
      session,
      "allegato.pdf",
      bytes,
      "application/pdf",
    );
    if (!answer.includes("done=attached")) throw new Error(`the attachment answered ${answer}`);
    const id = await one("select id as value from weft.files where contact_id = $1", [contact]);
    return { id: must<string>(id, "no attached file"), sha: sha(bytes) };
  });
  const signed = await step("new signed quote", async () => {
    const quote = await newQuote(facts, context, buyer(), `Firmato ${label}`);
    const print = await newPrint(context, session, quote.quote);
    const response = await ask("/vendite/quotes/print", session, {
      method: "POST",
      body: new URLSearchParams({ quote: quote.quote, print: print.id }),
    });
    if (response.status !== 200) throw new Error("Missing paper print");
    const pdf = await response.arrayBuffer();
    same(sha(new Uint8Array(pdf)), print.sha, "the print before acceptance");
    // Make the signed copy distinguishable from the print in every readback.
    const sheet = new Blob([pdf, `\n% signed copy ${stamp()}\n`], { type: "application/pdf" });
    const hash = sha(new Uint8Array(await sheet.arrayBuffer()));
    const path = `/vendite/quotes/${quote.quote}`;
    const pages = await submitPaper(
      protocol,
      (body, headers) => ask(`${path}/accept`, session, { method: "POST", body, headers }),
      new URL(`${path}?code=accepted`, base).href,
      print.id,
      sheet,
      hash,
    );
    same(
      await one("select status as value from weft.quotes where company_id=$1 and id=$2", [
        company,
        quote.quote,
      ]),
      "accepted",
      "the quote status",
    );
    const proof = must(await signedSheet(...context, quote.quote), "there is no signed sheet");
    same(
      [proof.sha256, proof.byteSize, proof.mediaType],
      [hash, sheet.size, sheet.type],
      "the accepted file",
    );
    if (pages !== undefined) same([proof.print, proof.pages], [print.id, pages], "the page review");
    same(
      await download("/vendite/quotes/print", session, { quote: quote.quote, signed: "1" }),
      hash,
      "the accepted bytes",
    );
    return { ...quote, print, sheet: hash };
  });
  const order = await step("new order", async () => {
    const { quote, lines } = must(signed, "there is no signed quote");
    const first = await createOrder(...context, quote);
    const more: Line = [1, 0];
    const second = await reviseOrder(...context, quote, first, product(facts, more));
    const { number } = must(await readOrder(...context, quote, second), "no order");
    return {
      number: must(number, "the order has no number"),
      revisions: [
        { id: first, lines },
        { id: second, lines: [...lines, more] },
      ],
    };
  });
  const payment = await step("new payment", () =>
    pay(
      context,
      { signed: must(signed, "no signed quote"), order: must(order, "there is no order") },
      5_000,
    ),
  );
  const open = await step("new open quote", async () => {
    const quote = await newQuote(facts, context, buyer(), `Aperto ${label}`);
    const prints: Print[] = [];
    // Two texts under one quote: the person who signs has to choose, so every list is in use.
    for (const version of ["prima", "seconda"]) {
      facts.terms = `Condizioni di prova, ${version} stesura ${stamp()}`;
      await changePrintSettings(...context, { terms: facts.terms, companyDetails: NOTICE });
      prints.push(await newPrint(context, session, quote.quote));
    }
    return { ...quote, prints };
  });
  const thread = await step("new conversation", async () => {
    const [asked, told] = [`Domanda ${label} ${stamp()}`, `Risposta ${label} ${stamp()}`];
    const { threadId } = await receiveConversationMessage(...context, {
      kind: "simulated",
      lineKey: "support",
      externalId: randomUUID(),
      contactId: buyer(),
      body: asked,
      origin: "whatsapp",
      label: "operational",
    });
    await reply(context, threadId, told);
    return {
      id: threadId,
      messages: [
        ["inbound", asked],
        ["outbound", told],
      ] as Visit["thread"]["messages"],
    };
  });
  const millimetres = await step("new plugin record", async () =>
    must(
      await plugin(session, buyer(), "workshop.estimate@1", { width: 60, pieces: 2 }),
      "the plugin gave no estimate",
    ),
  );
  const custom = await step("new custom value", async () => {
    const value = `T-${stamp()}`;
    await setContactCustomValue(...context, buyer(), facts.field, "team", JSON.stringify(value));
    return value;
  });
  const note = await step("new note over MCP", async () => {
    const text = `Nota ${label} ${stamp()}`;
    await mcp(facts.assistant, "contact_note_add", { contact: buyer(), text });
    return text;
  });
  if (
    !contact ||
    !firm ||
    !caller ||
    !record ||
    !erased ||
    !ping ||
    !file ||
    !signed ||
    !order ||
    !payment ||
    !open ||
    !thread ||
    !millimetres ||
    !custom ||
    !note
  )
    return undefined;
  const payments = [payment];
  return {
    ...{ label, contact, name, firm, caller, file, record, signed, order, payments, open, thread },
    ...{ millimetres, custom, note, erased, ping },
  };
}
const reply = (context: Context, threadId: string, body: string) =>
  sendConversationReply(...context, { threadId, clientKey: `reply-${randomUUID()}`, body });

async function read(facts: Facts, session: string) {
  const context: Context = [business, company, actor(facts, session)];
  for (const visit of facts.visits) {
    const step = (name: Check, work: () => Promise<unknown>) => check(name, visit.label, work);
    const { signed, open, order } = visit;
    await step("contact", async () => {
      const found = must(await readContact(...context, visit.contact), "there is no contact");
      same(
        [found.kind, found.name, found.source, found.siteId, found.notes.map(({ body }) => body)],
        ["person", visit.name, "walk_in", facts.site, [visit.note]],
        "the contact",
      );
    });
    await step("contact page", async () =>
      shows(
        await page(`/contacts/${visit.contact}`, session),
        visit.name,
        visit.custom,
        visit.note,
      ),
    );
    await step("company contact", async () => {
      const { id, note, ...firm } = visit.firm;
      const found = must(await readContact(...context, id), "there is no contact");
      const channel = (kind: string) => found.channels.find((c) => c.kind === kind)?.value;
      same(
        {
          kind: found.kind,
          source: found.source,
          name: found.name,
          email: channel("email"),
          phone: channel("phone"),
          address: found.address,
          notes: found.notes.map(({ body }) => body),
        },
        { kind: "company", source: "walk_in", ...firm, notes: note ? [note] : [] },
        "the contact",
      );
      shows(await page(`/contacts/${id}`, session), firm.name, firm.email);
    });
    await step("possible duplicates", async () => {
      // Each value belongs to another contact, so all three have to find theirs. It is one question,
      // because a person has 30 in ten minutes. The whole rehearsal asks 16.
      const answer = await checkContactDuplicates(...context, {
        name: visit.name,
        email: visit.firm.email,
        phone: visit.caller.phone,
      });
      const found = answer.state === "checked" ? answer.seen.map(({ id }) => id).sort() : answer;
      same(
        found,
        [visit.contact, visit.firm.id, visit.caller.id].sort(),
        "the contacts with the same name, email or phone number",
      );
    });
    await step("contact search", async () => {
      for (const [what, search, id] of [
        ["name", visit.name.toUpperCase(), visit.contact],
        ["email", visit.firm.email, visit.firm.id],
        ["phone number", visit.caller.phone.slice(-7), visit.caller.id],
      ] as const) {
        const found = await readContacts(...context, { search });
        same(
          found.map((row) => row.id),
          [id],
          `the search by ${what}`,
        );
      }
      const list = await page(`/contacts?q=${encodeURIComponent(visit.firm.name)}`, session);
      if (!list.includes(visit.firm.id)) throw new Error("the page does not find the company");
    });
    await step("attached file", async () => {
      const { token } = await createContactFileCapability(...context, visit.contact, visit.file.id);
      const bytes = await download("/files/c/download", session, {
        contact: visit.contact,
        file: visit.file.id,
        token,
      });
      same(bytes, visit.file.sha, "the file");
    });
    await step("record", async () => {
      const found = must(await readContractRecord(...context, visit.record.id), "no record");
      const { ambiente, importo } = JSON.parse(found.data ?? "{}");
      same(
        [found.typeId, ambiente, importo, ...found.links],
        [facts.recordType, visit.record.room, visit.record.amount, ...visit.record.linked],
        "the record",
      );
    });

    await step("signed quote", async () =>
      sameDocument(await readQuoteDocument(...context, signed.quote), signed.lines, "the quote"),
    );
    await step("signed quote page", async () =>
      shows(
        await page(`/vendite/quotes/${signed.quote}`, session),
        signed.title,
        shown(sum(signed.lines).gross),
      ),
    );
    await step("print of the signed quote", async () =>
      same(await printed(session, signed.quote, signed.print.id), signed.print.sha, "the print"),
    );
    await step("signed sheet", async () =>
      same(
        await download("/vendite/quotes/print", session, { quote: signed.quote, signed: "1" }),
        signed.sheet,
        "the sheet",
      ),
    );
    await step("open quote", async () =>
      sameDocument(await readQuoteDocument(...context, open.quote), open.lines, "the quote"),
    );
    await step("open quote page", async () =>
      shows(
        await page(`/vendite/quotes/${open.quote}`, session),
        open.title,
        shown(sum(open.lines).gross),
      ),
    );
    await step("prints of the open quote", async () => {
      // Newest first, in every reader of the same list.
      const ids = open.prints.map(({ id }) => id).reverse();
      const list = await listQuotePrints(...context, open.quote);
      same(
        list.map(({ id }) => id),
        ids,
        "the list of prints",
      );
      const choices = await signedPrintChoices(...context, open.quote);
      same(choices[0]?.id, ids[0], "the print to sign");
      const mail = await readQuoteEmailView(...context, open.quote);
      same(mail?.print?.id, ids[0], "the print to send");
      for (const print of open.prints) {
        same(await printed(session, open.quote, print.id), print.sha, "the print");
        const row = await quotePrintRow(...context, open.quote, print.id);
        same([row?.sha256, row?.language], [print.sha, "it"], "the row of the print");
      }
    });

    await step("order revisions", async () => {
      const ids = order.revisions.map(({ id }) => id);
      const last = order.revisions.length - 1;
      // Each one by its identifier, then the latest without one, as the page of the quote asks.
      const asked = [...ids.map((id, index) => ({ id, index })), { id: undefined, index: last }];
      for (const { id, index } of asked) {
        const { lines } = must(order.revisions[index], "there is no revision");
        const found = must(await readOrder(...context, signed.quote, id), "there is no order");
        same(
          {
            id: found.id,
            number: found.number,
            revision: found.revision,
            revisions: found.revisions.map((r) => r.id).sort(),
            cancelled: found.cancelled,
          },
          {
            id: ids[index],
            number: order.number,
            revision: index + 1,
            revisions: [...ids].sort(),
            cancelled: null,
          },
          "the order",
        );
        sameDocument(found.document, lines, `revision ${index + 1}`);
        const { days, readyOn, dueOn } = must(found.delivery, "the order has no delivery");
        const span = (Date.parse(dueOn ?? "") - Date.parse(readyOn ?? "")) / 86_400_000;
        same([days, span], [DELIVERY_DAYS, DELIVERY_DAYS], "the delivery");
      }
    });
    await step("order pages", async () => {
      for (const { id, lines } of order.revisions)
        shows(
          await page(`/vendite/quotes/${signed.quote}?order=${id}`, session),
          order.number,
          NOTICE,
          shown(sum(lines).gross),
          "data-delivery",
        );
    });
    await step("payments", async () => {
      const found = must(await readPayments(...context, signed.quote), "there is no balance");
      const { gross } = sum(order.revisions.at(-1)?.lines ?? []);
      const net = visit.payments.reduce((all, { amount }) => all + Number(amount), 0);
      same(
        [found.number, found.latest, found.currency, Number(found.total), Number(found.net)],
        [order.number, order.revisions.at(-1)?.id, "EUR", gross, net],
        "the balance",
      );
      const moved = (
        list: readonly { amount: string | null; means: string | null; paidOn: string | null }[],
      ) => list.map(({ amount, means, paidOn }) => [Number(amount), means, paidOn].join()).sort();
      same(
        moved(found.events.filter(({ kind }) => kind === "receipt")),
        moved(visit.payments),
        "the payments",
      );
    });

    await step("conversation", async () => {
      const found = must(await readConversationThread(...context, visit.thread.id), "no thread");
      same(
        [found.contactId, found.messages.map(({ direction, body }) => [direction, body])],
        [visit.contact, visit.thread.messages],
        "the conversation",
      );
    });
    await step("conversation page", async () =>
      shows(
        await page(`/plugins/${CONVERSATIONS_ID}?thread=${visit.thread.id}`, session),
        ...visit.thread.messages.map(([, body]) => body),
      ),
    );
    await step("plugin record", async () =>
      same(
        await plugin(session, visit.contact, "workshop.latest@1", {}),
        visit.millimetres,
        "the estimate",
      ),
    );
    await step("contact over MCP", async () => {
      const answer = await mcp(facts.assistant, "contact_get", { contact: visit.contact });
      if (!answer.includes(visit.name) || !answer.includes(visit.note))
        throw new Error("MCP does not give the contact and its note");
    });
    await step("search index", () =>
      until("the contact in the index", 60, async () =>
        (await searchContactIndex(...context, facts.field, JSON.stringify(visit.custom))).some(
          ({ id }) => id === visit.contact,
        ),
      ),
    );
    await step("job of the worker", () =>
      until("the finished job", 60, async () =>
        one(
          "select exists (select from weft.jobs j join weft.pings p on p.job_id = j.id where j.outbox_id = $1 and j.state = 'succeeded') as value",
          [visit.ping],
        ),
      ),
    );
    await step("history of the contact", async () => {
      const history = await readRecordHistory(...context, "contact", visit.contact);
      const actions = history?.rows.map(({ action }) => action) ?? [];
      for (const action of ["core.contact.created", "core.contact.note_added"])
        if (!actions.some((found) => found.startsWith(action)))
          throw new Error(`the history lacks ${action}: ${actions.join(", ") || "empty"}`);
    });
    await step("erased contact", async () => {
      const { status } = await ask(`/contacts/${visit.erased}`, session);
      if (status !== 404) throw new Error(`the page answered ${status}`);
    });
  }
  await check("amounts to collect", undefined, async () => {
    const due = facts.visits.map(({ order, payments }) => {
      const { gross } = sum(order.revisions.at(-1)?.lines ?? []);
      return gross - payments.reduce((all, { amount }) => all + Number(amount), 0);
    });
    const { rows, totals } = await readReceivables(...context);
    same(
      rows.map(({ total, net }) => Number(total) - Number(net)).sort((a, b) => a - b),
      due.sort((a, b) => a - b),
      "the list of amounts to collect",
    );
    same(
      totals.map(({ currency, due: all, orders }) => [currency, Number(all), orders]),
      [["EUR", due.reduce((all, one) => all + one, 0), due.length]],
      "the total to collect",
    );
  });
  await check("print settings", undefined, async () => {
    const { terms, companyDetails } = must(await readPrintSettings(...context), "no settings");
    same([terms, companyDetails], [facts.terms, NOTICE], "the text of the prints");
  });
  await check("rights journal", undefined, () =>
    replicateRights(admin, company, {
      async replicate(_company, entries) {
        const named = new Set(entries.map((entry) => entry.subject));
        if (facts.visits.some((visit) => !named.has(visit.erased)))
          throw new Error("an erasure is not in the journal");
      },
      async verifiedSnapshot() {
        return null;
      },
    }),
  );
  await check("action log", undefined, async () => {
    if ((await auditFacts()) < facts.audit) throw new Error("the action log lost entries");
  });
}

/** Changes what the other release wrote, not only what this one adds. */
async function change(facts: Facts, session: string) {
  const context: Context = [business, company, actor(facts, session)];
  for (const visit of facts.visits) {
    const step = (name: Check, work: () => Promise<unknown>) => check(name, visit.label, work);
    await step("changed company contact", async () => {
      const { id, address } = visit.firm;
      const to = `Via di Prova ${Number.parseInt(stamp().slice(0, 4), 16)}, Torino`;
      await changeContactDetails(...context, id, [{ field: "address", from: address, to }]);
      visit.firm.address = to;
      if (!visit.firm.note) {
        visit.firm.note = `Richiamare ${stamp()}`;
        await addContactNote(...context, id, visit.firm.note);
      }
    });
    await step("changed record", async () => {
      const [room, amount] = [`Bagno ${stamp()}`, 6543.21];
      await writeRecordContract(...context, {
        operation: "change",
        target: visit.record.id,
        data: JSON.stringify({ ambiente: room, importo: amount }),
      });
      const linked = [
        ...visit.record.linked,
        await newLink(facts, context, visit.record.id),
      ].sort();
      Object.assign(visit.record, { room, amount, linked });
    });
    await step("changed order", async () => {
      const last = must(visit.order.revisions.at(-1), "there is no order");
      const more: Line = [1, 2500];
      const id = await reviseOrder(...context, visit.signed.quote, last.id, product(facts, more));
      visit.order.revisions.push({ id, lines: [...last.lines, more] });
    });
    await step("further payment", async () => {
      visit.payments.push(await pay(context, visit, 1_000));
    });
    await step("changed open quote", async () => {
      const more: Line = [1, 0];
      await addQuoteLine(...context, visit.open.quote, product(facts, more));
      visit.open.lines.push(more);
      const print = await newPrint(context, session, visit.open.quote);
      visit.open.prints.push(print);
      // The same bytes again are the same print, not another one.
      same((await newPrint(context, session, visit.open.quote)).id, print.id, "the second copy");
    });
    await step("further reply", async () => {
      const text = `Ancora ${stamp()}`;
      await reply(context, visit.thread.id, text);
      visit.thread.messages.push(["outbound", text]);
    });
    await step("changed plugin record", async () => {
      const next = await plugin(session, visit.contact, "workshop.estimate@1", {
        width: visit.millimetres / 20 + 1,
        pieces: 2,
      });
      visit.millimetres = must(next, "the plugin gave no estimate");
    });
  }
}

const FACTS_OR_EMPTY =
  command === "seed" ? undefined : (JSON.parse(await readFile(FACTS, "utf8")) as Facts);
try {
  await until("the web app", 60, async () => (await ask("/stato")).status === 200);
  await until(
    "the MCP server",
    60,
    async () =>
      (await fetch(`${need("REHEARSAL_MCP")}/mcp`, { method: "POST", headers: edge })).status ===
      401,
  );
  const facts = FACTS_OR_EMPTY ?? (await seed());
  // The session of the first visit stays open through every change of release.
  if (command !== "seed") await read(facts, facts.session);
  if (command !== "read") {
    const session = await openFullSession({ adminUrl } as TestDatabase, facts.owner);
    await change(facts, session);
    const visit = await write(facts, session, command === "seed" ? "before the update" : argument);
    // What was just changed and written has to be readable here too, worker included.
    if (visit) {
      facts.visits.push(visit);
      await read(facts, session);
    }
    facts.audit = await auditFacts();
    await writeFile(FACTS, JSON.stringify(facts));
  }
  process.stdout.write(`${JSON.stringify(results)}\n`);
} finally {
  await Promise.all([admin.end(), runtime.end(), business.end()]);
}
