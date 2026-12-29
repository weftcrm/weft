// SPDX-License-Identifier: AGPL-3.0-only
// The people of the rehearsal. It runs inside the image of the release under test, so what it
// imports from Weft is that release's own code, against its running web app, MCP server and worker.
//
//   node act.ts barrier DIRECTORY   a signed barrier report for this image (see below)
//   node act.ts open                opens the database, or says why this release may not
//   node act.ts seed                the company, then everything one visit writes
//   node act.ts visit LABEL         reads what every earlier visit wrote, changes it, writes more
//   node act.ts read LABEL          reads only
//
// The facts of the visits stay in /rehearsal/facts.json. The results are the last line of the output.
// A failed check is a result, not a crash: rehearse.ts names it together with the migration.
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { withShelf, workshopFiles } from "../../../../examples/workshop/package.ts";
import { fixtureCredential } from "../../src/assistant-demo.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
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
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  type PersonActor,
  personRights,
  printQuote,
  publishContactFields,
  readContactCustomSettings,
  readRecordHistory,
  requestContactIndex,
  searchContactIndex,
  selectRegime,
  setContactCustomValue,
  setPersonSites,
  setPrice,
  VENDITE_ID,
} from "../../src/index.ts";
import { type BarrierReport, runnerFingerprint } from "../../src/plugin-runner/gate.ts";
import { REPORT_PROBES } from "../../src/plugin-runner/report-probes.ts";
import {
  TARGET_BASE,
  TARGET_DEADLINES,
  TARGET_LIMITS,
} from "../../src/plugin-runner/target-profile.ts";
import { repositoryRoot } from "../../src/repository-root.ts";
import { replicateRights } from "../../src/restore.ts";
import { openFullSession, type TestDatabase } from "../../src/testing.ts";
import { publicConfig, signReport } from "../barrier/sign-report.ts";

const PLUGIN = "com.example.workshop";
const FACTS = "/rehearsal/facts.json";
const NOTICE = "Prodotto di prova";

interface Visit {
  label: string;
  contact: string;
  name: string;
  file: { id: string; sha: string };
  signed: { quote: string; title: string; print: string; sha: string; sheet: string };
  open: { quote: string; title: string; print: string; sha: string };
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

const company = need("WEFT_COMPANY_ID");
const base = need("WEFT_BASE_URL");
const adminUrl = need("WEFT_ADMIN_DATABASE_URL");
if (command === "open") {
  // Only the check at the door of the database, as every process of this release does it.
  const pool = createPool(need("WEFT_DATABASE_URL"));
  await pool.query("select 1");
  await pool.end();
  process.exit(0);
}
const admin = new pg.Pool({ connectionString: adminUrl, max: 2 });
const runtime = createPool(need("WEFT_DATABASE_URL"), { max: 2 });
const business = createPool(need("WEFT_BUSINESS_DATABASE_URL"), { role: BUSINESS_ROLE, max: 3 });
const edge = {
  "x-weft-edge-secret": need("WEFT_EDGE_SECRET"),
  "x-weft-client-ip": "192.0.2.10",
  "x-forwarded-proto": "https",
  "x-forwarded-host": new URL(base).host,
};

const results: { name: string; seconds: number; problem?: string }[] = [];
async function check(name: string, work: () => Promise<unknown>) {
  const start = performance.now();
  const seconds = () => (performance.now() - start) / 1000;
  try {
    await work();
    results.push({ name, seconds: seconds() });
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    results.push({ name, seconds: seconds(), problem });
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
  for (const id of ["com.weft.tax-it", VENDITE_ID]) {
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
    12_000n,
  );
  const price = must((await listPrices(...context))[0], "no price").id;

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
    return { owner, site, price, session, assistant: token, field, audit: 0, visits: [] };
  } finally {
    client.release(true);
  }
}

/** Everything one visit writes. Throws at the first refusal: what follows would have no base. */
async function write(facts: Facts, session: string, label: string): Promise<Visit> {
  const who = actor(facts, session);
  const context = [business, company, who] as const;
  const name = `Visitatore ${label}`;
  const at = await submit("/contacts/new", session, "name", {
    kind: "person",
    name,
    site: facts.site,
    source: "walk_in",
  });
  const contact = must(
    /\/contacts\/([0-9a-f-]{36})/.exec(at)?.[1],
    `the contact form went to ${at}`,
  );

  const note = `%PDF-1.7\nallegato ${label} ${randomBytes(8).toString("hex")}`;
  const attached = await upload(
    `/contacts/${contact}/files`,
    session,
    "allegato.pdf",
    note,
    "application/pdf",
  );
  if (!attached.includes("done=attached")) throw new Error(`the attachment answered ${attached}`);
  const file = must<string>(
    await one("select id as value from weft.files where contact_id = $1", [contact]),
    "no attached file",
  );

  const quote = async (title: string) => {
    const id = await createQuote(...context, contact, title);
    await addQuoteLine(...context, id, {
      kind: "vendite.product",
      priceId: facts.price,
      category: "standard",
      body: NOTICE,
      quantity: 2,
    });
    const print = await printQuote(...context, id, "it");
    const bytes = await download("/vendite/quotes/print", session, { quote: id, print: print.id });
    return { quote: id, title, print: print.id, sha: bytes };
  };
  const signed = await quote(`Firmato ${label}`);
  const sheet = `%PDF-1.7\nfoglio firmato ${label} ${randomBytes(8).toString("hex")}`;
  const accepted = await upload(
    `/vendite/quotes/${signed.quote}/accept`,
    session,
    "firmato.pdf",
    sheet,
    "application/pdf",
  );
  if (!accepted.includes("code=accepted")) throw new Error(`the signed sheet answered ${accepted}`);
  await createOrder(...context, signed.quote);

  const millimetres = must(
    await plugin(session, contact, "workshop.estimate@1", { width: 60, pieces: 2 }),
    "the plugin gave no estimate",
  );
  const custom = `T-${label}-${randomBytes(4).toString("hex")}`;
  await setContactCustomValue(...context, contact, facts.field, "team", JSON.stringify(custom));
  const said = `Nota ${label} ${randomBytes(4).toString("hex")}`;
  await mcp(facts.assistant, "contact_note_add", { contact, text: said });

  // A person who asks to be forgotten: an entry of the rights journal.
  const erased = await createContact(...context, {
    kind: "person",
    name: `Da cancellare ${label}`,
    siteId: facts.site,
    source: "walk_in",
  });
  must(await personRights(...context, erased, "erase"), "the erasure was refused");
  const ping = await enqueuePing(runtime, company);
  return {
    label,
    contact,
    name,
    file: { id: file, sha: sha(note) },
    signed: { ...signed, sheet: sha(sheet) },
    open: await quote(`Aperto ${label}`),
    millimetres,
    custom,
    note: said,
    erased,
    ping,
  };
}

async function read(facts: Facts, session: string) {
  const who = actor(facts, session);
  const context = [business, company, who] as const;
  const same = (actual: unknown, expected: unknown, what: string) => {
    if (actual !== expected) throw new Error(`${what} is not the one that was written`);
  };
  for (const visit of facts.visits) {
    const named = (what: string) => `${what}, written ${visit.label}`;
    await check(named("contact page"), async () => {
      const html = plain(await page(`/contacts/${visit.contact}`, session));
      for (const text of [visit.name, visit.custom, visit.note])
        if (!html.includes(text)) throw new Error("the page does not show what was written");
    });
    await check(named("attached file"), async () => {
      const { token } = await createContactFileCapability(...context, visit.contact, visit.file.id);
      const bytes = await download("/files/c/download", session, {
        contact: visit.contact,
        file: visit.file.id,
        token,
      });
      same(bytes, visit.file.sha, "the file");
    });
    for (const quote of [visit.signed, visit.open]) {
      const state = quote === visit.signed ? "signed quote" : "open quote";
      await check(named(`${state} page`), async () => {
        const html = plain(await page(`/vendite/quotes/${quote.quote}`, session));
        if (!html.includes(quote.title)) throw new Error("the page does not show the quote");
      });
      await check(named(`print of the ${state}`), async () =>
        same(
          await download("/vendite/quotes/print", session, {
            quote: quote.quote,
            print: quote.print,
          }),
          quote.sha,
          "the print",
        ),
      );
    }
    await check(named("signed sheet"), async () =>
      same(
        await download("/vendite/quotes/print", session, {
          quote: visit.signed.quote,
          signed: "1",
        }),
        visit.signed.sheet,
        "the sheet",
      ),
    );
    await check(named("plugin record"), async () =>
      same(
        await plugin(session, visit.contact, "workshop.latest@1", {}),
        visit.millimetres,
        "the estimate",
      ),
    );
    await check(named("contact over MCP"), async () => {
      const reply = await mcp(facts.assistant, "contact_get", { contact: visit.contact });
      if (!reply.includes(visit.name) || !reply.includes(visit.note))
        throw new Error("MCP does not give the contact and its note");
    });
    await check(named("search index"), () =>
      until("the contact in the index", 60, async () =>
        (await searchContactIndex(...context, facts.field, JSON.stringify(visit.custom))).some(
          ({ id }) => id === visit.contact,
        ),
      ),
    );
    await check(named("job of the worker"), () =>
      until("the finished job", 60, async () =>
        one(
          "select exists (select from weft.jobs j join weft.pings p on p.job_id = j.id where j.outbox_id = $1 and j.state = 'succeeded') as value",
          [visit.ping],
        ),
      ),
    );
    await check(named("history of the contact"), async () => {
      const history = await readRecordHistory(...context, "contact", visit.contact);
      if (!history?.rows.length) throw new Error("the history is empty");
    });
    await check(named("erased contact"), async () => {
      const { status } = await ask(`/contacts/${visit.erased}`, session);
      if (status !== 404) throw new Error(`the page answered ${status}`);
    });
  }
  await check("rights journal", () =>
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
  await check("action log", async () => {
    if ((await auditFacts()) < facts.audit) throw new Error("the action log lost entries");
  });
}

/** Changes what the other release wrote, not only what this one adds. */
async function change(facts: Facts, session: string) {
  const context = [business, company, actor(facts, session)] as const;
  for (const visit of facts.visits) {
    await check(`change of the plugin record, written ${visit.label}`, async () => {
      const next = await plugin(session, visit.contact, "workshop.estimate@1", {
        width: visit.millimetres / 20 + 1,
        pieces: 2,
      });
      visit.millimetres = must(next, "the plugin gave no estimate");
    });
    await check(`new print of the open quote, written ${visit.label}`, async () => {
      const print = await printQuote(...context, visit.open.quote, "it");
      visit.open.print = print.id;
      visit.open.sha = await download("/vendite/quotes/print", session, {
        quote: visit.open.quote,
        print: print.id,
      });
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
    const label = command === "seed" ? "before the update" : argument;
    await check(`new data ${label}`, async () => {
      facts.visits.push(await write(facts, session, label));
    });
    // What was just written has to be readable here too, worker included.
    const last = facts.visits.at(-1);
    if (last?.label === label) await read({ ...facts, visits: [last] }, session);
    facts.audit = await auditFacts();
    await writeFile(FACTS, JSON.stringify(facts));
  }
  process.stdout.write(`${JSON.stringify(results)}\n`);
} finally {
  await Promise.all([admin.end(), runtime.end(), business.end()]);
}
