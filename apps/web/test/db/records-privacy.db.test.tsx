// SPDX-License-Identifier: AGPL-3.0-only
// What an owner keeps after an erasure, on the page of the records, against a real database: the
// reason, who wrote it and when, in both languages. And the same decision with a day to look at it
// again on a database one migration older, which has no place for that day: the decision is saved
// and the page says that the day is not.
//
// The people and the company are fictional.
import { randomUUID } from "node:crypto";
import {
  addContactActivity,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  MIGRATOR_ROLE,
  openPurposeErasures,
  openRights,
  RUNTIME_ROLE,
  readRoles,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "@weft/core";
import { loadShippedMigrations, migrate } from "@weft/core/admin";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { decidePurposeItemAction, viewRetainedSaleAction } from "../../app/records/actions";
import RecordsRoom from "../../app/records/page";
import { closeBusinessPool } from "../../lib/database";
import { resetFakeRequest } from "../fake-request";
import { paidSale } from "../retained-sale";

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
  WEFT_AUTH_SECRET: process.env.WEFT_AUTH_SECRET,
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
  const siteId = await createSite(business, company, owner, "Milano");
  const subject = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna",
    siteId,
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
  return { admin, item, business, company, owner, subject, siteId };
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

it("opens only the requested sale for an owner with a reason and puts due reviews first", async () => {
  const { admin, business, company, owner, siteId } = await waiting();
  const subject = await createContact(business, company, owner, {
    kind: "person",
    name: "Irene",
    siteId,
  });
  const seller = await createPerson(
    business,
    company,
    owner,
    { name: "Ada", email: "ada@example.test" },
    async () => "fixture-hash",
  );
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role || !database) throw new Error("Missing role or database");
  await setPersonRoles(business, company, owner, seller, [role.id]);
  await setPersonSites(business, company, owner, seller, [siteId]);
  process.env.WEFT_AUTH_SECRET = randomUUID();
  await addContactActivity(business, company, owner, subject, {
    kind: "meeting",
    title: "Example",
    assignee: null,
    localTime: "2036-02-01T10:00",
  });
  await admin.query(
    `insert into weft.calendar_accounts(company_id,person,identity_hash,sealed,links)
     select $1,$2,'example','fixture',jsonb_build_object('meeting',jsonb_build_object('item',id,'remote','example'))
       from weft.activities where contact_id=$3`,
    [company, owner.id, subject],
  );
  expect(await paidSale(business, company, owner, subject)).toMatchObject({
    review: true,
    calendarCopies: 1,
  });
  const sale = (await openPurposeErasures(business, company, owner))
    .flatMap((e) => e.items)
    .find((i) => i.kind === "imported_sale");
  if (!sale) throw new Error("Missing sale");
  const initial = await page("en");
  expect(initial).toContain(`href="/contacts/${subject}">Irene</a>`);
  expect(initial).not.toContain("Mensola in rovere");
  const form = new FormData();
  form.set("item", sale.id);
  form.set("reason", "   ");
  expect(await viewRetainedSaleAction(form)).toBeNull();
  form.set("reason", "Check the receipt");
  expect(await viewRetainedSaleAction(form)).toContainEqual(
    expect.stringContaining("Mensola in rovere"),
  );
  await admin.query("update weft.purpose_erasure_items set reason='shared' where id=$1", [sale.id]);
  const shared = await page("it");
  expect(shared).toContain("puoi solo conservarla");
  expect(shared.split("puoi solo conservarla")[1]?.split("</article>")[0]).not.toContain(
    'value="erase"',
  );
  await admin.query("update weft.purpose_erasure_items set reason='delivery_unknown' where id=$1", [
    sale.id,
  ]);
  const forged = "/records?privacy=erased&copies=7";
  const erased = "Dati personali cancellati.";
  expect(await page("it", forged)).not.toContain(erased);
  const receipt = await keep(sale.id);
  if (!receipt?.includes("?erased=")) throw new Error("Missing confirmation");
  const confirmed = await page("it", receipt);
  expect(confirmed).toContain(erased);
  expect(confirmed).toContain("Google Calendar secondo l’ultima sincronizzazione: 1.");
  expect(await page("it", receipt.replace(".1.", ".7."))).not.toContain(erased);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 121_000);
  try {
    expect(await page("it", receipt)).not.toContain(erased);
  } finally {
    clock.mockRestore();
  }
  await admin.query("update weft.purpose_erasure_items set remind_on=current_date-1 where id=$1", [
    sale.id,
  ]);
  const due = await page("it");
  expect(due).toContain("Da rivedere");
  expect(due).not.toContain(`href="/contacts/${subject}"`);
  expect(due.indexOf("Da rivedere")).toBeLessThan(due.indexOf("archive.body"));
  expect(await viewRetainedSaleAction(form)).toContainEqual(expect.stringContaining("11,02 EUR"));
  signedIn.person = {
    kind: "user",
    id: seller,
    credential: { kind: "web", session: await openFullSession(database, seller) },
  };
  expect(await page("it", forged)).not.toContain(erased);
  expect(await page("it", receipt)).not.toContain(erased);
  expect(await viewRetainedSaleAction(form)).toBeNull();
  signedIn.person = owner;
  form.set("item", randomUUID());
  expect(await viewRetainedSaleAction(form)).toBeNull();
  // Keep the session and access to Records, but replace the owner role with site manager.
  await admin.query(
    `update weft.user_roles set role_id=(select id from weft.roles where company_id=$1 and ready_key='site_manager')
      where company_id=$1 and user_id=$2`,
    [company, owner.id],
  );
  expect(await page("it", forged)).not.toContain(erased);
  expect(await page("it", receipt)).not.toContain(erased);
}, 60000);

it("keeps the same named requests and owner scope when upgrading from 0188", async () => {
  const { admin, business, company, owner, siteId, subject } = await waiting(/^0189_/);
  const seller = await createPerson(
    business,
    company,
    owner,
    { name: "Ada", email: "ada@example.test" },
    async () => "fixture-hash",
  );
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role || !database) throw new Error("Missing role or database");
  await setPersonRoles(business, company, owner, seller, [role.id]);
  await setPersonSites(business, company, owner, seller, [siteId]);
  const colleague = {
    kind: "user" as const,
    id: seller,
    credential: { kind: "web" as const, session: await openFullSession(database, seller) },
  };
  const away = await createSite(business, company, owner, "Other site");
  const elsewhere = await createContact(business, company, owner, {
    kind: "person",
    name: "Elsewhere",
    siteId: away,
  });
  const assigned = await createContact(business, company, colleague, {
    kind: "person",
    name: "Assigned",
    siteId,
  });
  const contact = (name: string) =>
    createContact(business, company, owner, { kind: "person", name, siteId });
  const shared = await contact("Shared");
  const live = await contact("Live");
  const erased = await contact("Erased");
  const resolved = await contact("Resolved");
  const merged = await contact("Merged");
  const confirmed = await contact("Confirmed");
  const erasedShared = await contact("Erased with original");
  const sole = await contact("Sole subject");
  await setPersonSites(business, company, owner, owner.id, [siteId]);

  // Both survivors have a merge hold. Only Anna's exact tree has been confirmed.
  await admin.query("update weft.contacts set merged_into=$1 where id=$2", [live, merged]);
  await admin.query("update weft.contacts set merged_into=$1 where id=$2", [subject, confirmed]);
  await admin.query(
    `update weft.purpose_erasures set plugin=null, plugin_name='', purpose='*',
       people=array(select unnest($1::uuid[]) order by 1) where subject_id=$2`,
    [[subject, confirmed], subject],
  );
  // A withdrawal names the state of an original, not the contact.
  async function original(who: string, others: string[]) {
    const state = randomUUID();
    await admin.query(
      `with original as (
         insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,bindings)
         values ($1,gen_random_uuid(),'operational','application/octet-stream','sample.bin',$2,sha256($2),$3)
         returning id)
       insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         select $1,'asset',id,person,'sample','original',true from original,unnest($4::uuid[]) person`,
      [company, Buffer.from("Sample"), { [who]: { state } }, [who, ...others]],
    );
    return state;
  }
  const withdrawal = await original(shared, [assigned]);
  const erasedWithdrawal = await original(erasedShared, [assigned]);
  const soleWithdrawal = await original(sole, []);
  await admin.query("update weft.contacts set erased_at=now() where id=any($1::uuid[])", [
    [erased, resolved, erasedShared],
  ]);
  await admin.query(
    `insert into weft.person_rights(company_id,ordinal,operation,subject_id)
      values ($1,1,5,$2),($1,2,5,$2),($1,3,5,$3),($1,4,5,$4),
             ($1,5,1,$5),($1,6,1,$6),($1,7,5,$7),($1,8,1,$7),($1,9,5,$8),
             ($1,10,4,$9),($1,11,4,$10),($1,12,4,$11)`,
    [
      company,
      subject,
      elsewhere,
      assigned,
      live,
      erased,
      resolved,
      merged,
      withdrawal,
      erasedWithdrawal,
      soleWithdrawal,
    ],
  );
  const read = async () => ({
    owner: await openRights(business, company, owner, true),
    sales: await openRights(business, company, colleague, true),
  });
  const before = await read();
  expect(before.sales).toEqual([]);
  expect(before.owner.map((row) => row.subject_id)).toEqual([subject, live, shared].sort());
  expect(before.owner).toContainEqual(
    expect.objectContaining({ subject_id: live, erasure: true, modules: ["merge"], contacts: 2 }),
  );
  expect(before.owner).toContainEqual(
    expect.objectContaining({
      subject_id: subject,
      subject_name: "Anna",
      erasure: true,
      modules: [],
      contacts: 2,
    }),
  );
  expect(before.owner).toContainEqual(
    expect.objectContaining({ subject_id: shared, modules: ["asset"], erasure: false }),
  );
  await migrate(await database.connect(MIGRATOR_ROLE), await loadShippedMigrations());
  expect(await read()).toEqual(before);
}, 60_000);
