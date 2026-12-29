// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { containsCode } from "./db/plaintext.ts";

it("distinguishes a plaintext code from digits in generated identifiers", () => {
  const code = "123456";
  const id = "123456ab-1111-4111-8111-111111111111";
  const digest = code.padEnd(64, "a");
  const at = "2026-01-02T03:04:05.123456+00:00";
  const view = { createdAt: at, created: at, source: digest, [id]: { list: null } };
  expect(containsCode("view", view, code)).toBe(false);
  for (const key of Object.keys(view)) {
    expect(containsCode("view", { ...view, [key]: code }, code)).toBe(true);
  }
  expect(containsCode("view", { createdAt: at + code }, code)).toBe(true);
  expect(containsCode("view", { source: digest + code }, code)).toBe(true);
  expect(containsCode("actor_name", id, code)).toBe(false);
  expect(containsCode("effect_key", `sms_${id.replaceAll("-", "")}`, code)).toBe(false);
  expect(containsCode("undo_digest", digest, code)).toBe(false);
  expect(containsCode("body", { previous: [id, { message: `${id}:${code}` }] }, code)).toBe(true);
  expect(containsCode("payload", { plugin_event_xact: code }, code)).toBe(true);
  expect(containsCode("payload", { [code]: false }, code)).toBe(true);
  expect(containsCode("document", { value: 123456 }, code)).toBe(true);
  expect(containsCode("undo_digest", digest + code, code)).toBe(true);
});
