// SPDX-License-Identifier: AGPL-3.0-only
// An open page keeps a document only while the server says yes. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  documentStillReadable: access.readable,
  personRights: access.export,
}));

import { GET } from "../app/records/export/route";
import { watchDocument } from "../app/vendite/document-check";
import { POST } from "../app/vendite/quotes/document/route";
import en from "../i18n/messages/en.json";
import it_ from "../i18n/messages/it.json";

const yes = () => Response.json({ open: true });

describe("the check of an open document", () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const view = new EventTarget();
  const refused = vi.fn();
  let stop: () => void;
  const serve = (answer: (signal: AbortSignal) => Response | Promise<Response>) => {
    const send = vi.fn(async (_: string, init: RequestInit) => answer(init.signal as AbortSignal));
    vi.stubGlobal("fetch", send);
    stop = watchDocument("quote", "document", refused);
    return send;
  };
  const ask = async () => {
    view.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
  };
  const silent = (signal: AbortSignal) =>
    new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", view);
    vi.stubGlobal("document", page);
    refused.mockReset();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the document while the server says yes", async () => {
    const send = serve(yes);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(refused).not.toHaveBeenCalled();
  });

  it.each<[string, (signal: AbortSignal) => Response | Promise<Response>]>([
    ["a no", () => Response.json({ open: false })],
    ["a refusal", () => Response.json({ open: true }, { status: 403 })],
    ["an ended session", () => Promise.reject(new TypeError("redirect"))],
    ["an error", () => new Response("<html>", { status: 503 })],
    ["another answer", () => new Response("<html>")],
  ])("removes the document after %s", async (_, answer) => {
    serve(answer);
    await ask();
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("asks once at a time and waits 20 seconds at most", async () => {
    const send = serve(silent);
    await ask();
    await ask();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(refused).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("says nothing about a document that the page has already left", async () => {
    serve(silent);
    await ask();
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refused).not.toHaveBeenCalled();
  });
});

describe("the route of the check", () => {
  const post = async (origin = "https://crm.example.test") => {
    const response = await POST(
      new Request("https://crm.example.test/vendite/quotes/document", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ quote: "quote", id: "document" }),
      }),
    );
    return [response.status, await response.json()];
  };

  it("says yes only for a document that the person may read now", async () => {
    access.person.mockResolvedValue({ id: "person" });
    access.readable.mockResolvedValue(true);
    expect(await post()).toEqual([200, { open: true }]);
    expect(access.readable).toHaveBeenLastCalledWith(
      expect.objectContaining({ actor: { id: "person" } }),
      "quote",
      "document",
    );
    expect(await post("https://other.example.test")).toEqual([403, { open: false }]);
    access.readable.mockResolvedValue(false);
    expect(await post()).toEqual([403, { open: false }]);
    // Another person's proof, and a database that does not answer.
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
