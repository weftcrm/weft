// SPDX-License-Identifier: AGPL-3.0-only
// What an owner keeps after an erasure, on the page of the records, against a real database: the
// reason, who wrote it and when, in both languages. And the same decision with a day to look at it
// again on a database one migration older, which has no place for that day: the decision is saved
// and the page says that the day is not.
//
// The people and the company are fictional.
import { randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createSite,
  issueInstallCode,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  withCompany,
} from "@weft/core";
import { loadShippedMigrations, migrate } from "@weft/core/admin";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { decidePurposeItemAction } from "../../app/records/actions";
import RecordsRoom from "../../app/records/page";
import { closeBusinessPool } from "../../lib/database";
import { resetFakeRequest } from "../fake-request";

const signedIn = vi.hoisted(() => ({ person: undefined as unknown }));
vi.mock("next/headers", () => import("../fake-request"));
vi.mock("../../app/contacts/read", () => ({ viewer: async () => signedIn.person }));
vi.mock("../../lib/visitor", () => ({ requirePerson: async () => signedIn.person }));

const saved = {
  WEFT_BUSINESS_DATABASE_URL: process.env.WEFT_BUSINESS_DATABASE_URL,
  WEFT_COMPANY_ID: process.env.WEFT_COMPANY_ID,
};
let database: TestDatabase | undefined;

afterEach(async () => {
  await closeBusinessPool();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
  database = undefined;
});

/** One record that waits for the decision of Marco, the owner. */
async function waiting(before?: RegExp) {
  database = await createTestDatabase({ migrate: false });
  const shipped = await loadShippedMigrations();
  const end = before === undefined ? shipped.length : shipped.findIndex((m) => before.test(m.name));
  expect(end).toBeGreaterThan(0);
  await migrate(await database.connect(MIGRATOR_ROLE), shipped.slice(0, end));
  const company = randomUUID();
  const runtime = database.pool(RUNTIME_ROLE);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const id = await createOwner(
    runtime,
    company,
    {
      code: await issueInstallCode(runtime, company),
      name: "Marco",
      email: "marco@example.test",
    },
    async () => "hash-of-the-fixture-password",
  );
  const owner = {
    kind: "user" as const,
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
  signedIn.person = owner;
  const business = database.pool(BUSINESS_ROLE);
  const subject = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna",
    siteId: await createSite(business, company, owner, "Milano"),
  });
  const admin = await database.connect("admin");
  const item = (
    await admin.query<{ id: string }>(
      `with e as (insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
         values ($1,$2,gen_random_uuid(),'Archive','care','withdrawal','review') returning id)
       insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,outcome,reason)
         select $1,id,'record',gen_random_uuid(),'archive.body','review','shared' from e returning id`,
      [company, subject],
    )
  ).rows[0]?.id;
  if (!item) throw new Error("missing item");
  process.env.WEFT_BUSINESS_DATABASE_URL = database.urlFor(BUSINESS_ROLE);
  process.env.WEFT_COMPANY_ID = company;
  return { admin, item };
}

/** Keeps the item with a reason and a day, and answers where the page goes next. */
async function keep(item: string) {
  const form = new FormData();
  for (const [name, value] of Object.entries({
    item,
    decision: "keep",
    note: "Required by law",
    remind: "2030-01-31",
  }))
    form.set(name, value);
  const error = await decidePurposeItemAction(form).then(
    () => undefined,
    (thrown: { digest?: string }) => thrown,
  );
  return /^NEXT_REDIRECT;\w+;([^;]*);/.exec(error?.digest ?? "")?.[1];
}

async function page(locale: "en" | "it", address = "/records") {
  resetFakeRequest({ cookie: locale });
  const query = Object.fromEntries(new URL(address, "http://weft.test").searchParams);
  return renderToStaticMarkup(await RecordsRoom({ searchParams: Promise.resolve(query) })).replace(
    /&#x27;/g,
    "'",
  );
}

it("shows who kept a record and when, in both languages, also when they have left", async () => {
  const { admin, item } = await waiting();
  expect(await page("en")).not.toContain("Decided by");
  const next = await keep(item);
  expect(next).toBe("/records#privacy");
  const left = (
    await admin.query<{ id: string }>(
      `insert into weft_auth.users(id,name,email,deactivated_at)
       values (gen_random_uuid(),'Giulia','giulia@example.test',now()) returning id`,
    )
  ).rows[0]?.id;
  await admin.query(
    "update weft.purpose_erasure_items set decided_at='2026-03-04T12:00:00Z' where id=$1",
    [item],
  );
  for (const [who, by] of [
    ["Marco", undefined],
    ["Giulia", left],
  ] as const) {
    if (by)
      await admin.query("update weft.purpose_erasure_items set decided_by=$2 where id=$1", [
        item,
        by,
      ]);
    const english = await page("en", next);
    expect(english).toContain("Kept by the owner: Required by law");
    expect(english).toMatch(new RegExp(`Decided by ${who} on 03/04/2026, \\d\\d:\\d\\d`));
    expect(english).toContain("To look at again on 2030-01-31.");
    expect(english).not.toContain('role="alert"');
    const italian = await page("it", next);
    expect(italian).toContain("Conservato dal titolare: Required by law");
    expect(italian).toMatch(new RegExp(`Deciso da ${who} il 04/03/2026, \\d\\d:\\d\\d`));
  }
}, 60_000);

it("saves the decision and says that the day is lost, on a database one migration older", async () => {
  const { admin, item } = await waiting(/_person_erasure$/);
  const next = await keep(item);
  expect(next).toBe("/records?privacy=undated#privacy");
  expect(
    (await admin.query("select outcome,note from weft.purpose_erasure_items where id=$1", [item]))
      .rows,
  ).toEqual([{ outcome: "kept", note: "Required by law" }]);
  const english = await page("en", next);
  expect(english).toContain("Kept by the owner: Required by law");
  expect(english).toContain(
    "Your decision is saved, but the day to look at it again is not: the database still has an earlier version.",
  );
  expect(await page("it", next)).toContain(
    "La decisione è salvata, ma il giorno in cui ricontrollare no: il database ha ancora una versione precedente.",
  );
  // Only the answer of that decision says so.
  expect(await page("en")).not.toContain("Your decision is saved");
}, 60_000);

it("shows the open-request merge_check message without erase/keep buttons for whole-person erasures", async () => {
  const { admin } = await waiting();
  await admin.query(
    `update weft.purpose_erasures
       set plugin=null, plugin_name='', purpose='*', status='review', reason='merge_check', note=null`,
  );
  await admin.query("delete from weft.purpose_erasure_items");
  const english = await page("en");
  expect(english).toContain("This erasure request was still open before the restore.");
  expect(english).toContain("Check again and complete erasure");
  expect(english).not.toContain("The data of this contact was erased.");
  expect(english).not.toContain('name="erasure"');
  const italian = await page("it");
  expect(italian).toContain(
    "Questa richiesta di cancellazione era ancora aperta prima del ripristino.",
  );
  expect(italian).toContain("Ricontrolla e completa la cancellazione");
  expect(italian).not.toContain("I dati di questo contatto sono stati cancellati.");
  expect(italian).not.toContain('name="erasure"');
}, 60_000);
