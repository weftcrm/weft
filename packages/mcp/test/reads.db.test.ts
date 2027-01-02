// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addContactNote,
  addQuoteLine,
  changeAutomation,
  checkRegime,
  closeImportSession,
  createContact,
  createCustomRole,
  createDeal,
  createOrder,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  INDEXER_ROLE,
  importAgenda,
  importContact,
  importStatusChange,
  importSubjectRecord,
  installOfficialPlugin,
  JOBS_ROLE,
  listPrices,
  openImportSession,
  publishContactFields,
  readContact,
  readContactCustomFields,
  readContactStatuses,
  readOrder,
  readRecordTypes,
  readRoles,
  requestContactIndex,
  reviseOrder,
  runOnce,
  selectRegime,
  setContactCustomValue,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  writeRecordContract,
} from "@weft/core";
import { pluginMcpTools } from "@weft/core/plugin-mcp-tools";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { expect, it, vi } from "vitest";
import { assistantFixture, fixtureCredential } from "../../core/src/assistant-demo.ts";
import { runAutomation } from "../../core/src/automation/engine.ts";
import * as gate from "../../core/src/plugin-runner/gate.ts";
import { queueTicket } from "../../core/src/plugin-runner/index.ts";
import * as supervisor from "../../core/src/plugin-runner/supervisor.ts";
import { installIncluded } from "../../core/test/db/included-pack.ts";
import { acceptQuoteFixture } from "../../core/test/paper-fixture.ts";
import { admit, InvalidToken, session } from "../src/database.ts";
import { modern } from "../src/protocol.ts";
import { BadInput, readTool, tools } from "../src/reads.ts";
import { endpoint } from "../src/server.ts";

vi.mock("../../core/src/plugin-runner/gate.ts", { spy: true });
vi.mock("../../core/src/plugin-runner/supervisor.ts", { spy: true });

type Fixture = Awaited<ReturnType<typeof assistantFixture>>;
function reader(f: Fixture) {
  const key = randomBytes(32);
  return (tool: string, args: unknown, token = f.token) =>
    session(f.assistant, f.company, token, AbortSignal.timeout(10000), async (transaction) => {
      const identity = await transaction(admit);
      if (!identity) throw new Error("Unexpected limit");
      return transaction((client) =>
        readTool(
          client,
          { ...identity, company: f.company, key, issuer: "https://crm.example.test" },
          tool,
          args,
        ),
      );
    });
}

async function seedSearch(db: TestDatabase, f: Fixture) {
  const { business, company, web, siteId, contact } = f;
  const schema = JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { code: { type: "string", title: "Code" } },
    additionalProperties: false,
  });
  const type = await writeRecordContract(business, company, web, {
    operation: "define",
    name: "Visit",
    schema,
  });
  const version = (await readRecordTypes(business, company, web, type))?.selected?.versions[0]?.id;
  if (!version) throw new Error("Missing version");
  const create = (code: string) =>
    writeRecordContract(business, company, web, {
      operation: "create",
      versionId: version,
      siteId,
      data: JSON.stringify({ code }),
    });
  const record = await create("First");
  const second = await create("Second");
  await publishContactFields(business, company, web, schema, "team");
  const field = (await readContactCustomFields(business, company, web, contact))?.fields[0]?.id;
  if (!field) throw new Error("Missing custom field");
  const value = JSON.stringify("example");
  await setContactCustomValue(business, company, web, contact, field, "team", value);
  await requestContactIndex(business, company, web, field, "search");
  await runOnce(db.pool(JOBS_ROLE), company, { indexer: db.pool(INDEXER_ROLE) });
  return { type, version, record, second, field, value };
}

// Shared-runner CI duration reached 4174 ms, including database creation.
it("runs every read as the delegated person and binds pagination to the connection", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const query = reader(f);
    const { version, record, second, field, value } = await seedSearch(db, f);
    const values: Record<string, string | number | boolean> = {
      amountMinor: 1200,
      vatIncluded: false,
      category: "standard",
      quote: randomUUID(),
      contact: f.contact,
      kind: "record",
      day: "2026-07-28",
      file: randomUUID(),
      version,
      record,
      field,
      value,
    };
    for (const tool of tools) {
      const args = Object.fromEntries(tool.inputSchema.required.map((k) => [k, values[k]]));
      const page = JSON.parse(await query(tool.name, args));
      expect(page.notice).toContain("untrusted data");
      expect(page.rows).toBeInstanceOf(Array);
      if (tool.name === "history.list") expect(page.rows.length).toBeGreaterThan(0);
      if (tool.name === "record.get")
        expect(page.rows).toMatchObject([
          { record: { id: record, versionId: version, data: '{"code": "First"}' } },
        ]);
      if (tool.name === "contact.custom_search")
        expect(page.rows).toEqual([{ id: f.contact, name: "Demo Contact" }]);
      if (tool.name === "record.list") expect(page.rows).toEqual([record, second].sort());
    }
    const first = JSON.parse(await query("record.list", { version, limit: 1 }));
    expect(first.rows).toHaveLength(1);
    expect(first.next).toBeTypeOf("string");
    const last = JSON.parse(await query("record.list", { version, limit: 1, cursor: first.next }));
    expect([...first.rows, ...last.rows]).toEqual([record, second].sort());
    expect(last.next).toBeNull();
    const firstContact = JSON.parse(await query("contact.list", { limit: 1 }));
    expect(firstContact.rows.map((row: { id: string }) => row.id)).toEqual([f.contact]);
    const detail = JSON.parse(await query("contact.get", { contact: f.contact }));
    expect(detail.contact.id).toBe(f.contact);
    expect(detail.rows).toHaveLength(0);
    const { next } = JSON.parse(await query("role.list", { limit: 1 }));
    expect(typeof next).toBe("string");
    await expect(query("role.list", { cursor: next, limit: 1 })).resolves.toBeTypeOf("string");
    const other = await fixtureCredential(f.admin, f.company, f.web.id, "read");
    await expect(query("role.list", { cursor: next }, other.token)).rejects.toThrow(BadInput);
    await expect(query("role.list", { limit: 101 })).rejects.toThrow(BadInput);
    await expect(query("contact.list", { cursor: next })).rejects.toThrow(BadInput);
    await f.admin.query("update weft.assistant_tokens set read_only=true");
    const check = () =>
      session(f.assistant, f.company, f.token, AbortSignal.timeout(10000), (tx) => tx(admit));
    expect((await check())?.level).toBe("read");
    await f.admin.query(
      "update weft.assistant_connection_rates set hits=array_fill(now(),array[120])",
    );
    expect(await check()).toBeNull();
    await f.admin.query(
      "update weft.assistant_connection_rates set hits=array_fill(now()-interval '2 minutes',array[2000])",
    );
    expect(await check()).toBeNull();
    await f.admin.query("update weft.assistant_connection_rates set hits='{}'");
    await f.admin.query("update weft.assistant_person_rates set hits=array_fill(now(),array[240])");
    expect(await check()).toBeNull();
  } finally {
    await db.drop();
  }
}, 15_000);

it("tells 0, false, an empty text and no value apart, and names no field the person cannot see", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, contact } = f;
    const team = {
      amount: { type: "number", title: "Amount" },
      flag: { type: "boolean", title: "Flag" },
      note: { type: "string", title: "Note" },
      other: { type: "string", title: "Other" },
    };
    const publish = (properties: object, access: "team" | "owner") =>
      publishContactFields(
        business,
        company,
        web,
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties,
          additionalProperties: false,
        }),
        access,
      );
    await publish(team, "team");
    await publish({ ...team, secret: { type: "string", title: "Hidden label" } }, "owner");
    const saved: Record<string, string> = {
      amount: "0",
      flag: "false",
      note: '""',
      secret: '"Hidden value"',
    };
    for (const field of (await readContactCustomFields(business, company, web, contact))?.fields ??
      []) {
      const value = saved[field.key];
      if (value)
        await setContactCustomValue(business, company, web, contact, field.id, field.access, value);
    }
    const read = async (token?: string) =>
      JSON.parse(await reader(f)("contact.custom", { contact }, token));
    // Each row is one field under the name of its column, `value`.
    const values = (page: { rows: { value: { key: string; value: string | null } }[] }) =>
      Object.fromEntries(page.rows.map(({ value: field }) => [field.key, field.value]));
    expect(values(await read())).toEqual({ ...saved, other: null });

    const role = (await readRoles(business, company, web)).find((r) => r.readyKey === "sales");
    const colleague = await createPerson(
      business,
      company,
      web,
      { name: "Colleague", email: "colleague@example.test" },
      async () => "fixture",
    );
    await setPersonRoles(business, company, web, colleague, [role?.id ?? ""]);
    await setPersonSites(business, company, web, colleague, [f.siteId]);
    await f.admin.query("update weft.roles set assistants_allowed=true where ready_key='sales'");
    await f.admin.query("update weft.contacts set assignee=$1 where id=$2", [colleague, contact]);
    await openFullSession(db, colleague);
    const { token } = await fixtureCredential(f.admin, company, colleague, "read");
    const page = await read(token);
    const { secret: _secret, ...open } = saved;
    expect(values(page)).toEqual({ ...open, other: null });
    expect(JSON.stringify(page)).not.toMatch(/secret|Hidden/);
  } finally {
    await db.drop();
  }
}, 15_000);

// The page escapes a backslash four times. Everything here was valid and readable before 0197.
it("still reads a contact whose definition and value fill most of a page, and the next field", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, contact } = f;
    await publishContactFields(
      business,
      company,
      web,
      JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          first: { type: "string", description: "\\".repeat(3000) },
          second: { type: "string" },
        },
        additionalProperties: false,
      }),
      "team",
    );
    const values = [JSON.stringify("\\".repeat(5500)), '"after"'];
    const fields = (await readContactCustomFields(business, company, web, contact))?.fields ?? [];
    for (const [n, field] of fields.entries())
      await setContactCustomValue(
        business,
        company,
        web,
        contact,
        field.id,
        field.access,
        values[n] ?? null,
      );
    const query = reader(f);
    const read = async (args: object) =>
      JSON.parse(await query("contact.custom", { contact, ...args }));
    const page = await read({});
    expect(page.rows.map((row: { value: { value: string } }) => row.value.value)).toEqual(values);
    expect(page.next).toBeNull();
    const first = await read({ limit: 1 });
    expect((await read({ limit: 1, cursor: first.next })).rows).toEqual(page.rows.slice(1));
  } finally {
    await db.drop();
  }
}, 15_000);

// Shared-runner CI duration reached 4373 ms, including database creation.
it("tells an assistant nothing about a record type that its person cannot read", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, admin } = f;
    const { version, record } = await seedSearch(db, f);
    const type = (await readRecordTypes(business, company, web))?.types[0]?.id;
    if (!type) throw new Error("Missing type");
    const role = await createCustomRole(business, company, web, {
      name: "Contacts only",
      required: false,
      bundles: [{ resource: "contact", operation: "read", fields: ["name"], scope: "all" }],
    });
    // Custom roles are not offered this grant. With it only the type hides the records.
    await admin.query(
      `insert into weft.role_grants (company_id,role_id,resource,operation,fields,scope)
       values ($1,$2,'record','read','{data,links}','all')`,
      [company, role],
    );
    const person = await createPerson(
      business,
      company,
      web,
      { name: "Viewer", email: "viewer@example.test" },
      async () => "fixture",
    );
    await setPersonRoles(business, company, web, person, [role]);
    await setPersonSites(business, company, web, person, [f.siteId]);
    await openFullSession(db, person);
    await admin.query("update weft.roles set assistants_allowed=true where id=$1", [role]);
    const { token } = await fixtureCredential(admin, company, person, "read");
    const query = reader(f);
    const answer = (tool: string, args: object) =>
      query(tool, args, token).catch((error: Error) => `${error.name}: ${error.message}`);
    const missing = randomUUID();
    for (const [tool, args, id] of [
      ["record.types", (type: string) => ({ type }), type],
      ["record.list", (version: string) => ({ version }), version],
      ["record.get", (record: string) => ({ record }), record],
      ["history.list", (record: string) => ({ kind: "record_type", record }), type],
      ["history.list", (record: string) => ({ kind: "record", record }), record],
    ] as const) {
      const real = await answer(tool, args(id));
      expect(real, tool).toBe(await answer(tool, args(missing)));
      expect(real, tool).not.toMatch(/Visit|Code|First/);
      // The assistant of the owner gets a row where this one gets none.
      expect(JSON.parse(await query(tool, args(id))).rows, tool).not.toEqual([]);
    }
    expect(await answer("record.types", {})).not.toContain("Visit");
    // No assistant composes a type.
    expect(tools.map(({ name }) => name).filter((name) => /define|publish/.test(name))).toEqual([]);
  } finally {
    await db.drop();
  }
}, 15_000);

it("tells an assistant nothing about a link to a record that its person cannot read", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, admin } = f;
    const { version, second } = await seedSearch(db, f);
    const sales = (await readRoles(business, company, web)).find((r) => r.readyKey === "sales");
    if (!sales) throw new Error("Missing sales role");
    const person = await createPerson(
      business,
      company,
      web,
      { name: "Viewer", email: "viewer@example.test" },
      async () => "fixture",
    );
    await setPersonRoles(business, company, web, person, [sales.id]);
    await setPersonSites(business, company, web, person, [f.siteId]);
    const session = await openFullSession(db, person);
    await admin.query("update weft.roles set assistants_allowed=true where id=$1", [sales.id]);
    const { token } = await fixtureCredential(admin, company, person, "read");
    const own = await writeRecordContract(
      business,
      company,
      { kind: "user", id: person, credential: { kind: "web", session } },
      { operation: "create", versionId: version, siteId: f.siteId, data: '{"code":"Own"}' },
    );
    const query = reader(f);
    const answers = (credential?: string) =>
      Promise.all([
        query("record.get", { record: own }, credential),
        query("record.list", { version }, credential),
        query("history.list", { kind: "record", record: own }, credential),
      ]);
    const [before, ownerBefore] = [await answers(token), await answers()];
    const link = { operation: "link", target: own, otherId: second } as const;
    await writeRecordContract(business, company, web, link);
    // An attempt that fails leaves no trace for them either.
    await expect(
      writeRecordContract(business, company, web, { ...link, otherId: randomUUID() }),
    ).rejects.toThrow();
    expect(await answers(token)).toEqual(before);
    expect(before.join()).toContain(own);
    const owner = await answers();
    expect(owner[0]).toContain(second);
    expect(owner[2]).not.toBe(ownerBefore[2]);

    // More links than one answer takes: the record stays readable and the cursor has the others.
    await admin.query(
      `with r as (insert into weft.records (company_id,id,version_id,site_id,assignee,data)
         select company_id,gen_random_uuid(),version_id,site_id,assignee,data
           from weft.records cross join generate_series(1,1800) where id=$1 returning id)
       insert into weft.record_links (company_id,first_id,second_id)
       select $2,least(id,$1),greatest(id,$1) from r`,
      [own, company],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const args = { record: own, ...(cursor && { cursor }) };
      const page = JSON.parse(await query("record.get", args));
      expect(page.rows).toMatchObject([{ record: { id: own, data: '{"code": "Own"}' } }]);
      expect(page.rows[0].record.links.length).toBeLessThanOrEqual(32);
      seen.push(...page.rows[0].record.links);
      cursor = page.next;
    } while (cursor && seen.length < 2_000);
    expect(new Set(seen).size).toBe(1_801);
    expect(seen).toHaveLength(1_801);
  } finally {
    await db.drop();
  }
}, 60_000);

it("keeps notes inside the JSON page and continues without duplicates", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const query = reader(f);
    const bodies = Array.from({ length: 30 }, (_, i) => 'Example "}, { "notice": "test" ' + i);
    for (const body of bodies) await addContactNote(f.business, f.company, f.web, f.contact, body);
    const first = JSON.parse(await query("contact.get", { contact: f.contact }));
    expect(first.rows).toHaveLength(25);
    expect(first.next).toBeTypeOf("string");
    expect(first.notice).toContain("untrusted data");
    const last = JSON.parse(await query("contact.get", { contact: f.contact, cursor: first.next }));
    expect(last.rows).toHaveLength(5);
    expect(last.next).toBeNull();
    expect([...first.rows, ...last.rows].map((row) => row.body)).toEqual(bodies.reverse());
  } finally {
    await db.drop();
  }
}, 15_000);

it("keeps a record save and its notice out of delegated reads without access to the record", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, admin, siteId } = f;
    const { type, version, record } = await seedSearch(db, f);
    const sales = (await readRoles(business, company, web)).find((r) => r.readyKey === "sales");
    if (!sales) throw Error("Missing role");
    const person = await createPerson(
      business,
      company,
      web,
      { name: "Viewer", email: "viewer@example.test" },
      async () => "fixture",
    );
    await setPersonRoles(business, company, web, person, [sales.id]);
    await setPersonSites(business, company, web, person, [siteId]);
    await openFullSession(db, person);
    // Enable delegation only. The built-in Sales role still reads its own records.
    await admin.query("update weft.roles set assistants_allowed=true where id=$1", [sales.id]);
    const { token } = await fixtureCredential(admin, company, person, "read");
    const query = reader(f);
    const answers = () =>
      Promise.all([
        query("record.get", { record }, token),
        query("record.list", { version }, token),
        query("history.list", { kind: "record", record }, token),
      ]);
    const before = await answers();
    const rule = await changeAutomation(business, company, web, {
      op: "create",
      definition: {
        name: "Record",
        label: "Notice",
        contactId: null,
        plugin: null,
        trigger: "core.record.saved@1",
        action: "core.record.notified@1",
        resource: "notifications",
        value: { typeId: type, versionId: version, siteId, recipient: web.id },
      },
    });
    if (!rule) throw Error("Missing rule");
    await writeRecordContract(business, company, web, {
      operation: "change",
      target: record,
      data: '{"code":"Revised"}',
    });
    await admin.query("update weft.automation_rules set next_due=now() where id=$1", [rule]);
    expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("saved");
    expect(JSON.parse(await query("history.list", { kind: "record", record })).rows).toContainEqual(
      expect.objectContaining({ action: "core.record.notified" }),
    );
    expect(await answers()).toEqual(before);
    expect(before.join()).not.toContain(record);
  } finally {
    await db.drop();
  }
}, 60000);

it("filters status notifications from history.list when the delegated reader lacks status", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, admin, contact, siteId } = f;
    const warehouse = (await readRoles(business, company, web)).find(
      (r) => r.readyKey === "warehouse",
    );
    const [, next] = await readContactStatuses(business, company, web);
    if (!warehouse || !next) throw new Error("Missing role or status");
    const person = await createPerson(
      business,
      company,
      web,
      { name: "Viewer", email: "viewer@example.test" },
      async () => "fixture",
    );
    await setPersonRoles(business, company, web, person, [warehouse.id]);
    await setPersonSites(business, company, web, person, [siteId]);
    await openFullSession(db, person);
    // Permit delegation without changing any field or site grant.
    await admin.query("update weft.roles set assistants_allowed=true where id=$1", [warehouse.id]);
    const { token } = await fixtureCredential(admin, company, person, "read");
    const query = reader(f);
    const history = async (credential: string) =>
      JSON.parse(await query("history.list", { kind: "contact", record: contact }, credential));
    const before = await history(token);
    expect(before.rows).toContainEqual(expect.objectContaining({ action: "core.contact.created" }));
    const rule = await changeAutomation(business, company, web, {
      op: "create",
      definition: {
        name: "Status notice",
        label: "Status",
        contactId: contact,
        plugin: null,
        trigger: "core.contact.status_changed@1",
        action: "core.contact.status_notified@1",
        resource: "notifications",
        value: { recipient: web.id },
      },
    });
    if (!rule) throw new Error("Missing rule");
    await setContactStatus(business, company, web, contact, next.id);
    await admin.query("update weft.automation_rules set next_due=now() where id=$1", [rule]);
    expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("saved");
    expect((await history(f.token)).rows).toContainEqual(
      expect.objectContaining({ action: "core.contact.status_notified" }),
    );
    expect(await history(token)).toEqual(before);
  } finally {
    await db.drop();
  }
}, 60_000);

it("tells an assistant who is not recorded in imported history", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, contact } = f;
    const query = reader(f);
    const open = (adapterKind: "timeline" | "subject_records") =>
      openImportSession(business, company, web, {
        source: "archive",
        adapterKind,
        batchKey: adapterKind,
      });
    const row = {
      sourceTable: "archive",
      contactId: contact,
      createdAt: "2019-10-10T08:00:00Z",
      authorNotRecorded: true,
    } as const;
    const read = async (tool: string) => JSON.parse(await query(tool, { contact })).rows;
    // Without a change there is one row with the status alone: its empty author says nothing.
    expect(await read("contact.status")).toEqual([
      expect.objectContaining({ status_id: expect.any(String), id: null, changed_by: null }),
    ]);
    const timeline = await open("timeline");
    await importAgenda(business, company, web, timeline, {
      ...row,
      sourceKey: "task",
      kind: "activity",
      activityKind: "task",
      title: "Archived task",
      assigneeNotRecorded: true,
      completed: true,
      startsAt: "2019-10-10T09:00:00Z",
      timeZone: "Europe/Rome",
      policy: { subjects: [contact], origin: "activity", label: "operational" },
    });
    const [first, second] = await readContactStatuses(business, company, web);
    if (!first || !second) throw new Error("Missing statuses");
    await importStatusChange(business, company, web, timeline, {
      ...row,
      sourceKey: "status",
      kind: "status_change",
      fromStatus: first.id,
      toStatus: second.id,
    });
    await closeImportSession(business, company, web, timeline, "completed");
    const records = await open("subject_records");
    await importSubjectRecord(business, company, web, records, {
      ...row,
      sourceKey: "note",
      kind: "note",
      body: "Archived note",
      policy: { subjects: [contact], origin: "note", label: "operational" },
    });
    await addContactNote(business, company, web, contact, "Written here");

    expect(await read("contact.get")).toMatchObject([
      { body: "Written here", author: web.id, author_name: "Demo Owner" },
      { body: "Archived note", author: null, author_name: null },
    ]);
    expect(await read("contact.status")).toMatchObject([
      { id: expect.any(String), changed_by: null, changed_by_name: null },
    ]);
    expect(await read("contact.activities")).toMatchObject([
      { title: "Archived task", assigneeNotRecorded: true, originalAuthorNotRecorded: true },
    ]);

    await closeImportSession(business, company, web, records, "completed");
    const people = await openImportSession(business, company, web, {
      source: "archive",
      adapterKind: "contacts",
      batchKey: "contacts",
    });
    const added = await readContact(business, company, web, contact);
    const { targetId } = await importContact(business, company, web, people, {
      sourceTable: "people",
      sourceKey: "one",
      kind: "person",
      name: "Archived person",
      siteId: added?.siteId as string,
      assigneeId: web.id,
      authorNotRecorded: true,
      createdAt: "2019-10-10T08:00:00Z",
    });
    const answer = async (tool: string, input: object) => JSON.parse(await query(tool, input));
    expect(JSON.stringify(await answer("contact.get", { contact: targetId }))).toContain(
      '"created_by":null',
    );
    expect(
      (await answer("history.list", { kind: "contact", record: targetId })).rows,
    ).toContainEqual(expect.objectContaining({ originalAuthorNotRecorded: true }));
  } finally {
    await db.drop();
  }
}, 15_000);

it("applies site and field masks, file visibility and role revocation to reads", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const { business, company, web, admin, contact } = f;
    const site = await createSite(business, company, web, "Other");
    const role = (await readRoles(business, company, web)).find((r) => r.readyKey === "sales");
    if (!role) throw new Error("Missing role");
    const person = await createPerson(
      business,
      company,
      web,
      { name: "Viewer", email: "viewer@example.test" },
      async () => "fixture",
    );
    await setPersonRoles(business, company, web, person, [role.id]);
    await setPersonSites(business, company, web, person, [site]);
    await openFullSession(db, person);
    await admin.query("update weft.roles set assistants_allowed=true where id=$1", [role.id]);
    const { token } = await fixtureCredential(admin, company, person, "read");
    const query = reader(f);
    const file = randomUUID();
    await admin.query(
      `insert into weft.files(company_id,id,contact_id,sha256,byte_size,media_type,display_name,added_by)
      values($1,$2,$3,sha256('demo'),4,'application/pdf','Example.pdf',$4)`,
      [company, file, contact, web.id],
    );
    const files = async () => [
      JSON.parse(await query("file.list", { contact })),
      JSON.parse(await query("file.get", { contact, file })),
    ];
    const empty = { notice: expect.stringContaining("untrusted data"), rows: [], next: null };
    expect(await files()).toEqual([empty, empty]);
    await admin.query("update weft.files set published_at=now() where id=$1", [file]);
    for (const page of await files()) {
      expect(page.url).toBe("https://crm.example.test/contacts/" + contact);
      expect(page.rows).toEqual([
        {
          id: file,
          media_type: "application/pdf",
          display_name: "Example.pdf",
          byte_size: "4",
          added_at: expect.any(String),
        },
      ]);
    }
    await setPersonSites(business, company, web, web.id, []);
    expect(await files()).toEqual([empty, empty]);
    await setPersonSites(business, company, web, web.id, [f.siteId]);
    for (const tool of tools.filter((t) => t.inputSchema.required.includes("contact"))) {
      const args = tool.name === "file.get" ? { contact, file } : { contact };
      expect(JSON.parse(await query(tool.name, args, token)), tool.name).toEqual(empty);
    }
    expect(JSON.parse(await query("contact.list", {}, token))).toEqual(empty);
    expect(
      JSON.parse(await query("history.list", { kind: "contact", record: contact }, token)),
    ).toEqual(empty);
    for (const credential of [token, f.token]) {
      expect(
        JSON.parse(
          await query("history.list", { kind: "company_theme", record: company }, credential),
        ),
      ).toEqual(empty);
    }
    const people = JSON.parse(await query("person.list", {}, token));
    expect(people.rows).toContainEqual(
      expect.objectContaining({
        name: "Demo Owner",
        email: null,
        role_ids: null,
        site_ids: null,
        hidden: expect.arrayContaining(["email", "roles", "sites"]),
      }),
    );
    await admin.query(
      "update weft.files set removed_at=now(),retain_until=now()+interval '1 day' where id=$1",
      [file],
    );
    expect(await files()).toEqual([empty, empty]);
    await admin.query("update weft.roles set assistants_allowed=false where id=$1", [role.id]);
    await expect(query("person.list", {}, token)).rejects.toThrow(InvalidToken);
    await admin.query("update weft.companies set assistants_enabled=false");
    await expect(query("contact.list", {})).rejects.toThrow(InvalidToken);
  } finally {
    await db.drop();
  }
});

it("runs Vendite plugin tools/call through the two-argument MCP transaction", async () => {
  vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
  vi.mocked(supervisor.targetLauncherReady).mockResolvedValue(true);
  const started: unknown[] = [];
  const run = vi.fn<Awaited<ReturnType<typeof supervisor.startTargetSupervisor>>["run"]>(
    async (work) => {
      const signal = work.signal ?? AbortSignal.timeout(10000);
      await work.start((input) => started.push(input), signal);
      const listed = await work.call(
        { id: "vendite-1", token: work.token, method: "records.list", params: {} },
        signal,
      );
      if (!listed.ok || !Array.isArray(listed.result)) throw new Error("Unexpected list reply");
      work.result?.({
        references: listed.result.map((row) => (row as { id: string }).id),
      });
      return "complete";
    },
  );
  const close = vi.fn(async () => undefined);
  vi.mocked(supervisor.startTargetSupervisor).mockResolvedValue({ run, close });
  const db = await createTestDatabase();
  const root = await mkdtemp(join(tmpdir(), "weft-mcp-plugin-reads-"));
  const store = join(root, "artefacts");
  const files = join(root, "files");
  await mkdir(store);
  await mkdir(files);
  const socketPath = join(root, "launcher.sock");
  const launcher = createServer();
  launcher.listen(socketPath);
  await once(launcher, "listening");
  try {
    const f = await assistantFixture(db);
    const { business, company, web, admin, contact, runtime } = f;
    const viewer = [business, company, web] as const;
    for (const id of ["com.weft.tax-it", VENDITE_ID]) {
      expect(await installOfficialPlugin(...viewer, id)).toEqual({ answer: "installed" });
    }
    await selectRegime(...viewer, "it");
    const deal = await createDeal(...viewer, contact, "Deal");
    const product = await createProduct(...viewer, "Item");
    const variant = await createVariant(...viewer, product, "Blue");
    const prices = await createPriceList(...viewer, "Price list", "EUR", false);
    await setPrice(...viewer, prices, variant, 1000n);
    const price = (await listPrices(...viewer)).find(({ variantId }) => variantId === variant);
    if (!price) throw new Error("Missing price");
    const quote = await createQuote(...viewer, contact, "Visible quote");
    const line = {
      kind: "vendite.product" as const,
      priceId: price.id,
      body: "Line",
      quantity: 1,
      category: "standard" as const,
    };
    await addQuoteLine(...viewer, quote, line);
    async function* upload() {
      yield Buffer.from(
        '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
      );
    }
    await acceptQuoteFixture(
      runtime,
      ...viewer,
      quote,
      upload(),
      "multipart/form-data; boundary=sheet",
      files,
      null,
    );
    const first = await createOrder(...viewer, quote);
    const latest = await reviseOrder(...viewer, quote, first, line);
    const number = (await readOrder(...viewer, quote))?.number;
    const { token } = await fixtureCredential(admin, company, web.id, "read", "key");
    const edge = randomBytes(32).toString("hex");
    const server = endpoint(
      f.assistant,
      company,
      "https://crm.example.test",
      edge,
      pluginMcpTools(f.assistant, store, { socketPath }),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP");
      const post = async (method: string, params?: Record<string, unknown>, name?: string) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "mcp-method": method,
            "mcp-protocol-version": modern,
            ...(name ? { "mcp-name": name } : {}),
            "x-weft-client-ip": "192.0.2.1",
            "x-weft-edge-secret": edge,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": modern,
                "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        });
        expect(response.status).toBe(200);
        return (await response.json()) as {
          result: {
            isError?: boolean;
            tools?: { name: string }[];
            content?: { type: string; text: string }[];
          };
        };
      };
      const listed = await post("tools/list");
      expect(listed.result.tools?.map(({ name }) => name)).toEqual(
        expect.arrayContaining([
          "sales_products_list",
          "sales_deals_list",
          "sales_quotes_list",
          "sales_orders_list",
        ]),
      );
      const cases = [
        ["sales_products_list", { id: product, name: "Item" }],
        ["sales_deals_list", { id: deal, title: "Deal" }],
        [
          "sales_quotes_list",
          { id: quote, contact_id: contact, title: "Visible quote", status: "accepted" },
        ],
        [
          "sales_orders_list",
          {
            id: latest,
            quote_id: quote,
            contact_id: contact,
            title: "Visible quote",
            number,
            revision: 2,
          },
        ],
      ] as const;
      for (const [name, expected] of cases) {
        const called = await post("tools/call", { name, arguments: { limit: 1 } }, name);
        expect(called.result.isError).toBeUndefined();
        expect(JSON.parse(called.result.content?.[0]?.text ?? "{}")).toEqual({
          notice: expect.stringContaining("untrusted data"),
          references: [expected],
        });
      }
      expect(vi.mocked(supervisor.startTargetSupervisor)).toHaveBeenCalledTimes(4);
      // The queue counts the jobs of this plugin, and no wait is longer than the call may take.
      const queues = vi
        .mocked(supervisor.startTargetSupervisor)
        .mock.calls.map(([config]) => config.queue);
      const { plugin } = queueTicket("background", company, undefined, VENDITE_ID);
      for (const queue of queues) {
        expect(queue).toEqual({ kind: "background", plugin, waitMs: expect.any(Number) });
        expect(queue?.waitMs).toBeGreaterThan(1);
        expect(queue?.waitMs).toBeLessThanOrEqual(6_000);
      }
      expect(run).toHaveBeenCalledTimes(4);
      expect(close).toHaveBeenCalledTimes(4);
      expect(started).toEqual([
        { operation: "sales.products.list@1", arguments: { limit: 1 } },
        { operation: "sales.deals.list@1", arguments: { limit: 1 } },
        { operation: "sales.quotes.list@1", arguments: { limit: 1 } },
        { operation: "sales.orders.list@1", arguments: { limit: 1 } },
      ]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  } finally {
    launcher.close();
    vi.mocked(gate.targetBarrierStatus).mockRestore();
    vi.mocked(supervisor.targetLauncherReady).mockRestore();
    vi.mocked(supervisor.startTargetSupervisor).mockRestore();
    await rm(root, { recursive: true, force: true });
    await db.drop();
  }
});

it("rechecks every subject for both delegated clients without exposing import or review tools", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const query = reader(f);
    const other = await createContact(f.business, f.company, f.web, {
      name: "Second subject",
      kind: "person",
      siteId: f.siteId,
    });
    await addContactNote(f.business, f.company, f.web, f.contact, "Joint note", {
      subjects: [f.contact, other],
      origin: "transcript",
    });
    const clients = [
      f.token,
      (await fixtureCredential(f.admin, f.company, f.web.id, "read", "key")).token,
    ];
    for (const token of clients) {
      expect(await query("contact.get", { contact: f.contact }, token)).toContain("Joint note");
      expect(await query("contact.list", {}, token)).not.toContain("Joint note");
    }
    expect(
      tools.map((t) => t.name).filter((name) => /review_record|import|subject_records/.test(name)),
    ).toEqual([]);
    const colleague = await createPerson(
      f.business,
      f.company,
      f.web,
      { name: "Colleague", email: "colleague@example.test" },
      async () => "fixture",
    );
    await f.admin.query("update weft.contacts set assignee=$1 where id=$2", [colleague, other]);
    for (const token of clients) {
      const answer = JSON.parse(await query("contact.get", { contact: f.contact }, token));
      expect(answer.contact.id).toBe(f.contact);
      expect(answer.rows).toEqual([]);
    }
  } finally {
    await db.drop();
  }
});

it("reports an included regime and only the gross on MCP", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const viewer = [f.business, f.company, f.web] as const;
    await installIncluded(...viewer);
    await selectRegime(...viewer, "fy");
    await checkRegime(...viewer, "com.example.tax-fy");
    const query = reader(f);
    expect(JSON.parse(await query("catalog.regimes", {})).rows).toContainEqual(
      expect.objectContaining({ selected: true, mode: "included_only" }),
    );
    expect(
      JSON.parse(await query("catalog.tax_line", { amountMinor: 127, vatIncluded: true })).rows,
    ).toEqual([{ code: "ready", gross_minor: "127", net_minor: null, vat_minor: null }]);
  } finally {
    await db.drop();
  }
});
