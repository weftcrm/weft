// SPDX-License-Identifier: AGPL-3.0-only
// A new process on a database that does not have the links of the documents yet, as during an
// update. The documents were there before the links, so they still open, print and leave in the
// export as they did, and nobody can make or open a link. Then the update ends.
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerConsent,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPrivatePluginPackage,
  createSite,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  issueConsent,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  type PersonActor,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  runInteractiveOperation,
  setPersonSites,
  withCompany,
} from "@weft/core";
import { loadShippedMigrations, migrate } from "@weft/core/admin";
import * as gate from "@weft/core/plugin-barrier";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { withDocument, workshopFiles } from "../../../../examples/workshop/package";
import * as supervisor from "../../../../packages/core/src/plugin-runner/supervisor.ts";
import { GET, POST } from "../../app/contacts/[id]/documents/[document]/route";
import ContactPage from "../../app/contacts/[id]/page";
import { POST as openLink } from "../../app/document/route";
import { GET as exportPerson } from "../../app/records/export/route";
import { companyFont } from "../../lib/company-font";
import { closeBusinessPool, closePluginHostPool, closeRuntimePool } from "../../lib/database";
import { fakeRequest, resetFakeRequest } from "../fake-request";

vi.mock("next/headers", () => import("../fake-request"));
// These limits only end a test that hangs. A slow machine must not decide a result.
vi.setConfig({ testTimeout: 60_000 });

const BASE = "http://127.0.0.1:3100";
const SECRET = randomUUID() + randomUUID();
const EDGE = randomUUID() + randomUUID();
const WORKSHOP = join(import.meta.dirname, "../../../../examples/workshop");
const PLUGIN = "com.example.workshop";
const company = randomUUID();
let db: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let folder: string;
let owner: PersonActor;
let contact: string;
let document: string;
let finishUpdate: () => Promise<unknown>;

const headers = () => {
  const token = (owner.credential as { session: string }).session;
  const signed = createHmac("sha256", SECRET).update(token).digest("base64");
  return {
    cookie: `weft.session_token=${encodeURIComponent(`${token}.${signed}`)}; weft_locale=en`,
    "accept-language": "en",
  };
};
const context = () => ({ params: Promise.resolve({ id: contact, document }) });
const url = () => `${BASE}/contacts/${contact}/documents/${document}`;
const page = () => GET(new Request(url(), { headers: headers() }), context());
const ask = (op: string) =>
  POST(
    new Request(url(), {
      method: "POST",
      headers: { ...headers(), origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ op }),
    }),
    context(),
  );
const signedIn = () => {
  resetFakeRequest({ cookie: "en" });
  fakeRequest.headers.set("cookie", headers().cookie);
};
const exported = async () => {
  signedIn();
  const answer = await exportPerson(
    new Request(`${BASE}/records/export?subject=${contact}`, { headers: headers() }),
  );
  expect(answer.status).toBe(200);
  const { review, data } = await answer.json();
  return { review, documents: data.personalDocuments };
};

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "weft-before-links-"));
  const publisher = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const trustText = encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  });
  await writeFile(join(folder, "trust.json"), trustText);

  db = await createTestDatabase({ migrate: false });
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  const links = migrations.findIndex(({ name }) => name.endsWith("_personal_document_links"));
  expect(links).toBeGreaterThan(0);
  await migrate(migrator, migrations.slice(0, links));
  finishUpdate = () => migrate(migrator, migrations);

  business = db.pool(BUSINESS_ROLE);
  admin = await db.connect("admin");
  const runtime = db.pool(RUNTIME_ROLE);
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  for (const [name, value] of Object.entries({
    WEFT_DATABASE_URL: db.urlFor(RUNTIME_ROLE),
    WEFT_BUSINESS_DATABASE_URL: db.urlFor(BUSINESS_ROLE),
    WEFT_JOBS_DATABASE_URL: db.urlFor(JOBS_ROLE),
    WEFT_COMPANY_ID: company,
    WEFT_AUTH_SECRET: SECRET,
    WEFT_BASE_URL: BASE,
    WEFT_EDGE_SECRET: EDGE,
    WEFT_PRIVATE_PLUGIN_KEYS: join(folder, "trust.json"),
    WEFT_PLUGIN_ARTEFACT_STORE: folder,
  }))
    vi.stubEnv(name, value);
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  // The host side of a supervisor, with the answer of the plugin in the place of the container.
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async () => ({
    async run(work) {
      const signal = work.signal ?? new AbortController().signal;
      if (!(await work.current(signal))) return "context_denied";
      await work.start(() => {}, signal);
      work.result?.({ lang: "en", body: [["h1", "Shelf plan"]] });
      return "complete";
    },
    async close() {},
  }));

  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  const marco = { code, name: "Marco", email: "marco@example.test" };
  const id = await createOwner(runtime, company, marco, async () => "hash-of-the-fixture-password");
  owner = {
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  };
  const site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, owner.id, [site]);

  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: withDocument(workshopFiles(WORKSHOP), WORKSHOP),
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const options = { store: folder, trust: parsePrivateTrustConfig(trustText) };
  const preview = inspectPrivatePluginPackage(raw, company, options.trust, "en");
  if (!preview.ok) throw new Error(preview.answer);
  const digest = preview.preview.consentDigest;
  expect(await installPrivatePlugin(business, company, owner, raw, digest, options)).toEqual({
    answer: "installed",
  });

  contact = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: site,
    source: "walk_in",
  });
  const { rows } = await admin.query("select id from weft.plugins where plugin_id=$1", [PLUGIN]);
  const issued = await issueConsent(business, company, owner, {
    subject: contact,
    plugin: rows[0].id,
    purpose: "archive",
    channel: "link",
    role: "self",
    review: false,
  });
  if (!issued || !("token" in issued)) throw new Error("No consent link");
  await answerConsent(business, company, issued.token, { choice: "yes" });
  const made = await runInteractiveOperation(
    business,
    db.pool(JOBS_ROLE),
    company,
    owner,
    {
      pluginId: PLUGIN,
      contactId: contact,
      operation: "workshop.plan@1",
      input: { lang: "en", width: 60, pieces: 4 },
      key: randomUUID(),
      signal: new AbortController().signal,
    },
    { ...options, font: companyFont },
  );
  if (made.status !== "ok") throw new Error(JSON.stringify(made));
  document = String(made.output.document);
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  await db?.drop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

it("opens and prints the documents without the links, and has no control for one", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const opened = await page();
  expect(opened.status).toBe(200);
  const html = await opened.text();
  expect(html).toContain('id="print"');
  expect(html).not.toMatch(/id="(share|link)"/);
  expect(await (await ask("open")).json()).toMatchObject({
    body: [["h1", {}, {}, ["Shelf plan"]]],
  });
  expect((await ask("check")).status).toBe(200);
  expect((await ask("print")).status).toBe(204);

  // Nobody can make a link or open one.
  for (const op of ["link", "make", "renew", "close"]) expect((await ask(op)).status, op).toBe(503);
  const body = JSON.stringify({ op: "open", token: "a".repeat(43) });
  const guest = await openLink(
    new Request(`${BASE}/document`, {
      method: "POST",
      headers: {
        origin: BASE,
        "content-type": "application/json",
        "content-length": String(body.length),
        "x-weft-edge-secret": EDGE,
        "x-weft-client-ip": "198.51.100.1",
      },
      body,
    }),
  );
  expect(guest.status).toBe(503);
  expect(await guest.text()).toBe("");

  // The page of the contact lists the document, and its history has the print.
  signedIn();
  const card = renderToStaticMarkup(
    await ContactPage({
      params: Promise.resolve({ id: contact }),
      searchParams: Promise.resolve({}),
    }),
  );
  expect(card).toContain(`/contacts/${contact}/documents/${document}"`);
  expect(card).toContain("Document made by a plugin");
  expect(card).toContain("Print of a document asked");
});

it("exports the documents without the links as it does after the update", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect((await ask("print")).status).toBe(204);
  const { rowCount: prints } = await admin.query(
    "select from weft.audit_facts where action_id='core.plugin.document.printed'",
  );
  const before = await exported();
  expect(before).toEqual({
    review: false,
    documents: [
      {
        name: "document-1.html",
        mediaType: "text/html",
        bytes: expect.any(String),
        title: "Panel plan",
        created: expect.any(String),
        history: [
          { event: "created", at: expect.any(String) },
          ...Array.from({ length: prints ?? 0 }, () => ({
            event: "print_asked",
            at: expect.any(String),
          })),
        ],
      },
    ],
  });
  expect(Buffer.from(before.documents[0].bytes, "base64").toString()).toContain("Shelf plan");

  await finishUpdate();
  expect(await exported()).toEqual(before);
  expect(await (await page()).text()).toContain('id="share"');

  // Only the absence of this function hides the controls. Another failure is still a failure.
  await admin.query(`create or replace function weft.personal_document_link(
      p_document uuid,p_contact uuid,p_act text,p_digest bytea) returns jsonb language plpgsql
    volatile security definer set search_path='' as $$ begin return weft.is_not_there(); end $$`);
  expect((await page()).status).toBe(503);
});
