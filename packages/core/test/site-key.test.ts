// SPDX-License-Identifier: AGPL-3.0-only
// What the contact form of a website may send, and what reaches the database.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import {
  CAMPAIGN,
  CLICK_IDS,
  receiveSiteContact,
  SITE_REQUEST_BYTES,
  siteRequest,
} from "../src/site-key.ts";

const id = "0b8f6b0e-6f0e-4a53-9c1e-1f2f3a4b5c6d";
const least = { id, name: "Lia Verdi", email: "lia@example.test" };
const wrong = (part: unknown) => {
  const read = siteRequest(part);
  return "wrong" in read ? read.wrong : [];
};
const kept = (part: object) => {
  const read = siteRequest({ ...least, ...part });
  if ("wrong" in read) throw new Error(read.wrong.join());
  return read;
};

it("needs a number, a name and a phone or an email", () => {
  expect(wrong(null)).toEqual(["body"]);
  expect(wrong([least])).toEqual(["body"]);
  expect(wrong({})).toEqual(["id", "name", "phone", "email"]);
  expect(wrong({ ...least, id: "7" })).toEqual(["id"]);
  expect(wrong({ ...least, email: null, phone: "+39 333 0000001" })).toEqual([]);
  expect(wrong({ ...least, phone: "12" })).toEqual(["phone"]);
  expect(wrong({ ...least, email: "lia" })).toContain("email");
});

it("refuses every unknown field by its name", () => {
  expect(
    wrong({
      ...least,
      source: "x",
      answers: [{ label: "a", text: "b", html: "c" }],
      marketing: { text: "a", version: "1", at: "2031-03-03T10:00:00Z", channel: "sms" },
      click: { gclid: "a", ip: "192.0.2.1" },
      ["x".repeat(500)]: 1,
    }),
  ).toEqual(["source", "x".repeat(60), "answers.0.html", "marketing.channel", "click.ip"]);
  expect(wrong(JSON.parse(`{"id":"${id}","name":"A","email":"a@b.it","__proto__":{}}`))).toEqual([
    "__proto__",
  ]);
  const many = Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`f${n}`, 1]));
  expect(wrong({ ...least, ...many })).toHaveLength(20);
});

it.each([
  ["message", { message: "a".repeat(4001) }],
  ["message", { message: 7 }],
  ["form", { form: "a".repeat(61) }],
  ["form", { form: "contact form" }],
  ["answers", { answers: Array(21).fill({ label: "a", text: "b" }) }],
  ["answers.0.label", { answers: [{ label: "a".repeat(201), text: "b" }] }],
  ["answers.0.text", { answers: [{ label: "a", text: "b".repeat(1001) }] }],
  ["answers.0.text", { answers: [{ label: "a" }] }],
  ["marketing", { marketing: true }],
  ["marketing.version", { marketing: { text: "a", at: "2031-03-03T10:00:00Z" } }],
  ["marketing.at", { marketing: { text: "a", version: "1", at: "3 March" } }],
  ["marketing.at", { marketing: { text: "a", version: "1", at: "2031-03-03T10:00:00" } }],
  ["click.gclid", { click: { gclid: "a".repeat(513) } }],
  ["click.fbc", { click: { fbc: "a b" } }],
  ["click.utm_source", { click: { utm_source: "a".repeat(201) } }],
  ["click.at", { click: { at: "yesterday" } }],
  ["click.landing", { click: { landing: "javascript:alert(1)" } }],
  ["click.landing", { click: { landing: `https://example.test/${"a".repeat(2000)}` } }],
])("names %s when it is wrong or too long", (field, part) => {
  expect(wrong({ ...least, ...part })).toEqual([field]);
});

it("keeps of the first page only the names it knows", () => {
  const landing = (address: string) => kept({ click: { landing: address } }).details.click?.landing;
  expect(
    landing(
      "https://lia:secret@example.test:8443/beds/king?email=lia@example.test&gclid=abc&utm_source=mail&fbclid=a%20b#name=lia",
    ),
  ).toBe("https://example.test:8443/beds/king?gclid=abc&utm_source=mail");
  expect(landing("https://example.test")).toBe("https://example.test/");
});

it("keeps plain text and turns the times of the website into one form", () => {
  const { details } = kept({
    message: "  Hello\r\nthere\u0000\u202e <b>x</b> ",
    answers: [{ label: "City\u0007", text: "Milan" }],
    marketing: { text: "Yes", version: "3", at: "2031-03-03T10:00:00+01:00" },
  });
  expect(details.message).toMatch(/^Hello\nthere/);
  expect(details.message).not.toContain("\u0000");
  expect(details.answers).toEqual([{ label: "City", text: "Milan" }]);
  expect(details.marketing?.at).toBe("2031-03-03T09:00:00.000Z");
});

it("removes what nobody sees and keeps the joiners that a language or an emoji needs", () => {
  const joined = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u{1f469}\u200d\u{1f4bb}\ufe0f";
  const hidden = "\u202e\u2066\u200b\u200f\u00ad\ufeff\u{e0041}";
  const { details } = kept({
    name: `Li${hidden}a`,
    message: `${hidden}${joined}\n${hidden}ok`,
    answers: [{ label: `Ci${hidden}ty`, text: joined }],
    click: { utm_term: `be${hidden}ds` },
  });
  expect(details.name).toBe("Lia");
  expect(details.message).toBe(`${joined}\nok`);
  expect(details.answers).toEqual([{ label: "City", text: joined }]);
  expect(details.click).toEqual({ utm_term: "beds" });
  expect(siteRequest({ ...least, id, message: `${hidden} \u200d` })).toEqual({
    wrong: ["message"],
  });
});

it("takes the request of the guide as it is written", () => {
  const guide = readFileSync(
    new URL("../../../docs/site/content/docs/crm/website.mdx", import.meta.url),
    "utf8",
  );
  const example = JSON.parse(/```json title="request.json"\n([^`]+)```/.exec(guide)?.[1] ?? "");
  const read = siteRequest(example);
  expect(read).not.toHaveProperty("wrong");
  for (const name of [...CLICK_IDS, ...CAMPAIGN]) expect(guide).toContain(`\`${name}\``);
});

it("gives the same mark to the same content only", () => {
  const first = kept({ click: { gclid: "a", fbc: "b" } });
  const { email, name } = least;
  const turned = siteRequest({
    click: { fbc: "b", gclid: "a" },
    email,
    name,
    id: id.toUpperCase(),
  });
  expect(turned).toEqual(first);
  expect(kept({ click: { gclid: "a", fbc: "c" } }).content).not.toEqual(first.content);
  // The same words with another number do not show that they are the same.
  expect(kept({ id: randomUUID(), click: { gclid: "a", fbc: "b" } }).content).not.toEqual(
    first.content,
  );
});

const KEY = `weft_site_${"A".repeat(43)}`;
/** A database that gives these answers, one for each question. */
const database = (...answers: (string | null)[]) => {
  const query = vi.fn(async (text: string, _values?: unknown[]) =>
    text.includes("web_receive")
      ? { rows: [{ answer: answers.shift() ?? null }] }
      : { rows: [], command: text.toUpperCase() },
  );
  return {
    query,
    pool: {
      connect: async () => ({
        query,
        release: () => {},
        on: () => {},
        off: () => {},
        removeListener: () => {},
      }),
    } as never as pg.Pool,
  };
};
const post = (body: NonNullable<RequestInit["body"]>, headers: Record<string, string> = {}) =>
  new Request("https://example.test/api/site/contact", {
    method: "POST",
    body,
    headers: { authorization: `Bearer ${KEY}`, ...headers },
    duplex: "half",
  } as RequestInit);
const company = randomUUID();

it("does not read the body for a key that does not open", async () => {
  for (const authorization of ["", KEY, `Bearer ${KEY}x`, `Bearer ${KEY}`]) {
    const request = post(JSON.stringify(least), { authorization });
    expect(await receiveSiteContact(database(null).pool, company, request)).toBeNull();
    expect(request.bodyUsed).toBe(false);
  }
});

it("stops reading a body that is too big, also without its length", async () => {
  let reads = 0;
  const endless = new ReadableStream({
    pull(controller) {
      reads++;
      controller.enqueue(new Uint8Array(4096));
    },
  });
  const answer = await receiveSiteContact(database("open").pool, company, post(endless));
  expect(answer?.status).toBe(413);
  expect(await answer?.json()).toEqual({ error: "too_big" });
  expect(reads).toBeLessThanOrEqual(SITE_REQUEST_BYTES / 4096 + 3);
});

it.each([
  ["received", 202, { received: true }, null],
  ["different", 409, { error: "different" }, null],
  ["minute", 429, { error: "limit" }, "60"],
  ["day", 429, { error: "limit" }, "3600"],
])("answers %s with %i", async (said, status, body, retry) => {
  const { pool, query } = database("open", said);
  const answer = await receiveSiteContact(pool, company, post(JSON.stringify(least)));
  expect(answer?.status).toBe(status);
  expect(await answer?.json()).toEqual(body);
  expect(answer?.headers.get("retry-after")).toBe(retry);
  expect(JSON.stringify(query.mock.calls)).not.toContain(KEY);
});

it("names the wrong fields, and answers a body that is not JSON in the same way", async () => {
  for (const [body, fields] of [
    ["{", ["body"]],
    ["null", ["body"]],
    [new Uint8Array([0x22, 0xff, 0x22]), ["body"]],
    [JSON.stringify({ ...least, x: 1 }), ["x"]],
  ] as const) {
    const answer = await receiveSiteContact(database("open").pool, company, post(body));
    expect(answer?.status).toBe(400);
    expect(await answer?.json()).toEqual({ error: "invalid", fields });
  }
});
