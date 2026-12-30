// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  BUSINESS_ROLE,
  createCustomRole,
  createOwner,
  createPerson,
  createSite,
  installOfficialPlugin,
  issueInstallCode,
  listContractRecords,
  MIGRATOR_ROLE,
  type RecordCommand,
  RecordInputError,
  RUNTIME_ROLE,
  readContractRecord,
  readRecordHistory,
  readRecordTypeDraft,
  readRecordTypes,
  readRoles,
  searchAuditActor,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  withCompany,
  writeRecordContract,
} from "../../src/index.ts";
import { cleanRecordName, recordNameKey } from "../../src/record-json.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const subject = { type: "string", title: "Oggetto", minLength: 1 };
const duration = { type: "number", title: "Durata" };
const schema = (properties: object, required?: string[]) =>
  JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    additionalProperties: false,
    ...(required && { required }),
  });
const FIRST = schema({ subject }, ["subject"]);
const SECOND = schema({ subject, duration }, ["subject"]);

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
/** Reads contacts and records but no record type. */
let nadia: WebActor;
let milano: string;
/** Made by the program of before the migration. */
let older: { twins: string[]; dotted: string; hidden: string; record: string };

beforeAll(async () => {
  db = await createTestDatabase({ migrate: false });
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  const before = migrations.findIndex(({ name }) => name.endsWith("_record_type_drafts"));
  await migrate(migrator, migrations.slice(0, before));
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
    const sales = (await readRoles(pool, company, owner)).find((r) => r.readyKey === "sales");
    if (!sales) throw new Error("Missing fixture role");
    const personWith = async (name: string, role: string) => {
      const email = `${name.toLowerCase()}@example.test`;
      const id = await createPerson(pool, company, owner, { name, email }, hash);
      await setPersonRoles(pool, company, owner, id, [role]);
      await setPersonSites(pool, company, owner, id, [milano]);
      return actor(id);
    };
    giulia = await personWith("Giulia", sales.id);
    const contacts = await createCustomRole(pool, company, owner, {
      name: "Solo contatti",
      required: false,
      bundles: [{ resource: "contact", operation: "read", fields: ["name"], scope: "all" }],
    } as never);
    nadia = await personWith("Nadia", contacts);
    // The record grant is not offered to custom roles. Give it here, so that only the missing
    // record type grant can hide the records.
    await admin.query(
      `insert into weft.role_grants (company_id,role_id,resource,operation,fields,scope)
       values ($1,$2,'record','read','{data,links}','all'),($1,$2,'record','update','{data}','all')`,
      [company, contacts],
    );
    const twins = [await define("Sopralluogo"), await define("Sopralluogo")];
    const dotted = await define("saluti.greeting");
    const record = await create((await latest(dotted)).id, { subject: "Prima" });
    // The program of then did not look at the names of the fields.
    const hidden = await define("Titoli nascosti");
    await admin.query(
      `update weft.record_type_versions set schema = $2 where company_id = $1 and type_id = $3`,
      [
        company,
        schema({ subject, oggetto: { type: "string", title: "Og\u200egetto" } }, ["subject"]),
        hidden,
      ],
    );
    older = { twins, dotted, hidden, record };
    await migrate(migrator, migrations);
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
const define = (name: string, who = owner, definition = FIRST) =>
  write({ operation: "define", name, schema: definition }, who);
const publish = (target: string, next: string, expectedVersion?: string, who = owner) =>
  write(
    { operation: "publish", target, schema: next, ...(expectedVersion && { expectedVersion }) },
    who,
  );
const create = (versionId: string, data: object) =>
  write({ operation: "create", versionId, siteId: milano, data: JSON.stringify(data) });
const types = (who = owner, type?: string) => readRecordTypes(pool, company, who, type);
const draft = (type: string | null, who = owner) => readRecordTypeDraft(pool, company, who, type);
const history = (type: string, who = owner) =>
  readRecordHistory(pool, company, who, "record_type", type);
const undo = (type: string, fact: string) =>
  undoHistory(pool, company, owner, "record_type", type, fact);

async function latest(type: string) {
  const version = (await types(owner, type))?.selected?.versions[0];
  if (!version) throw new Error("Missing record version");
  return version;
}

async function newest(type: string) {
  const fact = (await history(type))?.rows[0];
  if (!fact) throw new Error("Missing fact");
  return fact;
}

it("publishes Visita and an optional field, and keeps the first records usable without it", async () => {
  const type = await define("Visita");
  const first = await latest(type);
  expect(first.number).toBe(1);
  await expect(create(first.id, {})).rejects.toEqual(new RecordInputError("data"));
  const record = await create(first.id, { subject: "Prima" });
  await publish(type, SECOND, first.id);
  const second = await latest(type);
  expect(second.number).toBe(2);
  await create(second.id, { subject: "Seconda", duration: 1.5 });
  await write({ operation: "change", target: record, data: '{"subject":"Prima, corretta"}' });
  expect(await readContractRecord(pool, company, owner, record)).toMatchObject({
    version: 1,
    data: '{"subject": "Prima, corretta"}',
  });
  for (const refused of [
    schema({ subject, duration: { ...duration, type: "string" } }, ["subject"]),
    schema({ subject }, ["subject"]),
    schema({ subject, duration, outcome: { type: "string" } }, ["subject", "outcome"]),
  ])
    await expect(publish(type, refused, second.id)).rejects.toEqual(
      new RecordInputError("non_additive"),
    );
  expect(await latest(type)).toEqual(second);
});

it("publishes only the first of two drafts that wait for the team lock together", async () => {
  const type = await define("Bozze concorrenti");
  const { id } = await latest(type);
  const blocker = await db.connect("admin");
  const pending: Promise<unknown>[] = [];
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    // The second schema contains the first, so only the version tells that it is an older draft.
    for (const next of [
      SECOND,
      schema({ subject, duration, outcome: { type: "string" } }, ["subject"]),
    ]) {
      pending.push(publish(type, next, id).catch((error: unknown) => error));
      await expect
        .poll(async () => {
          const { rows } = await admin.query(
            `select count(*)::int as waiting from pg_stat_activity where datname = current_database()
               and query like 'select weft.record_contract_write(%' and wait_event = 'advisory'`,
          );
          return rows[0].waiting;
        })
        .toBe(pending.length);
    }
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    await Promise.all(pending);
  }
  expect(await Promise.all(pending)).toEqual([type, new RecordInputError("conflict")]);
  expect(await latest(type)).toMatchObject({
    number: 2,
    schema: expect.not.stringMatching("outc"),
  });

  const both = await Promise.all(
    [1, 2].map(() => define("Nata due volte").catch((error: unknown) => error)),
  );
  expect(both.filter((answer) => typeof answer === "string")).toHaveLength(1);
  expect(both).toContainEqual(new RecordInputError("name_taken"));
});

it("refuses a name that is taken or has the form of a plugin type", async () => {
  await define("Città  visitata");
  const count = (await types())?.types.length;
  for (const name of ["Città visitata", " citta VISITATA ", "Cit\u200bta\u0300 visitata"])
    await expect(define(name)).rejects.toEqual(new RecordInputError("name_taken"));
  for (const name of ["bottega.visita", "Saluti.Greeting", "com.weft.after-sales", "core.record"])
    await expect(define(name)).rejects.toEqual(new RecordInputError("name_reserved"));
  for (const name of [" ", "\u200b"])
    await expect(define(name)).rejects.toEqual(new RecordInputError("name"));
  expect((await types())?.types).toHaveLength(count ?? -1);
  // Marks tell these apart, and a full stop inside a sentence is not the name of a plugin type.
  for (const name of ["か", "が", "Visita n. 2", "Dott. Rossi"]) await define(name);
});

it("saves the name that the page shows, without what nobody sees", async () => {
  const named = async (name: string) => (await types(owner, await define(name)))?.selected?.name;
  expect(await named("Parco\tSud")).toBe("Parco Sud");
  expect(await named("\u202eColle\u200e ")).toBe("Colle");
  for (const name of ["Colle", "Colle\u200e", "Col\u2066le", "Colle\u200d"])
    await expect(define(name)).rejects.toEqual(new RecordInputError("name_taken"));
  await expect(define("\u200e")).rejects.toEqual(new RecordInputError("name"));
  // Every character that one of the two functions changes, in the planes that have such characters.
  const { rows } = await admin.query<{ code: number; name: string }>(
    `select code, name from (select code, weft.record_type_name_clean('a'||chr(code)||'b') as name
       from (select generate_series(1,55295) union all select generate_series(57344,131071)
         union all select generate_series(917504,921599)) codes(code)) cleaned
      where name <> 'a'||chr(code)||'b' order by code`,
  );
  const expected: { code: number; name: string }[] = [];
  for (let code = 1; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code < 0xe000) continue;
    const name = `a${String.fromCodePoint(code)}b`;
    if (cleanRecordName(name) !== name) expected.push({ code, name: cleanRecordName(name) });
  }
  expect(rows).toEqual(expected);
  for (const name of [" a \u200b b\u2003", "\u200e\n", "👩‍🌾 Orto", "می‌خواهم"]) {
    const saved = await admin.query("select weft.record_type_name_clean($1) as name", [name]);
    expect(saved.rows[0].name).toBe(cleanRecordName(name));
  }
});

it("ignores the same combining marks as the page", async () => {
  const cases: {
    taken: string[];
    names: { name: string; issue: "name_reserved" | "name_taken" | null }[];
  } = JSON.parse(await readFile(new URL("../fixtures/record-names.json", import.meta.url), "utf8"));
  for (const name of cases.taken) await define(name).catch(() => undefined);
  for (const { name, issue } of cases.names) {
    const answer = await define(name).then(
      () => null,
      (error: RecordInputError) => error.problem,
    );
    expect([name, answer]).toEqual([name, issue]);
    const { rows } = await admin.query("select weft.record_type_name_key($1) as key", [name]);
    expect(rows[0].key).toBe(recordNameKey(name));
  }
  const { rows } = await admin.query<{ code: number }>(
    `select code from (select generate_series(1,55295) union all select generate_series(57344,131071)
       union all select generate_series(917504,921599)) codes(code)
      where weft.record_type_name_key('a'||chr(code)||'b') = 'ab' order by code`,
  );
  const ignored: number[] = [];
  for (let code = 1; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code < 0xe000) continue;
    if (recordNameKey(`a${String.fromCodePoint(code)}b`) === "ab") ignored.push(code);
  }
  expect(rows.map(({ code }) => code)).toEqual(ignored);
});

it("refuses a new field whose name has a character that nobody sees", async () => {
  const hidden = { type: "string", title: "Og\u200egetto" };
  const refused = new RecordInputError("schema");
  await expect(define("Segni", owner, schema({ oggetto: hidden }))).rejects.toEqual(refused);
  await expect(
    define("Segni", owner, schema({ "og\u200egetto": { type: "string" } })),
  ).rejects.toEqual(refused);
  expect((await types())?.types.map(({ name }) => name)).not.toContain("Segni");
  const type = await define("Segni");
  await expect(publish(type, schema({ subject, oggetto: hidden }, ["subject"]))).rejects.toEqual(
    refused,
  );
  expect((await latest(type)).number).toBe(1);
  // Who cannot define types gets the refusal of every other definition.
  for (const target of [type, randomUUID()])
    await expect(publish(target, schema({ oggetto: hidden }), undefined, nadia)).rejects.toThrow(
      ActionDeniedError,
    );
  // A version from before the rule keeps its field, takes records and accepts the next version.
  const next = { subject, oggetto: hidden, duration };
  await publish(older.hidden, schema(next, ["subject"]), (await latest(older.hidden)).id);
  const version = await latest(older.hidden);
  expect(JSON.parse(version.schema).properties).toEqual(next);
  await create(version.id, { subject: "Prima", oggetto: "Dopo" });
  const fact = await newest(older.hidden);
  await expect(undo(older.hidden, fact.id)).rejects.toBeInstanceOf(ActionDeniedError);
});

it("frees the name of a withdrawn type and restores it only while the name is free", async () => {
  const type = await define("Collaudo");
  await undo(type, (await newest(type)).id);
  const other = await define("collaudo");
  const withdrawn = await newest(type);
  expect(withdrawn.canUndo).toBe(false);
  await expect(undo(type, withdrawn.id)).rejects.toBeInstanceOf(ActionDeniedError);
  await undo(other, (await newest(other)).id);
  expect((await newest(type)).canUndo).toBe(true);
  await undo(type, withdrawn.id);
  expect((await types(owner, type))?.selected?.active).toBe(true);
});

it("tells the form how much room is left and who reads the type", async () => {
  const type = await define("Spazio");
  const limits = (await types())?.limits;
  const used = await admin.query("select from weft.record_types where company_id=$1", [company]);
  const preview = { owner: true, sales: true };
  expect(await draft(null)).toEqual({ room: (limits?.types ?? 0) - (used.rowCount ?? 0), preview });
  expect(await draft(type)).toEqual({ room: (limits?.versions ?? 0) - 1, preview });
  // A withdrawn version keeps its number.
  await publish(type, SECOND);
  await undo(type, (await newest(type)).id);
  expect((await draft(type))?.room).toBe((limits?.versions ?? 0) - 2);
  const hidden = (value: boolean) =>
    admin.query(
      "update weft_meta.resource_fields set write_only=$1 where resource='record' and field='data'",
      [value],
    );
  await hidden(true);
  try {
    expect((await draft(type))?.preview).toEqual({ owner: false, sales: false });
  } finally {
    await hidden(false);
  }
  await admin.query(
    `delete from weft.role_grants g using weft.roles r where r.id=g.role_id and r.company_id=$1
       and r.ready_key='sales' and g.resource='record_type'`,
    [company],
  );
  expect((await draft(type))?.preview).toEqual({ owner: true, sales: false });
  expect(await types(giulia, type)).toBeNull();
  await admin.query(
    `insert into weft.role_grants (company_id,role_id,resource,operation,fields,scope)
     select r.company_id,r.id,g.resource,g.operation,g.fields,g.scope from weft.roles r
       join weft_meta.ready_role_grants g on g.role_key=r.ready_key
      where r.company_id=$1 and r.ready_key='sales' and g.resource='record_type'`,
    [company],
  );
});

it("tells nothing about types to who cannot compose or read them", async () => {
  const secret = "Ispezione riservata";
  const type = await define(secret);
  const { id } = await latest(type);
  const record = await create(id, { subject: "Valore riservato" });
  const missing = randomUUID();
  const refusal = (request: RecordCommand, who: WebActor) =>
    write(request, who).then(
      () => "saved",
      (error: Error & { reason?: string }) => [error.name, error.message, error.reason],
    );
  for (const who of [giulia, nadia]) {
    expect(await draft(null, who)).toBeNull();
    for (const target of [type, missing]) expect(await draft(target, who)).toBeNull();
    // A taken name, a free one and a plugin name are refused in the same words, and so are the
    // current version, an old one and a type that does not exist.
    const names = [secret, "Nome libero", "bottega.visita"].map((name) =>
      refusal({ operation: "define", name, schema: FIRST }, who),
    );
    const versions = [
      { target: type, expectedVersion: id },
      { target: type, expectedVersion: missing },
      { target: missing, expectedVersion: missing },
    ].map((input) => refusal({ operation: "publish", schema: SECOND, ...input }, who));
    for (const answers of [await Promise.all(names), await Promise.all(versions)]) {
      expect(answers[0]).toEqual(["ActionDeniedError", expect.any(String), "database"]);
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
      expect(JSON.stringify(answers)).not.toMatch(/riservat|bottega/i);
    }
  }
  expect((await types(giulia, type))?.manage).toBe(false);
  // Nadia reads the data of records but not their types.
  for (const target of [type, missing]) {
    expect(await types(nadia, target)).toBeNull();
    expect(await history(target, nadia)).toBeNull();
  }
  expect(await types(nadia)).toBeNull();
  expect(await listContractRecords(pool, company, nadia, id)).toBeNull();
  for (const target of [record, missing]) {
    expect(await readContractRecord(pool, company, nadia, target)).toBeNull();
    expect(await refusal({ operation: "change", target, data: "{}" }, nadia)).toEqual(
      await refusal({ operation: "delete", target: missing }, nadia).then((answer) => [
        answer[0],
        expect.any(String),
        answer[2],
      ]),
    );
  }
  expect(
    JSON.stringify(await searchAuditActor(pool, company, owner, owner.id, "Verifica")),
  ).not.toMatch(/riservat/i);
  expect((await types(owner, type))?.selected?.versions).toHaveLength(1);
});

it("keeps the types made before the update, and those of the company beside a plugin installed later", async () => {
  const [one = "", two = ""] = older.twins;
  const saluti = await define("Saluti");
  const shown = (await types())?.types;
  for (const id of [one, two, older.dotted, saluti])
    expect(shown?.map((type) => type.id)).toContain(id);
  // Old names that a new type could not take still accept a new version.
  for (const id of [one, older.dotted]) await publish(id, SECOND, (await latest(id)).id);
  await write({ operation: "change", target: older.record, data: '{"subject":"Dopo"}' });
  expect(await readContractRecord(pool, company, owner, older.record)).toMatchObject({
    version: 1,
    data: '{"subject": "Dopo"}',
  });
  // The plugin declares the record type saluti.greeting.
  expect(await installOfficialPlugin(pool, company, owner, "com.example.saluti")).toMatchObject({
    answer: "installed",
  });
  expect((await types())?.types).toEqual(shown);
  for (const id of [saluti, older.dotted]) {
    const version = await latest(id);
    expect(await create(version.id, { subject: "Accanto al plugin" })).toEqual(expect.any(String));
  }
  await publish(saluti, SECOND, (await latest(saluti)).id);
  expect((await latest(saluti)).number).toBe(2);
});
