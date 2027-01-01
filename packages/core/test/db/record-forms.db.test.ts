// SPDX-License-Identifier: AGPL-3.0-only
// The records of a type as people fill them in: the search, the save that names what it started
// from, and the links that a person may see only at one end. The people are fictional.

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionDeniedError,
  BUSINESS_ROLE,
  createContact,
  createCustomRole,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  type RecordCommand,
  RecordInputError,
  RUNTIME_ROLE,
  readContractRecord,
  readRecordForm,
  readRecordHistory,
  readRecordTypes,
  readRoles,
  searchAuditActor,
  searchContractRecords,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  withCompany,
  writeRecordContract,
} from "../../src/index.ts";
import { readFieldSchema, valueProblem } from "../../src/record-schema.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const subject = { type: "string", title: "Oggetto", minLength: 1 };
const area = { type: "string", title: "Area", enum: ["Bagno", "Cucina"] };
const duration = { type: "number", title: "Durata" };
const schema = (properties: object, required: string[] = []) =>
  JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
/** Sells in Milano: reads her own records. */
let giulia: WebActor;
/** Runs Milano: reads every record of the site. */
let paolo: WebActor;
/** Reads and links the records of Milano only. */
let livia: WebActor;
let milano: string;
let torino: string;
let customer: string;
let visit: string;
let first: string;
let second: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = new pg.Pool({ connectionString: db.urlFor(BUSINESS_ROLE) });
  const runtime = new pg.Pool({ connectionString: db.urlFor(RUNTIME_ROLE) });
  admin = await db.connect("admin");
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(db, id) },
  });
  const hash = async () => "hash-of-a-fixture-password";
  try {
    await withCompany(runtime, company, (c) =>
      c.query("insert into weft.companies (id,name) values ($1,'Bottega Esempio')", [company]),
    );
    const code = await issueInstallCode(runtime, company);
    const marco = { code, name: "Marco", email: "marco@example.test" };
    owner = await actor(await createOwner(runtime, company, marco, hash));
    milano = await createSite(pool, company, owner, "Milano");
    torino = await createSite(pool, company, owner, "Torino");
    const roles = await readRoles(pool, company, owner);
    const personWith = async (name: string, role: string | undefined) => {
      if (!role) throw new Error("Missing fixture role");
      const email = `${name.toLowerCase()}@example.test`;
      const id = await createPerson(pool, company, owner, { name, email }, hash);
      await setPersonRoles(pool, company, owner, id, [role]);
      await setPersonSites(pool, company, owner, id, [milano]);
      return actor(id);
    };
    const ready = (key: string) => roles.find((r) => r.readyKey === key)?.id;
    giulia = await personWith("Giulia", ready("sales"));
    paolo = await personWith("Paolo", ready("site_manager"));
    const links = await createCustomRole(pool, company, owner, {
      name: "Collegamenti di sede",
      required: false,
      bundles: [{ resource: "contact", operation: "read", fields: ["name"], scope: "site" }],
    } as never);
    livia = await personWith("Livia", links);
    await admin.query(
      `insert into weft.role_grants (company_id,role_id,resource,operation,fields,scope)
       values ($1,$2,'record_type','read','{schema}','all'),($1,$2,'record','read','{data,links}','all'),
              ($1,$2,'record','update','{data,links}','all')`,
      [company, links],
    );
    customer = await createContact(pool, company, owner, {
      kind: "person",
      name: "Persona riservata",
      siteId: milano,
    } as never);
    visit = await write({
      operation: "define",
      name: "Visita",
      schema: schema({ area, subject }, ["subject"]),
    });
    first = await tip(visit);
    await write({
      operation: "publish",
      target: visit,
      schema: schema({ area, subject, duration }, ["subject"]),
    });
    second = await tip(visit);
  } finally {
    await runtime.end();
  }
});

afterAll(async () => {
  await pool?.end();
  await admin?.end();
  await db?.drop();
});

const write = (request: RecordCommand, who = owner) =>
  writeRecordContract(pool, company, who, request);
const create = (data: object, who = owner, siteId = milano, versionId = first) =>
  write({ operation: "create", versionId, siteId, data: JSON.stringify(data) }, who);
const form = (id: string, who = owner) => readRecordForm(pool, company, who, id);
const search = (text: string, who = owner, more: { after?: string; link?: string } = {}) =>
  searchContractRecords(pool, company, who, visit, { text, ...more });
const found = async (text: string, who = owner, more = {}) =>
  (await search(text, who, more))?.rows.map(({ id }) => id);
const history = async (id: string, who = owner) =>
  (await readRecordHistory(pool, company, who, "record", id))?.rows.map((row) => row.action);
async function tip(type: string) {
  const version = (await readRecordTypes(pool, company, owner, type))?.selected?.versions[0];
  if (!version) throw new Error("Missing version");
  return version.id;
}
/** A record about a contact of the owner that says nothing of its kind: only the assignee reads it. */
const reserved = (text: string) =>
  write({
    operation: "create",
    versionId: first,
    siteId: milano,
    data: JSON.stringify({ subject: text }),
    policy: { subjects: [customer] },
  });

it("finds the records of a type past the first page and tells nothing about the others", async () => {
  // 120 records match. Giulia may read 60 of them, half in each version.
  const hers: string[] = [];
  for (let n = 0; n < 60; n++) {
    const version = n % 2 ? first : second;
    hers.push(
      await create({ subject: `Sopralluogo ${n}`, area: "Bagno" }, giulia, milano, version),
    );
    await create(
      { subject: `Sopralluogo riservato ${n}` },
      owner,
      n % 2 ? milano : torino,
      version,
    );
  }
  const all: string[] = [];
  let after: string | undefined;
  for (const size of [50, 10]) {
    const page = await search("sopralluogo", giulia, after ? { after } : {});
    expect(Object.keys(page ?? {}).sort()).toEqual(["next", "partial", "rows"]);
    expect(page?.partial).toBe(false);
    expect(page?.rows).toHaveLength(size);
    for (const row of page?.rows ?? []) expect(row.label).toMatch(/^Sopralluogo \d+$/);
    all.push(...(page?.rows ?? []).map(({ id }) => id));
    after = page?.next ?? undefined;
  }
  expect(after).toBeUndefined();
  expect(all).toEqual([...hers].sort());

  // A text of hidden records and one that nobody wrote have the same answer, from any position.
  const nothing = { rows: [], next: null, partial: false };
  expect(await search("riservato", giulia)).toEqual(nothing);
  expect(await search("mai scritto", giulia)).toEqual(nothing);
  expect((await found("riservato"))?.length).toBe(50);
  const [hidden = ""] = (await found("riservato")) ?? [];
  const rest = [...hers].sort().filter((id) => id > hidden);
  expect(await found("sopralluogo", giulia, { after: hidden })).toEqual(rest.slice(0, 50));
  expect((await found("riservato", paolo))?.length).toBe(30);

  // Values are searched, names of fields are not. % and _ are plain characters.
  const odd = await create({ subject: "Sconto 100%", duration: 12.5 }, giulia, milano, second);
  for (const text of ["SCONTO", " 100% ", "12,5", "12.5"])
    expect(await found(text, giulia)).toEqual([odd]);
  for (const text of ["subject", "Oggetto", "1_0%", "duration"])
    expect(await found(text)).toEqual([]);

  // A type that does not exist, and a person who loses the site.
  expect(await searchContractRecords(pool, company, giulia, randomUUID())).toBeNull();
  await setPersonSites(pool, company, owner, giulia.id, []);
  expect(await search("", giulia)).toEqual(nothing);
  await setPersonSites(pool, company, owner, giulia.id, [milano]);
});

it("saves only over the record it started from and keeps the fields of its version", async () => {
  const record = await create({ subject: "Prima" }, giulia);
  const seen = await form(record, giulia);
  expect(seen).toMatchObject({ version: 1, site: "Milano", edit: true, linked: [] });
  const save = (data: object, expectedRevision: string | undefined, who = giulia) =>
    write(
      {
        operation: "change",
        target: record,
        data: JSON.stringify(data),
        ...(expectedRevision !== undefined && { expectedRevision }),
      },
      who,
    );
  await save({ subject: "Del titolare" }, seen?.revision, owner);
  await expect(save({ subject: "Mia" }, seen?.revision)).rejects.toEqual(
    new RecordInputError("conflict"),
  );
  await expect(save({ subject: "Mia" }, "")).rejects.toEqual(new RecordInputError("conflict"));
  expect(JSON.parse((await form(record))?.data ?? "")).toEqual({ subject: "Del titolare" });

  const now = await form(record, giulia);
  await save({ subject: "Mia", area: "Cucina" }, now?.revision);
  const later = await form(record, giulia);
  expect(later).toMatchObject({ version: 1, versionId: first });
  // The field of version 2 is not one of this record.
  await expect(save({ subject: "Mia", duration: 1 }, later?.revision)).rejects.toEqual(
    new RecordInputError("data"),
  );
  // The previous program sends no revision.
  await save({ subject: "Senza revisione" }, undefined);

  // Two saves from the same record at once: one is kept.
  const start = (await form(record))?.revision;
  const both = await Promise.allSettled([
    save({ subject: "Una" }, start),
    save({ subject: "Due" }, start, owner),
  ]);
  expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);

  // Access withdrawn while the form was open. The refusal is the one of a record that is not there.
  const open = (await form(record, giulia))?.revision;
  await setPersonSites(pool, company, owner, giulia.id, []);
  for (const revision of [open, "", undefined])
    await expect(save({ subject: "Tardi" }, revision)).rejects.toBeInstanceOf(ActionDeniedError);
  expect(await form(record, giulia)).toBeNull();
  await setPersonSites(pool, company, owner, giulia.id, [milano]);
});

it("hides a link from who reads one end, in the record, the history, the search and the errors", async () => {
  const near = await create({ subject: "Vicina" });
  const far = await reserved("Lontana");
  await write({ operation: "link", target: near, otherId: far });
  expect((await form(near))?.linked).toEqual([{ id: far, type: "Visita", label: "Lontana" }]);
  expect((await form(far))?.linked).toEqual([{ id: near, type: "Visita", label: "Vicina" }]);

  const alone = await create({ subject: "Sola" });
  const shape = async (id: string, who: WebActor) => {
    const { id: _, data: __, revision: ___, label: ____, ...rest } = (await form(id, who)) ?? {};
    return rest;
  };
  for (const who of [paolo, livia]) {
    expect(await form(far, who)).toBeNull();
    expect(await shape(near, who)).toEqual(await shape(alone, who));
    expect((await readContractRecord(pool, company, who, near))?.links).toEqual([]);
    expect(await history(near, who)).toEqual(["core.record.created"]);
    expect(await found("Lontana", who, { link: near })).toEqual([]);
  }

  // The answer is one for a hidden record, linked or not, and for one that does not exist.
  const other = await reserved("Altra riservata");
  for (const operation of ["link", "unlink"] as const)
    for (const otherId of [far, other, randomUUID()]) {
      const refusal = await write({ operation, target: near, otherId }, livia).catch((e) => e);
      expect(refusal).toBeInstanceOf(ActionDeniedError);
      expect(refusal.message).not.toContain(otherId);
    }

  // Livia sees her own attempts. Nobody else learns that somebody tried to remove a link.
  await expect(write({ operation: "unlink", target: near, otherId: alone })).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  expect(await history(near, paolo)).toEqual(["core.record.created"]);
  const said = await searchAuditActor(pool, company, owner, owner.id, "Verifica dei tentativi");
  expect(JSON.stringify(said)).toContain("core.record.link_removed");

  // A record that is full of hidden links takes one more from who sees none of them.
  for (let n = 0; n < 31; n++) {
    const hidden = await reserved(`Nascosta ${n}`);
    await write({ operation: "link", target: near, otherId: hidden });
  }
  await expect(write({ operation: "link", target: near, otherId: alone })).rejects.toEqual(
    new RecordInputError("limit"),
  );
  expect(await found("Sola", livia, { link: near })).toEqual([alone]);
  await write({ operation: "link", target: near, otherId: alone }, livia);
  expect((await form(near, livia))?.linked.map(({ id }) => id)).toEqual([alone]);
  expect(await found("Sola", livia, { link: near })).toEqual([]);

  // Her undo goes through too, there and back.
  for (const linked of [[], [alone]]) {
    const page = await readRecordHistory(pool, company, livia, "record", near);
    const row = page?.rows.find(({ action, canUndo }) => canUndo && action.includes("link_"));
    await undoHistory(pool, company, livia, "record", near, row?.id ?? "");
    expect((await form(near, livia))?.linked.map(({ id }) => id)).toEqual(linked);
  }
  // Who may not link records is offered none.
  expect(await found("", paolo, { link: near })).toEqual([]);
});

/** Copies a record with its subjects, as many times as asked. */
const copies = async (record: string, count: number) => {
  await admin.query(
    `with r as (insert into weft.records (company_id,id,version_id,site_id,assignee,data)
       select company_id,gen_random_uuid(),version_id,site_id,assignee,data
         from weft.records cross join generate_series(1,$2::integer) where id=$1 returning id)
     insert into weft.record_subjects
       select (jsonb_populate_record(s,jsonb_build_object('id',gen_random_uuid(),'record_id',r.id))).*
         from r cross join weft.record_subjects s where s.record_id=$1`,
    [record, count],
  );
};

it("does the same work whatever the hidden records say, and stops after 1,000 of them", async () => {
  const type = await write({
    operation: "define",
    name: "Rilievo",
    schema: schema({ subject }, ["subject"]),
  });
  const version = await tip(type);
  const hidden = await write({
    operation: "create",
    versionId: version,
    siteId: milano,
    data: '{"subject":"Segreto"}',
    policy: { subjects: [customer] },
  });
  await copies(hidden, 2_499);
  const shown = await create({ subject: "Leggibile" }, owner, milano, version);
  await admin.query(`alter database ${db.name} set track_functions = 'all'`);
  const counted = new pg.Pool({ connectionString: db.urlFor(BUSINESS_ROLE), max: 1 });
  const look = async (text: string, after: string | null = null) => {
    await admin.query("select pg_stat_reset()");
    const page = await searchContractRecords(counted, company, paolo, type, { text, after });
    const calls = async () => {
      const { rows } = await admin.query(
        "select funcname,calls::integer from pg_stat_user_functions where funcname in ('record_search','contract_fields','record_has_text','subjects_visible')",
      );
      return Object.fromEntries(rows.map((row) => [row.funcname, row.calls]));
    };
    await expect
      .poll(
        async () => {
          await counted.query("select 1");
          return (await calls()).record_search;
        },
        { timeout: 10_000, interval: 200 },
      )
      .toBe(1);
    return { page, calls: await calls() };
  };
  try {
    const present = await look("segreto");
    expect(present.page).toMatchObject({ rows: [], partial: true });
    // One check for the type and one for each record, and no text of a hidden record is read.
    expect(present.calls.contract_fields).toBe(1_001);
    expect(present.calls.subjects_visible).toBe(1_000);
    expect(present.calls.record_has_text ?? 0).toBeLessThanOrEqual(1);
    const absent = await look("mai scritto");
    expect(absent).toEqual(present);

    // The position after a stop is not the ID of a record. From there nothing is lost.
    const stops: string[] = [];
    const rows: string[] = [];
    let after: string | null = null;
    do {
      const { page } = await look("", after);
      rows.push(...(page?.rows ?? []).map(({ id }) => id));
      after = page?.next ?? null;
      if (after) stops.push(after);
    } while (after);
    expect(rows).toEqual([shown]);
    expect(stops).toHaveLength(2);
    const known = await admin.query("select from weft.records where id = any($1)", [stops]);
    expect(known.rowCount).toBe(0);
  } finally {
    await counted.end();
  }
}, 60_000);

it("reads the links of a record 32 at a time and says only that the person may read others", async () => {
  const center = await create({ subject: "Centro" });
  const add = async (subject: string, count: number, policy = {}) => {
    const one = await write({
      operation: "create",
      versionId: first,
      siteId: milano,
      data: JSON.stringify({ subject }),
      ...policy,
    });
    await copies(one, count - 1);
    await admin.query(
      `insert into weft.record_links (company_id,first_id,second_id)
       select company_id,least(id,$1::uuid),greatest(id,$1::uuid) from weft.records
        where data->>'subject' = $2`,
      [center, subject],
    );
  };
  await add("Collegata", 70);
  const pages = async (who: WebActor) => {
    const sizes: number[] = [];
    const ids: string[] = [];
    let links: string | null = null;
    do {
      const page = await readRecordForm(pool, company, who, center, links);
      expect(JSON.parse(page?.data ?? "")).toEqual({ subject: "Centro" });
      expect(page?.linked.map(({ id }) => id).sort()).toEqual(page?.links);
      sizes.push(page?.links.length ?? 0);
      ids.push(...(page?.links ?? []));
      links = page?.linksNext ?? null;
    } while (links);
    // The function of the previous program still gives every link at once, without a position.
    const whole = await readContractRecord(pool, company, who, center);
    expect(whole?.links).toEqual(ids);
    expect(whole).not.toHaveProperty("linksNext");
    return sizes;
  };
  const before = await pages(paolo);
  expect(before).toEqual([32, 32, 6]);
  await add("Collegata riservata", 40, { policy: { subjects: [customer] } });
  expect(await pages(paolo)).toEqual(before);
  expect(await pages(owner)).toEqual([32, 32, 32, 14]);
}, 30_000);

it("names the part of a value that the database refuses, and only then", async () => {
  const parts = {
    type: "object",
    title: "Dettaglio",
    properties: {
      qty: { type: "number", minimum: 0, maximum: 9.5 },
      righe: { type: "array", minItems: 1, maxItems: 2, items: { type: "integer", minimum: 1 } },
      nome: { type: "string", minLength: 2, maxLength: 3 },
      tipo: { type: "string", enum: ["a", "b"] },
      ok: { type: "boolean" },
      vuoto: { type: "null" },
    },
    required: ["qty"],
    additionalProperties: false,
  };
  const limits = (await readRecordTypes(pool, company, owner))?.limits;
  if (!limits) throw new Error("Missing limits");
  const definition = readFieldSchema(JSON.stringify(parts), limits);
  for (const [raw, code, path] of [
    ['{"qty":"lettere"}', "type", ["qty"]],
    ['{"qty":null}', "type", ["qty"]],
    ["[]", "type", []],
    ["{}", "required", ["qty"]],
    ['{"qty":1,"altro":2}', "unknown", ["altro"]],
    ['{"qty":-0.5}', "min", ["qty"]],
    ['{"qty":9.50000000000001}', "max", ["qty"]],
    ['{"qty":1,"righe":[3,0]}', "min", ["righe", 1]],
    ['{"qty":1,"righe":[3,"a"]}', "type", ["righe", 1]],
    ['{"qty":1,"righe":[1.5]}', "integer", ["righe", 0]],
    ['{"qty":1,"righe":[]}', "few", ["righe"]],
    ['{"qty":1,"righe":[1,2,3]}', "many", ["righe"]],
    ['{"qty":1,"nome":"a\\u0007"}', "short", ["nome"]],
    ['{"qty":1,"nome":"abcd"}', "long", ["nome"]],
    ['{"qty":1,"tipo":"c"}', "option", ["tipo"]],
    ['{"qty":1,"ok":"true"}', "type", ["ok"]],
    ['{"qty":1,"vuoto":0}', "type", ["vuoto"]],
    ['{"qty":9.5,"righe":[1.0,2e1],"nome":"è🙂","tipo":"b","ok":false,"vuoto":null}', null, null],
    ['{"qty":0}', null, null],
  ] as const) {
    const problem = valueProblem(definition, raw, limits);
    expect(problem && [problem.code, problem.path], raw).toEqual(code && [code, path]);
    const { rows } = await admin.query(
      "select weft.record_schema_matches($1::jsonb,weft.record_clean_json($2::jsonb,1)) as fits",
      [JSON.stringify(parts), raw],
    );
    expect(rows[0].fits, raw).toBe(problem === null);
  }
});
