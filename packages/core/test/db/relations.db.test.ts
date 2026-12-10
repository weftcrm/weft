// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CONTACT_RELATION_CHANGED_REF } from "../../src/core-actions.ts";
import {
  ActionDeniedError,
  addContactNote,
  BUSINESS_ROLE,
  ContactInputError,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  mergeContacts,
  type PersonActor,
  RUNTIME_ROLE,
  readContact,
  readContactRelations,
  readRoles,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;
let owner: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let milano: string;
let torino: string;
let anna: string;
let paolo: string;
let salesRole: string;

async function actor(id: string): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(database, id) };
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE) });
  admin = await database.connect("admin");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(
      runtime,
      company,
      { code, name: "Marco", email: "marco@example.test" },
      passwordHash,
    ),
  );
  milano = await createSite(business, company, owner, "Milano");
  torino = await createSite(business, company, owner, "Torino");
  const sales = (await readRoles(business, company, owner)).find(
    (role) => role.readyKey === "sales",
  );
  if (sales === undefined) throw new Error("the sales role is missing");
  salesRole = sales.id;
  async function salesperson(name: string, siteId: string): Promise<PersonActor> {
    const id = await createPerson(
      business,
      company,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, id, [salesRole]);
    await setPersonSites(business, company, owner, id, [siteId]);
    return actor(id);
  }
  giulia = await salesperson("Giulia", milano);
  luca = await salesperson("Luca", torino);
  anna = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  paolo = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Bianchi",
    siteId: torino,
  });
});

afterAll(async () => {
  await admin?.end();
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

function change(
  who: PersonActor,
  contact: string,
  relatedId: string,
  expectedType: string | null,
  type: string | null,
) {
  return setContactRelation(business, company, who, contact, { relatedId, expectedType, type });
}

function view(who: PersonActor, contact: string, search?: string) {
  return readContactRelations(business, company, who, contact, search);
}

it("a relation across two sites never widens access", async () => {
  const beforeAnna = await view(giulia, anna, "Paolo");
  const beforePaolo = await view(luca, paolo, "Anna");
  const hidden = { canAdd: true, relations: [], candidates: [], moreCandidates: false };
  expect(beforeAnna).toEqual(hidden);
  expect(beforePaolo).toEqual(hidden);
  await change(owner, anna, paolo, null, "family");
  expect((await view(owner, anna))?.relations).toEqual([
    { id: paolo, name: "Paolo Bianchi", type: "family", types: ["family", "related"] },
  ]);
  expect((await view(owner, paolo))?.relations).toEqual([
    { id: anna, name: "Anna Bianchi", type: "family", types: ["family", "related"] },
  ]);
  expect(await view(giulia, anna, "Paolo")).toEqual(beforeAnna);
  expect(await view(luca, paolo, "Anna")).toEqual(beforePaolo);
  expect(await view(giulia, paolo)).toBeNull();
  expect(await readContact(business, company, giulia, paolo)).toBeNull();

  const denied = new ActionDeniedError(CONTACT_RELATION_CHANGED_REF, "database");
  for (const related of [paolo, randomUUID()]) {
    await expect(change(giulia, anna, related, null, "family")).rejects.toThrow(denied);
    await expect(change(giulia, anna, related, "family", "related")).rejects.toThrow(denied);
    await expect(change(giulia, anna, related, "family", null)).rejects.toThrow(denied);
  }
  await change(owner, anna, paolo, "family", null);
});

it("audits reversible changes and refuses stale types", async () => {
  const other = await createContact(business, company, giulia, {
    kind: "person",
    name: "Paolo Esempio",
    siteId: milano,
  });
  const first = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Esempio",
    siteId: milano,
  });
  await change(giulia, first, other, null, "family");
  await change(giulia, first, other, "family", "related");
  await expect(change(giulia, first, other, "family", null)).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  await change(giulia, first, other, "related", null);
  const facts = await admin.query<{ body: { previous: [string, string | null, string | null] } }>(
    `select c.body
       from weft.audit_facts f join weft.audit_content c on c.fact_id = f.id
      where f.action_id = 'core.contact.relation_changed' and f.target_id = $1
        and f.actor_name = $2 and f.outcome = 'succeeded'
      order by f.occurred_at`,
    [first, giulia.id],
  );
  expect(facts.rows).toEqual([
    { body: { previous: [other, "family", null] } },
    { body: { previous: [other, "related", "family"] } },
    { body: { previous: [other, null, "related"] } },
  ]);
  for (const { body } of facts.rows.toReversed()) {
    const type = body.previous[2];
    await change(giulia, first, ...body.previous);
    expect((await view(giulia, first))?.relations.map((relation) => relation.type)).toEqual(
      type === null ? [] : [type],
    );
  }
});

it("masks a related name and requires a write grant even when both names are readable", async () => {
  const role = randomUUID();
  await admin.query("insert into weft.roles (company_id, id, name) values ($1, $2, $3)", [
    company,
    role,
    "Lettura di prova",
  ]);
  await admin.query(
    `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
     values ($1, $2, 'contact', 'read', '{address}', 'all')`,
    [company, role],
  );
  await setPersonRoles(business, company, owner, giulia.id, [salesRole, role]);
  await change(owner, anna, paolo, null, "family");
  try {
    expect((await view(giulia, anna))?.relations).toEqual([
      { id: paolo, name: null, type: "family", types: [] },
    ]);
    await admin.query("update weft.role_grants set fields = '{name,address}' where role_id = $1", [
      role,
    ]);
    expect((await view(giulia, anna))?.relations).toEqual([
      { id: paolo, name: "Paolo Bianchi", type: "family", types: [] },
    ]);
    await expect(change(giulia, anna, paolo, "family", "related")).rejects.toMatchObject({
      name: "ActionDeniedError",
      reason: "database",
    });
  } finally {
    await change(owner, anna, paolo, "family", null);
    await setPersonRoles(business, company, owner, giulia.id, [salesRole]);
  }
});

it("applies the registered type rule and keeps writes behind the business functions", async () => {
  const shop = await createContact(business, company, giulia, {
    kind: "company",
    name: "Bottega Esempio",
    siteId: milano,
  });
  expect((await view(giulia, anna, "Bottega"))?.candidates).toEqual([
    { id: shop, name: "Bottega Esempio", siteName: "Milano", types: ["related"] },
  ]);
  await expect(change(giulia, anna, shop, null, "family")).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  await change(giulia, anna, shop, null, "related");
  try {
    await admin.query(
      "insert into weft_meta.contact_relation_types values ('test_guardian', true)",
    );
    expect((await view(owner, anna, "Paolo Bianchi"))?.candidates).toEqual([
      {
        id: paolo,
        name: "Paolo Bianchi",
        siteName: "Torino",
        types: ["family", "related", "test_guardian"],
      },
    ]);
    await expect(change(giulia, anna, shop, "related", "test_guardian")).rejects.toBeInstanceOf(
      ActionDeniedError,
    );
  } finally {
    await admin.query("delete from weft_meta.contact_relation_types where key = 'test_guardian'");
    await change(giulia, anna, shop, "related", null);
  }

  await expect(business.query("select * from weft.contact_relations")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    runtime.query("select weft.contact_relations_for($1, '')", [anna]),
  ).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    withCompany(business, company, async (client) => {
      await client.query("select weft.prove_session($1)", [giulia.session]);
      await client.query("select weft.contact_relation_set($1, $2, $3, null, 'related')", [
        randomUUID(),
        anna,
        shop,
      ]);
    }),
  ).rejects.toMatchObject({ code: "42501" });
});

it("refuses to absorb a linked contact and keeps undo real for an allowed merge", async () => {
  const duplicate = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna Esempio",
    siteId: milano,
  });
  await addContactNote(business, company, owner, duplicate, "Nota di prova.");
  await change(owner, duplicate, paolo, null, "family");
  await expect(mergeContacts(business, company, owner, anna, duplicate)).rejects.toThrow(
    new ContactInputError("merge"),
  );
  expect((await view(owner, duplicate))?.relations).toEqual([
    { id: paolo, name: "Paolo Bianchi", type: "family", types: ["family", "related"] },
  ]);
  await change(owner, duplicate, paolo, "family", null);
  await change(owner, anna, paolo, null, "family");
  await mergeContacts(business, company, owner, anna, duplicate);
  await unmergeContacts(business, company, owner, anna, duplicate);
  expect((await view(owner, anna))?.relations).toEqual([
    { id: paolo, name: "Paolo Bianchi", type: "family", types: ["family", "related"] },
  ]);
  expect(
    (await readContact(business, company, owner, duplicate))?.notes.map(({ body }) => body),
  ).toEqual(["Nota di prova."]);
  await change(owner, anna, paolo, "family", null);
});

it("denies a relation change if the session is revoked while it waits for the team lock", async () => {
  const session = await actor(owner.id);
  const blocker = await database.connect("admin");
  let write: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    write = change(session, anna, paolo, null, "family").catch((error: unknown) => error);
    await expect
      .poll(async () => {
        const { rows } = await admin.query<{ waiting: boolean }>(
          `select exists (
           select from pg_catalog.pg_stat_activity
            where datname = current_database() and wait_event = 'advisory'
              and query = 'select weft.contact_relation_set($1, $2, $3, $4, $5) as previous'
         ) as waiting`,
        );
        return rows[0]?.waiting;
      })
      .toBe(true);
    await admin.query("delete from weft_auth.sessions where token = $1", [session.session]);
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    const result = await write;
    expect(result).toBeInstanceOf(ActionDeniedError);
    expect(result).toMatchObject({ reason: "database" });
  }
  expect((await view(owner, anna))?.relations).toEqual([]);
});
