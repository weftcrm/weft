// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { collect, defaults, ExpiredCursor, project, readSlot, reconcile } from "./src/sync.ts";

const event = {
  id: "occurrence",
  etag: "v1",
  start: { dateTime: "2027-03-28T01:30:00+01:00" },
  end: { dateTime: "2027-03-28T03:30:00+02:00" },
};
const base = readSlot(event);
if (!base) throw new Error("Missing test slot");
it("preserves cancellations and detects concurrent moves", () => {
  expect(base.end - base.start).toBe(3600000);
  const moved = { ...base, start: base.start + 60000 };
  const removed = { ...event, status: "cancelled" };
  expect(reconcile(base, base, removed)).toBe("confirm");
  expect(reconcile(base, null, removed)).toBe("retire");
  expect(reconcile(base, moved, removed)).toBe("conflict");
  expect(reconcile(base, moved)).toBe("push");
  expect(reconcile(moved, moved, event)).toBe("pull");
  expect(reconcile(base, base, event)).toBe("none");
  expect(reconcile(base, moved, { ...event, end: { dateTime: "2027-03-28T05:30:00+02:00" } })).toBe(
    "conflict",
  );
});
it("exports only allowed fields", () => {
  const item = {
    kind: "call" as const,
    start: base.start,
    duration: null,
    name: "Example",
    site: "South",
    notes: "private",
  };
  expect(project(item, defaults)).toEqual({
    summary: "Weft",
    location: "",
    start: { dateTime: "2027-03-28T00:30:00.000Z" },
    end: { dateTime: "2027-03-28T01:00:00.000Z" },
  });
});
it("discards partial pages on expiry and keeps separate occurrences", async () => {
  const result = await collect("expired", async (cursor, page) => {
    if (cursor && page) throw new ExpiredCursor();
    if (cursor) return { items: [event], nextPageToken: "more" };
    return {
      items: ["one", "two"].map((id) => ({ ...event, id, recurringEventId: "series" })),
      nextSyncToken: "new",
    };
  });
  expect([...result.events.keys()]).toEqual(["one", "two"]);
  expect(result.cursor).toBe("new");
});

it("checks an absent occurrence by id and never replays reassignment", async () => {
  const start = Date.UTC(2038, 8, 1, 10);
  const slot = { start, end: start + 3600000 };
  const item = {
    kind: "delivery" as const,
    start,
    editable: true,
    cancelled: false,
    name: null,
    site: null,
  };
  const snapshot = {
    items: { appointment: item },
    settings: null,
    links: { instance: { item: "appointment", etag: "one", ...slot, actual: false } },
    privateEvents: {},
    today: "2037-01-01",
  };
  const calls: string[] = [];
  const api = {
    async get(id: string) {
      calls.push(id);
      return { id, etag: "two", ...project({ ...item, duration: null }, defaults) };
    },
    async remove(id: string) {
      calls.push("delete " + id);
    },
    async insert(): Promise<never> {
      throw new Error("unexpected insert");
    },
    async patch(): Promise<never> {
      throw new Error("unexpected patch");
    },
  };
  const { synchronize } = await import("./src/sync.ts");
  const first = await synchronize({ ...snapshot, items: {} }, new Map(), api, String, String);
  await synchronize({ ...snapshot, items: {}, links: first.links }, new Map(), api, String, String);
  expect(calls).toEqual(["instance", "delete instance"]);
  expect(first.links.instance?.state).toBe("retired");
});

it("keeps all-day events private and accepts an edited duration without echo", async () => {
  const { synchronize } = await import("./src/sync.ts");
  const start = Date.UTC(2038, 8, 1, 10);
  const item = {
    kind: "meeting" as const,
    start,
    editable: true,
    cancelled: false,
    name: null,
    site: null,
  };
  const snapshot = {
    items: { a: item },
    settings: null,
    links: {
      one: { item: "a", etag: "one", start, end: start + 3600000, actual: false, external: true },
    },
    privateEvents: {},
    today: "2038-09-01",
  };
  const edited = { id: "one", etag: "two", ...project({ ...item, duration: 5400000 }, defaults) };
  const day = { id: "day", etag: "one", start: { date: "2038-09-02" }, summary: "Private" };
  const fail = async (): Promise<never> => {
    throw new Error("unexpected request");
  };
  const api = { get: fail, patch: fail, insert: fail, remove: fail };
  const events = new Map<string, import("./src/sync.ts").Event>([
    ["one", edited],
    ["day", day],
  ]);
  const first = await synchronize(snapshot, events, api, String, String);
  expect(first.links.one?.actual).toBe(true);
  expect(first.privateEvents.day?.date).toBe("2038-09-02");
  const second = await synchronize({ ...snapshot, ...first }, events, api, String, String);
  expect(second.moves).toEqual([]);
  expect(second.links).toEqual(first.links);
});

it("keeps all the days of an event, and whether its person is free", async () => {
  const { synchronize } = await import("./src/sync.ts");
  const fail = async (): Promise<never> => {
    throw new Error("unexpected request");
  };
  const day = (id: string, start: string, end: string, more: object = {}) =>
    [id, { id, etag: "one", start: { date: start }, end: { date: end }, ...more }] as const;
  const events = new Map<string, import("./src/sync.ts").Event>([
    day("over", "2038-08-20", "2038-09-01"),
    day("running", "2038-08-25", "2038-09-03"),
    day("birthday", "2038-09-02", "2038-09-03", { transparency: "transparent" }),
    [
      "lunch",
      {
        id: "lunch",
        etag: "one",
        start: { dateTime: "2038-09-02T10:00:00Z" },
        end: { dateTime: "2038-09-02T11:00:00Z" },
        transparency: "transparent",
      },
    ],
  ]);
  const { privateEvents } = await synchronize(
    { items: {}, settings: null, links: {}, privateEvents: {}, today: "2038-09-01" },
    events,
    { get: fail, patch: fail, insert: fail, remove: fail },
    String,
    String,
  );
  expect({ ...privateEvents }).toEqual({
    running: { summary: "", etag: "one", date: "2038-08-25", until: "2038-09-03" },
    birthday: { summary: "", etag: "one", date: "2038-09-02", until: "2038-09-03", free: true },
    lunch: {
      summary: "",
      etag: "one",
      start: Date.UTC(2038, 8, 2, 10),
      end: Date.UTC(2038, 8, 2, 11),
      free: true,
    },
  });
});

it("isolates a failed occurrence without losing its link or blocking other changes", async () => {
  const { synchronize } = await import("./src/sync.ts");
  const start = Date.UTC(2038, 8, 1, 10);
  const item = {
    kind: "meeting" as const,
    start,
    editable: true,
    cancelled: false,
    name: null,
    site: null,
  };
  const link = {
    item: "first",
    etag: "old",
    start,
    end: start + 3600000,
    actual: false,
    external: true,
  };
  const snapshot = {
    items: { first: item, second: item },
    settings: null,
    links: { bad: link, good: { ...link, item: "second" } },
    privateEvents: {},
    today: "2038-09-01",
  };
  const fail = async (): Promise<never> => {
    throw new Error("unavailable");
  };
  const changed = {
    id: "good",
    etag: "new",
    ...project({ ...item, start: start + 3600000, duration: null }, defaults),
  };
  const errors: unknown[] = [];
  const result = await synchronize(
    snapshot,
    new Map([["good", changed]]),
    { get: fail, patch: fail, remove: fail, insert: fail },
    String,
    String,
    (e) => errors.push(e),
  );
  expect(errors).toHaveLength(1);
  expect(result.links.bad).toEqual(link);
  expect(result.moves).toEqual([{ item: "second", start: start + 3600000 }]);
});
