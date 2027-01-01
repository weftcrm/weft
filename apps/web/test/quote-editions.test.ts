// SPDX-License-Identifier: AGPL-3.0-only
import { ActionFailedError, type QuoteEditionProfile } from "@weft/core";
import { beforeEach, expect, it, vi } from "vitest";
import { decideEdition } from "../app/vendite/editions/actions";
import { editionFor, type Language } from "../app/vendite/editions/review";

const core = vi.hoisted(() => ({
  readQuoteEditions: vi.fn(),
  readPrintSettings: vi.fn(),
  changeQuoteEditions: vi.fn(),
  quoteWritesOpen: vi.fn(),
}));
vi.mock("@weft/core", async (original) => ({
  ...core,
  ActionFailedError: (await original<typeof import("@weft/core")>()).ActionFailedError,
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("next/headers", () => import("./fake-request"));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: vi.fn(),
  requirePerson: () => ({ id: "owner" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(path);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));

const pair = {
  terms: "  14 days\nDelivery  included",
  termsVersion: "T1",
  privacy: "Contact details",
  privacyVersion: "P2",
};
const settings = { companyDetails: "Example", ...pair, english: pair };
const profile: QuoteEditionProfile = {
  id: "profile",
  counter: 9,
  scope: 1,
  kinds: ["vendite.product"],
  it: "previous",
  en: null,
};

function form(locale: Language) {
  const request = new FormData();
  const edition = editionFor(profile, settings, locale);
  request.set("locale", locale);
  request.set("operation", edition.expected ? "revoke" : "approve");
  request.set("confirm", "yes");
  request.set("revision", edition.revision);
  return request;
}
beforeEach(() => {
  vi.resetAllMocks();
  core.readQuoteEditions.mockResolvedValue(profile);
  core.readPrintSettings.mockResolvedValue(settings);
  core.quoteWritesOpen.mockResolvedValue(true);
});

it("uses the exact saved pair and revokes only the reviewed approval", async () => {
  await expect(decideEdition(form("en"))).rejects.toThrow("updated=en");
  await expect(decideEdition(form("it"))).rejects.toThrow("updated=it");
  expect(core.changeQuoteEditions.mock.calls.map((call) => call[3])).toEqual([
    { operation: "approve", locale: "en", counter: 9, expected: null, reviewed: pair },
    { operation: "revoke", locale: "it", counter: 9, expected: "previous" },
  ]);
});

it("requires a separate English pair and checks all four strings even with an unchanged counter", async () => {
  expect(editionFor(profile, { ...pair, companyDetails: "" }, "en").complete).toBe(false);
  for (const key of Object.keys(pair)) {
    for (const value of [" ", "Different"]) {
      const changed = { ...settings, english: { ...pair, [key]: value } };
      core.readPrintSettings.mockResolvedValue(changed);
      await expect(decideEdition(form("en"))).rejects.toThrow("notice=changed");
      if (value === " ") expect(editionFor(profile, changed, "en").complete).toBe(false);
    }
  }
  expect(core.changeQuoteEditions).not.toHaveBeenCalled();
});

it("refuses a stale screen, missing confirmation, scope change, missing profile or lost access", async () => {
  for (const key of ["confirm", "locale", "revision", "operation"]) {
    const request = form("en");
    request.set(key, "scope");
    await expect(decideEdition(request)).rejects.toThrow("notice=changed");
  }
  for (const current of [null, { ...profile, counter: 10 }, { ...profile, it: "another" }]) {
    core.readQuoteEditions.mockResolvedValueOnce(current);
    await expect(decideEdition(form("it"))).rejects.toThrow("notice=changed");
  }
  for (const code of ["42501", "42883"]) {
    core.readQuoteEditions.mockRejectedValueOnce({ code });
    await expect(decideEdition(form("en"))).rejects.toThrow("not found");
  }
  core.quoteWritesOpen.mockResolvedValueOnce(false);
  await expect(decideEdition(form("en"))).rejects.toThrow("notice=off");
  expect(core.changeQuoteEditions).not.toHaveBeenCalled();
});

it("does not retry a conflict detected by the core at commit time", async () => {
  for (const code of ["P0004", "22023"]) {
    core.changeQuoteEditions.mockRejectedValueOnce(
      new ActionFailedError("core.catalog.quote_editions_changed@1", "fixture", "failed", { code }),
    );
    await expect(decideEdition(form("en"))).rejects.toThrow("notice=changed");
  }
  expect(core.changeQuoteEditions).toHaveBeenCalledTimes(2);
});
