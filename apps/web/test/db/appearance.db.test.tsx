// SPDX-License-Identifier: AGPL-3.0-only
// Appearance on the web, against a real database (slice S24b). Marco, the
// owner, applies the ready theme "Caldo" from the editor's form, and every
// page then draws it for everyone; he undoes it from the history of the
// editor's page. Giulia (sales) is refused, the same way whatever she sends;
// a colour that fails the contrast check and a malformed setting are refused
// by the server action itself, not only by the editor. Luca switches his own
// colours to dark: the server writes it on his pages, and nobody else's.
//
// The people and the company are fictional; addresses use example.test. The
// assertions hand the matcher booleans, counts and fixed labels, never a page,
// a cookie or a session (test/secret-matchers.ts).
import { randomBytes, randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  createOwner,
  createPool,
  issueInstallCode,
  RUNTIME_ROLE,
  recordInstallation,
  totpCode,
  withCompany,
} from "@weft/core";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import { FONTS, PRESETS, themeVariables } from "@weft/theme";
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import type pg from "pg";
import { isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import { GET as fontRoute } from "../../app/appearance/font/route";
import { GET as appearanceRoute } from "../../app/appearance/route";
import { undoHistoryAction } from "../../app/history/actions";
import RootLayout from "../../app/layout";
import { addPerson, setRoles } from "../../app/settings/actions";
import { applyThemeAction, savePreferencesAction } from "../../app/settings/appearance/actions";
import AppearancePage from "../../app/settings/appearance/page";
import { POST as searchActorAudit } from "../../app/settings/audit/route";
import SettingsPage from "../../app/settings/page";
import { submitPluginAction } from "../../app/settings/plugins-actions";
import { POST as enrolForm } from "../../app/two-factor/enrol/route";
import TwoFactorPage from "../../app/two-factor/page";
import { closeBusinessPool, closeRuntimePool } from "../../lib/database";
import { ForbiddenError } from "../../lib/visitor";
import { RootAppearance } from "../../ui/root-appearance";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectLacks } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));
// A change of the appearance renders the layout of every page again.
const cache = vi.hoisted(() => ({ revalidated: [] as string[] }));
vi.mock("next/cache", () => ({
  revalidatePath: (path: string, type?: string) => {
    cache.revalidated.push(`${path} ${type ?? ""}`);
  },
}));
const navigation = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", async (actual) => ({
  ...(await actual<typeof import("next/navigation")>()),
  usePathname: () => navigation.pathname,
  useRouter: () => ({ push: () => undefined }),
}));

const BASE = "http://127.0.0.1:3100";
const MARCO = { email: "marco@example.test", password: "una password lunga per Marco" };
const GIULIA = {
  name: "Giulia",
  email: "giulia@example.test",
  password: "una password per Giulia",
};
const LUCA = { name: "Luca", email: "luca@example.test", password: "una password per Luca" };
const WARM = [
  ["accent", "#B4532A"],
  ["label", "auto"],
  ["font", "nunito"],
  ["size", "large"],
  ["radius", "10"],
] as const;

let database: TestDatabase;
let admin: pg.Client;
let runtime: pg.Pool;
let company: string;
const full: Record<string, string> = {};
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  business: process.env.WEFT_BUSINESS_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

function form(entries: readonly (readonly [string, string])[]): FormData {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return data;
}

function themeEntries(name: string, value: string): [string, string][] {
  return WARM.map(([n, v]) => [n, n === name ? value : v]);
}

function themeWith(name: string, value: string): FormData {
  return form(themeEntries(name, value));
}

function cookieOf(response: Response): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith("weft.session_token=") && pair !== "weft.session_token=") return pair;
  }
  return undefined;
}

async function signIn(person: { email: string; password: string }): Promise<string> {
  const response = await authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email: person.email, password: person.password }),
    }),
  );
  expect(response.status).toBe(200);
  return cookieOf(response) as string;
}

function secretOfKey(key: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const letter of key.replaceAll(" ", "")) {
    value = (value << 5) | alphabet.indexOf(letter);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

async function fullSession(person: { email: string; password: string }): Promise<string> {
  const restricted = await signIn(person);
  resetFakeRequest();
  fakeRequest.headers.set("cookie", restricted);
  const html = renderToStaticMarkup(await TwoFactorPage({ searchParams: Promise.resolve({}) }));
  const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
  const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
  const code = totpCode(secretOfKey(key), Math.floor(Date.now() / 30_000));
  const enrolled = await enrolForm(
    new NextRequest(`${BASE}/two-factor/enrol`, {
      method: "POST",
      headers: { cookie: restricted, origin: BASE },
      body: new URLSearchParams({ ticket, code }),
    }),
  );
  expect(enrolled.status).toBe(200);
  return cookieOf(enrolled) as string;
}

function as(cookie: string | undefined): void {
  resetFakeRequest();
  if (cookie !== undefined) fakeRequest.headers.set("cookie", cookie);
}

/** The root element of every page, as the browser holding `cookie` gets it. */
async function root(cookie: string | undefined): Promise<string> {
  as(cookie);
  const html = renderToStaticMarkup(await RootLayout({ children: null }));
  return /^<html[^>]*>/.exec(html)?.[0] ?? "";
}

/** What the root layout tells RootAppearance it read, for the browser holding `cookie`. */
async function rootState(cookie: string | undefined): Promise<unknown> {
  as(cookie);
  const find = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      for (const each of node) {
        const found = find(each);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (!isValidElement(node)) return undefined;
    const props = node.props as { state?: unknown; children?: unknown };
    if (node.type === RootAppearance) return props.state;
    return find(props.children);
  };
  return find(await RootLayout({ children: null }));
}

async function editor(cookie: string | undefined, query: Record<string, string> = {}) {
  as(cookie);
  return renderToStaticMarkup(await AppearancePage({ searchParams: Promise.resolve(query) }));
}

async function stored(): Promise<string> {
  const found = await admin.query<{ theme: string }>(
    "select concat_ws(' ', accent, label, font, size, radius) as theme from weft.company_themes where company_id = $1",
    [company],
  );
  return found.rows[0]?.theme ?? "none";
}

async function idOf(email: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft_auth.users where email = $1",
    [email],
  );
  return found.rows[0]?.id as string;
}

async function readyRole(key: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft.roles where company_id = $1 and ready_key = $2",
    [company, key],
  );
  return found.rows[0]?.id as string;
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  await closeRuntimePool();
  await closeBusinessPool();
  process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
  process.env.WEFT_BUSINESS_DATABASE_URL = database.urlFor(BUSINESS_ROLE);
  process.env.WEFT_AUTH_SECRET = randomBytes(32).toString("hex");
  process.env.WEFT_BASE_URL = BASE;
  company = randomUUID();
  process.env.WEFT_COMPANY_ID = company;
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  await recordInstallation(runtime, company);
  const code = await issueInstallCode(runtime, company);
  await createOwner(runtime, company, { code, name: "Marco", email: MARCO.email }, () =>
    hashPassword(MARCO.password),
  );
  full.marco = await fullSession(MARCO);
  for (const person of [GIULIA, LUCA]) {
    as(full.marco);
    await expectEnds(
      addPerson(
        form(Object.entries({ ...person, confirm: person.password }) as [string, string][]),
      ),
      { redirect: "/settings?done=person#team" },
    );
    as(full.marco);
    await expectEnds(
      setRoles(
        form([
          ["person", await idOf(person.email)],
          ["role", await readyRole("sales")],
        ]),
      ),
      { redirect: "/settings?done=roles#team" },
    );
  }
  full.giulia = await signIn(GIULIA);
  full.luca = await signIn(LUCA);
}, 60_000);

afterAll(async () => {
  await runtime?.end();
  await closeRuntimePool();
  await closeBusinessPool();
  for (const [name, value] of [
    ["WEFT_DATABASE_URL", saved.url],
    ["WEFT_BUSINESS_DATABASE_URL", saved.business],
    ["WEFT_COMPANY_ID", saved.company],
    ["WEFT_AUTH_SECRET", saved.secret],
    ["WEFT_BASE_URL", saved.base],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
});

beforeEach(() => {
  resetFakeRequest();
  cache.revalidated.length = 0;
});

// The tests run in order: each starts where the one before ended.
describe("appearance on the web", () => {
  it("demo: Marco applies Caldo from the editor's form, and every page draws it for everyone", async () => {
    const indigo = await root(full.luca);
    expectHolds(indigo, "--theme-default-light:#4f5bd5;");
    expectHolds(await editor(full.marco), "Back to default");
    as(full.marco);
    await expectEnds(applyThemeAction(form(WARM)), {
      redirect: "/settings/appearance?theme=applied",
    });
    expect(await stored()).toBe("#B4532A auto nunito large 10");
    expect(cache.revalidated).toEqual(["/ layout"]);
    const warm = themeVariables(PRESETS.warm);
    for (const person of [full.luca, full.giulia, full.marco]) {
      const html = await root(person);
      expectHolds(html, `--theme-default-light:${warm["--theme-default-light"]};`);
      expectHolds(html, "--radius-base:10px;");
      expectHolds(html, "--text-scale:1.12");
    }
    // A page Luca opened before reads the theme in use at his next navigation.
    as(full.luca);
    const answer = await appearanceRoute();
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const read = (await answer.json()) as { attributes: { style: Record<string, string> } };
    expect(read.attributes.style["--theme-default-light"]).toBe(warm["--theme-default-light"]);
    expect(read.attributes.style["--radius-base"]).toBe("10px");
    const after = await editor(full.marco, { theme: "applied" });
    expectHolds(after, "The new appearance is applied for everyone.");
    // The editor sends back the revision of the theme it was opened on.
    const revision = await admin.query<{ revision: string }>(
      "select revision::text from weft.company_themes where company_id = $1",
      [company],
    );
    expectHolds(after, `name="revision" value="${revision.rows[0]?.revision}"`);
  });

  it("refuses on the server a person without the role, a colour that fails the contrast check, a malformed setting, and a visitor without a full session", async () => {
    // Giulia (sales) reads the theme in use, with no editor; what she sends is refused.
    const hers = await editor(full.giulia);
    expectHolds(hers, "A person whose role changes the company appearance chooses it.");
    expectLacks(hers, "Back to default");
    // Denied whatever she sends: a valid theme, a colour that fails, a
    // malformed setting, a setting sent twice.
    for (const sent of [
      themeWith("accent", "#2563EB"),
      themeWith("accent", "#FFD60A"),
      themeWith("radius", "15"),
      form([...WARM, ["accent", "#2563EB"]]),
    ]) {
      as(full.giulia);
      await expectEnds(applyThemeAction(sent), { redirect: "/settings/appearance?theme=denied" });
    }
    // The editor would keep Apply off; the server action refuses it all the same.
    for (const [name, value, answer] of [
      ["accent", "#FFD60A", "contrast"],
      ["accent", "#FFF", "contrast"],
      ["accent", "indigo", "accent"],
      ["label", "black", "label"],
      ["font", "comic-sans", "font"],
      ["size", "huge", "size"],
      ["radius", "15", "radius"],
    ] as const) {
      as(full.marco);
      await expectEnds(
        applyThemeAction(themeWith(name, value)),
        {
          redirect: `/settings/appearance?theme=${answer}`,
        },
        `${name}=${value}`,
      );
    }
    as(full.marco);
    await expectEnds(applyThemeAction(form([...WARM, ["accent", "#2563EB"]])), {
      redirect: "/settings/appearance?theme=accent",
    });
    // No refusal so far draws the layout again.
    expect(cache.revalidated).toEqual([]);
    // A valid theme made from a revision that is no longer the theme's, or
    // from none while the company has one: someone changed it meanwhile. The
    // layout is drawn again, so the page shows the theme now in use.
    for (const revision of [[["revision", "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b"]], []] as const) {
      as(full.marco);
      await expectEnds(
        applyThemeAction(form([...themeEntries("accent", "#2563EB"), ...revision])),
        {
          redirect: "/settings/appearance?theme=stale",
        },
      );
    }
    expect(cache.revalidated).toEqual(["/ layout", "/ layout"]);
    cache.revalidated.length = 0;
    expectHolds(
      await editor(full.marco, { theme: "stale" }),
      "Someone else changed the company appearance while you were editing",
    );
    as(undefined);
    await expect(applyThemeAction(form(WARM))).rejects.toBeInstanceOf(ForbiddenError);
    expect(cache.revalidated).toEqual([]);
    expect(await stored()).toBe("#B4532A auto nunito large 10");
  });

  it("demo: Luca switches to dark, written by the server on his pages only; other values are refused", async () => {
    expectLacks(await root(full.luca), 'data-mode="');
    expectHolds(await root(full.luca), 'data-mode-choice="system"');
    as(full.luca);
    await expectEnds(
      savePreferencesAction(
        form([
          ["mode", "dark"],
          ["singleKey", "on"],
        ]),
      ),
      {
        redirect: "/settings?preferences=saved#settings-preferences",
      },
    );
    const his = await root(full.luca);
    expectHolds(his, 'data-mode="dark"');
    expectHolds(his, 'data-shortcuts="on"');
    expectLacks(await root(full.giulia), 'data-mode="');
    expectLacks(await root(full.marco), 'data-mode="');

    as(full.luca);
    await expectEnds(savePreferencesAction(form([["mode", "dark"]])), {
      redirect: "/settings?preferences=saved#settings-preferences",
    });
    expectHolds(await root(full.luca), 'data-shortcuts="off"');
    as(full.luca);
    const page = renderToStaticMarkup(
      await SettingsPage({ searchParams: Promise.resolve({ preferences: "saved" }) }),
    );
    expectHolds(page, "Preferences saved.");
    expectHolds(page, "Single-key shortcuts");

    for (const [entries, answer] of [
      [[["mode", "auto"]], "mode"],
      [
        [
          ["mode", "dark"],
          ["mode", "light"],
        ],
        "mode",
      ],
      [
        [
          ["mode", "dark"],
          ["singleKey", "yes"],
        ],
        "singleKey",
      ],
    ] as const) {
      as(full.luca);
      await expectEnds(savePreferencesAction(form(entries)), {
        redirect: `/settings?preferences=${answer}#settings-preferences`,
      });
    }
    expectHolds(await root(full.luca), 'data-mode="dark"');
    as(undefined);
    await expect(savePreferencesAction(form([["mode", "light"]]))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it("lets Marco undo the theme from the history of the editor's page", async () => {
    const page = await editor(full.marco);
    expectHolds(page, "Company appearance changed");
    const fact = /name="fact" value="([0-9a-f-]{36})"/.exec(page)?.[1];
    expect(fact !== undefined, "an undo form for the change").toBe(true);
    as(full.marco);
    await expectEnds(
      undoHistoryAction(
        form([
          ["kind", "company_theme"],
          ["record", company],
          ["fact", fact as string],
        ]),
      ),
      { redirect: "/settings/appearance?historyAnswer=undone#record-history" },
    );
    expect(await stored()).toBe("#4F5BD5 auto inter normal 6");
    expectHolds(await root(full.luca), "--theme-default-light:#4f5bd5;");
  });

  it("answers that the appearance is unavailable, never the default, when it cannot be read", async () => {
    as(full.luca);
    const before = await appearanceRoute();
    expect(before.status).toBe(200);
    expect(await rootState(full.luca)).toBe("person");
    expect(await rootState(undefined)).toBe("visitor");
    // The read is withdrawn, as before 0030 or when a grant is missing.
    await admin.query("revoke execute on function weft.appearance_for() from weft_business");
    try {
      // A page drawn now says so, and an open page keeps what it drew.
      expect(await rootState(full.luca)).toBe("unavailable");
      as(full.luca);
      const answer = await appearanceRoute();
      expect(answer.status).toBe(503);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ unavailable: true });
    } finally {
      await admin.query("grant execute on function weft.appearance_for() to weft_business");
    }
    as(full.luca);
    expect((await appearanceRoute()).status).toBe(200);
  });
});

it("gives the four fonts of Weft to a person who signed in, and no other file", async () => {
  const ask = (key: string | undefined, cookie = full.luca) =>
    fontRoute(
      new Request(`${BASE}/appearance/font${key === undefined ? "" : `?key=${key}`}`, {
        headers: cookie ? { cookie } : {},
      }),
    );
  for (const key of FONTS) {
    const answer = await ask(key);
    expect([answer.status, answer.headers.get("content-type")], key).toEqual([200, "font/woff2"]);
    // Only the browser of this person may keep it.
    expect(answer.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(Buffer.from(await answer.arrayBuffer()).toString("latin1", 0, 4)).toBe("wOF2");
  }
  for (const key of [undefined, "", "jetbrains-mono", "Inter", "inter%00", "..%2Ffonts%2Finter"])
    expect((await ask(key)).status, String(key)).toBe(404);
  for (const key of ["inter", "other"]) expect((await ask(key, "")).status, key).toBe(403);
});

// The two Settings features share the signed-in test fixture.
it("installs, disables, removes and restores Saluti in bilingual Settings", async () => {
  const request = (locale: string, cookie = full.marco) => {
    as(cookie);
    fakeRequest.cookies.set("weft_locale", locale);
  };
  const page = async (locale: string, answer?: string, cookie = full.marco) => {
    request(locale, cookie);
    return renderToStaticMarkup(
      await SettingsPage({
        searchParams: Promise.resolve({ pluginAnswer: answer }),
      }),
    );
  };

  expectHolds(await page("it"), "Installa Saluti");
  expectLacks(await page("en", undefined, full.luca), "Install Saluti");
  request("en", full.luca);
  await expectEnds(
    submitPluginAction(
      form([
        ["operation", "official"],
        ["plugin", "com.example.saluti"],
      ]),
    ),
    {
      redirect: "/settings?pluginAnswer=denied#settings-plugins",
    },
  );

  await expectEnds(
    submitPluginAction(
      form([
        ["operation", "read-on"],
        ["installation", randomUUID()],
        ["action", "shelf.list"],
        ["digest", "0".repeat(64)],
      ]),
    ),
    {
      redirect: "/settings?pluginAnswer=read_owner_required#settings-plugins",
    },
  );
  expectHolds(await page("it", "read_owner_required", full.luca), "Solo un titolare");
  expectHolds(await page("en", "read_owner_required", full.luca), "Only an owner signed in");
  for (const [operation, answer, locale, expected] of [
    ["official", "installed", "it", "Plugin installato e attivato."],
    ["disable", "disabled", "en", "Plugin disabled. Queued jobs were cancelled."],
    ["enable", "enabled", "it", "Plugin attivato."],
    ["uninstall", "uninstalled", "it", "Plugin rimosso. Puoi ripristinarne i dati per 30 giorni."],
    ["official", "restored", "en", "Plugin and retained data restored."],
  ] as const) {
    request(locale);
    await expectEnds(
      submitPluginAction(
        form([
          ["operation", operation],
          ["plugin", "com.example.saluti"],
        ]),
      ),
      { redirect: `/settings?pluginAnswer=${answer}#settings-plugins` },
    );
    const markup = await page(locale, answer);
    expectHolds(markup, expected);
    if (answer === "disabled") expectHolds(markup, `value="enable"`);
    if (answer === "uninstalled") {
      expectHolds(markup, "Ripristina Saluti");
      // A person who cannot manage plugins cannot put one back either.
      expectLacks(await page(locale, undefined, full.luca), "Ripristina Saluti");
      request(locale, full.luca);
      await expectEnds(
        submitPluginAction(
          form([
            ["operation", "official"],
            ["plugin", "com.example.saluti"],
          ]),
        ),
        { redirect: "/settings?pluginAnswer=denied#settings-plugins" },
      );
    }
  }

  const actor = await idOf(MARCO.email);
  for (const [locale, label] of [
    ["en", "Plugin installed"],
    ["it", "Plugin installato"],
  ] as const) {
    request(locale);
    const result = await searchActorAudit(
      new NextRequest(`${BASE}/settings/audit`, {
        method: "POST",
        headers: {
          ...Object.fromEntries(fakeRequest.headers),
          "accept-language": locale,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ actor, reason: "Lifecycle audit review" }),
      }),
    );
    expect(result.status).toBe(200);
    const markup = await result.text();
    expectHolds(markup, label);
    expectLacks(markup, "core.plugin.installed@1");
  }
});
