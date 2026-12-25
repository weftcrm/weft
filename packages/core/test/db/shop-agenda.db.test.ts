// SPDX-License-Identifier: AGPL-3.0-only
// The Agenda of a whole shop (0155): what each person sees of the work of their colleagues, and
// that nothing which they may not read shows in a row, a mark of a day or a count.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ActivityInput,
  AFTER_SALES,
  addContactActivity,
  afterSalesDay,
  BUSINESS_ROLE,
  changeAfterSales,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  installOfficialPlugin,
  issueInstallCode,
  mergeContacts,
  RUNTIME_ROLE,
  readAgenda,
  readAgendaDays,
  readAgendaShops,
  readOverdueTasks,
  readRoles,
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
import { SHOP_AGENDA_MUTANTS } from "./shop-agenda.mutants.ts";

const COMPANY = randomUUID();
let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
let sara: WebActor;
let luca: WebActor;
let nobody: WebActor;
let milano = "";
let torino = "";
let today = "";

const session = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const day = (offset: number) => {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
/** A contact of the shop that `holder` follows. */
async function contact(name: string, holder: WebActor, siteId = milano) {
  const id = await createContact(business, COMPANY, owner, { kind: "person", name, siteId });
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [id, holder.id]);
  return id;
}
const plan = (
  who: WebActor,
  target: string,
  title: string,
  localTime: string,
  kind: ActivityInput["kind"] = "call",
) =>
  addContactActivity(business, COMPANY, who, target, {
    kind,
    title,
    localTime,
    assignee: kind === "task" ? who.id : null,
  });
const agenda = async (who: WebActor, on: string | null, shop: string | null = null) =>
  readAgenda(business, COMPANY, who, on, null, shop);
const titles = async (who: WebActor, on: string, shop: string | null = null) =>
  (await agenda(who, on, shop)).rows.map(({ title }) => title);
const late = async (who: WebActor, shop: string | null = null) =>
  (await readOverdueTasks(business, COMPANY, who, shop)).rows.map(({ title }) => title);
const days = (who: WebActor, from: string, to: string, shop: string | null = null, visits = true) =>
  readAgendaDays(business, COMPANY, who, from, to, visits, shop);

beforeAll(async () => {
  database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY, (client) =>
    client.query(
      "insert into weft.companies(id,name,time_zone) values($1,'Example','Europe/Rome')",
      [COMPANY],
    ),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await session(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Marco", email: "marco@example.test" },
      async () => "scrypt:test-only-hash",
    ),
  );
  // The names are not in the order in which the shops were made.
  torino = await createSite(business, COMPANY, owner, "Torino");
  milano = await createSite(business, COMPANY, owner, "Milano");
  const roles = await readRoles(business, COMPANY, owner);
  const person = async (name: string, role: string | null, site: string) => {
    const id = await createPerson(
      business,
      COMPANY,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      async () => `scrypt:${name}`,
    );
    const found = roles.find((r) => r.readyKey === role);
    await setPersonRoles(business, COMPANY, owner, id, found ? [found.id] : []);
    await setPersonSites(business, COMPANY, owner, id, [site]);
    return session(id);
  };
  giulia = await person("Giulia", "site_manager", milano);
  sara = await person("Sara", "sales", milano);
  luca = await person("Luca", "site_manager", torino);
  nobody = await person("Nino", null, milano);
  await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES);
  today = (await agenda(giulia, null)).day;
  await applyMutant(admin, SHOP_AGENDA_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => database?.drop());

it("offers the shops where the person reads the activities, by name", async () => {
  const shops = async (who: WebActor) =>
    (await readAgendaShops(business, COMPANY, who)).map(({ name }) => name);
  expect(await shops(owner)).toEqual(["Milano", "Torino"]);
  expect(await shops(giulia), "the other shop").toEqual(["Milano"]);
  expect(await shops(sara)).toEqual(["Milano"]);
  expect(await shops(nobody), "no right on the activities").toEqual([]);
});

it("refuses every read of a shop that the person cannot open, and names nothing", async () => {
  for (const [who, shop] of [
    [giulia, torino],
    [luca, milano],
    [nobody, milano],
    [owner, randomUUID()],
  ] as const)
    for (const [label, read] of [
      ["day", () => agenda(who, "2040-01-10", shop)],
      ["late", () => late(who, shop)],
      ["marks", () => days(who, "2040-01-01", "2040-01-31", shop)],
      ["visits", () => afterSalesDay(business, COMPANY, who, "2040-01-10", shop)],
    ] as const) {
      const code = await read().then(
        () => "open",
        (error) => error.code,
      );
      expect(code, `${label} refused`).toBe("42501");
    }
});

it("shows the work of everybody in the shop with the name of each one", async () => {
  const [anna, bruno] = [await contact("Anna", sara), await contact("Bruno", giulia)];
  const far = await contact("Fabio", owner, torino);
  const on = "2040-02-10";
  await plan(sara, anna, "Sara calls", `${on}T09:00`);
  await plan(giulia, bruno, "Giulia meets", `${on}T10:00`, "meeting");
  await plan(sara, anna, "Sara works", `${on}T11:00`, "task");
  await plan(owner, far, "Marco in Torino", `${on}T12:00`);
  await plan(owner, bruno, "Marco in Milano", `${on}T13:00`);
  await plan(sara, anna, "Next day", "2040-02-11T09:00");
  const shop = await agenda(giulia, on, milano);
  expect(shop.rows.map(({ title, assigneeName }) => [title, assigneeName])).toEqual([
    ["Sara calls", "Sara"],
    ["Giulia meets", "Giulia"],
    ["Sara works", "Sara"],
    ["Marco in Milano", "Marco"],
  ]);
  expect(await titles(giulia, on), "only their own").toEqual(["Giulia meets"]);
  expect(await titles(owner, on, milano), "one shop").not.toContain("Marco in Torino");
  expect(await titles(owner, on, torino)).toEqual(["Marco in Torino"]);
  expect(await titles(owner, on), "every shop").toEqual(["Marco in Torino", "Marco in Milano"]);
  expect(await days(giulia, "2040-02-01", "2040-02-29", milano)).toEqual([on, "2040-02-11"]);
  expect(await days(giulia, "2040-02-01", "2040-02-29"), "only their own").toEqual([on]);
  expect(await days(owner, "2040-02-01", "2040-02-29", torino), "one shop").toEqual([on]);
});

it("counts the late tasks of the shop, and keeps the work of who left the company", async () => {
  const [anna, far] = [await contact("Anna", sara), await contact("Fabio", luca, torino)];
  const gone = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Zoe", email: "zoe@example.test" },
    async () => "scrypt:zoe",
  );
  await plan(sara, anna, "Sara is late", `${day(-3)}T09:00`, "task");
  await plan(luca, far, "Luca is late", `${day(-3)}T10:00`, "task");
  await plan(giulia, anna, "Zoe was late", `${day(-2)}T09:00`, "task");
  await admin.query("update weft.activities set assignee=$1 where title='Zoe was late'", [gone]);
  await deactivatePerson(business, COMPANY, owner, gone);
  expect(await late(giulia, milano)).toEqual(["Sara is late", "Zoe was late"]);
  expect(await late(owner, torino), "one shop").toEqual(["Luca is late"]);
  expect(await late(giulia), "only their own").toEqual([]);
  expect(await titles(giulia, day(-2), milano), "who left").toEqual(["Zoe was late"]);
});

it("never shows more than the person can read today", async () => {
  // Sara reads only their own contacts.
  const [hers, theirs] = [await contact("Carla", sara), await contact("Dino", giulia)];
  await plan(giulia, hers, "Giulia for Carla", "2040-03-05T09:00");
  await plan(giulia, theirs, "Hidden", "2040-03-06T09:00");
  await plan(giulia, theirs, "Hidden task", `${day(-9)}T09:00`, "task");
  expect(await titles(sara, "2040-03-05", milano)).toEqual(["Giulia for Carla"]);
  expect(await agenda(sara, "2040-03-06", milano), "hidden contact").toMatchObject({
    rows: [],
    next: null,
  });
  expect(await days(sara, "2040-03-01", "2040-03-31", milano), "hidden contact").toEqual([
    "2040-03-05",
  ]);
  expect(await late(sara, milano), "hidden contact").not.toContain("Hidden task");
  expect(await late(giulia, milano)).toContain("Hidden task");

  // One that came from the other shop with a merge, and one with a restricted label.
  const far = await contact("Dino B", luca, torino);
  await plan(luca, far, "From Torino", "2040-03-07T09:00");
  await plan(luca, far, "Late from Torino", `${day(-9)}T10:00`, "task");
  await mergeContacts(business, COMPANY, owner, theirs, far);
  await plan(giulia, theirs, "Health", "2040-03-08T09:00");
  await admin.query(
    `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
     select company_id,'activity',id,contact_id,'manual','health',true from weft.activities where title='Health'`,
  );
  // One about a person of the other shop.
  const other = await contact("Olga", luca, torino);
  await plan(giulia, theirs, "About Olga", "2040-03-09T09:00");
  await admin.query(
    `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
     select company_id,'activity',id,$1,'manual','plain',false from weft.activities where title='About Olga'`,
    [other],
  );
  expect(await titles(giulia, "2040-03-09", milano), "about another person").toEqual([]);
  expect(await titles(giulia, "2040-03-07", milano), "from another shop").toEqual([]);
  expect(await titles(owner, "2040-03-07", milano)).toEqual(["From Torino"]);
  expect(await titles(giulia, "2040-03-08", milano), "restricted").toEqual([]);
  expect(await days(giulia, "2040-03-01", "2040-03-31", milano), "no mark").toEqual([
    "2040-03-05",
    "2040-03-06",
  ]);
  expect(await late(giulia, milano), "from another shop").not.toContain("Late from Torino");
});

it("lets only who can change an appointment of a colleague close it", async () => {
  const [hers, on] = [await contact("Elena", sara), "2040-04-05"];
  await plan(sara, hers, "Visit", `${on}T09:00`, "meeting");
  const seen = await agenda(giulia, on, milano);
  const id = seen.rows[0]?.id ?? "";
  expect(Object.keys(seen.appointments ?? {})).toEqual([id]);
  const [role] = (
    await admin.query(
      `update weft.role_grants set fields=array_remove(fields,'activities') where resource='contact' and operation='update'
        and role_id in(select role_id from weft.user_roles where user_id=$1) and 'activities'=any(fields) returning role_id`,
      [giulia.id],
    )
  ).rows;
  try {
    const view = await agenda(giulia, on, milano);
    expect(view.rows).toHaveLength(1);
    expect(view.appointments ?? {}, "no right to change").toEqual({});
  } finally {
    await admin.query(
      "update weft.role_grants set fields=fields||'{activities}' where resource='contact' and operation='update' and role_id=$1 and not 'activities'=any(fields)",
      [role.role_id],
    );
  }
});

it("shows the visits of the shop that the person may open", async () => {
  const [hers, theirs] = [await contact("Gina", sara), await contact("Ivo", giulia)];
  const far = await contact("Lia", owner, torino);
  const visit = async (target: string, who: WebActor, local: string) => {
    const step = (input: Record<string, unknown>) =>
      changeAfterSales(business, COMPANY, owner, input);
    const id = await step({ op: "create", contact: target, kind: "ticket", detail: "Door" });
    await step({ id, op: "assign", version: 1, assignee: who.id });
    await step({ id, op: "schedule", version: 2, local });
  };
  await visit(hers, sara, "2040-05-06T09:30");
  await visit(theirs, giulia, "2040-05-07T10:30");
  await visit(far, owner, "2040-05-08T10:30");
  const visits = async (who: WebActor, on: string, shop: string | null = null) =>
    (await afterSalesDay(business, COMPANY, who, on, shop)).map((row) => [row.name, row.colleague]);
  const range = ["2040-05-01", "2040-05-31"] as const;
  expect(await visits(giulia, "2040-05-06", milano)).toEqual([["Gina", "Sara"]]);
  expect(await visits(giulia, "2040-05-06"), "only their own").toEqual([]);
  expect(await visits(giulia, "2040-05-07")).toEqual([["Ivo", undefined]]);
  expect(await visits(sara, "2040-05-07", milano), "hidden contact").toEqual([]);
  expect(await visits(owner, "2040-05-08", milano), "one shop").toEqual([]);
  expect(await days(giulia, ...range, milano)).toEqual(["2040-05-06", "2040-05-07"]);
  expect(await days(sara, ...range, milano), "hidden contact").toEqual(["2040-05-06"]);
  expect(await days(owner, ...range, milano), "one shop").toEqual(["2040-05-06", "2040-05-07"]);
  expect(await days(giulia, ...range, milano, false)).toEqual([]);
  expect(await days(giulia, ...range), "only their own").toEqual(["2040-05-07"]);
});

it("opens on the day of the shop", async () => {
  const zones = ["Pacific/Kiritimati", "Pacific/Pago_Pago"];
  // These two zones never have the same day.
  for (const zone of zones) {
    await admin.query("update weft.sites set time_zone=$2 where id=$1", [torino, zone]);
    const [now] = (
      await admin.query("select to_char(now() at time zone $1,'YYYY-MM-DD') as day", [zone])
    ).rows;
    expect((await agenda(owner, null, torino)).day, "day of the shop").toBe(now.day);
    const far = await contact("Zona", owner, torino);
    const before = new Date(Date.parse(now.day) - 86_400_000).toISOString().slice(0, 10);
    await plan(owner, far, `Before ${zone}`, `${before}T09:00`, "task");
    await plan(owner, far, `On ${zone}`, `${now.day}T09:00`, "task");
    const list = await late(owner, torino);
    expect(list, "late in the shop").toContain(`Before ${zone}`);
    expect(list, "late in the shop").not.toContain(`On ${zone}`);
    await admin.query("delete from weft.activities where contact_id=$1", [far]);
  }
  await admin.query("update weft.sites set time_zone=null where id=$1", [torino]);
});

it("gives the reads of a shop to the pages only", async () => {
  const { rows } = await admin.query(
    `select p.oid::regprocedure::text as name, array_to_string(p.proconfig,',') as config,
       array(select a.grantee::regrole::text from aclexplode(p.proacl) a where a.grantee<>p.proowner) as roles
       from pg_proc p where p.oid=any($1::regprocedure[])`,
    [
      [
        "weft.agenda_shops()",
        "weft.agenda_for(date,uuid,uuid)",
        "weft.agenda_overdue(uuid)",
        "weft.agenda_days(date,date,boolean,uuid)",
        "weft.after_sales_day(date,uuid)",
      ],
    ],
  );
  expect(rows).toHaveLength(5);
  for (const row of rows) {
    expect(row.config, row.name).toContain('search_path=""');
    expect(row.roles, row.name).toEqual([BUSINESS_ROLE]);
  }
});

it("reads a shop with 20 colleagues and 500 appointments in one day", async () => {
  await admin.query("select set_config('weft.company_id',$1,false)", [COMPANY]);
  await admin.query(
    `insert into weft_auth.users(id,name,email,email_verified) select gen_random_uuid(),'Colleague '||i,'c'||i||'@example.test',true from generate_series(1,20) i`,
  );
  await admin.query(
    `with team as(select id from weft_auth.users where name like 'Colleague %'),
      s as(insert into weft.user_sites(company_id,user_id,site_id) select $1,id,$2 from team)
     insert into weft.user_roles(company_id,user_id,role_id) select $1,t.id,r.role_id from team t, weft.user_roles r where r.user_id=$3`,
    [COMPANY, milano, giulia.id],
  );
  const on = day(1);
  // 500 entries on one day, and 20000 in the six weeks around it, on 2000 contacts.
  await admin.query(
    `with team as(select id,row_number() over(order by id)-1 as n from weft_auth.users where name like 'Colleague %'),
      people as(insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,source)
        select $1,gen_random_uuid(),'person','Client '||i,$2,t.id,$3,'walk_in' from generate_series(1,2000) i join team t on t.n=i%20
        returning id,assignee),
      numbered as(select *,row_number() over() as n from people)
     insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_local,scheduled_at,time_zone)
     select $1,gen_random_uuid(),p.id,p.id,k.kind,'Work',p.assignee,p.assignee,x.t,x.t at time zone 'Europe/Rome','Europe/Rome'
       from generate_series(1,20500) i join numbered p on p.n=1+i%2000
       cross join lateral(select case when i%10=0 then 'task' else 'call' end as kind) k
       cross join lateral(select case when i<=500 then $4::date+time '08:00'+make_interval(mins=>i)
         else $4::date-21+(i%42)+time '09:00'+make_interval(mins=>i%600) end as t) x`,
    [COMPANY, milano, giulia.id, on],
  );
  // Sara reads one contact in twenty.
  await admin.query(
    "update weft.contacts set assignee=$1 where name like 'Client %' and right(name,2) in('00','20','40','60','80')",
    [sara.id],
  );
  await admin.query("analyze");
  const from = day(-20);
  const to = day(21);
  // The bound looks at the best turn of each read: other work of the computer slows the median.
  let slowestBest = 0;
  const measure = async (read: () => Promise<unknown>) => {
    const times: number[] = [];
    for (let turn = 0; turn < 5; turn++) {
      const start = performance.now();
      await read();
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    slowestBest = Math.max(slowestBest, times[0] ?? 0);
    return Math.round(times[2] ?? 0);
  };
  const results: Record<string, number> = {};
  for (const [name, who] of [
    ["manager", giulia],
    ["seller", sara],
  ] as const)
    for (const shop of [milano, null]) {
      const label = `${name} ${shop ? "shop" : "own"}`;
      results[`${label} day`] = await measure(() => agenda(who, on, shop));
      results[`${label} late`] = await measure(() => late(who, shop));
      results[`${label} marks`] = await measure(() => days(who, from, to, shop));
    }
  console.info("shop agenda, milliseconds", results);
  const page = await agenda(giulia, on, milano);
  expect(page.rows).toHaveLength(50);
  // The next page goes on after the row of a colleague.
  const next = await readAgenda(business, COMPANY, giulia, on, page.next, milano);
  expect(next.rows, "next page").toHaveLength(50);
  expect(next.rows[0]?.id, "next page").not.toBe(page.rows[0]?.id);
  expect((next.rows[0]?.startsAt ?? "") > (page.rows[49]?.startsAt ?? ""), "next page").toBe(true);
  expect(slowestBest, "slow").toBeLessThan(1500);
}, 120_000);
