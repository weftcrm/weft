// SPDX-License-Identifier: AGPL-3.0-only

// The trace of WhatsApp opened from the card of a contact, against a real database (migration 0170):
// who may leave it, one trace for two clicks, what it says, and the export and erasure of a person.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  ActionDeniedError,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  mayOpenWhatsapp,
  mergeContacts,
  personRights,
  RUNTIME_ROLE,
  readContact,
  readRecordHistory,
  readRoles,
  recordWhatsappOpened,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { WHATSAPP_MUTANTS } from "./whatsapp-opened.mutants.ts";

let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let sales = "";
const COMPANY = randomUUID();
const PHONE = "+39 333 1234567";
const sites: Record<"milano" | "torino", string> = { milano: "", torino: "" };
/** Paolo owns; Giulia sells in Milano and Sara in Torino; Carla only reads in Milano. */
const who = {} as Record<"paolo" | "giulia" | "carla" | "sara", WebActor>;
const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
async function person(name: string, role: string, site: string): Promise<WebActor> {
  const email = `${name.toLowerCase()}@example.test`;
  const id = await createPerson(business, COMPANY, who.paolo, { name, email }, hash);
  await setPersonRoles(business, COMPANY, who.paolo, id, [role]);
  await setPersonSites(business, COMPANY, who.paolo, id, [site]);
  return signedIn(id);
}
const newContact = (person: WebActor = who.giulia, siteId = sites.milano) =>
  createContact(business, COMPANY, person, { kind: "person", name: "Anna", siteId, phone: PHONE });
const open = (contact: string, person: WebActor = who.giulia) =>
  recordWhatsappOpened(business, COMPANY, person, contact);
const may = (contact: string, person: WebActor = who.giulia) =>
  mayOpenWhatsapp(business, COMPANY, person, contact);
const facts = async (contact: string) =>
  (
    await admin.query(
      "select * from weft.audit_facts where target_id=$1 and action_id='core.contact.whatsapp_opened' order by occurred_at",
      [contact],
    )
  ).rows;
const waiting = async () =>
  (
    await admin.query(
      "select count(*)::int n from weft.action_attempts where action_id='core.contact.whatsapp_opened' and state='pending'",
    )
  ).rows[0].n;
const shown = async (contact: string, person: WebActor) =>
  (await readRecordHistory(business, COMPANY, person, "contact", contact))?.rows.filter(
    (row) => row.action === "core.contact.whatsapp_opened",
  ) ?? [];
/** Takes fields away from an operation of the sellers for a moment. */
async function granting<T>(operation: string, fields: string[], during: () => Promise<T>) {
  const where = "role_id=$1 and resource='contact' and operation=$2";
  const kept = (
    await admin.query(`select id,fields from weft.role_grants where ${where}`, [sales, operation])
  ).rows;
  await admin.query(`update weft.role_grants set fields=$3 where ${where}`, [
    sales,
    operation,
    fields,
  ]);
  try {
    return await during();
  } finally {
    for (const { id, fields: before } of kept)
      await admin.query("update weft.role_grants set fields=$2 where id=$1", [id, before]);
  }
}

beforeAll(async () => {
  database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE, 2);
  business = database.pool(BUSINESS_ROLE, 6);
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  who.paolo = await signedIn(
    await createOwner(runtime, COMPANY, { code, name: "Paolo", email: "paolo@example.test" }, hash),
  );
  sites.milano = await createSite(business, COMPANY, who.paolo, "Milano");
  sites.torino = await createSite(business, COMPANY, who.paolo, "Torino");
  await setPersonSites(business, COMPANY, who.paolo, who.paolo.id, Object.values(sites));
  const roles = await readRoles(business, COMPANY, who.paolo);
  sales = roles.find((role) => role.readyKey === "sales")?.id ?? "";
  who.giulia = await person("Giulia", sales, sites.milano);
  const reader = roles.find((role) => role.readyKey === "read_only")?.id ?? "";
  who.carla = await person("Carla", reader, sites.milano);
  who.sara = await person("Sara", sales, sites.torino);
  await applyMutant(admin, WHATSAPP_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => {
  await database?.drop();
});

it("leaves one trace for a person and a contact every two minutes", async () => {
  const anna = await newContact();
  await open(anna);
  await open(anna);
  expect(await facts(anna), "two clicks").toHaveLength(1);
  // The second click leaves nothing behind that a later pass would call unknown.
  expect(await waiting()).toBe(0);
  // Another contact and another person have their own.
  const bruno = await newContact();
  await open(bruno);
  await open(anna, who.paolo);
  expect(await facts(bruno), "another contact").toHaveLength(1);
  expect(
    (await facts(anna)).map((fact) => fact.actor_name),
    "another person",
  ).toEqual([who.giulia.id, who.paolo.id]);
  await admin.query(
    "update weft.audit_facts set occurred_at=occurred_at-interval '119 seconds' where target_id=$1",
    [bruno],
  );
  await open(bruno);
  expect(await facts(bruno)).toHaveLength(1);
  await admin.query(
    "update weft.audit_facts set occurred_at=occurred_at-interval '2 seconds' where target_id=$1",
    [bruno],
  );
  await open(bruno);
  expect(await facts(bruno), "after two minutes").toHaveLength(2);
});

it("leaves one trace when two clicks arrive together", async () => {
  const anna = await newContact();
  await Promise.all([open(anna), open(anna), open(anna)]);
  expect(await facts(anna)).toHaveLength(1);
  expect(await waiting()).toBe(0);
});

it("does not take a failed trace for one that is there", async () => {
  const anna = await newContact();
  await open(anna);
  await admin.query("update weft.audit_facts set outcome='failed' where target_id=$1", [anna]);
  await open(anna);
  expect(await facts(anna), "after a failed one").toHaveLength(2);
});

it("holds no number and no text, and offers no undo", async () => {
  const anna = await newContact();
  await open(anna);
  const [fact] = await facts(anna);
  expect(JSON.stringify(fact).replace(/\D/g, "")).not.toContain("3331234567");
  expect(
    (await admin.query("select from weft.audit_content where fact_id=$1", [fact.id])).rowCount,
  ).toBe(0);
  expect(await shown(anna, who.giulia)).toMatchObject([{ outcome: "succeeded", canUndo: false }]);
});

it("is for who reads the phone and may change the contact, in any field", async () => {
  const anna = await newContact();
  const outside = await newContact(who.sara, sites.torino);
  expect([await may(anna), await may(outside)]).toEqual([true, false]);
  await expect(open(outside)).rejects.toThrow(ActionDeniedError);
  // Who changes only the notes follows the contact all the same.
  await granting("update", ["notes"], async () => {
    expect(await may(anna)).toBe(true);
    await open(anna);
  });
  // Carla reads the number and changes nothing.
  expect((await readContact(business, COMPANY, who.carla, anna))?.channels).toHaveLength(1);
  expect(await may(anna, who.carla), "changes nothing").toBe(false);
  await granting("read", ["name"], async () => {
    expect(await may(anna), "without the phone").toBe(false);
    await expect(open(anna)).rejects.toThrow(ActionDeniedError);
    expect(await shown(anna, who.giulia)).toEqual([]);
  });
  expect(await facts(anna)).toHaveLength(1);
  expect(await facts(outside)).toHaveLength(0);
  expect(await waiting()).toBe(0);
});

it("refuses a merged contact, a contact that is not there and a call of somebody else", async () => {
  const [anna, twin] = [await newContact(who.paolo), await newContact(who.paolo)];
  await mergeContacts(business, COMPANY, who.paolo, anna, twin);
  expect(await may(twin, who.paolo), "merged").toBe(false);
  expect(await may(randomUUID(), who.paolo)).toBe(false);
  // The function takes only the call that this person has open.
  await open(anna, who.paolo);
  const answer = asViewer(business, COMPANY, who.paolo, (client) =>
    client.query("select weft.contact_whatsapp_opened($1,$2)", [randomUUID(), anna]),
  );
  expect(await answer.catch((error) => error.code), "no call of its own").toBe("42501");
});

it("is in the export of the person, and leads to nobody after their erasure", async () => {
  const anna = await newContact(who.paolo);
  await open(anna, who.paolo);
  expect(
    await personRights(business, COMPANY, who.paolo, anna, "export"),
    "in the export",
  ).toMatchObject({
    data: { whatsapp: [{ at: expect.any(String), by: "Paolo" }] },
  });
  expect(await personRights(business, COMPANY, who.paolo, anna, "erase")).toMatchObject({
    review: false,
  });
  // The trace stays for its year like every entry of the log, and leads to nobody.
  expect(await shown(anna, who.paolo)).toHaveLength(1);
  expect(await readContact(business, COMPANY, who.paolo, anna)).toBeNull();
  // Check the retained row separately: hiding the card alone would not erase its phone.
  expect(
    (
      await admin.query(
        `select c.name, exists(select from weft.contact_channels h
        where h.company_id=c.company_id and h.contact_id=c.id) as has_channels
       from weft.contacts c where c.company_id=$1 and c.id=$2 and c.erased_at is not null`,
        [COMPANY, anna],
      )
    ).rows,
  ).toEqual([{ name: "—", has_channels: false }]);
  expect(await may(anna, who.paolo)).toBe(false);
});
