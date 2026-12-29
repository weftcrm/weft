// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  addContactActivity,
  addContactNote,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  JOBS_ROLE,
  listContractRecords,
  MIGRATOR_ROLE,
  mergeContacts,
  type RecordCommand,
  RecordInputError,
  RUNTIME_ROLE,
  readAgenda,
  readContact,
  readContactActivities,
  readContractRecord,
  readRecordHistory,
  readRecordTypes,
  readRoles,
  reviewRecord,
  runOnce,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  unmergeContacts,
  withCompany,
  writeRecordContract,
} from "../../src/index.ts";
import { recordJsonBytes } from "../../src/record-json.ts";
import { readRecordSchema, writeRecordSchema } from "../../src/record-schema.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const DRAFT = "https://json-schema.org/draft/2020-12/schema";
const SCHEMA = {
  $schema: DRAFT,
  type: "object",
  additionalProperties: false,
  properties: { subject: { type: "string", minLength: 1 } },
  required: ["subject"],
};
let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let siteManager: WebActor;
let milano: string;
let torino: string;
let scopeType: string;

beforeAll(async () => {
  db = await createTestDatabase({ migrate: false });
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  await migrate(migrator, migrations.slice(0, 20));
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
    owner = await actor(
      await createOwner(
        runtime,
        company,
        {
          code,
          name: "Marco",
          email: "marco@example.test",
        },
        hash,
      ),
    );
    milano = await createSite(pool, company, owner, "Milano");
    torino = await createSite(pool, company, owner, "Torino");
    const roles = await readRoles(pool, company, owner);
    const personAt = async (name: string, site: string, key: "sales" | "site_manager") => {
      const role = roles.find(({ readyKey }) => readyKey === key);
      if (!role) throw new Error("Missing fixture role");
      const id = await createPerson(
        pool,
        company,
        owner,
        { name, email: `${name.toLowerCase()}@example.test` },
        hash,
      );
      await setPersonRoles(pool, company, owner, id, [role.id]);
      await setPersonSites(pool, company, owner, id, [site]);
      return actor(id);
    };
    giulia = await personAt("Giulia", milano, "sales");
    luca = await personAt("Luca", torino, "sales");
    siteManager = await personAt("Paolo", milano, "site_manager");
    await migrate(migrator, migrations);
    scopeType = await define("Visite di sede");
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
const catalog = (type?: string) => readRecordTypes(pool, company, owner, type);
const read = (id: string, who = owner) => readContractRecord(pool, company, who, id);
const list = (version: string, who = owner, after?: string) =>
  listContractRecords(pool, company, who, version, after);
const define = (name = "Visita", schema: unknown = SCHEMA) =>
  write({ operation: "define", name, schema: JSON.stringify(schema) });
const publish = (target: string, schema: unknown) =>
  write({ operation: "publish", target, schema: JSON.stringify(schema) });
const create = (versionId: string, data: unknown, who = owner, siteId = milano) =>
  write({ operation: "create", versionId, data: JSON.stringify(data), siteId }, who);
const history = (kind: "record_type" | "record", target: string, who = owner) =>
  readRecordHistory(pool, company, who, kind, target);
const undo = (kind: "record_type" | "record", target: string, fact: string, who = owner) =>
  undoHistory(pool, company, who, kind, target, fact);

async function latest(type: string) {
  const v = (await catalog(type))?.selected?.versions[0];
  if (!v) throw new Error("Missing record version");
  return v;
}

async function event(kind: "record_type" | "record", target: string, action: string) {
  const f = (await history(kind, target))?.rows.find(
    (r) => r.action === action && r.outcome === "succeeded",
  );
  if (!f) throw new Error(`Missing ${action} fact`);
  return f;
}

it("validates the 2020-12 profile and every write against its pinned schema", async () => {
  const type = await define("Visita\u0007", SCHEMA);
  expect((await catalog(type))?.selected?.name).toBe("Visita");
  const v1 = await latest(type);
  const first = await create(v1.id, { subject: "Verifica\u0007" });
  expect(await read(first)).toMatchObject({
    version: 1,
    versionId: v1.id,
    data: '{"subject": "Verifica"}',
  });
  await expect(create(v1.id, {})).rejects.toEqual(new RecordInputError("data"));
  await expect(create(v1.id, { subject: 1 })).rejects.toEqual(new RecordInputError("data"));
  const additive = {
    ...SCHEMA,
    properties: {
      ...SCHEMA.properties,
      minutes: { type: "integer", minimum: 1, maximum: 120 },
      materials: {
        type: "array",
        items: { type: "string", enum: ["faggio", "rovere"] },
        maxItems: 3,
      },
    },
  };
  expect(await publish(type, additive)).toBe(type);
  const v2 = await latest(type);
  expect(v2.number).toBe(2);
  expect(v2.id).not.toBe(v1.id);
  expect(await read(first)).toMatchObject({
    version: 1,
    versionId: v1.id,
    data: '{"subject": "Verifica"}',
  });
  await expect(
    write({
      operation: "change",
      target: first,
      data: '{"subject":"Verifica","minutes":30}',
    }),
  ).rejects.toEqual(new RecordInputError("data"));
  const second = await create(v2.id, { subject: "Visita", minutes: 30, materials: ["faggio"] });
  expect(await read(second)).toMatchObject({ version: 2, versionId: v2.id });
  for (const extra of [{ minutes: 121 }, { minutes: 1.5 }, { materials: ["pietra"] }]) {
    await expect(create(v2.id, { subject: "Visita", ...extra })).rejects.toEqual(
      new RecordInputError("data"),
    );
  }
  expect(await list(v1.id)).toEqual({ ids: [first], next: null });
  expect(await list(v2.id)).toEqual({ ids: [second], next: null });
  for (const schema of [
    { ...SCHEMA, $schema: "http://json-schema.org/draft-07/schema#" },
    { ...SCHEMA, $ref: "https://example.test/record.json" },
    { ...SCHEMA, $ref: "#/properties/subject" },
    { ...SCHEMA, properties: { subject: { type: "string", pattern: "(a+)+$" } } },
    { ...SCHEMA, properties: { subject: { type: "string", maxLength: -1 } } },
    { ...SCHEMA, properties: { subject: { type: "string", enum: ["a", "a"] } } },
    { ...SCHEMA, required: ["missing"] },
    { ...SCHEMA, required: "subject" },
    { ...SCHEMA, additionalProperties: true },
  ]) {
    await expect(define("Schema non valido", schema)).rejects.toEqual(
      new RecordInputError("schema"),
    );
  }
});

it("refuses each breaking schema change without consuming a version", async () => {
  const base = {
    ...SCHEMA,
    properties: {
      subject: { type: "string", enum: ["Visita", "Prova"], maxLength: 12 },
      duration: { type: "integer" },
    },
  };
  const id = await define("Regole", base);
  const original = await latest(id);
  for (const schema of [
    { ...base, properties: { subject: base.properties.subject } },
    { ...base, properties: { ...base.properties, duration: { type: "string" } } },
    { ...base, required: ["subject", "duration"] },
    {
      ...base,
      properties: { ...base.properties, subject: { ...base.properties.subject, enum: ["Visita"] } },
    },
    {
      ...base,
      properties: { ...base.properties, subject: { ...base.properties.subject, maxLength: 8 } },
    },
    base,
  ]) {
    await expect(publish(id, schema)).rejects.toEqual(new RecordInputError("non_additive"));
  }
  expect((await catalog(id))?.selected?.versions).toEqual([original]);
});

it("uses the same visibility for record lists, writes, linked endpoints and undo across two sites", async () => {
  const v = await latest(scopeType);
  const local = await create(v.id, { subject: "Visita Milano" }, giulia);
  const remote = await create(v.id, { subject: "Visita Torino" }, luca, torino);
  await expect(create(v.id, { subject: "Altro sito" }, giulia, torino)).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  const source = await event("record", remote, "core.record.created");
  expect(await read(remote, giulia)).toBeNull();
  expect(await history("record", remote, giulia)).toBeNull();
  expect(await list(v.id, giulia, remote)).toEqual({ ids: [local], next: null });
  expect(await list(v.id, luca, local)).toEqual({ ids: [remote], next: null });
  for (const target of [remote, randomUUID()]) {
    await expect(
      write({ operation: "change", target, data: '{"subject":"Altra visita"}' }, giulia),
    ).rejects.toMatchObject({ reason: "database" });
    await expect(write({ operation: "delete", target }, giulia)).rejects.toMatchObject({
      reason: "database",
    });
    await expect(
      write({ operation: "link", target: local, otherId: target }, giulia),
    ).rejects.toMatchObject({ reason: "database" });
    await expect(undo("record", target, source.id, giulia)).rejects.toMatchObject({
      reason: "database",
    });
  }
  await write({ operation: "link", target: local, otherId: remote });
  expect((await read(local))?.links).toEqual([remote]);
  expect((await read(local, giulia))?.links).toEqual([]);
  expect((await history("record", local, giulia))?.rows.map(({ action }) => action)).toEqual([
    "core.record.created",
  ]);
  const share = await admin.query<{ id: string }>(
    "insert into weft.record_shares(company_id,resource,record_id,user_id) values ($1,'record',$2,$3) returning id",
    [company, remote, giulia.id],
  );
  expect((await read(local, giulia))?.links).toEqual([remote]);
  expect((await read(remote, giulia))?.data).toBe('{"subject": "Visita Torino"}');
  await admin.query("delete from weft.record_shares where id=$1", [share.rows[0]?.id]);
  await setPersonSites(pool, company, owner, giulia.id, [torino]);
  try {
    expect(await list(v.id, giulia)).toEqual({ ids: [], next: null });
    expect(await read(local, giulia)).toBeNull();
  } finally {
    await setPersonSites(pool, company, owner, giulia.id, [milano]);
  }
});

it("runs the declared inverses for definitions, versions, records and links", async () => {
  const id = await define("Visita reversibile");
  const definition = await event("record_type", id, "core.record_type.defined");
  await undo("record_type", id, definition.id);
  expect((await catalog(id))?.selected?.active).toBe(false);
  await undo("record_type", id, (await event("record_type", id, "core.record_type.defined")).id);
  expect((await catalog(id))?.selected?.active).toBe(true);
  await publish(id, {
    ...SCHEMA,
    properties: { ...SCHEMA.properties, planned: { type: "boolean" } },
  });
  const version = await latest(id);
  const versionFact = await event("record_type", id, "core.record_type.versioned");
  const first = await create(version.id, { subject: "Visita" });
  await expect(undo("record_type", id, versionFact.id)).rejects.toMatchObject({
    reason: "database",
  });
  const created = await event("record", first, "core.record.created");
  await undo("record", first, created.id);
  expect((await read(first))?.data).toBeNull();
  await undo("record_type", id, versionFact.id);
  expect((await latest(id)).number).toBe(1);
  const deleted = await event("record", first, "core.record.deleted");
  await expect(undo("record", first, deleted.id)).rejects.toMatchObject({ reason: "database" });
  await undo("record_type", id, (await event("record_type", id, "core.record_type.versioned")).id);
  expect(await latest(id)).toEqual(version);
  await undo("record", first, deleted.id);
  expect((await read(first))?.data).toBe('{"subject": "Visita"}');
  const change = (subject: string) =>
    write({ operation: "change", target: first, data: JSON.stringify({ subject }) });
  await change("Confermata");
  const changed = await event("record", first, "core.record.changed");
  await change("Da rivedere");
  await expect(undo("record", first, changed.id)).rejects.toMatchObject({ reason: "database" });
  await change("Confermata");
  await undo("record", first, changed.id);
  expect((await read(first))?.data).toBe('{"subject": "Visita"}');

  const second = await create(version.id, { subject: "Controllo" });
  await write({ operation: "link", target: first, otherId: second });
  const link = await event("record", first, "core.record.link_added");
  expect((await read(second))?.links).toEqual([first]);
  await undo("record", first, link.id);
  expect((await read(second))?.links).toEqual([]);
  await undo("record", first, (await event("record", first, "core.record.link_removed")).id);
  expect((await read(second))?.links).toEqual([first]);
});

it("refuses type management and linking for sales and site managers", async () => {
  const version = await latest(scopeType);
  const first = await create(version.id, { subject: "Verifica" }, giulia);
  const second = await create(version.id, { subject: "Controllo" }, giulia);
  const before = (await catalog())?.types;
  for (const person of [giulia, siteManager]) {
    expect((await readRecordTypes(pool, company, person, scopeType))?.manage).toBe(false);
    expect((await read(first, person))?.link).toBe(false);
    expect((await read(second, person))?.data).toEqual('{"subject": "Controllo"}');
    await expect(
      write({ operation: "define", name: "Visita", schema: JSON.stringify(SCHEMA) }, person),
    ).rejects.toMatchObject({ reason: "database" });
    await expect(
      write(
        {
          operation: "publish",
          target: scopeType,
          schema: JSON.stringify({
            ...SCHEMA,
            properties: { ...SCHEMA.properties, duration: { type: "integer" } },
          }),
        },
        person,
      ),
    ).rejects.toMatchObject({ reason: "database" });
    await expect(
      write({ operation: "link", target: first, otherId: second }, person),
    ).rejects.toMatchObject({ reason: "database" });
  }
  expect((await catalog())?.types).toEqual(before);
  expect((await catalog(scopeType))?.selected?.versions).toEqual([version]);
  expect((await read(first))?.links).toEqual([]);
  expect((await read(second))?.links).toEqual([]);
});

it("checks record schema edits against both PostgreSQL validation steps", async () => {
  const limits = (await catalog())?.limits;
  if (!limits) throw new Error("Missing contract limits");
  const validate = (raw: string) =>
    admin.query(
      "select weft.require_record_schema(weft.record_contract_json(jsonb_build_object('schema',$1::text),'schema','schemaBytes'))",
      [raw],
    );
  const field = (value: string) =>
    JSON.stringify(SCHEMA).replace(JSON.stringify(SCHEMA.properties.subject), value);
  const fields = (count: number) =>
    JSON.stringify({
      ...SCHEMA,
      required: [],
      properties: Object.fromEntries(
        Array.from({ length: count }, (_, i) => [i, { type: "null" }]),
      ),
    });
  const deep = (depth: number) =>
    field(
      `${'{"type":"array","items":'.repeat(depth - 2)}{"type":"boolean"}${"}".repeat(depth - 2)}`,
    );
  const edge = `${"9".repeat(limits.numericIntegerDigits)}.${"9".repeat(limits.numericScale)}`;
  const sized = JSON.stringify({ ...SCHEMA, title: "" });
  const full = JSON.stringify({
    ...SCHEMA,
    title: "a".repeat(limits.schemaBytes - Buffer.byteLength(sized)),
  });
  for (const raw of [
    full,
    fields(limits.fields),
    deep(limits.depth),
    field(
      `{"type":"array","minItems":0,"maxItems":1e1,"items":{"type":"object","properties":{"n":{"type":"integer","minimum":-0.1,"maximum":${edge}},"s":{"type":"string","enum":["b","a"],"minLength":1,"maxLength":2}},"required":["s","n"],"additionalProperties":false}}`,
    ),
  ]) {
    const once = writeRecordSchema(readRecordSchema(raw, limits), limits);
    const twice = writeRecordSchema(readRecordSchema(once, limits), limits);
    await validate(twice);
    const result = await admin.query("select $1::jsonb = $2::jsonb as same", [raw, twice]);
    expect(result.rows[0]?.same).toBe(true);
  }
  const oversized = readRecordSchema(full, limits);
  oversized.title += "x";
  expect(() => writeRecordSchema(oversized, limits)).toThrow("record_limit");
  for (const raw of [
    JSON.stringify({ $schema: DRAFT, type: "array", items: { type: "string" } }),
    field(JSON.stringify({ $schema: DRAFT, type: "string" })),
    full.replace('"title":"', '"title":"x'),
    fields(limits.fields + 1),
    deep(limits.depth + 1),
    JSON.stringify({ ...SCHEMA, $schema: "other" }),
    JSON.stringify({ ...SCHEMA, required: ["other"] }),
    JSON.stringify({ ...SCHEMA, required: ["subject", "subject"] }),
    JSON.stringify({ ...SCHEMA, additionalProperties: true }),
    ...[
      '{"type":"array"}',
      '{"type":"array","items":{"type":"null","$ref":"#"}}',
      '{"type":"array","items":{"type":"null"},"minItems":2,"maxItems":1}',
      '{"type":"string","enum":[]}',
      '{"type":"string","enum":["a","a"]}',
      '{"type":"string","enum":[1]}',
      '{"type":"string","minLength":-1}',
      '{"type":"string","minLength":1.1}',
      '{"type":"boolean","title":null}',
      '{"type":"null","minimum":0}',
      '{"type":"number","maximum":"1"}',
      '{"type":"number","minimum":1.000000000000001,"maximum":1}',
      `{"type":"number","maximum":1e${limits.numericIntegerDigits}}`,
    ].map(field),
  ]) {
    await expect(validate(raw)).rejects.toMatchObject({ code: "22023" });
    expect(() => readRecordSchema(raw, limits)).toThrow(RecordInputError);
  }
});

it("bounds JSON numbers before rendering and counts the same compact bytes at the database boundary", async () => {
  const limits = (await catalog())?.limits;
  if (!limits) throw new Error("Missing contract limits");
  const checkDb = (source: string) =>
    admin.query<{ parsed: string }>(
      "select weft.record_contract_json(jsonb_build_object('data',$1::text),'data','dataBytes')::text as parsed",
      [source],
    );
  const measureDb = async (source: string) =>
    (
      await admin.query<{ bytes: number }>(
        "select weft.record_json_measure($1::json,weft.record_contract_limits(),1) as bytes",
        [source],
      )
    ).rows[0]?.bytes;
  for (const source of [
    '{\r\n  "subject": "\\u00e8😀", "amount": 1.2300e1, "other": [false, null, -0.0] }',
    `[${"9".repeat(limits.numericIntegerDigits)}.${"9".repeat(limits.numericScale)}, 1e-${limits.numericScale}]`,
    String.raw`{"escaped":"\t\n\\/","duplicate":1,"duplicate":2}`,
  ]) {
    expect(await measureDb(source)).toBe(recordJsonBytes(source, limits, "dataBytes"));
    expect((await checkDb(source)).rows).toHaveLength(1);
  }

  const version = await latest(scopeType);
  for (const source of [
    '{"subject":"Visita","amount":1e131000}',
    `[1${"0".repeat(limits.numericIntegerDigits)}]`,
    `[0.${"0".repeat(limits.numericScale)}1]`,
  ]) {
    const started = performance.now();
    await expect(checkDb(source)).rejects.toMatchObject({ code: "22023", message: "record_json" });
    await expect(
      write({ operation: "create", versionId: version.id, siteId: milano, data: source }, giulia),
    ).rejects.toEqual(new RecordInputError("json"));
    expect(performance.now() - started).toBeLessThan(1500);
  }
  const exact = `[ "${"a".repeat(limits.dataBytes - 4)}" ]`;
  expect(recordJsonBytes(exact, limits, "dataBytes")).toBe(limits.dataBytes);
  expect((await checkDb(exact)).rows).toHaveLength(1);
  await expect(checkDb(exact.replace("a", "aa"))).rejects.toMatchObject({
    code: "22023",
    message: "record_limit",
  });
  const deep = "[".repeat(4000) + "]".repeat(4000);
  await expect(checkDb(deep)).rejects.toMatchObject({ code: "22023", message: "record_limit" });
});

// Shared-runner CI duration reached 4274 ms.
it("enforces every contract limit at the boundary and one past it", async () => {
  const limits = (await catalog())?.limits;
  if (!limits) throw new Error("Missing contract limits");
  const properties = Object.fromEntries(
    Array.from({ length: limits.fields }, (_, i) => [`f${i}`, { type: "string" }]),
  );
  const exact = { ...SCHEMA, required: [], properties };
  const type = await define("Limiti", exact);
  await expect(
    define("Troppi campi", { ...exact, properties: { ...properties, extra: { type: "string" } } }),
  ).rejects.toEqual(new RecordInputError("limit"));
  const v = await latest(type);
  const bytes = limits.dataBytes - Buffer.byteLength('{"f0":""}');
  expect(await create(v.id, { f0: "a".repeat(bytes) })).toMatch(/^[a-f0-9-]+$/);
  await expect(create(v.id, { f0: "a".repeat(bytes + 1) })).rejects.toEqual(
    new RecordInputError("limit"),
  );
  const schemaBytes =
    limits.schemaBytes - Buffer.byteLength(JSON.stringify({ ...SCHEMA, description: "" }));
  await define("Schema esteso", { ...SCHEMA, description: "a".repeat(schemaBytes) });
  await expect(
    define("Schema oltre limite", { ...SCHEMA, description: "a".repeat(schemaBytes + 1) }),
  ).rejects.toEqual(new RecordInputError("limit"));
  const nested = (count: number): object =>
    count === 1 ? { type: "string" } : { type: "array", items: nested(count - 1) };
  await define("Profondità", { ...SCHEMA, properties: { subject: nested(limits.depth - 1) } });
  await expect(
    define("Schema troppo profondo", { ...SCHEMA, properties: { subject: nested(limits.depth) } }),
  ).rejects.toEqual(new RecordInputError("schema"));
  await define("a".repeat(limits.name));
  await expect(define("a".repeat(limits.name + 1))).rejects.toEqual(new RecordInputError("name"));

  const many = await define("Versioni");
  let schema = SCHEMA;
  for (let n = 2; n <= limits.versions; n++) {
    schema = {
      ...schema,
      properties: { ...schema.properties, [`optional${n}`]: { type: "boolean" } },
    };
    await publish(many, schema);
  }
  expect((await latest(many)).number).toBe(limits.versions);
  await expect(
    publish(many, {
      ...schema,
      properties: { ...schema.properties, overflow: { type: "string" } },
    }),
  ).rejects.toEqual(new RecordInputError("limit"));

  const hub = await create(v.id, {});
  const linked: string[] = [];
  for (let n = 0; n < limits.links; n++) {
    const target = await create(v.id, {});
    await write({ operation: "link", target, otherId: hub });
    linked.push(target);
  }
  expect((await read(hub))?.links).toEqual(linked.sort());
  const overflow = await create(v.id, {});
  await expect(write({ operation: "link", target: overflow, otherId: hub })).rejects.toEqual(
    new RecordInputError("limit"),
  );
  expect((await read(overflow))?.links).toEqual([]);
  const existing = (await catalog())?.types.length ?? 0;
  for (let n = existing; n < limits.types; n++) await define(`Tipo ${n}`);
  expect((await catalog())?.types.length).toBe(limits.types);
  await expect(define("Oltre il limite")).rejects.toEqual(new RecordInputError("limit"));
}, 15_000);

it("removes expired record audit data without affecting its saved values", async () => {
  const v = await latest(scopeType);
  const target = await create(v.id, { subject: "Verifica" });
  const fact = await event("record", target, "core.record.created");
  await admin.query("update weft.audit_facts set occurred_at = '2000-01-01Z' where id = $1", [
    fact.id,
  ]);
  const jobs = new pg.Pool({ connectionString: db.urlFor(JOBS_ROLE) });
  try {
    await runOnce(jobs, company, { stopAfterClaim: true });
    const retained = await admin.query(
      `select exists (select from weft.audit_facts where id = $1) as fact,
              exists (select from weft.audit_content where fact_id = $1) as body,
              exists (select from weft.action_attempts where id = $1) as attempt,
              exists (select from weft.team_effects where id = $1) as receipt`,
      [fact.id],
    );
    expect(retained.rows).toEqual([{ fact: false, body: false, attempt: false, receipt: false }]);
    expect((await read(target))?.data).toEqual('{"subject": "Verifica"}');
    await expect(undo("record", target, fact.id)).rejects.toMatchObject({ reason: "database" });
  } finally {
    await jobs.end();
  }
});

it("refuses a record write if the session is revoked while it waits for the team lock", async () => {
  const v = await latest(scopeType);
  const target = await create(v.id, { subject: "Verifica" }, giulia);
  const session: WebActor = {
    kind: "user",
    id: giulia.id,
    credential: { kind: "web" as const, session: await openFullSession(db, giulia.id) },
  };
  const blocker = await db.connect("admin");
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    pending = write(
      {
        operation: "change",
        target,
        data: '{"subject":"Confermata"}',
      },
      session,
    ).catch((error: unknown) => error);
    await expect
      .poll(async () => {
        const current = await admin.query<{ waiting: boolean }>(
          `select exists (select from pg_stat_activity where datname = current_database()
         and query = 'select weft.record_contract_write($1, $2, $3, $4) as previous'
         and wait_event = 'advisory') as waiting`,
        );
        return current.rows[0]?.waiting;
      })
      .toBe(true);
    await admin.query("delete from weft_auth.sessions where token = $1", [
      session.credential.session,
    ]);
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    await pending;
  }
  expect(await pending).toBeInstanceOf(ActionDeniedError);
  expect(await pending).toMatchObject({ reason: "database" });
  expect((await read(target))?.data).toEqual('{"subject": "Verifica"}');
});

it("keeps all original subjects across merge, revocation and undo, including for the owner", async () => {
  await setPersonSites(pool, company, owner, giulia.id, [milano, torino]);
  const add = (name: string, siteId: string, who = giulia) =>
    createContact(pool, company, who, { kind: "person", name, siteId });
  const a = await add("Shared A", milano);
  const b = await add("Shared B", torino);
  const survivor = await add("Shared A", milano);
  const other = await add("Shared C", milano, owner);
  const policy = { subjects: [a, b], origin: "health", label: "operational" };
  const versionId = (await latest(scopeType)).id;
  const record = await write(
    {
      operation: "create",
      siteId: milano,
      versionId,
      data: JSON.stringify({ subject: "Private" }),
      policy,
    },
    giulia,
  );
  await addContactNote(pool, company, giulia, a, "Restricted note", policy);
  await addContactActivity(pool, company, giulia, a, {
    kind: "task",
    title: "Restricted task",
    localTime: "2030-07-14T09:00",
    assignee: giulia.id,
    policy,
  });
  await expect(
    addContactNote(pool, company, giulia, a, "Invalid note", { subjects: [a, other] }),
  ).rejects.toThrow();
  const notes = async (id: string, who = giulia) =>
    (await readContact(pool, company, who, id))?.notes;
  const tasks = async (id: string, who = giulia) =>
    (await readContactActivities(pool, company, who, id))?.rows;
  expect(await notes(a, owner)).toEqual([]);
  expect(await tasks(a, owner)).toEqual([]);
  expect(await read(record)).toBeNull();
  expect((await list(versionId))?.ids).not.toContain(record);
  expect((await list(versionId, giulia))?.ids).toContain(record);
  expect((await readAgenda(pool, company, giulia, "2030-07-14")).rows).toEqual([]);
  expect(await tasks(a)).toMatchObject([{ title: "Restricted task" }]);
  const note = (await notes(a))?.[0];
  if (!note) throw new Error("Missing assigned note");
  await mergeContacts(pool, company, owner, survivor, a);
  expect(await notes(survivor)).toEqual([note]);
  expect(await tasks(survivor)).toMatchObject([{ title: "Restricted task" }]);
  expect(await notes(survivor, owner)).toEqual([]);
  await setPersonSites(pool, company, owner, giulia.id, [milano]);
  expect(await notes(survivor)).toEqual([]);
  expect(await tasks(survivor)).toEqual([]);
  expect(await read(record, giulia)).toBeNull();
  await expect(
    write({ operation: "change", target: record, data: JSON.stringify({ subject: "X" }) }, giulia),
  ).rejects.toThrow();
  await unmergeContacts(pool, company, owner, survivor, a);
  expect(await notes(a)).toEqual([]);
  expect(await tasks(a)).toEqual([]);
  expect(await read(record, giulia)).toBeNull();
  await expect(reviewRecord(pool, company, owner, "note", note.id, "Inspection")).rejects.toThrow();
  await expect(
    reviewRecord(pool, company, giulia, "note", note.id, "Inspection"),
  ).rejects.toThrow();
  await setPersonSites(pool, company, owner, giulia.id, [milano, torino]);
  expect(await notes(a)).toEqual([note]);
  await expect(reviewRecord(pool, company, giulia, "note", note.id, " ")).rejects.toThrow();
  await reviewRecord(pool, company, giulia, "note", note.id, "Verified operational text");
  await setPersonSites(pool, company, owner, owner.id, [milano]);
  expect(await notes(a, owner)).toEqual([]);
  await setPersonSites(pool, company, owner, owner.id, [milano, torino]);
  expect(await notes(a, owner)).toEqual([note]);
  expect(await notes(a, siteManager)).toEqual([]);
  expect(
    (
      await admin.query("select reviewer,reason from weft.record_reviews where record_id=$1", [
        note.id,
      ])
    ).rows,
  ).toEqual([{ reviewer: giulia.id, reason: "Verified operational text" }]);
  await setPersonSites(pool, company, owner, giulia.id, [milano]);
});
