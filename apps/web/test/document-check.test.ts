// SPDX-License-Identifier: AGPL-3.0-only
// What the server answers to an open page (documents.test.tsx has the page). Synthetic data only.
import { describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({
  person: vi.fn(),
  readable: vi.fn(),
  export: vi.fn(),
}));
vi.mock("../lib/visitor", () => ({ requirePerson: access.person }));
vi.mock("../lib/auth", () => ({ authSettings: () => ({ baseURL: "https://crm.example.test" }) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/history", () => ({ historyContext: () => ({ pool: {}, companyId: "company" }) }));
vi.mock("../app/contacts/read", () => ({ viewer: async () => ({}) }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  documentsStillOpen: access.readable,
  personRights: access.export,
}));

import { GET } from "../app/records/export/route";
import { POST } from "../app/vendite/quotes/document/route";
import en from "../i18n/messages/en.json";
import it_ from "../i18n/messages/it.json";

describe("the route of the check", () => {
  const held = { lines: ["line"], originals: [], writes: true };
  const post = async (origin = "https://crm.example.test", body: object = {}) => {
    const response = await POST(
      new Request("https://crm.example.test/vendite/quotes/document", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ quote: "quote", person: "person", ...held, ...body }),
      }),
    );
    return [response.status, await response.json()];
  };

  it("says yes only for what the person who opened the page may open now", async () => {
    access.person.mockResolvedValue({ id: "person" });
    access.readable.mockResolvedValue(true);
    expect(await post()).toEqual([200, { open: true }]);
    expect(access.readable).toHaveBeenLastCalledWith(
      expect.objectContaining({ actor: { id: "person" } }),
      "quote",
      held,
    );
    // Another person at the same page, and a question that names no list.
    expect(await post(undefined, { person: "other" })).toEqual([403, { open: false }]);
    expect(await post(undefined, { lines: "line" })).toEqual([400, { open: false }]);
    expect(await post("https://other.example.test")).toEqual([403, { open: false }]);
    access.readable.mockResolvedValue(false);
    expect(await post()).toEqual([403, { open: false }]);
    // A proof that does not match, and a database that does not answer.
    access.readable.mockRejectedValue(new Error("viewer mismatch"));
    expect(await post()).toEqual([403, { open: false }]);
    access.readable.mockResolvedValue(true);
    access.person.mockRejectedValue(new Error("forbidden"));
    expect(await post()).toEqual([403, { open: false }]);
  });
});

describe("the export of a person", () => {
  it("says in general words that some documents are not included", async () => {
    const read = async (result: object, language = "en") => {
      access.export.mockResolvedValue(result);
      const subject = "00000000-0000-4000-8000-000000000001";
      const response = await GET(
        new Request("https://crm.example.test/records/export?subject=" + subject, {
          headers: { "accept-language": language },
        }),
      );
      return response.json();
    };
    expect(await read({ review: false, data: {} })).toEqual({ review: false, data: {} });
    // Who completes the answer and with which steps, in the words of the pages.
    const missing = { review: true, data: {}, omitted: true };
    expect(await read(missing)).toEqual({
      notice: en["rights.omitted"],
      review: true,
      data: {},
    });
    expect((await read(missing, "it")).notice).toBe(it_["rights.omitted"]);
    for (const [words, team] of [
      [en, `${en["settings.title"]}, ${en["settings.team.heading"]}`],
      [it_, `${it_["settings.title"]}, ${it_["settings.team.heading"]}`],
    ] as const) {
      expect(words["rights.omitted"]).toContain(team);
      expect(words["rights.omitted"]).not.toMatch(/[0-9{]/);
    }
  });
});
