// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import {
  issuePluginContext,
  listPluginRecords,
  type PluginContextTarget,
  pluginRecordJson,
  projectPluginContact,
  projectPluginEvent,
  readPluginRecord,
  undoPluginRecord,
  writePluginRecord,
} from "../src/plugin-context.ts";

const target: PluginContextTarget = {
  companyId: "11111111-1111-4111-8111-111111111111",
  actor: {
    kind: "user",
    id: "22222222-2222-4222-8222-222222222222",
    credential: { kind: "web" as const, session: "" },
  },
  operation: "core.contact.read@1",
  pluginId: "com.example.saluti",
  targetId: "33333333-3333-4333-8333-333333333333",
};

it("validates the token and request bounds before connecting", async () => {
  const connect = vi.fn().mockRejectedValue({ code: "42501" });
  const pool = { connect } as unknown as pg.Pool;
  const token = randomBytes(32).toString("hex");
  const denied = { answer: "denied" };
  for (const invalid of ["", token.slice(1), `${token}0`, `${token.slice(1)}\n`, "z".repeat(64)]) {
    expect(await projectPluginContact(pool, target, invalid, ["name"])).toEqual(denied);
  }
  for (const fields of [[], ["name", "name"], ["email"], ["name", "phone", "email"]]) {
    expect(await projectPluginContact(pool, target, token, fields)).toEqual(denied);
  }
  expect(
    (await issuePluginContext(pool, { ...target, pluginId: "com.example.bad\0" })) === null,
  ).toBe(true);
  expect(
    (await issuePluginContext(pool, { ...target, targetId: `${target.targetId}\n` })) === null,
  ).toBe(true);
  expect(
    (await issuePluginContext(pool, target, { pluginId: target.pluginId, token: `${token}0` })) ===
      null,
  ).toBe(true);
  expect(await projectPluginEvent(pool, target, token)).toEqual(denied);
  expect(connect).toHaveBeenCalledTimes(0);
  expect(await projectPluginContact(pool, target, token, ["name", "phone"])).toEqual(denied);
  expect(connect).toHaveBeenCalledTimes(1);
});

it("validates plugin record list, read, write, and undo bounds before connecting", async () => {
  const connect = vi.fn().mockRejectedValue({ code: "42501" });
  const pool = { connect } as unknown as pg.Pool;
  const token = randomBytes(32).toString("hex");
  const recordTarget: PluginContextTarget = { ...target, operation: "core.plugin.records@1" };

  expect(
    await listPluginRecords(pool, target, token, {
      resource: "saluti.greeting",
      fields: ["label"],
    }),
  ).toEqual({ status: "invalid" });
  expect(
    await listPluginRecords(pool, recordTarget, "short", {
      resource: "saluti.greeting",
      fields: ["label"],
    }),
  ).toEqual({ status: "invalid" });
  expect(
    await listPluginRecords(pool, recordTarget, token, {
      resource: "saluti.greeting",
      fields: ["unknown"],
    }),
  ).toEqual({ status: "invalid" });
  expect(
    await listPluginRecords(pool, recordTarget, token, {
      resource: "saluti.greeting",
      fields: ["label"],
      limit: 51,
    }),
  ).toEqual({ status: "invalid" });
  expect(
    await readPluginRecord(pool, recordTarget, token, "saluti.greeting", "BAD KEY", ["label"]),
  ).toEqual({ status: "invalid" });
  expect(
    await writePluginRecord(pool, recordTarget, token, {
      op: "update",
      resource: "saluti.greeting",
      recordKey: "greeting-1",
      fields: { label: "Hello" },
    }),
  ).toEqual({ status: "invalid" });
  expect(
    await writePluginRecord(pool, recordTarget, token, {
      op: "create",
      resource: "saluti.greeting",
      recordKey: "greeting-1",
      fields: { secret: "nope" },
    }),
  ).toEqual({ status: "invalid" });
  expect(
    await undoPluginRecord(pool, recordTarget, token, {
      resource: "saluti.greeting",
      recordKey: "greeting-1",
      factId: "not-a-uuid",
    }),
  ).toEqual({ status: "invalid" });
  expect(connect).toHaveBeenCalledTimes(0);

  expect(
    await listPluginRecords(pool, recordTarget, token, {
      resource: "saluti.greeting",
      fields: ["record_key", "label", "version"],
      limit: 10,
    }),
  ).toEqual({ status: "denied" });
  expect(connect).toHaveBeenCalledTimes(1);
});

it("rejects malformed record text before PostgreSQL can echo values", () => {
  for (const value of ["sample\0text", "sample\ud800text"]) {
    expect(() => pluginRecordJson({ value })).toThrow(/^Invalid plugin record$/);
  }
  expect(pluginRecordJson({ value: "\u{1f4e6}" })).toBe(JSON.stringify({ value: "\u{1f4e6}" }));
});
