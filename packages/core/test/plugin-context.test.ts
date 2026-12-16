// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import {
  issuePluginContext,
  type PluginContextTarget,
  projectPluginContact,
  projectPluginEvent,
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
