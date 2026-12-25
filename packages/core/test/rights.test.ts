// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { validateJournal } from "../src/restore.ts";
import { coreStores, rightsRegistry } from "../src/rights.ts";

it("requires every core and extension handler and suppresses shared data", async () => {
  const stores = [...coreStores, "derived"];
  const handlers = stores.map((module) => ({
    module,
    async handle() {
      return { review: module === "derived", data: module };
    },
  }));
  for (const missing of stores)
    expect(() =>
      rightsRegistry(
        stores,
        handlers.filter((h) => h.module !== missing),
      ),
    ).toThrow();
  const result = await rightsRegistry(
    stores,
    handlers,
  )({
    operation: "export",
    subject: { kind: "person", id: randomUUID(), plugin: "example.shelf" },
  });
  expect(result.review).toBe(true);
  expect(Object.keys(result.data)).toEqual([...coreStores]);
});

it("rejects extra text, missing entries, duplicates and a stale replica", () => {
  const event = { id: randomUUID(), subject: randomUUID(), operation: 1 as const, ordinal: 1 };
  validateJournal([event], 1);
  validateJournal([{ ...event, operation: 6 }], 1);
  validateJournal([{ ...event, operation: 7 }], 1);
  validateJournal([{ ...event, operation: 8 }], 1);
  const withText = { ...event, body: "not allowed" };
  for (const list of [[withText], [], [{ ...event, ordinal: 2 }], [event, event]])
    expect(() => validateJournal(list, 1)).toThrow();
  expect(() => validateJournal([event], 2)).toThrow();
  expect(() => validateJournal([{ ...event, operation: 10 as 1 }], 1)).toThrow();
});
