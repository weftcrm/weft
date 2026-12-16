// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import { createTestDatabase } from "@weft/core/testing";
import { expect, it } from "vitest";
import { assistantFixture, fixtureCredential } from "../../core/src/assistant-demo.ts";
import { admit, session } from "../src/database.ts";
import { BadInput, readTool, tools } from "../src/reads.ts";

it("runs every read as the delegated person and binds pagination to the connection", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const key = randomBytes(32);
    const query = (tool: string, args: unknown, token = f.token) =>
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
    const values: Record<string, string> = {
      contact: f.contact,
      kind: "contact",
      record: f.contact,
      day: "2026-07-28",
      value: '"example"',
    };
    for (const tool of tools) {
      const args = Object.fromEntries(
        tool.inputSchema.required.map((k) => [k, values[k] ?? randomUUID()]),
      );
      try {
        const answer = await query(tool.name, args);
        expect(JSON.parse(answer).rows).toBeInstanceOf(Array);
      } catch (error) {
        if (!["record.list", "record.get", "contact.custom_search"].includes(tool.name))
          throw error;
        expect(error).toBeInstanceOf(BadInput);
      }
    }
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
