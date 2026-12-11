// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { contactIndexName } from "../src/index-build-worker.ts";

it("derives fixed DDL names from a database UUID only", () => {
  const id = "550e8400-e29b-41d4-a716-446655440000";
  expect(contactIndexName(id, false)).toBe("contact_index_550e8400e29b41d4a716446655440000_s");
  expect(contactIndexName(id, true)).toBe("contact_index_550e8400e29b41d4a716446655440000_u");
  for (const candidate of ["Codice cliente", `${id} '`, id.toUpperCase(), id.replaceAll("-", "")]) {
    expect(() => contactIndexName(candidate, false)).toThrow("invalid index build id");
  }
});
