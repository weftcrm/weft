// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { CONTACT_RELATION_CHANGED_REF, CORE_ACTIONS } from "../src/core-actions.ts";
import { CONTACT_LIMITS, contactRelationChange, contactRelationSearch } from "../src/index.ts";

it("normalizes the pair and declares a strict action that is its own inverse", () => {
  const first = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const second = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
  expect(contactRelationChange(first, second.toUpperCase(), null, "family", null)).toEqual({
    relatedId: second,
    expectedRevision: null,
    type: "family",
    direction: null,
  });
  expect(CORE_ACTIONS.find((action) => action.ref === CONTACT_RELATION_CHANGED_REF)?.undo).toEqual({
    kind: "inverse",
    action: CONTACT_RELATION_CHANGED_REF,
  });
});

it("strips controls and counts search text by characters", () => {
  expect(contactRelationSearch("  Pa\u0000o\u007flo\u009f  ")).toBe("Paolo");
  const search = "🍃".repeat(CONTACT_LIMITS.search);
  expect(contactRelationSearch(`${search}a`)).toBe(search);
});
