// SPDX-License-Identifier: AGPL-3.0-only
// The action and the page that publish a record type, against a real database: what the owner
// reads beside a field or a name, and what a colleague learns. The people are fictional.
import { randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  RUNTIME_ROLE,
  readRecordForm,
  readRecordTypes,
  readRoles,
  setPersonRoles,
  setPersonSites,
  withCompany,
  writeRecordContract,
} from "@weft/core";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  publishRecordTypeAction,
  saveRecordAction,
  writeRecordAction,
} from "../../app/records/actions";
import RecordsRoom from "../../app/records/page";
import { closeBusinessPool } from "../../lib/database";

const signedIn = vi.hoisted(() => ({ person: undefined as unknown }));
vi.mock("next/headers", () => import("../fake-request"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("../../app/contacts/read", async (original) => ({
  ...(await original<typeof import("../../app/contacts/read")>()),
  viewer: async () => signedIn.person,
}));
vi.mock("../../lib/visitor", () => ({ requirePerson: async () => signedIn.person }));

const saved = {
  WEFT_BUSINESS_DATABASE_URL: process.env.WEFT_BUSINESS_DATABASE_URL,
  WEFT_COMPANY_ID: process.env.WEFT_COMPANY_ID,
};
const company = randomUUID();
let database: TestDatabase;
let marco: Awaited<ReturnType<typeof actor>>;
let giulia: Awaited<ReturnType<typeof actor>>;
let site: string;
let torino: string;

async function actor(id: string) {
  const session = await openFullSession(database, id);
  return { kind: "user" as const, id, credential: { kind: "web" as const, session } };
}

beforeAll(async () => {
  database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE);
  const business = database.pool(BUSINESS_ROLE);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const hash = async () => "hash-of-the-fixture-password";
  const code = await issueInstallCode(runtime, company);
  marco = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  site = await createSite(business, company, marco, "Milano");
  torino = await createSite(business, company, marco, "Torino");
  const person = await createPerson(
    business,
    company,
    marco,
    { name: "Giulia", email: "giulia@example.test" },
    hash,
  );
  const sales = (await readRoles(business, company, marco)).find((r) => r.readyKey === "sales");
  if (!sales) throw new Error("Missing sales role");
  await setPersonRoles(business, company, marco, person, [sales.id]);
  await setPersonSites(business, company, marco, person, [site]);
  giulia = await actor(person);
  process.env.WEFT_BUSINESS_DATABASE_URL = database.urlFor(BUSINESS_ROLE);
  process.env.WEFT_COMPANY_ID = company;
});

afterAll(async () => {
  await closeBusinessPool();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
});

const subject = { type: "string", title: "Oggetto", minLength: 1 };
const duration = { type: "number", title: "Durata" };
const schema = (properties: object, required = ["subject"]) =>
  JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });
const FIRST = schema({ subject });
const SECOND = schema({ subject, duration });

function publish(who: unknown, input: Record<string, string>) {
  signedIn.person = who;
  const form = new FormData();
  for (const [name, value] of Object.entries(input)) form.set(name, value);
  return publishRecordTypeAction(form);
}
async function versions(id: string) {
  const view = await readRecordTypes(database.pool(BUSINESS_ROLE), company, marco, id);
  return view?.selected?.versions ?? [];
}
const page = async (who: unknown, query: Record<string, string> = {}) => {
  signedIn.person = who;
  return renderToStaticMarkup(await RecordsRoom({ searchParams: Promise.resolve(query) }));
};

it("publishes two versions and names the field or the name that a refusal is about", async () => {
  const { answer, created = "" } = await publish(marco, { name: "Visita", schema: FIRST });
  expect(answer).toBe("saved");
  const [one] = await versions(created);
  if (!one) throw new Error("Missing version");
  const next = (schema: string, version = one.id) =>
    publish(marco, { target: created, version, schema });

  const published = { answer: "published", field: "Oggetto" };
  expect(await next(schema({ subject: { ...subject, type: "number" }, duration }))).toEqual({
    answer: "schema",
  });
  expect(await next(schema({ subject: { type: "number", title: "Oggetto" }, duration }))).toEqual(
    published,
  );
  expect(await next(schema({ duration }, []))).toEqual(published);
  expect(await next(schema({ subject, duration }, ["subject", "duration"]))).toEqual({
    answer: "mandatory",
    field: "Durata",
  });
  expect(await next(FIRST)).toEqual({ answer: "unchanged" });
  expect(await versions(created)).toHaveLength(1);

  expect(await next(SECOND)).toEqual({ answer: "saved" });
  // The draft of another tab started from version 1.
  expect(await next(schema({ subject, note: duration }))).toEqual({ answer: "conflict" });
  expect((await versions(created)).map(({ number }) => number)).toEqual([2, 1]);

  for (const [name, answer] of [
    ["visita", "name_taken"],
    ["bottega.visita", "name_reserved"],
    ["  ", "name"],
  ])
    expect(await publish(marco, { name: name ?? "", schema: FIRST })).toEqual({
      answer,
      name: true,
    });
});

it("gives a colleague one answer to every attempt and no form", async () => {
  const name = "Ispezione riservata";
  const { created = "" } = await publish(marco, { name, schema: FIRST });
  const [one] = await versions(created);
  if (!one) throw new Error("Missing version");
  const missing = randomUUID();
  for (const input of [
    { name, schema: FIRST },
    { name: "Libero", schema: FIRST },
    { name: "bottega.visita", schema: "{" },
    { target: created, version: one.id, schema: SECOND },
    { target: created, version: missing, schema: schema({ duration }, []) },
    { target: missing, version: missing, schema: SECOND },
    { target: "missing", version: missing, schema: SECOND },
  ])
    expect(await publish(giulia, input)).toEqual({ answer: "denied" });
  expect(await page(marco)).toContain('id="record-type-draft"');
  expect(await page(marco, { type: created })).toContain('id="record-type-draft"');
  expect(await page(giulia)).not.toContain('id="record-type-draft"');
  expect(await page(giulia, { type: created })).not.toContain('id="record-type-draft"');

  // The forms of records are no way around the comparison of the versions.
  signedIn.person = marco;
  const form = new FormData();
  for (const [key, value] of Object.entries({
    operation: "publish",
    target: created,
    schema: SECOND,
  }))
    form.set(key, value);
  await expect(saveRecordAction(form)).rejects.toMatchObject({
    digest: expect.stringContaining("answer=denied"),
  });
  expect(await versions(created)).toHaveLength(1);
});

it("fills in a record of either version, and refuses a save from an old page or without access", async () => {
  const { created: type = "" } = await publish(marco, { name: "Intervento", schema: FIRST });
  const [one] = await versions(type);
  await publish(marco, { target: type, version: one?.id ?? "", schema: SECOND });
  const [two] = await versions(type);
  const save = (who: unknown, input: object) => {
    signedIn.person = who;
    return writeRecordAction(input);
  };
  const shown = async (who: unknown, record: string) =>
    (await page(who, { record })).replaceAll("&quot;", '"');
  const first = { versionId: one?.id, siteId: site };
  expect(await save(giulia, { ...first, data: "{}" })).toEqual({ answer: "data" });
  expect(await save(giulia, { ...first, siteId: torino, data: '{"subject":"Altrove"}' })).toEqual({
    answer: "denied",
  });
  const { id = "" } = await save(giulia, { ...first, data: '{"subject":"Prima"}' });
  const later = await save(giulia, {
    ...{ versionId: two?.id, siteId: site, data: '{"subject":"Seconda","duration":1.5}' },
  });
  expect(await shown(giulia, later.id ?? "")).toContain("Durata");

  // The form has the fields of version 1 only, and no JSON.
  const html = await shown(giulia, id);
  expect(html).toContain('value="Prima"');
  expect(html).not.toMatch(/Durata|JSON|textarea/);
  const revision = async () =>
    (await readRecordForm(database.pool(BUSINESS_ROLE), company, marco, id))?.revision;
  const seen = await revision();
  const change = (who: unknown, subject: string, from: unknown) =>
    save(who, { target: id, revision: from, data: JSON.stringify({ subject }) });
  expect(await change(marco, "Del titolare", seen)).toEqual({ answer: "saved", id });
  expect(await change(giulia, "Mia", seen)).toEqual({ answer: "conflict" });
  expect(await change(giulia, "Mia", undefined)).toEqual({ answer: "conflict" });
  expect(await shown(giulia, id)).toContain('value="Del titolare"');

  // The buttons of a record are no way around the comparison.
  const form = new FormData();
  for (const [key, value] of [
    ["operation", "change"],
    ["target", id],
    ["data", '{"subject":"Mia"}'],
  ] as const)
    form.set(key, value);
  await expect(saveRecordAction(form)).rejects.toMatchObject({
    digest: expect.stringContaining("answer=denied"),
  });

  // A place that the page still showed. The answer says which one it is, only to who reads the type.
  const admin = await database.connect("admin");
  const place = { typeId: type, versionId: two?.id, siteId: site, data: '{"subject":"Nuova"}' };
  const withdraw = (active: boolean) =>
    admin.query("update weft.record_type_versions set active=$1 where id=$2", [active, two?.id]);
  await withdraw(false);
  expect(await save(giulia, place)).toEqual({ answer: "version" });
  await withdraw(true);
  expect(await save(giulia, { ...place, siteId: torino })).toEqual({ answer: "site" });
  expect(await save(giulia, { ...place, typeId: randomUUID(), siteId: torino })).toEqual({
    answer: "denied",
  });

  const open = await revision();
  const business = database.pool(BUSINESS_ROLE);
  await setPersonSites(business, company, marco, giulia.id, []);
  for (const from of [open, seen, undefined])
    expect(await change(giulia, "Tardi", from)).toEqual({ answer: "denied" });
  await setPersonSites(business, company, marco, giulia.id, [site]);
  expect(await shown(marco, id)).toContain('value="Del titolare"');
});

it("lists, searches and links by name, and shows a colleague only what she may read", async () => {
  const { created: type = "" } = await publish(marco, { name: "Rilievo", schema: FIRST });
  const [version] = await versions(type);
  const business = database.pool(BUSINESS_ROLE);
  const admin = await database.connect("admin");
  const create = (who: typeof marco, subject: string, siteId = site) =>
    writeRecordContract(business, company, who, {
      ...{ operation: "create", versionId: version?.id ?? "", siteId },
      data: JSON.stringify({ subject }),
    });
  const hers = await create(giulia, "Terrazza");
  const far = await create(marco, "Cantina riservata", torino);
  for (let n = 0; n < 51; n++) await create(giulia, `Bagno ${n}`);
  const rows = (html: string) => html.match(/data-row=""/g)?.length ?? 0;

  const list = await page(giulia, { type, q: "bagno" });
  expect(rows(list)).toBe(50);
  const next = /href="\/records\?([^"]*after=[^"]*)"/.exec(list)?.[1]?.replaceAll("&amp;", "&");
  const second = Object.fromEntries(new URLSearchParams(next));
  expect(second).toMatchObject({ type, q: "bagno" });
  expect(rows(await page(giulia, second))).toBe(1);
  // Hidden or never written: the same page but for the words that were looked for.
  const nothing = async (q: string) => (await page(giulia, { type, q })).replaceAll(q, "…");
  expect(await nothing("cantina")).toBe(await nothing("soffitta"));

  // A list that stops before the end says so, and not that there is nothing.
  await admin.query(
    `insert into weft.records (company_id,id,version_id,site_id,assignee,data)
     select company_id,gen_random_uuid(),version_id,site_id,assignee,data
       from weft.records cross join generate_series(1,1000) where id=$1`,
    [hers],
  );
  const part = await page(giulia, { type, q: "cantina" });
  expect(part).toContain("Only some of the records were checked.");
  expect(part).not.toContain("No records found");
  expect(part.replaceAll("cantina", "…")).toBe(await nothing("soffitta"));
  await admin.query("delete from weft.records where id<>$1 and data=$2", [
    hers,
    { subject: "Terrazza" },
  ]);

  const picker = await page(marco, { record: hers, q: "cantina" });
  expect(picker).toContain('aria-label="Link Cantina riservata"');
  const before = await page(giulia, { record: hers });
  await writeRecordContract(business, company, marco, {
    ...{ operation: "link", target: hers, otherId: far },
  });
  expect(await page(marco, { record: hers })).toContain(`/records?record=${far}`);
  expect(await page(giulia, { record: hers })).toBe(before);
});
