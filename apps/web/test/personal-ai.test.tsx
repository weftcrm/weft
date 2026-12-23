// SPDX-License-Identifier: AGPL-3.0-only
// Personal AI subscriptions in Settings: the sign-in card in every state, the
// browser-side steps (clipboard, single submit, status polling) and the routes.
// Simulated states and fake codes only.
import { readFileSync } from "node:fs";
import { personalReasons } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectAccount } from "../app/settings/ai/personal/actions";
import { failureText } from "../app/settings/ai/personal/ask";
import { POST as ask } from "../app/settings/ai/personal/ask/route";
import PersonalPage from "../app/settings/ai/personal/page";
import {
  onCard,
  oneAtATime,
  POLL_EVERY_MS,
  POLL_LIMIT_MS,
  pollStatus,
  readPastedCode,
  statusRequest,
  submitGuard,
  submitOnce,
  TROUBLE_AFTER,
  validCode,
  whenVisible,
} from "../app/settings/ai/personal/signin";
import { POST as status } from "../app/settings/ai/personal/status/route";
import en from "../i18n/messages/en.json";
import it_ from "../i18n/messages/it.json";
import { PENDING, watchForm } from "../ui/outside-form";
import { resetFakeRequest } from "./fake-request";

const CODE = "fake-code-0123456789";

const core = vi.hoisted(() => ({
  states: {} as Record<string, { state: string; questions?: true }>,
  calls: [] as unknown[][],
  failure: new Error("ai_unanswered"),
}));
const visitor = vi.hoisted(() => ({ id: "person-a", restricted: false, signedOut: false }));
const navigation = vi.hoisted(() => ({ redirects: [] as string[] }));

vi.mock("next/headers", () => import("./fake-request"));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: () => undefined }),
  notFound: () => {
    throw new Error("not found");
  },
  redirect: (url: string) => {
    navigation.redirects.push(url);
    throw new Error("NEXT_REDIRECT");
  },
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error;
  },
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/visitor", () => ({
  // The real requirePerson refuses a restricted session (visitor-restricted.test.ts).
  requirePerson: async () => {
    if (visitor.restricted || visitor.signedOut) throw new Error("forbidden");
    return { kind: "user", id: visitor.id };
  },
  refuseRestricted: async () => {},
}));
vi.mock("../lib/auth", async (original) => ({
  ...(await original<typeof import("../lib/auth")>()),
  isOwner: async () => true,
  authSettings: () => ({ baseURL: "https://weft.example.test" }),
}));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  listConnectors: async () => [{ enabled: true }],
  orbioOptions: async () => null,
  surplusOptions: async () => null,
  personalSettingsQuestion: () => async () => {
    throw core.failure;
  },
  personalAccount: async (
    scope: { actor: { id: string } },
    provider: string,
    op: string,
    ...rest: unknown[]
  ) => {
    core.calls.push([scope.actor.id, provider, op, ...rest]);
    return core.states[`${scope.actor.id}:${provider}`] ?? { state: "available" };
  },
}));

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const render = async (query: Record<string, string> = {}) =>
  renderToStaticMarkup(await PersonalPage({ searchParams: Promise.resolve(query) }));

/** One provider's card, from its label to the next section. */
const card = (html: string, label: string) => {
  const start = html.indexOf(`aria-label="${label}"`);
  const end = html.indexOf("<section", start + 1);
  return html.slice(start, end < 0 ? undefined : end);
};

beforeEach(() => {
  resetFakeRequest({ cookie: "it" });
  core.states = {};
  core.calls = [];
  navigation.redirects = [];
  visitor.id = "person-a";
  visitor.restricted = false;
  visitor.signedOut = false;
});

describe("the provider card", () => {
  it("offers a connection with one button when not connected", async () => {
    const html = card(await render(), "Claude");
    expect(html).toContain("Non collegato");
    expect(html).toContain("Usa il tuo abbonamento Claude. Ti servono due clic.");
    expect(html).toContain("Collega Claude");
  });

  it("names only the program in each heading, with the state badge beside it", async () => {
    core.states["person-a:Claude"] = { state: "connected", questions: true };
    const html = await render();
    for (const label of ["Claude", "Gemini", "ChatGPT", "Grok"])
      expect(card(html, label)).toContain(`<h2 class="room__heading">${label}</h2>`);
  });

  it("shows Da ricollegare with a way to start again when a connection expired", async () => {
    core.states["person-a:Grok"] = { state: "expired" };
    const html = card(await render(), "Grok");
    expect(html).toContain("Da ricollegare");
    expect(html).toContain("L’accesso a Grok è scaduto o non è più valido.");
    expect(html).toContain("Ricollega Grok");
  });

  it("waits for a sign-in in progress after a reload, with a cancel button", async () => {
    core.states["person-a:OpenAI"] = { state: "pending" };
    const html = card(await render(), "ChatGPT");
    expect(html).toContain("Accesso in corso");
    expect(html).toContain("In attesa della conferma.");
    expect(html).toContain("Annulla accesso");
  });

  it("shows a connected card with the test note, the question and the actions in one row", async () => {
    core.states["person-a:Claude"] = { state: "connected", questions: true };
    const html = card(await render(), "Claude");
    expect(html).toContain("badge--green");
    expect(html).toContain("Domanda di prova");
    expect(html).toContain(
      "Qui è solo una prova: il programma non vede contatti né altri dati del CRM.",
    );
    expect(html).toContain(
      '<a href="/contacts">Per domande sui tuoi dati usa l’assistente su una scheda.</a>',
    );
    expect(html).toContain('class="field__input signin__question"');
    const row = html.slice(html.indexOf("signin__actions"));
    expect(row.indexOf("Chiedi")).toBeLessThan(row.indexOf("Prova connessione"));
    expect(row).toContain('form="personal-disconnect-Claude"');
    expect(html).toContain('id="personal-probe-Claude"');
  });

  it("keeps a connected card without questions usable", async () => {
    core.states["person-a:Gemini"] = { state: "connected" };
    const html = card(await render(), "Gemini");
    expect(html).toContain("Collegato, domande non ancora attive");
    expect(html).toContain("Scollega");
    expect(html).not.toContain("Prova connessione");
  });

  it("offers a retry when the status failed and says when the installation has no executor", async () => {
    core.states["person-a:Claude"] = { state: "failed" };
    core.states["person-a:Grok"] = { state: "unavailable" };
    const html = await render();
    expect(card(html, "Claude")).toContain("Riprova");
    expect(card(html, "Claude")).toContain("badge--red");
    expect(card(html, "Grok")).toContain("Non disponibile su questa installazione.");
  });

  it("puts the result message on the provider it refers to", async () => {
    const html = await render({ result: "failed", provider: "Grok" });
    expect(card(html, "Grok")).toContain("Operazione non riuscita. Riprova.");
    expect(card(html, "Claude")).not.toContain("Operazione non riuscita");
    const verified = await render({ result: "verified", provider: "Claude" });
    expect(card(verified, "Claude")).toContain("Il fornitore ha risposto correttamente.");
  });

  it("ignores a result that names no known outcome", async () => {
    const html = await render({ result: "<b>", provider: "Claude" });
    expect(html).not.toContain("&lt;b&gt;");
    expect(html).not.toContain("signin__notice--");
  });

  it("lists the API key links separately", async () => {
    const html = await render();
    expect(html).toMatch(
      /<ul class="signin__links"><li><a href="\/settings\/ai#direct">[^<]+<\/a><\/li><li><a href="\/settings#settings-connectors">/,
    );
  });

  it("renders in English too", async () => {
    resetFakeRequest({ cookie: "en" });
    core.states["person-a:Claude"] = { state: "expired" };
    const html = card(await render(), "Claude");
    expect(html).toContain("Reconnect needed");
    expect(html).toContain("Reconnect Claude");
  });

  it("reads only the signed-in person's accounts", async () => {
    visitor.id = "person-b";
    core.states["person-a:Claude"] = { state: "connected", questions: true };
    const html = card(await render(), "Claude");
    expect(html).toContain("Non collegato");
    expect(core.calls.every(([id]) => id === "person-b")).toBe(true);
  });
});

describe("the clipboard and a pasted code", () => {
  it("accepts only what the server accepts", () => {
    expect(validCode(`  ${CODE}\n`)).toBe(CODE);
    expect(validCode("two words")).toBeNull();
    expect(validCode("")).toBeNull();
    expect(validCode("x".repeat(2049))).toBeNull();
  });

  it("reports a refused or missing clipboard, so the field stays the way in", async () => {
    expect(await readPastedCode(undefined)).toEqual({ refused: true });
    expect(await readPastedCode({})).toEqual({ refused: true });
    expect(
      await readPastedCode({ readText: () => Promise.reject(new Error("NotAllowedError")) }),
    ).toEqual({ refused: true });
    expect(await readPastedCode({ readText: async () => "not a code" })).toEqual({
      invalid: true,
    });
    expect(await readPastedCode({ readText: async () => CODE })).toEqual({ code: CODE });
  });

  it("submits a valid pasted code once", () => {
    const sent: string[] = [];
    const once = submitOnce((code) => sent.push(code));
    expect(once.offer("not a code")).toBe(false);
    expect(once.offer(CODE)).toBe(true);
    expect(once.offer(CODE)).toBe(false);
    expect(once.offer("another-fake-code")).toBe(false);
    expect(sent).toEqual([CODE]);
  });

  it("reads the clipboard only inside the paste button's click handler", () => {
    const connect = source("../app/settings/ai/personal/connect.tsx");
    const signin = source("../app/settings/ai/personal/signin.ts");
    expect(connect).not.toContain("readText");
    expect(signin.match(/readText\(/g)).toHaveLength(1);
    expect(connect.split("readPastedCode(").length - 1).toBe(1);
    const at = connect.indexOf("readPastedCode(navigator.clipboard)");
    const handler = connect.lastIndexOf("onClick={() => {", at);
    expect(handler).toBeGreaterThan(-1);
    expect(connect.slice(handler, at)).not.toContain("}}");
  });
});

describe("status polling", () => {
  const clock = () => {
    let time = 0;
    return {
      now: () => time,
      wait: vi.fn(async (ms: number) => {
        time += ms;
      }),
    };
  };

  it("asks every 3 seconds until connected, with only the provider in the body", async () => {
    const { now, wait } = clock();
    const bodies: string[] = [];
    const replies = ["pending", "pending", "connected"];
    const end = await pollStatus({
      provider: "OpenAI",
      signal: new AbortController().signal,
      now,
      wait,
      request: async (body) => {
        bodies.push(body);
        return replies.shift() ?? null;
      },
    });
    expect(end).toBe("connected");
    expect(bodies).toEqual(Array(3).fill('{"provider":"OpenAI"}'));
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([3000, 3000]);
    expect(POLL_EVERY_MS).toBe(3000);
  });

  it("stops on a final state that is not connected", async () => {
    for (const state of ["available", "expired", "unavailable"]) {
      const { now, wait } = clock();
      expect(
        await pollStatus({
          provider: "Grok",
          signal: new AbortController().signal,
          now,
          wait,
          request: async () => state,
        }),
      ).toBe("ended");
    }
  });

  it("gives up after 15 minutes", async () => {
    const { now, wait } = clock();
    let asked = 0;
    const end = await pollStatus({
      provider: "Grok",
      signal: new AbortController().signal,
      now,
      wait,
      request: async () => {
        asked++;
        return "pending";
      },
    });
    expect(end).toBe("timeout");
    expect(POLL_LIMIT_MS).toBe(15 * 60 * 1000);
    expect(asked).toBe(POLL_LIMIT_MS / POLL_EVERY_MS);
  });

  it("keeps asking through a failed request", async () => {
    const { now, wait } = clock();
    const replies: (() => Promise<string | null>)[] = [
      () => Promise.reject(new Error("offline")),
      async () => null,
      async () => "connected",
    ];
    expect(
      await pollStatus({
        provider: "Grok",
        signal: new AbortController().signal,
        now,
        wait,
        request: () => (replies.shift() as () => Promise<string | null>)(),
      }),
    ).toBe("connected");
  });

  it("keeps the sign-in through a temporary fault and says so after several in a row", async () => {
    const { now, wait } = clock();
    const replies = ["retry", "busy", null, "failed", "pending", "retry", "connected"];
    const trouble: boolean[] = [];
    let asked = 0;
    const end = await pollStatus({
      provider: "OpenAI",
      signal: new AbortController().signal,
      now,
      wait,
      trouble: (on) => trouble.push(on),
      request: async () => {
        asked++;
        return replies.shift() ?? null;
      },
    });
    expect(end).toBe("connected");
    expect(asked).toBe(7);
    expect(TROUBLE_AFTER).toBe(3);
    // On after the third fault in a row, off at the next answer, not on again for one fault.
    expect(trouble).toEqual([true, false]);
  });

  it("keeps asking through faults until the 15-minute limit", async () => {
    const { now, wait } = clock();
    let asked = 0;
    const end = await pollStatus({
      provider: "Grok",
      signal: new AbortController().signal,
      now,
      wait,
      request: async () => {
        asked++;
        return "retry";
      },
    });
    expect(end).toBe("timeout");
    expect(asked).toBe(POLL_LIMIT_MS / POLL_EVERY_MS);
  });

  it("asks nothing while the page is hidden, once at once when visible, and keeps the limit", async () => {
    let time = 0;
    const now = () => time;
    const wait = async (ms: number) => {
      time += ms;
    };
    const asked: number[] = [];
    // Hidden for 10 minutes from the second read; visible again after that.
    const visible = vi.fn(async (ms: number) => {
      if (asked.length === 1) time += Math.min(ms, 10 * 60 * 1000);
    });
    const end = await pollStatus({
      provider: "Grok",
      signal: new AbortController().signal,
      now,
      wait,
      visible,
      request: async () => {
        asked.push(time);
        return asked.length === 3 ? "connected" : "pending";
      },
    });
    expect(end).toBe("connected");
    expect(asked).toEqual([0, 3000 + 10 * 60 * 1000, 6000 + 10 * 60 * 1000]);
    // The remaining time is what visible may wait, so the limit still runs.
    expect(visible.mock.calls.map(([ms]) => ms)).toEqual([
      POLL_LIMIT_MS,
      POLL_LIMIT_MS - 3000,
      POLL_LIMIT_MS - 6000 - 10 * 60 * 1000,
    ]);
    // Hidden past the limit: it ends without another read.
    time = 0;
    asked.length = 0;
    expect(
      await pollStatus({
        provider: "Grok",
        signal: new AbortController().signal,
        now,
        wait,
        visible: async (ms) => {
          time += ms;
        },
        request: async () => {
          asked.push(time);
          return "pending";
        },
      }),
    ).toBe("timeout");
    expect(asked).toEqual([]);
  });

  it("waits for the page to become visible, the time limit or a stop", async () => {
    const page = new EventTarget() as EventTarget & { visibilityState: string };
    page.visibilityState = "hidden";
    vi.stubGlobal("document", page);
    try {
      let seen = false;
      const shown = whenVisible(60_000, new AbortController().signal).then(() => {
        seen = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(seen).toBe(false);
      page.visibilityState = "visible";
      page.dispatchEvent(new Event("visibilitychange"));
      await shown;
      expect(seen).toBe(true);
      page.visibilityState = "hidden";
      await whenVisible(5, new AbortController().signal);
      const controller = new AbortController();
      const stopped = whenVisible(60_000, controller.signal);
      controller.abort();
      await stopped;
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends a same-origin POST that refuses redirects and the cache", async () => {
    const seen: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push([url, init]);
      return seen.length === 1
        ? new Response(JSON.stringify({ state: "pending" }))
        : new Response(null, { status: 503 });
    });
    try {
      const signal = new AbortController().signal;
      expect(await statusRequest('{"provider":"Grok"}', signal)).toBe("pending");
      // A server fault is no answer, so polling keeps going.
      expect(await statusRequest('{"provider":"Grok"}', signal)).toBeNull();
      const [url, init] = seen[0] as [string, RequestInit];
      expect(url).toBe("/settings/ai/personal/status");
      expect(init).toMatchObject({
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: '{"provider":"Grok"}',
        signal,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ends at once on a refused session or request, and keeps asking through faults", async () => {
    const run = async (replies: (number | Error)[]) => {
      let asked = 0,
        time = 0;
      vi.stubGlobal("fetch", async () => {
        const reply = replies[asked++];
        if (reply instanceof Error) throw reply;
        if (reply === undefined) return new Response(JSON.stringify({ state: "connected" }));
        return new Response(null, { status: reply });
      });
      try {
        const end = await pollStatus({
          provider: "Grok",
          signal: new AbortController().signal,
          now: () => time,
          wait: async (ms) => {
            time += ms;
          },
          request: statusRequest,
        });
        return { end, asked };
      } finally {
        vi.unstubAllGlobals();
      }
    };
    for (const code of [401, 403]) expect(await run([code])).toEqual({ end: "session", asked: 1 });
    for (const code of [400, 404, 405, 413, 415])
      expect(await run([code])).toEqual({ end: "refused", asked: 1 });
    expect(await run([500, 502, 503, 429, new TypeError("offline")])).toEqual({
      end: "connected",
      asked: 6,
    });
  });

  it("stops when cancelled, with never two requests in flight", async () => {
    const controller = new AbortController();
    let inFlight = 0,
      most = 0,
      asked = 0;
    const end = await pollStatus({
      provider: "OpenAI",
      signal: controller.signal,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms / 1000)),
      request: async () => {
        inFlight++;
        most = Math.max(most, inFlight);
        asked++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        if (asked === 4) controller.abort();
        return "pending";
      },
    });
    expect(end).toBe("stopped");
    expect(most).toBe(1);
    expect(asked).toBe(4);
  });

  it("queues the status reads of every card on the page: one request in flight", async () => {
    let inFlight = 0,
      most = 0;
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("/settings/ai/personal/status");
      bodies.push(init.body);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return new Response(JSON.stringify({ state: "pending" }));
    });
    try {
      const signal = new AbortController().signal;
      const replies = await Promise.all(
        ["Grok", "OpenAI", "Grok"].map((provider) =>
          statusRequest(JSON.stringify({ provider }), signal),
        ),
      );
      expect(replies).toEqual(["pending", "pending", "pending"]);
      expect(most).toBe(1);
      expect(bodies).toEqual([
        '{"provider":"Grok"}',
        '{"provider":"OpenAI"}',
        '{"provider":"Grok"}',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens every provider link without giving it the page", () => {
    const connect = source("../app/settings/ai/personal/connect.tsx");
    // Every link but Weft's own sign-in page goes to a provider.
    const links = (connect.match(/<a\b[^>]*>/g) ?? []).filter(
      (link) => link !== "<a href={SIGN_IN_PATH}>",
    );
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toContain('target="_blank"');
      expect(link).toContain('rel="noopener noreferrer"');
    }
  });

  it("stops polling before a cancel leaves, and ignores a late answer", () => {
    const connect = source("../app/settings/ai/personal/connect.tsx");
    // The cancel form marks the card as cancelling in onSubmit, before the action runs,
    // and polling is active only while not cancelling.
    expect(connect).toMatch(
      /onSubmit=\{\(event\) => \{\s+if \(cancelling\) return event\.preventDefault\(\);\s+startCancel\(\);/,
    );
    expect(connect).toContain("const waiting = (!!steps?.device || reloaded) && !cancelling;");
    expect(connect).toContain('if (controller.signal.aborted || end === "stopped") return;');
  });

  it("stops polling when the card goes away or the page closes", () => {
    const connect = source("../app/settings/ai/personal/connect.tsx");
    expect(connect).toContain('window.addEventListener("pagehide", stop)');
    expect(connect).toMatch(
      /return \(\) => \{\s+window\.removeEventListener\("pagehide", stop\);\s+controller\.abort\(\);/,
    );
  });
});

describe("the status route", () => {
  const post = (
    body: unknown,
    origin = "https://weft.example.test",
    extra: Record<string, string | null> = {},
  ) => {
    const text = JSON.stringify(body);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(text)),
      origin,
    };
    for (const [name, value] of Object.entries(extra))
      if (value === null) delete headers[name];
      else headers[name] = value;
    return status(
      new Request("https://weft.example.test/settings/ai/personal/status", {
        method: "POST",
        headers,
        body: text,
      }),
    );
  };

  it("answers the state of the signed-in person's own connection", async () => {
    core.states["person-a:OpenAI"] = { state: "pending" };
    const response = await post({ provider: "OpenAI" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: "pending" });
    expect(core.calls.map((call) => call.slice(0, 3))).toEqual([["person-a", "OpenAI", "status"]]);
    // The request's abort signal goes on to the executor call.
    expect(core.calls[0]?.at(-1)).toBeInstanceOf(AbortSignal);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    visitor.id = "person-b";
    expect(await (await post({ provider: "OpenAI" })).json()).toEqual({ state: "available" });
  });

  it("refuses anything but a known provider, and other origins", async () => {
    for (const body of [{ provider: "OpenAI", code: CODE }, { provider: "Other" }, {}, null])
      expect((await post(body)).status).toBe(403);
    expect((await post({ provider: "OpenAI" }, "https://other.example.test")).status).toBe(403);
    expect(core.calls).toEqual([]);
  });

  it("refuses another content type, a missing or long length, and a restricted session", async () => {
    const ok = { provider: "OpenAI" };
    for (const extra of [
      { "content-type": "text/plain" },
      { "content-type": "application/json; charset=utf-8" },
      { "content-length": null },
      { "content-length": "257" },
    ]) {
      const response = await post(ok, undefined, extra);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    visitor.restricted = true;
    expect((await post(ok)).status).toBe(403);
    expect(core.calls).toEqual([]);
  });

  it("passes on only a closed list of states; every fault reads as retry", async () => {
    for (const state of ["pending", "connected", "available", "expired", "unavailable"]) {
      core.states["person-a:Grok"] = { state };
      expect(await (await post({ provider: "Grok" })).json()).toEqual({ state });
    }
    for (const state of ["failed", "busy", "verified", "anything"]) {
      core.states["person-a:Grok"] = { state };
      expect(await (await post({ provider: "Grok" })).json()).toEqual({ state: "retry" });
    }
  });

  it("drives the polling of the card end to end, through the real route", async () => {
    // The browser adds the origin and the length; everything else is what the card sends.
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = String(init.body);
      return status(
        new Request(new URL(url, "https://weft.example.test"), {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            origin: "https://weft.example.test",
            "content-length": String(Buffer.byteLength(body)),
          },
        }),
      );
    });
    try {
      const run = async (states: string[]) => {
        let time = 0;
        const trouble: boolean[] = [];
        const end = await pollStatus({
          provider: "Claude",
          signal: new AbortController().signal,
          now: () => time,
          wait: async (ms) => {
            time += ms;
            core.states["person-a:Claude"] = { state: states.shift() ?? "pending" };
          },
          trouble: (on) => trouble.push(on),
          request: statusRequest,
        });
        return { end, trouble };
      };
      core.states["person-a:Claude"] = { state: "failed" };
      expect(await run(["busy", "failed", "pending", "connected"])).toEqual({
        end: "connected",
        trouble: [true, false],
      });
      // The program ended the sign-in without a connection: it stops at once.
      core.states["person-a:Claude"] = { state: "pending" };
      expect(await run(["available"])).toEqual({ end: "ended", trouble: [] });
      expect(core.calls.every((call) => call[1] === "Claude" && call[2] === "status")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stops at once when the Weft session ends or changes during the wait", async () => {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = String(init.body);
      return status(
        new Request(new URL(url, "https://weft.example.test"), {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            origin: "https://weft.example.test",
            "content-length": String(Buffer.byteLength(body)),
          },
        }),
      );
    });
    try {
      // Revoked or expired (no person any more), or restricted to the second factor.
      for (const change of ["signedOut", "restricted"] as const) {
        visitor.signedOut = visitor.restricted = false;
        core.states["person-a:Claude"] = { state: "pending" };
        let asked = 0,
          time = 0;
        const end = await pollStatus({
          provider: "Claude",
          signal: new AbortController().signal,
          now: () => time,
          wait: async (ms) => {
            time += ms;
            if (++asked === 2) visitor[change] = true;
          },
          request: statusRequest,
        });
        expect(end).toBe("session");
        expect(asked).toBe(2);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a question without an answer", () => {
  const send = async (failure: Error) => {
    core.failure = failure;
    const text = JSON.stringify({ provider: "OpenAI", question: "Domanda segreta?" });
    return ask(
      new Request("https://weft.example.test/settings/ai/personal/ask", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(text)),
          origin: "https://weft.example.test",
        },
        body: text,
      }),
    );
  };
  const texts = {
    failed: "failed",
    uncertain: "uncertain",
    unanswered: "unanswered",
    reasons: Object.fromEntries(personalReasons.map((reason) => [reason, `why ${reason}`])),
  };

  it("carries the reason of the closed list to the sentence on the card", async () => {
    for (const reason of personalReasons) {
      const response = await send(new Error("ai_unanswered", { cause: reason }));
      expect(response.status).toBe(502);
      expect(await response.text()).toBe("");
      expect(failureText(response, texts)).toBe(`why ${reason}`);
    }
  });

  it("falls back to the general sentence, and passes on no other text", async () => {
    for (const cause of [undefined, "Domanda segreta?", "constructor", { reason: "usage" }]) {
      const response = await send(new Error("ai_unanswered", { cause }));
      expect(response.headers.has("x-weft-reason")).toBe(false);
      expect(failureText(response, texts)).toBe("unanswered");
    }
    // The same for a header that does not come from this route.
    for (const why of ["constructor", "toString", "__proto__", "ended", "", "x".repeat(200_000)]) {
      const headers = new Headers({ "x-weft-outcome": "unanswered", "x-weft-reason": why });
      expect(failureText({ status: 502, headers }, texts)).toBe("unanswered");
    }
    // A reason counts only for a question that was really left without an answer.
    const lost = await send(new Error("ai_uncertain", { cause: "usage" }));
    expect(lost.headers.has("x-weft-reason")).toBe(false);
    expect(failureText(lost, texts)).toBe("uncertain");
    const refused = await send(new Error("ai_policy", { cause: "usage" }));
    expect(failureText(refused, texts)).toBe("failed");
  });

  it("says what to do in plain words, with the name of the program only", () => {
    for (const messages of [it_, en])
      for (const reason of personalReasons) {
        const text = messages[`personal.reason.${reason}`];
        expect(text.replaceAll("{provider}", "")).not.toMatch(
          /[{}]|https?:|\.(com|ai)\b|thread|token|host|timeout|\d/i,
        );
        // The reason, then the next step.
        expect(text).toMatch(/\. .+\.$/);
        // A reason from a message of the program is a report, not a fact.
        expect(/program reported|programma di \{provider\} ha segnalato/.test(text)).toBe(
          ["usage", "limited", "provider"].includes(reason),
        );
        // Only a reported quota speaks of the plan, only a new connection of the account.
        expect(/\b(?:plan|piano)\b/.test(text)).toBe(reason === "usage");
        if (reason !== "host") expect(text).not.toMatch(/account/);
        // A fault of the server asks the person for nothing but patience.
        if (["threads", "start", "server"].includes(reason)) {
          expect(text).toContain(messages === en ? "manages the server" : "gestisce il server");
          expect(text).not.toMatch(/other words|shorter|simpler|altre parole|breve|semplice/);
        }
      }
  });
});

describe("one press, one request", () => {
  it("holds the paste form from its submit until the answer arrives", () => {
    const guard = submitGuard();
    expect(guard.submit(false)).toBe(true);
    // Enter, a second paste or a double click while the code is on its way.
    expect(guard.submit(false)).toBe(false);
    expect(guard.held).toBe(true);
    guard.release();
    expect(guard.submit(true)).toBe(false);
    expect(guard.submit(false)).toBe(true);
  });

  it("never starts a second clipboard read while one runs", async () => {
    const reading = oneAtATime();
    let reads = 0,
      finish = () => {};
    const read = () =>
      new Promise<void>((resolve) => {
        reads++;
        finish = resolve;
      });
    const first = reading(read);
    expect(await reading(read)).toBe(false);
    finish();
    expect(await first).toBe(true);
    expect(await reading(async () => {})).toBe(true);
    expect(reads).toBe(1);
  });

  it("refuses a press of a button outside its form while the form is busy", () => {
    const form = new EventTarget();
    const shown: boolean[] = [];
    const watching = watchForm(form, (pending) => shown.push(pending));
    const press = () => {
      let refused = false;
      watching.press({ preventDefault: () => (refused = true) });
      return refused;
    };
    expect(press()).toBe(false);
    form.dispatchEvent(new Event("submit"));
    // Before any render could disable the button.
    expect(press()).toBe(true);
    form.dispatchEvent(new CustomEvent(PENDING, { detail: false }));
    expect(press()).toBe(false);
    expect(shown).toEqual([true, false]);
    watching.stop();
    form.dispatchEvent(new Event("submit"));
    expect(press()).toBe(false);
  });

  it("wires those guards into the card and the outside buttons", () => {
    const connect = source("../app/settings/ai/personal/connect.tsx");
    expect(connect).toMatch(
      /onSubmit=\{\(event\) => \{\s+if \(!submitting\.current\.submit\(pending\)\) event\.preventDefault\(\);/,
    );
    expect(connect).toContain("submitting.current.release();");
    expect(connect).toMatch(
      /if \(submitting\.current\.held \|\| pending\) return;\s+\/\/[^\n]*\n\s+reading\.current\(async/,
    );
    const submit = source("../ui/submit.tsx");
    expect(submit).toContain("onClick={outside.guard}");
    expect(submit).toContain("const watching = watchForm(form, setPending);");
    expect(submit).toContain("const guard = (event: MouseEvent) => watch.current?.press(event);");
  });

  it("keeps the steps on a failed send or cancel, and lets navigation through", async () => {
    const steps = { address: "https://claude.ai/oauth/authorize", next: "a".repeat(32) };
    const offline = onCard(async () => {
      throw new TypeError("Failed to fetch");
    });
    const code = new FormData();
    code.set("code", CODE);
    expect(await offline(steps, code)).toEqual({ ...steps, sendFailed: true });
    const cancel = new FormData();
    cancel.set("cancel", "1");
    expect(await offline(steps, cancel)).toEqual({ ...steps, cancelFailed: true });
    expect(await offline(null, cancel)).toEqual({ cancelFailed: true });
    // A failed start has no steps to keep: it is not hidden.
    await expect(offline(null, new FormData())).rejects.toThrow("Failed to fetch");
    const moving = onCard(async () => {
      throw new Error("NEXT_REDIRECT");
    });
    await expect(moving(steps, code)).rejects.toThrow("NEXT_REDIRECT");
  });

  it("removes the code and links to sign-in when the Weft session ended", () => {
    const connect = source("../app/settings/ai/personal/connect.tsx");
    expect(connect).toContain(
      'if (end === "session" || end === "refused") return onEnd.current(end);',
    );
    expect(connect).toMatch(
      /if \(!live && halt === "session"\)[\s\S]*?\{texts\.sessionEnded\} <a href=\{SIGN_IN_PATH\}>\{texts\.signIn\}<\/a>/,
    );
    expect(connect).toContain('state={live ?? (halt === "refused" ? { failed: true } : null)}');
  });
});

describe("a pasted code", () => {
  it("goes only to the executor call, never to an address or a log", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const answers: unknown[] = [];
    for (const state of ["available", "failed"]) {
      core.states["person-a:Claude"] = { state };
      const form = new FormData();
      form.set("code", CODE);
      answers.push(await connectAccount("Claude", { next: "a".repeat(32) }, form).catch(() => {}));
    }
    expect(navigation.redirects).toEqual([
      "/settings/ai/personal?result=connected&provider=Claude",
    ]);
    // A refused code stays on the card, which offers a new sign-in in place.
    expect(answers[1]).toEqual({ failed: true });
    expect(core.calls.at(-1)?.at(-1)).toEqual({ attempt: "a".repeat(32), code: CODE });
    expect(await render()).not.toContain(CODE);
    for (const log of logs) {
      for (const call of log.mock.calls) expect(JSON.stringify(call)).not.toContain(CODE);
      log.mockRestore();
    }
  });

  it("cancels the sign-in, or says the cancel did not work and keeps the steps", async () => {
    const steps = { address: "https://claude.ai/oauth/authorize", next: "a".repeat(32) };
    const form = new FormData();
    form.set("cancel", "1");
    await expect(connectAccount("Claude", steps, form)).rejects.toThrow("NEXT_REDIRECT");
    expect(navigation.redirects).toEqual(["/settings/ai/personal"]);
    expect(core.calls.map((call) => call.slice(1, 3))).toEqual([["Claude", "disconnect"]]);
    core.states["person-a:Claude"] = { state: "failed" };
    expect(await connectAccount("Claude", steps, form)).toEqual({ ...steps, cancelFailed: true });
    expect(navigation.redirects).toHaveLength(1);
  });

  it("is refused for a provider Weft does not know", async () => {
    await expect(connectAccount("Other" as "Claude", null, new FormData())).rejects.toThrow(
      "personal_provider",
    );
    expect(core.calls).toEqual([]);
  });
});
