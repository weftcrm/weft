// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import {
  addContactNote,
  createPerson,
  createSite,
  INDEXER_ROLE,
  JOBS_ROLE,
  publishContactFields,
  readContactCustomFields,
  readRecordTypes,
  readRoles,
  requestContactIndex,
  runOnce,
  setContactCustomValue,
  setPersonRoles,
  setPersonSites,
  writeRecordContract,
} from "@weft/core";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { expect, it } from "vitest";
import { assistantFixture, fixtureCredential } from "../../core/src/assistant-demo.ts";
import { admit, InvalidToken, session } from "../src/database.ts";
import { BadInput, readTool, tools } from "../src/reads.ts";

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
  return { version, record, second, field, value };
}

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
});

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
});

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
