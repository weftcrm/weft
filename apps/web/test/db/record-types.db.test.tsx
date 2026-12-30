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
  readRecordTypes,
  readRoles,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "@weft/core";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { publishRecordTypeAction, saveRecordAction } from "../../app/records/actions";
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
  const site = await createSite(business, company, marco, "Milano");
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
