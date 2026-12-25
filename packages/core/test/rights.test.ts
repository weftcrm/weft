// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { namedPeople, validateJournal } from "../src/restore.ts";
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
  validateJournal([{ ...event, operation: 9 }], 1);
  validateJournal([{ ...event, operation: 10 }], 1);
  validateJournal([{ ...event, operation: 11 }], 1);
  const withText = { ...event, body: "not allowed" };
  for (const list of [[withText], [], [{ ...event, ordinal: 2 }], [event, event]])
    expect(() => validateJournal(list, 1)).toThrow();
  expect(() => validateJournal([event], 2)).toThrow();
  expect(() => validateJournal([{ ...event, operation: 12 as 1 }], 1)).toThrow();
});

it("reads the contacts that the journal names for an entry, and refuses names of nothing", () => {
  const [entry, first, second] = [randomUUID(), randomUUID(), randomUUID()];
  const at = (operation: 7 | 10 | 11, subject: string, id = randomUUID()) => ({
    id,
    ordinal: 1,
    operation,
    subject,
  });
  const erased = at(7, first, entry);
  const named = namedPeople([
    erased,
    at(7, second),
    at(10, entry),
    at(11, first),
    at(11, second),
    at(7, first),
  ]);
  expect([...named]).toEqual([[entry, [first, second]]]);
  for (const entries of [
    [erased, at(11, first)],
    [at(10, entry), at(11, first), erased],
    [erased, at(10, entry)],
    [erased, at(10, entry), at(7, second)],
    [erased, at(10, entry), at(11, first), at(7, second), at(11, second)],
  ])
    expect(() => namedPeople(entries)).toThrow("Invalid rights journal");
});
