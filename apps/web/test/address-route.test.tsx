// SPDX-License-Identifier: AGPL-3.0-only
// What the server takes from the address field and answers to it, and what the owner reads before
// switching the suggestions on. Invented data only.
import type { AddressView } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  person: vi.fn(),
  suggest: vi.fn(),
  complete: vi.fn(),
  log: vi.fn(),
  Forbidden: class extends Error {},
}));
vi.mock("../lib/visitor", () => ({ requirePerson: core.person, ForbiddenError: core.Forbidden }));
vi.mock("../lib/auth", () => ({ authSettings: () => ({ baseURL: "https://crm.example.test" }) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/log", () => ({ logEvent: core.log }));
vi.mock("../i18n/request", () => ({ requestLocale: async () => "it" }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  suggestAddresses: core.suggest,
  completeAddress: core.complete,
}));

import { POST } from "../app/contacts/address/route";
import { renderAddress } from "../app/settings/address";

const session = "00000000-0000-4000-8000-000000000001";
const contact = "00000000-0000-4000-8000-000000000002";
const ask = async (body: unknown, headers: Record<string, string> = {}) => {
  const response = await POST(
    new Request("https://crm.example.test/contacts/address", {
      method: "POST",
      headers: {
        origin: "https://crm.example.test",
        "content-type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return [response.status, await response.json()];
};

beforeEach(() => {
  vi.resetAllMocks();
  core.person.mockResolvedValue({ id: "person" });
  core.suggest.mockResolvedValue({ value: [{ id: "a", text: "Via 1" }], stop: false });
  core.complete.mockResolvedValue({ value: "Via 1, Esempio", stop: false });
});

it("passes on the text or the choice of one address, and the contact it is for", async () => {
  expect(await ask({ session, contact, text: "via" })).toEqual([
    200,
    { suggestions: [{ id: "a", text: "Via 1" }], stop: false },
  ]);
  const draft = { contactId: contact, session, language: "it", signal: expect.any(AbortSignal) };
  const scope = { business: {}, companyId: "company", actor: { id: "person" } };
  expect(core.suggest).toHaveBeenCalledExactlyOnceWith(scope, draft, "via");
  expect(await ask({ session, contact: null, place: "a" })).toEqual([
    200,
    { address: "Via 1, Esempio", stop: false },
  ]);
  expect(core.complete).toHaveBeenCalledWith(scope, { ...draft, contactId: null }, "a");
  core.suggest.mockResolvedValue({ value: null, stop: true });
  expect(await ask({ session, text: "via" })).toEqual([200, { suggestions: [], stop: true }]);
});

it("refuses another site, another type, a longer body and a question of another shape", async () => {
  const good = { session, text: "via" };
  expect(await ask(good, { origin: "https://other.example.test" })).toEqual([403, { stop: true }]);
  expect(await ask(good, { "content-type": "text/plain" })).toEqual([415, { stop: true }]);
  for (const bad of [
    "",
    "{",
    "null",
    { text: "via" },
    { session: "1", text: "via" },
    { session, contact: "1", text: "via" },
    { session },
    { session, text: 1 },
    { session, place: "../x" },
    { session, place: "a", text: "via" },
    { session, text: "x".repeat(4096) },
  ])
    expect(await ask(bad), JSON.stringify(bad).slice(0, 40)).toEqual([400, { stop: true }]);
  expect(core.suggest).not.toHaveBeenCalled();
  expect(core.complete).not.toHaveBeenCalled();
});

it("answers a refusal and a failure without the reason, and logs no text", async () => {
  core.person.mockRejectedValueOnce(new core.Forbidden());
  expect(await ask({ session, text: "via" })).toEqual([403, { stop: true }]);
  core.suggest.mockRejectedValueOnce(Object.assign(new Error("no"), { code: "42501" }));
  expect(await ask({ session, text: "via" })).toEqual([403, { stop: true }]);
  expect(core.log).not.toHaveBeenCalled();
  const failure = new Error("down");
  core.suggest.mockRejectedValueOnce(failure);
  expect(await ask({ session, text: "via segreta" })).toEqual([503, { stop: true }]);
  expect(core.log.mock.calls).toEqual([["contacts.failed", failure]]);
});

const owner: NonNullable<AddressView["owner"]> = {
  installation: "plugin",
  reference: null,
  by: null,
  at: null,
  used: 0,
  limit: 9000,
  problem: null,
  problemAt: null,
};
const page = (on: boolean, more: Partial<typeof owner> = {}, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(renderAddress(on, { ...owner, ...more }, locale, false));

it("tells the owner what leaves and what it costs before the switch, in both languages", () => {
  for (const [locale, says] of [
    ["en", ["goes to Google at each pause", "does not keep it", "9,000 requests a month"]],
    ["it", ["va a Google a ogni pausa", "non lo conserva", "9000 richieste al mese"]],
  ] as const) {
    const html = page(false, {}, locale);
    for (const words of says) expect(html).toContain(words);
    expect(html).toContain("https://cloud.google.com/maps-platform/terms");
    expect(html).toContain("https://policies.google.com/privacy");
    expect(html).toMatch(/<input(?=[^>]*type="password")(?=[^>]*required="")[^>]*name="key"/);
    expect(html).toMatch(/<input(?=[^>]*type="checkbox")(?=[^>]*required="")[^>]*name="accept"/);
    expect(html).not.toMatch(/\{\w+\}/);
  }
});

it("tells the owner how it goes while it is on, and never shows the key", () => {
  const on = { reference: "ref", by: "Paolo", at: "2031-03-03T10:00:00Z", used: 1200 };
  const html = page(true, on);
  expect(html).toContain("Paolo accepted on March 3, 2031");
  expect(html).toContain("1,200 of 9,000");
  expect(html).not.toMatch(/role="alert"|type="password"|ref"/);
  expect(page(true, { ...on, used: 9000 })).toContain("This month has no requests left");
  const problemAt = "2031-03-04T10:00:00Z";
  expect(page(true, { ...on, problem: "refused", problemAt })).toContain(
    "refused a request on March 4, 2031",
  );
  expect(page(true, { ...on, problem: "quota", problemAt })).toContain("quota of your project");
  // With a key already in the vault, the field of the key may stay empty.
  expect(page(false, on)).not.toMatch(/<input(?=[^>]*type="password")(?=[^>]*required="")/);
});
