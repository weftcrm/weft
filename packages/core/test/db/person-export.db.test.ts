// SPDX-License-Identifier: AGPL-3.0-only
// The records of the plugins in the export of one person: what the card shows of them, what stays
// out and is named, and nothing of anybody else. The people and the shop are fictional.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createContact } from "../../src/contacts.ts";
import { mergeContacts } from "../../src/duplicates.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createOwner,
  createSite,
  installPlugin,
  issueInstallCode,
  personRights,
  RUNTIME_ROLE,
  withCompany,
} from "../../src/index.ts";
import type { ExportedPluginType } from "../../src/rights.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

const company = randomUUID();
const ID = "com.example.rugs";
const FITTING = "rugs.fitting";
const VISIT = "rugs.visit";
const NOTE = "rugs.note";
let db: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let site: string;
let plugin: string;

const said = (en: string, it = en) => ({ en, it });
const fitting = {
  resource: FITTING,
  title: said("Rug fitting", "Prova del tappeto"),
  owner: "client",
  fields: [
    { path: "at", name: said("Date", "Data"), kind: "date" as const },
    { path: "room", name: said("Room", "Stanza"), values: { living: said("Living room") } },
    { path: "width", name: said("Width", "Larghezza"), unit: "cm" },
    { path: "partnerWish", name: said("Wish"), owner: "partner" },
    { path: "left", name: said("Left side"), when: { path: "side", is: "left" } },
    { path: "trials[].seconds", name: said("Seconds"), owner: "trials[].who" },
    { path: "trials[].tags[]", name: said("Tag"), owner: "trials[].who" },
  ],
  withheld: [
    { path: "client", as: "technical" as const },
    { path: "partner", as: "technical" as const },
    { path: "side", as: "technical" as const },
    { path: "trials[].who", as: "technical" as const },
    { path: "operator", as: "staff" as const },
    { path: "score", as: "company" as const, name: said("Score"), why: said("It sorts the rugs.") },
  ],
  kept: said("The guarantee lasts two years."),
};
const visit = {
  resource: VISIT,
  title: said("Visit"),
  fields: [{ path: "seen", name: said("Seen") }],
  withheld: [{ path: "code", as: "technical" as const }],
  kept: said("Our books."),
};

function card(records: object[] | null = [fitting, visit], version = "1.0.0") {
  const { data, ...rest } = sampleConsentCard();
  return JSON.stringify({
    ...rest,
    id: ID,
    version,
    data: {
      ...data,
      adds: {
        ...data.adds,
        recordTypes: [VISIT, NOTE],
        companyRecordTypes: [...data.adds.companyRecordTypes, FITTING],
      },
      ...(records && { personExport: { version: 1, records } }),
    },
  });
}

async function person(name: string, siteId = site) {
  return createContact(business, company, owner, { kind: "person", name, siteId });
}

async function link(record: string, ...subjects: string[]) {
  for (const subject of subjects)
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       values ($1,'plugin',$2,$3,'plugin','restricted',true)`,
      [company, record, subject],
    );
}

/** A record of the company type, linked to these people. Its key and its label hold a name. */
async function fit(value: object, ...subjects: string[]) {
  const id = (
    await admin.query<{ id: string }>(
      `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
       values ($1,$2,$3,'KEY-'||gen_random_uuid(),'LABEL-SECRET',$4) returning id`,
      [company, plugin, FITTING, JSON.stringify(value)],
    )
  ).rows[0]!.id;
  await link(id, ...subjects);
  return id;
}

async function note(contact: string, value: unknown, resource = VISIT) {
  return (
    await admin.query<{ id: string }>(
      `insert into weft.plugin_data(company_id,plugin,resource,record_key,label,value,contact_id)
       values ($1,$2,$3,'KEY-'||gen_random_uuid(),'LABEL-SECRET',$4,$5) returning id`,
      [company, plugin, resource, JSON.stringify(value), contact],
    )
  ).rows[0]!.id;
}

async function exported(subject: string) {
  const result = await personRights(business, company, owner, subject, "export");
  if (!result || !("data" in result)) throw Error("no export");
  const types = (result.data as { plugins: ExportedPluginType[] }).plugins;
  const all = JSON.stringify(types);
  expect(all).not.toMatch(/KEY-|LABEL-SECRET/);
  const type = (resource: string) => {
    const found = types.find((item) => item.type === resource);
    return (
      found && {
        check: found.check,
        // The names in place of the positions.
        records: found.records.map((record) =>
          record.groups.map((group) =>
            group.map(({ f, v }) => [found.entry?.fields[f]?.name.en, v]),
          ),
        ),
        company: found.records.flatMap((record) => record.company),
      }
    );
  };
  return { review: result.review, all, types, type };
}

beforeAll(async () => {
  db = await createTestDatabase();
  const runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  admin = await db.connect("admin");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const id = await createOwner(
    runtime,
    company,
    { code: await issueInstallCode(runtime, company), name: "Marco", email: "marco@example.test" },
    async () => "hash-of-the-fixture-password",
  );
  owner = {
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  };
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  site = await createSite(business, company, owner, "Milano");
  expect(await installPlugin(business, company, owner, card())).toEqual({ answer: "installed" });
  plugin = (await admin.query<{ id: string }>("select id from weft.plugins")).rows[0]!.id;
}, 90_000);
afterAll(async () => db?.drop());

it("shows every declared value of one person, in the order of the card, without a review", async () => {
  const anna = await person("Anna");
  expect(await exported(anna)).toMatchObject({ review: false, types: [] });
  await fit(
    {
      client: anna,
      partner: null,
      at: "2026-12-02T10:15:00+01:00",
      room: "living",
      width: 160,
      side: "left",
      left: true,
      operator: "STAFF-NAME",
      trials: [
        { who: anna, seconds: 12, tags: ["soft", "warm"] },
        { who: anna, seconds: 9, tags: [] },
      ],
    },
    anna,
  );
  await note(anna, { seen: "Red rug", code: "TECH-1" });
  const { review, all, type } = await exported(anna);
  expect(review).toBe(false);
  expect(type(FITTING)).toEqual({
    check: false,
    company: [],
    records: [
      [
        [
          ["Date", "2026-12-02T10:15:00+01:00"],
          ["Room", "living"],
          ["Width", 160],
          ["Left side", true],
        ],
        [
          ["Seconds", 12],
          ["Tag", "soft"],
          ["Tag", "warm"],
        ],
        [["Seconds", 9]],
      ],
    ],
  });
  expect(type(VISIT)?.records).toEqual([[[["Seen", "Red rug"]]]]);
  for (const hidden of ["STAFF-NAME", "TECH-1", anna]) expect(all).not.toContain(hidden);
}, 60_000);

it("gives each person of a shared record only their part, and says nothing of the other", async () => {
  const [bruno, carla] = [await person("Bruno"), await person("Carla")];
  await fit(
    {
      client: bruno,
      partner: carla,
      at: "2026-01-02",
      width: 111,
      partnerWish: "CARLA-WISH",
      side: "right",
      left: "RIGHT-IS-NOT-HIS",
      trials: [
        { who: carla, seconds: 777, tags: ["CARLA-TAG"] },
        { who: bruno, seconds: 5, tags: ["BRUNO-TAG"] },
      ],
    },
    bruno,
    carla,
  );
  const his = await exported(bruno);
  expect(his.review).toBe(false);
  expect(his.type(FITTING)?.records).toEqual([
    [
      [
        ["Date", "2026-01-02"],
        ["Width", 111],
      ],
      // The first trial is not his. Nothing here says that there was one.
      [
        ["Seconds", 5],
        ["Tag", "BRUNO-TAG"],
      ],
    ],
  ]);
  expect(his.all).not.toMatch(/"p"|"n"|"none"/);
  for (const other of ["CARLA", "777", "RIGHT-IS", carla, bruno])
    expect(his.all).not.toContain(other);
  const hers = await exported(carla);
  expect(hers.review).toBe(false);
  expect(hers.type(FITTING)?.records).toEqual([
    [
      [["Wish", "CARLA-WISH"]],
      [
        ["Seconds", 777],
        ["Tag", "CARLA-TAG"],
      ],
    ],
  ]);
  for (const other of ["BRUNO", "111", "2026-01-02", bruno]) expect(hers.all).not.toContain(other);
  // A record in which all is the other's gives nothing, not even its type.
  const dario = await person("Dario");
  await fit({ client: carla, width: 222 }, carla, dario);
  expect(await exported(dario)).toMatchObject({ review: false, types: [] });
  // One that only names the person, without a link: the part that the card gives them is theirs.
  const elsa = await person("Elsa");
  await fit({ client: carla, partner: elsa, width: 333, partnerWish: "ELSA-WISH" }, carla);
  const named = await exported(elsa);
  expect(named.type(FITTING)?.records).toEqual([[[["Wish", "ELSA-WISH"]]]]);
  expect(named.all).not.toContain("333");
}, 60_000);

it("names what the company keeps out, and asks a person to confirm it", async () => {
  const [fabio, gina] = [await person("Fabio"), await person("Gina")];
  await fit({ client: fabio, width: 1, score: "SCORE-7" }, fabio, gina);
  const his = await exported(fabio);
  expect(his).toMatchObject({ review: true });
  expect(his.type(FITTING)).toMatchObject({ check: false, company: [5] });
  expect(his.all).not.toContain("SCORE-7");
  // The other person of the record does not learn that there is a score.
  expect(await exported(gina)).toMatchObject({ review: false, types: [] });
}, 60_000);

it("leaves out and names the type of each record that the card does not describe completely", async () => {
  const other = await person("Other of the bad records");
  const bad: [string, (who: string) => object, boolean?][] = [
    ["a path", (who) => ({ client: who, colour: "BAD" })],
    ["a nested path", (who) => ({ client: who, trials: [{ who, seconds: 1, extra: ["BAD"] }] })],
    ["a code", (who) => ({ client: who, room: "BAD" })],
    ["a date", (who) => ({ client: who, at: "BAD" })],
    ["a form", (who) => ({ client: who, width: { inner: "BAD" } })],
    ["a list", (who) => ({ client: who, trials: "BAD" })],
    ["an ID", (who) => ({ client: who, width: `BAD ${other}` })],
    ["a condition without a text", (who) => ({ client: who, left: "BAD" })],
    ["an owner that is missing", () => ({ width: "BAD" })],
    ["an owner that is nobody here", () => ({ client: randomUUID(), width: "BAD" })],
    ["an owner that is no ID", () => ({ client: "BAD", width: 1 })],
    ["a value alone", () => "BAD" as unknown as object],
  ];
  for (const [name, value] of bad) {
    const who = await person(`Bad ${name}`);
    await fit(value(who), who, other);
    await fit({ client: who, width: 42 }, who);
    const result = await exported(who);
    expect(result, name).toMatchObject({ review: true });
    // The good record of the same type is still there.
    expect(result.type(FITTING), name).toMatchObject({ check: true, records: [[[["Width", 42]]]] });
    expect(result.all, name).not.toContain("BAD");
    expect(result.all, name).not.toContain(other);
  }
  // A type of which the card says nothing.
  const who = await person("Undeclared");
  await note(who, "BAD", NOTE);
  const result = await exported(who);
  expect(result).toMatchObject({
    review: true,
    types: [{ plugin: ID, type: NOTE, entry: null, check: true, records: [] }],
  });
  expect(result.all).not.toContain("BAD");
}, 90_000);

it("waits for a person when it cannot tell whose a record is, or may not show it", async () => {
  const waits = async (who: string, name: string, resource = VISIT) => {
    const result = await exported(who);
    expect(result, name).toMatchObject({ review: true });
    expect(result.type(resource), name).toMatchObject({ check: true, records: [] });
    expect(result.all, name).not.toContain("WAITS");
  };
  const partner = await person("Partner who waits");
  // No owner in the card, and two people.
  const shared = await person("Shared");
  await link(await note(shared, { seen: "WAITS" }), partner);
  await waits(shared, "shared");
  // A link that ended.
  const ended = await person("Ended");
  const past = await note(ended, { seen: "WAITS" });
  await link(past, ended);
  await admin.query("update weft.record_subjects set ended_at=now() where record_id=$1", [past]);
  await waits(ended, "ended");
  // A person at a site that this owner does not see.
  const far = await person("Far", await createSite(business, company, owner, "Torino"));
  const near = await person("Near");
  await fit({ client: near, partner: far, width: "WAITS" }, near, far);
  expect((await exported(near)).type(FITTING)).toMatchObject({ check: false });
  await admin.query(
    "delete from weft.user_sites where user_id=$1 and site_id=(select site_id from weft.contacts where id=$2)",
    [owner.id, far],
  );
  await waits(near, "site", FITTING);
  // An item that an erasure has not settled.
  const erased = await person("Erased");
  const item = await note(erased, { seen: "WAITS" });
  await admin.query(
    `with e as (insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
       values ($1,$2,$3,'Rugs','suggestions','withdrawal','review') returning id)
     insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,outcome,reason)
       select $1,id,'record',$4,$5,'review','shared' from e`,
    [company, erased, plugin, item, VISIT],
  );
  await waits(erased, "erasure");
  // Too many records: none of them, and no cut that nobody notices.
  const many = await person("Many");
  await admin.query(
    `insert into weft.plugin_data(company_id,plugin,resource,record_key,label,value,contact_id)
     select $1,$2,$3,'many-'||n,'Sample','{"seen":"WAITS"}',$4 from generate_series(1,1001) n`,
    [company, plugin, VISIT, many],
  );
  await waits(many, "many");
  await admin.query("delete from weft.plugin_data where record_key='many-1'");
  const all = await exported(many);
  expect(all.review).toBe(false);
  expect(all.type(VISIT)?.records).toHaveLength(1000);
}, 90_000);

it("counts merged contacts as one person", async () => {
  const [kept, absorbed] = [await person("Ivo"), await person("Ivo again")];
  await fit({ client: absorbed, partner: kept, width: 7, partnerWish: "mine too" }, absorbed, kept);
  await mergeContacts(business, company, owner, kept, absorbed);
  const result = await exported(kept);
  expect(result.review).toBe(false);
  expect(result.type(FITTING)?.records).toEqual([
    [
      [
        ["Width", 7],
        ["Wish", "mine too"],
      ],
    ],
  ]);
}, 60_000);

it("asks the owner before an update hides a value, and works with the plugin off or removed", async () => {
  const who = await person("Luisa");
  await note(who, { seen: "Blue rug" });
  const change = (records: object[] | null, accept = false) =>
    withCompany(business, company, async (client) => {
      await client.query("select 1");
    }).then(async () => {
      await admin.query("begin");
      try {
        if (accept)
          await admin.query(
            "insert into weft.purpose_weaker_accepts(company_id,plugin_id,xact) values($1,$2,pg_current_xact_id())",
            [company, ID],
          );
        await admin.query("update weft.plugins set manifest=$2 where id=$1", [
          plugin,
          card(records, "1.1.0"),
        ]);
        await admin.query("commit");
        return "changed";
      } catch (error) {
        await admin.query("rollback");
        return (error as { code?: string }).code;
      }
    });
  const less = { ...visit, fields: [], withheld: [{ path: "seen", as: "technical" }] };
  for (const hides of [
    null,
    [fitting],
    [fitting, less],
    [fitting, { ...visit, owner: "client" }],
    [fitting, { ...visit, fields: [{ ...visit.fields[0], when: { path: "code", is: "a" } }] }],
  ])
    expect(await change(hides), JSON.stringify(hides)).toBe("WPE01");
  expect(
    await change([
      { ...visit, fields: [...visit.fields, { path: "more", name: said("More") }] },
      fitting,
    ]),
  ).toBe("changed");
  for (const operation of ["disable", "uninstall"] as const) {
    await changePlugin(business, company, owner, operation, ID);
    expect((await exported(who)).type(VISIT)?.records, operation).toEqual([
      [[["Seen", "Blue rug"]]],
    ]);
  }
  expect(await change(null, true)).toBe("changed");
  expect(await exported(who)).toMatchObject({
    review: true,
    types: [{ entry: null, check: true }],
  });
}, 60_000);

it("says that the records are missing when the database is one version older", async () => {
  const who = await person("Older");
  const body = (
    await admin.query<{ d: string }>(
      "select pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure) d",
    )
  ).rows[0]!.d;
  const added = /'plugins',plugins->'types',\s*'holders',weft\.holder_export\(visible,viewer\),/;
  expect(body).toMatch(added);
  await admin.query(body.replace(added, ""));
  const result = await personRights(business, company, owner, who, "export");
  expect(result).toMatchObject({ data: { plugins: null, holders: null } });
  await admin.query(body);
}, 60_000);
