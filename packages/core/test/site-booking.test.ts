// SPDX-License-Identifier: AGPL-3.0-only
// What a website may ask and send for a booking, and what each word of the database becomes.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import { bookSiteVisit, readSiteSlots } from "../src/site-booking.ts";

const KEY = `weft_site_${"k".repeat(43)}`;
const company = randomUUID();
const body = {
  id: "0b8f6b0e-6f0e-4a53-9c1e-1f2f3a4b5c6d",
  name: "Lia Verdi",
  email: "lia@example.test",
  start: "2031-03-04T10:00:00+01:00",
  place: "shop",
};
/** A pool whose functions of the website give these answers, one for each call. */
const database = (...answers: unknown[]) => {
  const query = vi.fn(async (text: unknown, _values?: unknown[]) => ({
    command: String(text).toUpperCase(),
    rows: String(text).includes("weft.web_") ? [{ answer: answers.shift() ?? null }] : [{}],
  }));
  const client = {
    query,
    release: () => {},
    on: () => {},
    off: () => {},
    removeListener: () => {},
  };
  return { query, pool: { connect: async () => client } as never as pg.Pool };
};
const headers = (key: string) => ({ authorization: `Bearer ${key}` });
const post = (content: unknown, key = KEY) =>
  new Request("https://example.test/api/site/book", {
    method: "POST",
    headers: headers(key),
    body: typeof content === "string" ? content : JSON.stringify(content),
  });
const get = (query: string, key = KEY) =>
  new Request(`https://example.test/api/site/slots${query}`, { headers: headers(key) });

it("reads nothing for a key that does not open", async () => {
  for (const key of ["", `${KEY}x`, KEY]) {
    const request = post(body, key);
    expect(await bookSiteVisit(database(null).pool, company, request)).toBeNull();
    expect(request.bodyUsed).toBe(false);
    expect(await readSiteSlots(database(null).pool, company, get("?days=99", key))).toBeNull();
  }
});

it("answers a database one version older like a missing page", async () => {
  const old = database();
  old.query.mockImplementation(async (text) => {
    if (String(text).includes("web_ask")) throw Object.assign(new Error("no"), { code: "42883" });
    return { command: String(text).toUpperCase(), rows: [{}] } as never;
  });
  expect(await bookSiteVisit(old.pool, company, post(body))).toBeNull();
  expect(await readSiteSlots(old.pool, company, get(""))).toBeNull();
});

it.each([
  [{ answer: "booked", booking: "b", start: body.start }, 200, { booking: "b", start: body.start }],
  [{ answer: "taken" }, 409, { error: "taken" }],
  [{ answer: "different" }, 409, { error: "different" }],
  [{ answer: "place" }, 400, { error: "invalid", fields: ["place"] }],
  [{ answer: "person" }, 429, { error: "bookings" }, "86400"],
  [{ answer: "minute" }, 429, { error: "limit" }, "60"],
  [{ answer: "day" }, 429, { error: "limit" }, "3600"],
])("answers %j with %i", async (said, status, content, retry: string | null = null) => {
  const { pool, query } = database("open", said);
  const answer = await bookSiteVisit(pool, company, post(body));
  expect([answer?.status, await answer?.json()]).toEqual([status, content]);
  expect(answer?.headers.get("retry-after")).toBe(retry);
  expect(answer?.headers.get("cache-control")).toBe("no-store");
  expect(JSON.stringify(query.mock.calls)).not.toContain(KEY);
});

it("keeps the hour and the place apart from what the visitor says of themselves", async () => {
  const { pool, query } = database("open", { answer: "taken" });
  await bookSiteVisit(pool, company, post({ ...body, place: "video" }));
  const values = query.mock.calls.find(([text]) => String(text).includes("web_book"))?.[1];
  expect(values?.slice(3)).toEqual([
    { name: "Lia Verdi", email: "lia@example.test" },
    "2031-03-04T09:00:00.000Z",
    true,
  ]);
});

it("names what is wrong in a booking", async () => {
  const wrong = async (content: unknown) => {
    const answer = await bookSiteVisit(database("open").pool, company, post(content));
    return ((await answer?.json()) as { fields?: string[] } | undefined)?.fields;
  };
  const { start: _, place: __, ...form } = body;
  expect(await wrong(form)).toEqual(["start", "place"]);
  expect(await wrong({ ...body, start: "2031-03-04T10:00:00" })).toEqual(["start"]);
  expect(await wrong({ ...body, start: "2031-02-30T10:00:00Z" })).toEqual(["start"]);
  expect(await wrong({ ...body, start: "2031-03-04T10:00:30Z" })).toEqual(["start"]);
  expect(await wrong({ ...body, place: "Video", other: 1 })).toEqual(["other", "place"]);
  expect(await wrong("{")).toEqual(["body"]);
});

it("asks for seven days from today, and at most for thirty-one", async () => {
  const { pool, query } = database("open", { hours: [] });
  expect((await readSiteSlots(pool, company, get("")))?.status).toBe(200);
  const values = query.mock.calls.find(([text]) => String(text).includes("web_slots"))?.[1];
  expect(values?.slice(1)).toEqual([null, 7]);
  for (const query of ["?days=32", "?days=0", "?days=1e1", "?from=2031-02-30", "?from=&days=1"])
    expect((await readSiteSlots(database("open").pool, company, get(query)))?.status, query).toBe(
      400,
    );
  const busy = await readSiteSlots(database("minute").pool, company, get(""));
  expect([busy?.status, busy?.headers.get("retry-after")]).toEqual([429, "60"]);
});

it("takes the example of the guide", async () => {
  const guide = readFileSync(
    new URL("../../../docs/site/content/docs/crm/website.mdx", import.meta.url),
    "utf8",
  );
  const example = /```json title="booking.json"\n([\s\S]*?)```/.exec(guide)?.[1] ?? "";
  const { pool } = database("open", { answer: "booked" });
  expect((await bookSiteVisit(pool, company, post(example)))?.status).toBe(200);
});
