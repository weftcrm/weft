// SPDX-License-Identifier: AGPL-3.0-only
// The auth acceptance gate (slice S12), route by route over the app's own
// handlers, against a real database. No new feature: the gate checks what S06
// to S11 built, and the two rules S12 adds (the route gate for anonymous
// visitors and the trusted edge).
//
// - Default deny: every page and route handler of the app, found on disk,
//   refuses an anonymous visitor and a restricted session unless the rules
//   list it; a full session reaches them all. Every endpoint Better Auth has
//   is closed over HTTP unless listed.
// - The trusted edge (the P2 trusted-edge rule): x-weft-client-ip is read only from a
//   request that carries the edge's secret, and a request that bypasses the
//   edge is refused, on pages, static files and sign-in routes alike.
// - Auth store failure: while the store cannot be reached nothing is let
//   through, and the app recovers by itself.
// - Restart: sessions, closed sessions, deactivation and the lock count live
//   in the database, so a restarted app keeps them.
// - Two app instances: each with its own pool and its own Better Auth, as two
//   processes have; sessions, sign-out, deactivation and the lock count are
//   shared through the database. The browser suite runs two real processes
//   (owner.browser.test.ts).
//
// People are fixtures of the fictional company "Bottega Esempio". The
// assertions hand the matcher booleans, counts, statuses and fixed labels,
// never a page, a cookie or a session (test/secret-matchers.ts).
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptanceChecklist,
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
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DELETE as authDelete,
  GET as authGet,
  OPTIONS as authOptions,
  PATCH as authPatch,
  POST as authPost,
  PUT as authPut,
} from "../../app/api/auth/[...all]/route";
import { POST as secondContact } from "../../app/contacts/[id]/screens/[pluginId]/[screen]/second/route";
import { POST as openedWhatsapp } from "../../app/contacts/[id]/whatsapp/route";
import { POST as suggestAddress } from "../../app/contacts/address/route";
import { POST as uploadWhatsApp } from "../../app/plugins/conversations/[thread]/files/route";
import { GET as exportWhatsApp } from "../../app/plugins/conversations/unprocessed/route";
import AcceptancePage, { generateMetadata } from "../../app/settings/acceptance/page";
import {
  addPerson,
  deactivateAction,
  reactivateAction,
  setRoles,
  unlockAction,
} from "../../app/settings/actions";
import AiPage from "../../app/settings/ai/page";
import { POST as searchActorAudit } from "../../app/settings/audit/route";
import ComposerPage from "../../app/settings/automation/compose/page";
import AutomationPage from "../../app/settings/automation/page";
import SettingsPage from "../../app/settings/page";
import TwoFactorPage from "../../app/two-factor/page";
import { decideEdition } from "../../app/vendite/editions/actions";
import EditionsPage from "../../app/vendite/editions/page";
import { POST as acceptQuote } from "../../app/vendite/quotes/[id]/accept/route";
import { PUBLIC_PATHS, SECOND_FACTOR_FORMS, SIGN_OUT_PATH } from "../../lib/access";
import { authSettings, CLIENT_IP_HEADER, createAuth } from "../../lib/auth";
import { businessPool, closeBusinessPool, closeRuntimePool, runtimePool } from "../../lib/database";
import { EDGE_HEADER } from "../../lib/edge";
import { readVisitor, requirePerson } from "../../lib/visitor";
import { proxy } from "../../proxy";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectLacks } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
const APP = fileURLToPath(new URL("../../app", import.meta.url));
const MARCO = { email: "marco@bottega-esempio.example", password: "una password lunga per Marco" };
const GIULIA = {
  name: "Giulia",
  email: "giulia@bottega-esempio.example",
  password: "una password lunga per Giulia",
};
const LUCA = {
  name: "Luca",
  email: "luca@bottega-esempio.example",
  password: "una password lunga per Luca",
};

let database: TestDatabase;
let admin: pg.Client;
let runtime: pg.Pool;
let company: string;
const ids: Record<"giulia" | "luca", string> = { giulia: "", luca: "" };
/** Cookie headers of sessions: Marco's full one, and his restricted one. */
const cookies = { marco: "", restricted: "" };
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  business: process.env.WEFT_BUSINESS_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
  edge: process.env.WEFT_EDGE_SECRET,
};

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.append(name, value);
  return data;
}

/** The session cookie a response sets, as the browser sends it back. */
function cookieOf(response: Response): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith("weft.session_token=") && pair !== "weft.session_token=") return pair;
  }
  return undefined;
}

/** A request to a sign-in route, as Weft's own pages send it, with extra headers. */
function authRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Request {
  return new Request(`${BASE}/api/auth${path}`, {
    method,
    headers: {
      origin: BASE,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
}

/** The handlers the sign-in routes export, by method (HEAD is answered by GET). */
const AUTH_HANDLERS: Record<string, (request: Request) => Promise<Response> | Response> = {
  GET: authGet,
  POST: authPost,
  PUT: authPut,
  PATCH: authPatch,
  DELETE: authDelete,
  OPTIONS: authOptions,
};
const AUTH_METHODS = Object.keys(AUTH_HANDLERS);

/** Calls the sign-in route's handler of the request's method. */
async function callAuth(request: Request): Promise<Response> {
  const handler = AUTH_HANDLERS[request.method];
  if (handler === undefined) throw new Error("the sign-in routes have no such method");
  return handler(request);
}

/** Whether `response` is Weft's own refusal of a sign-in route (authRefusal), not a library's. */
async function weftRefused(response: Response, status: 403 | 404): Promise<boolean> {
  if (response.status !== status || response.headers.get("cache-control") !== "no-store") {
    return false;
  }
  const body = await response.text();
  return body === JSON.stringify({ code: status === 403 ? "FORBIDDEN" : "NOT_FOUND" });
}

/** Signs in with a password through the sign-in route, with extra headers: the response. */
function signInRoute(
  person: { email: string; password: string },
  headers: Record<string, string> = {},
): Promise<Response> {
  return callAuth(
    authRequest("POST", "/sign-in/email", headers, {
      email: person.email,
      password: person.password,
    }),
  );
}

/** Signs in with a password: the cookie of the session it opens. */
async function signIn(person: { email: string; password: string }): Promise<string> {
  const response = await signInRoute(person);
  expect(response.status).toBe(200);
  return cookieOf(response) as string;
}

/** What the proxy answers: "allow", or the status it refuses with. */
async function proxied(
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<"allow" | number> {
  const response = await proxy(new NextRequest(`${BASE}${path}`, { method, headers }));
  return response === undefined ? "allow" : response.status;
}

/** The secret behind the key the enrolment page shows, read as an authenticator app reads it. */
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

/** Acts as the browser holding `cookie`, or as one without a session. */
function as(cookie: string | undefined): void {
  resetFakeRequest();
  if (cookie !== undefined) fakeRequest.headers.set("cookie", cookie);
}

/** Enrols the second factor from the restricted session of `cookie`: the cookie of the new session. */
async function enrol(cookie: string): Promise<string> {
  as(cookie);
  const html = renderToStaticMarkup(await TwoFactorPage({ searchParams: Promise.resolve({}) }));
  const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
  const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
  const code = totpCode(secretOfKey(key), Math.floor(Date.now() / 30_000));
  const { POST: enrolForm } = await import("../../app/two-factor/enrol/route");
  const enrolled = await enrolForm(
    new NextRequest(`${BASE}/two-factor/enrol`, {
      method: "POST",
      headers: { cookie, origin: BASE },
      body: new URLSearchParams({ ticket, code }),
    }),
  );
  expect(enrolled.status).toBe(200);
  return cookieOf(enrolled) as string;
}

/** Counts rows as the admin, past row-level security. */
async function count(sql: string, values: unknown[] = []): Promise<number> {
  const result = await admin.query<{ n: number }>(sql, values);
  return result.rows[0]?.n ?? -1;
}

const sessionsOf = (id: string) =>
  count("select count(*)::integer as n from weft_auth.sessions where user_id = $1", [id]);

/**
 * Waits until no connection of the runtime pools is in use. The server then
 * cuts only idle connections, which a pool drops on its own: a connection cut
 * while a caller holds it between two queries would raise its error with
 * nobody listening.
 */
async function runtimeIdle(): Promise<void> {
  const pools = [runtimePool(), runtime].filter((pool) => pool !== undefined);
  for (let i = 0; i < 250; i++) {
    if (pools.every((pool) => pool.totalCount === pool.idleCount && pool.waitingCount === 0)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("a runtime connection stayed in use");
}

/** What a restarted app holds: nothing from before but the database. */
async function restart(): Promise<void> {
  await closeRuntimePool();
  await closeBusinessPool();
  delete (globalThis as { weftAuth?: unknown }).weftAuth;
}

/**
 * The pages and route handlers of the app, found on disk: each page.tsx and
 * route.ts under app/, by its URL. A folder wrapped in parentheses is a route
 * group: it organises files and is not part of the address. Better Auth's
 * catch-all is checked on its own.
 */
function appRoutes(): { pages: string[]; handlers: string[] } {
  const pages: string[] = [];
  const handlers: string[] = [];
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/^(page|route)\.tsx?$/.test(entry.name)) {
        const segments = relative(APP, folder)
          .split(sep)
          .filter((part) => part !== "" && !/^\([^)]+\)$/.test(part));
        const path = `/${segments.join("/")}`.replace(/\/$/, "") || "/";
        (entry.name.startsWith("page") ? pages : handlers).push(path);
      }
    }
  };
  walk(APP);
  return { pages: pages.sort(), handlers: handlers.sort() };
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  await closeRuntimePool();
  await closeBusinessPool();
  delete process.env.WEFT_EDGE_SECRET;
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
  cookies.marco = await enrol(await signIn(MARCO));
  // A password alone gives the enrolled owner a restricted session.
  cookies.restricted = await signIn(MARCO);
  const sales = await admin.query<{ id: string }>(
    "select id::text from weft.roles where company_id = $1 and ready_key = 'sales'",
    [company],
  );
  for (const person of [GIULIA, LUCA]) {
    as(cookies.marco);
    await expectEnds(addPerson(form({ ...person, confirm: person.password })), {
      redirect: "/settings?done=person#team",
    });
    const found = await admin.query<{ id: string }>(
      "select id::text from weft_auth.users where email = $1",
      [person.email],
    );
    const id = found.rows[0]?.id as string;
    ids[person === GIULIA ? "giulia" : "luca"] = id;
    as(cookies.marco);
    await expectEnds(setRoles(form({ person: id, role: sales.rows[0]?.id as string })), {
      redirect: "/settings?done=roles#team",
    });
  }
});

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
    ["WEFT_EDGE_SECRET", saved.edge],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
});

beforeEach(() => resetFakeRequest());
afterEach(() => {
  vi.unstubAllEnvs();
});

// The tests run in order: each starts where the one before ended.
describe("auth acceptance gate on the web", () => {
  it("restricts AI credits to the owner", async () => {
    const props = { searchParams: Promise.resolve({}) };
    as(cookies.marco);
    expectHolds(renderToStaticMarkup(await SettingsPage(props)), "/settings/ai");
    expectHolds(renderToStaticMarkup(await AiPage(props)), "Metered AI off");
    as(await signIn(GIULIA));
    expectLacks(renderToStaticMarkup(await SettingsPage(props)), 'href="/settings/ai"');
    expectHolds(renderToStaticMarkup(await SettingsPage(props)), "/settings/ai/personal");
    await expectEnds(AiPage(props), { notFound: true });
  });
  it("only opens the automation list and composer for the owner", async () => {
    const props = { searchParams: Promise.resolve({}) };
    as(cookies.marco);
    expectHolds(renderToStaticMarkup(await SettingsPage(props)), "/settings/automation");
    expectHolds(
      renderToStaticMarkup(await AutomationPage(props)),
      "No rules or message sequences yet.",
    );
    expectHolds(renderToStaticMarkup(await ComposerPage(props)), "New rule");
    as(await signIn(GIULIA));
    expectLacks(renderToStaticMarkup(await SettingsPage(props)), "/settings/automation");
    await expectEnds(AutomationPage(props), { notFound: true });
    await expectEnds(ComposerPage(props), { notFound: true });
  });

  it("only lets the owner open quote editions and refuses a salesperson's submission", async () => {
    const props = { searchParams: Promise.resolve({}) };
    as(cookies.marco);
    const page = renderToStaticMarkup(await EditionsPage(props));
    expectHolds(page, "Approval not required");
    expectLacks(page, 'name="confirm"');
    as(await signIn(GIULIA));
    await expectEnds(EditionsPage(props), { notFound: true });
    await expectEnds(decideEdition(form({ locale: "it", operation: "approve", confirm: "yes" })), {
      notFound: true,
    });
  });

  it("hides the sales checklist and refuses reads and saves until explicitly enabled", async () => {
    const path = "/settings/acceptance";
    const props = { searchParams: Promise.resolve({}) };
    as(cookies.marco);
    for (const value of [undefined, "0", "false"]) {
      vi.stubEnv("WEFT_SALES_ACCEPTANCE", value);
      expectLacks(renderToStaticMarkup(await SettingsPage(props)), path);
      await expectEnds(AcceptancePage(props), { notFound: true });
      await expectEnds(generateMetadata(), { notFound: true });
      const anonymous = await proxy(new NextRequest(`${BASE}${path}`));
      expect(anonymous?.status).toBe(303);
      expect(anonymous?.headers.get("location")).toBe(`${BASE}/sign-in`);
      expect(await proxied("POST", path, { "next-action": "7f00" })).toBe(403);
      for (const cookie of [cookies.restricted, cookies.marco]) {
        expect(await proxied("GET", path, { cookie })).toBe(404);
        expect(await proxied("POST", path, { cookie, "next-action": "7f00" })).toBe(404);
      }
    }
    vi.stubEnv("WEFT_SALES_ACCEPTANCE", "1");
    expectHolds(renderToStaticMarkup(await SettingsPage(props)), path);
    expectHolds(renderToStaticMarkup(await AcceptancePage(props)), 'type="checkbox"');
  });

  it("keeps the owner's approval in audit searches after disabling the checklist", async () => {
    as(cookies.marco);
    vi.stubEnv("WEFT_SALES_ACCEPTANCE", "1");
    const owner = await requirePerson(fakeRequest.headers);
    const pool = businessPool();
    if (!pool) throw new Error("Missing business pool");
    expect(await acceptanceChecklist(pool, company, owner, "11111111")).toBe("11111111");

    vi.stubEnv("WEFT_SALES_ACCEPTANCE", undefined);
    const result = await searchActorAudit(
      new NextRequest(`${BASE}/settings/audit`, {
        method: "POST",
        headers: {
          cookie: cookies.marco,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ actor: owner.id, reason: "Review approval history" }),
      }),
    );
    expect(result.status).toBe(200);
    expectHolds(await result.text(), "core.acceptance.changed@1");
  });

  it("requires a fresh approval for a different commit and keeps both audit records", async () => {
    as(cookies.marco);
    vi.stubEnv("WEFT_SALES_ACCEPTANCE", "1");
    const owner = await requirePerson(fakeRequest.headers);
    const pool = businessPool();
    if (!pool) throw new Error("Missing business pool");
    const page = async () =>
      renderToStaticMarkup(await AcceptancePage({ searchParams: Promise.resolve({}) }));
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    vi.stubEnv("WEFT_VERSION", first);
    await acceptanceChecklist(pool, company, owner, "11111111");
    vi.stubEnv("WEFT_BUILD_ID", "rebuilt");
    expectHolds(await page(), "All eight steps approved.");
    expect(await acceptanceChecklist(pool, company, owner)).toBe("11111111");

    vi.stubEnv("WEFT_VERSION", second);
    const html = await page();
    expectHolds(html, "To redo");
    expectHolds(html, first.slice(0, 10));
    expectHolds(html, "Marco");
    expectLacks(html, "checked=");
    expectLacks(html, first);
    await acceptanceChecklist(pool, company, owner, "10000000");
    expectHolds(await page(), first.slice(0, 10));
    expect(await acceptanceChecklist(pool, company, owner)).toBe("10000000");
    await acceptanceChecklist(pool, company, owner, "11111111");
    expectHolds(await page(), "All eight steps approved.");
    expectLacks(await page(), "To redo");
    const result = await admin.query(
      `select c.body->'previous'->>2 as version from weft.audit_content c
       join weft.audit_facts f on f.id=c.fact_id where f.action_id='core.acceptance.changed'
       and c.body->'previous'->>1='11111111' and c.body->'previous'->>2 in ($1,$2)
       order by f.occurred_at`,
      [first, second],
    );
    expect(result.rows).toEqual([{ version: first }, { version: second }]);
  });

  it("shows unknown legacy approval history even without a running commit", async () => {
    as(cookies.marco);
    vi.stubEnv("WEFT_SALES_ACCEPTANCE", "1");
    vi.stubEnv("WEFT_VERSION", undefined);
    vi.stubEnv("PATH", "");
    await admin.query(
      `update weft.companies set acceptance_version='unknown',
         acceptance_approval=jsonb_set(acceptance_approval,'{version}','"unknown"') where id=$1`,
      [company],
    );
    const props = { searchParams: Promise.resolve({}) };
    const html = renderToStaticMarkup(await AcceptancePage(props));
    expectHolds(html, "To redo. Last approved version: unknown.");
    expectHolds(html, "Marco");
    expectHolds(html, "Saving is disabled.");
    expectLacks(html, "checked=");
    expectLacks(html, "Save checklist");
    vi.stubEnv("WEFT_VERSION", "c".repeat(40));
    fakeRequest.cookies.set("weft_locale", "it");
    const restored = renderToStaticMarkup(await AcceptancePage(props));
    expectHolds(restored, "Da rifare. Ultima versione approvata: sconosciuta.");
    expectHolds(restored, "Salva verifiche");
  });

  it("refuses an anonymous visitor and a restricted session on every page and route handler the rules do not open, and opens them all to a full session", async () => {
    vi.stubEnv("WEFT_SALES_ACCEPTANCE", "1");
    const { pages, handlers } = appRoutes();
    // A new page or route handler must be added here, and so decided.
    expect(pages).toEqual([
      "/",
      "/agenda",
      "/confirm/[id]",
      "/contacts",
      "/contacts/[id]",
      "/contacts/new",
      "/files/c",
      "/files/s",
      "/forgot-password",
      "/knowledge",
      "/notifications",
      "/notifications/[id]",
      "/oauth/consent/[rid]",
      "/plugins/[pluginId]",
      "/records",
      "/reset-password",
      "/settings",
      "/settings/acceptance",
      "/settings/ai",
      "/settings/ai/personal",
      "/settings/appearance",
      "/settings/automation",
      "/settings/automation/compose",
      "/settings/channels",
      "/setup",
      "/sign-in",
      "/stato",
      "/two-factor",
      "/vendite",
      "/vendite/deals",
      "/vendite/editions",
      "/vendite/numbering",
      "/vendite/price-lists",
      "/vendite/print",
      "/vendite/products",
      "/vendite/quotes",
      "/vendite/quotes/[id]",
      "/vendite/quotes/new",
      "/vendite/receivables",
      "/vendite/share",
      "/vendite/tax",
    ]);
    expect(handlers).toEqual([
      "/api/auth/[...all]",
      "/api/calendar/callback",
      "/api/connectors",
      "/api/connectors/mail",
      "/api/connectors/meta",
      "/api/connectors/openwa",
      "/api/connectors/sms",
      "/api/connectors/whatsapp",
      "/api/site/book",
      "/api/site/contact",
      "/api/site/slots",
      "/appearance",
      "/appearance/font",
      "/consent",
      "/consent/file",
      "/consent/issue",
      "/contacts/[id]/documents/[document]",
      "/contacts/[id]/files",
      "/contacts/[id]/plugin-records",
      "/contacts/[id]/plugin-tabs",
      "/contacts/[id]/screens/[pluginId]/[screen]",
      "/contacts/[id]/screens/[pluginId]/[screen]/check",
      "/contacts/[id]/screens/[pluginId]/[screen]/consent",
      "/contacts/[id]/screens/[pluginId]/[screen]/propose",
      "/contacts/[id]/screens/[pluginId]/[screen]/second",
      "/contacts/[id]/whatsapp",
      "/contacts/address",
      "/document",
      "/files/c/download",
      "/files/model",
      "/files/s/download",
      "/files/s/preview",
      "/oauth/authorize",
      "/oauth/consent",
      "/oauth/continue/[rid]",
      "/oauth/keys",
      "/plugins/[pluginId]/actions",
      "/plugins/[pluginId]/flow",
      "/plugins/[pluginId]/interactive",
      "/plugins/[pluginId]/screens/[screen]",
      "/plugins/[pluginId]/screens/[screen]/scene",
      "/plugins/conversations/[thread]/files",
      "/plugins/conversations/unprocessed",
      "/records/export",
      "/settings/ai/personal/ask",
      "/settings/ai/personal/status",
      "/settings/audit",
      "/settings/plugins/import",
      "/settings/plugins/private",
      "/sign",
      "/sign-out",
      "/two-factor/enrol",
      "/two-factor/recover",
      "/two-factor/verify",
      "/vendite/action",
      "/vendite/price-lists/import",
      "/vendite/quotes/[id]/accept",
      "/vendite/quotes/[id]/sign",
      "/vendite/quotes/document",
      "/vendite/quotes/letter",
      "/vendite/quotes/print",
    ]);
    const forms: string[] = Object.values(SECOND_FACTOR_FORMS);
    const anonymous = { cookie: "weft_locale=it" };
    const restricted = { cookie: cookies.restricted };
    const full = { cookie: cookies.marco };
    // The streaming upload also checks the session itself, before reading any bytes.
    for (const visitor of [anonymous, restricted]) {
      const request = new NextRequest(`${BASE}/vendite/quotes/${company}/accept`, {
        method: "POST",
        headers: { ...visitor, origin: BASE },
      });
      const upload = new NextRequest(`${BASE}/plugins/conversations/${company}/files`, {
        method: "POST",
        headers: { ...visitor, origin: BASE },
      });
      expect(
        (await uploadWhatsApp(upload, { params: Promise.resolve({ thread: company }) })).status,
      ).toBe(403);
      expect(
        (
          await exportWhatsApp(
            new NextRequest(`${BASE}/plugins/conversations/unprocessed`, { headers: visitor }),
          )
        ).status,
      ).toBe(403);
      const response = await acceptQuote(request, { params: Promise.resolve({ id: company }) });
      expect(response.status).toBe(403);
      // The list of contacts for the second place of a plugin screen checks the session itself too.
      const second = await secondContact(
        new NextRequest(`${BASE}/contacts/${company}/screens/com.example.a/guide/second`, {
          method: "POST",
          headers: { ...visitor, origin: BASE, "content-type": "application/json" },
          body: JSON.stringify({ package: "0".repeat(64), search: "" }),
        }),
        { params: Promise.resolve({ id: company, pluginId: "com.example.a", screen: "guide" }) },
      );
      expect([second.status, await second.json()]).toEqual([403, { status: "session" }]);
      // So does the trace of WhatsApp opened from a card.
      const opened = await openedWhatsapp(
        new NextRequest(`${BASE}/contacts/${company}/whatsapp`, {
          method: "POST",
          headers: { ...visitor, origin: BASE },
        }),
        { params: Promise.resolve({ id: company }) },
      );
      expect(opened.status).toBe(403);
      // The address field asks a route of its own, and that one checks the session too.
      const suggested = await suggestAddress(
        new NextRequest(`${BASE}/contacts/address`, {
          method: "POST",
          headers: { ...visitor, origin: BASE, "content-type": "application/json" },
          body: JSON.stringify({ session: company, text: "via delle prove" }),
        }),
      );
      expect([suggested.status, await suggested.json()]).toEqual([403, { stop: true }]);
    }
    for (const path of [...pages, ...handlers.filter((each) => !each.startsWith("/api/"))]) {
      const open = PUBLIC_PATHS.includes(path);
      // OAuth route handlers apply their own session rules after admission.
      const authorize = path === "/oauth/authorize";
      const consent = path === "/oauth/consent" || path === "/oauth/keys";
      const action = { "next-action": "7f00" };
      // An anonymous visitor: the public pages with their server actions, and sign-out.
      expect(await proxied("GET", path, anonymous), `anonymous GET ${path}`).toBe(
        open || authorize ? "allow" : 303,
      );
      expect(await proxied("HEAD", path, anonymous), `anonymous HEAD ${path}`).toBe(
        open ? "allow" : 303,
      );
      expect(await proxied("POST", path, anonymous), `anonymous POST ${path}`).toBe(
        open || consent || path === SIGN_OUT_PATH ? "allow" : 403,
      );
      expect(
        await proxied("POST", path, { ...anonymous, ...action }),
        `anonymous action ${path}`,
      ).toBe(open ? "allow" : 403);
      // A restricted session: the second-factor page, its forms and sign-out; no server action.
      expect(await proxied("GET", path, restricted), `restricted GET ${path}`).toBe(
        authorize || path === "/two-factor" ? "allow" : 403,
      );
      expect(await proxied("POST", path, restricted), `restricted POST ${path}`).toBe(
        consent || path === SIGN_OUT_PATH || forms.includes(path) ? "allow" : 403,
      );
      expect(
        await proxied("POST", path, { ...restricted, ...action }),
        `restricted action ${path}`,
      ).toBe(403);
      // A full session reaches everything.
      expect(await proxied("GET", path, full), `full GET ${path}`).toBe("allow");
      expect(await proxied("POST", path, { ...full, ...action }), `full action ${path}`).toBe(
        "allow",
      );
      // Methods other than GET, HEAD and POST: 405 for everyone.
      for (const method of ["OPTIONS", "PUT", "DELETE", "PATCH"]) {
        expect(await proxied(method, path, full), `${method} ${path}`).toBe(405);
      }
    }
    for (const visitor of [anonymous, restricted, full]) {
      expect(await proxied("GET", "/oauth/continue/abcdefghijklmnop", visitor)).toBe("allow");
    }
    // The favicon (S24b) is a built file: every visitor gets it, as /favicon.ico;
    // a look-alike path is not.
    for (const visitor of [anonymous, restricted, full]) {
      expect(await proxied("GET", "/icon.svg", visitor), "GET /icon.svg").toBe("allow");
    }
    expect(await proxied("GET", "/icon.svg/x", anonymous), "/icon.svg/x").toBe(303);
    // Paths that are no page are closed too: to sign in, or 403.
    for (const path of ["/nothing-here", "/sign-in/", "/Contacts", "/api/auth"]) {
      expect(await proxied("GET", path, anonymous), path).toBe(303);
      expect(await proxied("GET", path, restricted), path).toBe(403);
    }
    // The answers say where to go, and are never cached.
    const toSignIn = await proxy(new NextRequest(`${BASE}/settings`, { headers: anonymous }));
    expect(toSignIn?.headers.get("location")).toBe(`${BASE}/sign-in`);
    expect(toSignIn?.headers.get("cache-control")).toBe("no-store");
    const post = await proxy(
      new NextRequest(`${BASE}/settings`, { method: "POST", headers: anonymous }),
    );
    expect((await post?.text())?.includes('<a href="/sign-in">'), "links to sign-in").toBe(true);
  });

  it("closes every endpoint of Better Auth over HTTP but sign-in, sign-out and the session, for every method and every visitor, with Weft's own refusal, and gives a restricted session only sign-out", async () => {
    const instance = createAuth(runtime, authSettings());
    // Every endpoint Better Auth has, its own and its plugins', at a concrete
    // address: a parameter (":id", ":token") gets a value, as a request would.
    const paths = new Set<string>();
    for (const endpoint of Object.values(instance.api)) {
      const path = (endpoint as { path?: unknown }).path;
      if (typeof path === "string") paths.add(path.replace(/:[A-Za-z]+/g, "x0"));
    }
    expect(paths.size, "endpoints found").toBeGreaterThan(20);
    expect(paths.has("/callback/x0") && paths.has("/reset-password/x0"), "parameters").toBe(true);
    // Addresses that are no endpoint, or a listed one written otherwise.
    for (const path of [
      "",
      "/",
      "/nothing-here",
      "/sign-in/email/",
      "/SIGN-IN/EMAIL",
      "/get-session/x",
    ]) {
      paths.add(path);
    }
    const listed = new Set(["POST /sign-in/email", "POST /sign-out", "GET /get-session"]);
    const standings = {
      anonymous: { cookie: "weft_locale=it" },
      restricted: { cookie: cookies.restricted },
      full: { cookie: cookies.marco },
    };
    let closed = 0;
    for (const path of paths) {
      for (const method of AUTH_METHODS) {
        if (listed.has(`${method} ${path}`)) continue;
        const body = method === "GET" || method === "OPTIONS" ? undefined : {};
        for (const [standing, headers] of Object.entries(standings)) {
          const answer = await callAuth(authRequest(method, path, headers, body));
          expect(await weftRefused(answer, 404), `${standing} ${method} ${path}`).toBe(true);
          closed++;
        }
      }
    }
    expect(closed, "closed pairs checked").toBeGreaterThan(paths.size * 3 * 5);

    // The session: none for an anonymous visitor, the session for a full one,
    // refused to a restricted one.
    const session = (headers: Record<string, string>) =>
      callAuth(authRequest("GET", "/get-session", headers));
    const none = await session(standings.anonymous);
    expect(none.status).toBe(200);
    expect((await none.json()) === null, "anonymous: no session").toBe(true);
    const held = await session(standings.full);
    expect(held.status).toBe(200);
    expect((await held.json()) !== null, "full: the session").toBe(true);
    expect(await weftRefused(await session(standings.restricted), 403), "restricted").toBe(true);

    // Sign-in opens a session for an anonymous visitor and over a full one;
    // a restricted session may not sign in again.
    for (const standing of ["anonymous", "full"] as const) {
      const opened = await signInRoute(GIULIA, standings[standing]);
      expect(opened.status, standing).toBe(200);
      expect(cookieOf(opened) !== undefined, `${standing}: a session`).toBe(true);
    }
    expect(
      await weftRefused(await signInRoute(GIULIA, standings.restricted), 403),
      "restricted sign-in",
    ).toBe(true);

    // Sign-out answers every visitor, and closes the session it is sent with
    // (sessions of their own, so the ones above stay open).
    const out = (cookie: string) =>
      callAuth(authRequest("POST", "/sign-out", { cookie }, {})).then((answer) => answer.status);
    expect(await out(standings.anonymous.cookie)).toBe(200);
    for (const cookie of [await signIn(GIULIA), await signIn(MARCO)]) {
      as(cookie);
      const before = await readVisitor(fakeRequest.headers);
      expect(await out(cookie), before).toBe(200);
      as(cookie);
      expect(await readVisitor(fakeRequest.headers), `${before} after sign-out`).toBe("anonymous");
    }
  });

  it("accepts x-weft-client-ip only from the trusted edge, and refuses a request to the app's own address that bypasses the edge", async () => {
    const ipOf = async (cookie: string) => {
      const token = decodeURIComponent(cookie.split("=")[1] ?? "").split(".")[0];
      const found = await admin.query<{ ip: string | null }>(
        "select ip_address as ip from weft_auth.sessions where token = $1",
        [token],
      );
      return found.rows[0]?.ip;
    };
    // No edge on this computer: the header is not read at all.
    const local = await signInRoute(GIULIA, { [CLIENT_IP_HEADER]: "203.0.113.9" });
    expect(local.status).toBe(200);
    // Better Auth keeps an empty address when it reads none.
    expect((await ipOf(cookieOf(local) as string)) ?? "").toBe("");

    // With an edge: only its requests are answered.
    const secret = randomBytes(32).toString("hex");
    process.env.WEFT_EDGE_SECRET = secret;
    try {
      const sessions = await sessionsOf(ids.giulia);
      const bypass = { [CLIENT_IP_HEADER]: "203.0.113.7" };
      for (const headers of [
        bypass,
        { ...bypass, [EDGE_HEADER]: "" },
        { ...bypass, [EDGE_HEADER]: secret.slice(1) },
        { ...bypass, [EDGE_HEADER]: randomBytes(32).toString("hex") },
      ]) {
        const label = JSON.stringify(Object.keys(headers));
        // Sign-in opens nothing.
        expect((await signInRoute(GIULIA, headers)).status, `sign-in ${label}`).toBe(403);
        expect(
          (
            await callAuth(
              authRequest("GET", "/get-session", { ...headers, cookie: cookies.marco }),
            )
          ).status,
          `session ${label}`,
        ).toBe(403);
        // Pages, server actions, route handlers and the build's files.
        for (const path of ["/", "/stato", "/sign-in", "/_next/static/chunks/app.js"]) {
          expect(await proxied("GET", path, headers), `${path} ${label}`).toBe(403);
        }
        expect(await proxied("GET", "/settings", { ...headers, cookie: cookies.marco })).toBe(403);
        expect(
          await proxied("POST", "/settings", {
            ...headers,
            cookie: cookies.marco,
            "next-action": "7f00",
          }),
        ).toBe(403);
        expect(await proxied("POST", SIGN_OUT_PATH, { ...headers, cookie: cookies.marco })).toBe(
          403,
        );
      }
      expect(await sessionsOf(ids.giulia), "sessions opened past the edge").toBe(sessions);
      // The edge's own request: answered, and its client address kept.
      const edge = { [EDGE_HEADER]: secret, [CLIENT_IP_HEADER]: "203.0.113.7" };
      const through = await signInRoute(GIULIA, edge);
      expect(through.status).toBe(200);
      expect(await ipOf(cookieOf(through) as string)).toBe("203.0.113.7");
      expect(await proxied("GET", "/", edge)).toBe("allow");
      expect(await proxied("GET", "/_next/static/chunks/app.js", edge)).toBe("allow");
      expect(await proxied("GET", "/settings", { ...edge, cookie: cookies.marco })).toBe("allow");
      // An address that is not this computer needs an edge: without one, nothing is served.
      process.env.WEFT_BASE_URL = "https://weft.example";
      delete process.env.WEFT_EDGE_SECRET;
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      expect(await proxied("GET", "/", bypass)).toBe(503);
      expect((await signInRoute(GIULIA, bypass)).status).toBe(503);
    } finally {
      vi.restoreAllMocks();
      process.env.WEFT_BASE_URL = BASE;
      delete process.env.WEFT_EDGE_SECRET;
    }
  });

  it("lets nothing through while the auth store cannot be reached, and recovers by itself", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // A port where nothing listens.
      await restart();
      process.env.WEFT_DATABASE_URL = database
        .urlFor(RUNTIME_ROLE)
        .replace(/@[^/]+\//, "@127.0.0.1:1/");
      const marco = { cookie: cookies.marco };
      expect(await proxied("GET", "/settings", marco)).toBe(503);
      expect(await proxied("POST", "/settings", { ...marco, "next-action": "7f00" })).toBe(503);
      expect(await proxied("GET", "/two-factor", { cookie: cookies.restricted })).toBe(503);
      expect((await callAuth(authRequest("GET", "/get-session", marco))).status).toBe(503);
      expect((await signInRoute(GIULIA)).status).toBe(503);
      // A visitor without a session cookie never asks the store: the public pages stay open.
      expect(await proxied("GET", "/stato", { cookie: "weft_locale=it" })).toBe("allow");
      expect(await proxied("GET", "/settings", { cookie: "weft_locale=it" })).toBe(303);

      // The store is back: the same session is full again, with no restart.
      process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
      await closeRuntimePool();
      expect(await proxied("GET", "/settings", marco)).toBe("allow");

      // Connections cut while idle: never let through, and back at once.
      await proxied("GET", "/settings", marco);
      await runtimeIdle();
      await admin.query(
        `select pg_terminate_backend(pid) from pg_stat_activity
          where datname = current_database() and usename = $1 and pid <> pg_backend_pid()`,
        [RUNTIME_ROLE],
      );
      const after: ("allow" | number)[] = [];
      for (let i = 0; i < 3; i++) after.push(await proxied("GET", "/settings", marco));
      expect(
        after.every((answer) => answer === "allow" || answer === 503),
        "only allowed or unavailable",
      ).toBe(true);
      expect(after.at(-1)).toBe("allow");
      as(cookies.marco);
      expect(await readVisitor(fakeRequest.headers)).toBe("full");

      // An outage at the same address, which the app is not told of: the
      // database refuses every new connection and drops the app's open ones.
      // Nothing is let through while it lasts; once it ends, the same pool
      // answers again, with nothing closed or reconfigured.
      const name = (await admin.query<{ name: string }>("select current_database() as name"))
        .rows[0]?.name as string;
      const dropRuntime = () =>
        admin.query(
          `select pg_terminate_backend(pid) from pg_stat_activity
            where datname = current_database() and usename = $1 and pid <> pg_backend_pid()`,
          [RUNTIME_ROLE],
        );
      // Changed from the server's own admin connection (DATABASE_URL, as the
      // test database is made), not one to this database.
      const server = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await server.connect();
      const allow = (value: boolean) =>
        server.query(
          `alter database ${server.escapeIdentifier(name)} with allow_connections ${value}`,
        );
      await allow(false);
      try {
        await runtimeIdle();
        await dropRuntime();
        for (let i = 0; i < 3; i++) {
          expect(await proxied("GET", "/settings", marco), `during the outage ${i}`).toBe(503);
        }
        expect((await callAuth(authRequest("GET", "/get-session", marco))).status).toBe(503);
        expect((await signInRoute(GIULIA)).status).toBe(503);
        expect(await proxied("GET", "/stato", { cookie: "weft_locale=it" })).toBe("allow");
      } finally {
        await allow(true);
        await server.end();
      }
      expect(await proxied("GET", "/settings", marco), "after the outage").toBe("allow");
      expect((await callAuth(authRequest("GET", "/get-session", marco))).status).toBe(200);
    } finally {
      vi.restoreAllMocks();
      process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
    }
  });

  // Two real restarts and repeated password checks can exceed five seconds
  // on a shared runner. Finish restoring both accounts before the next case.
  it("keeps sessions, closed sessions, deactivation and the lock count across a restart of the app", async () => {
    const giulia = await signIn(GIULIA);
    const luca = await signIn(LUCA);
    as(cookies.marco);
    await expectEnds(deactivateAction(form({ person: ids.luca })), {
      redirect: "/settings?done=deactivated#team",
    });
    // Three of the five wrong passwords that lock an account, before the restart.
    const wrong = { email: GIULIA.email, password: "non è la password di Giulia" };
    for (let i = 0; i < 3; i++) expect((await signInRoute(wrong)).status).toBe(401);

    await restart();

    // Marco's and Giulia's sessions are still full; Luca's stays closed.
    expect(await proxied("GET", "/settings", { cookie: cookies.marco })).toBe("allow");
    expect(await proxied("GET", "/settings", { cookie: giulia })).toBe("allow");
    expect(await proxied("GET", "/settings", { cookie: luca })).toBe(303);
    expect((await signInRoute(LUCA)).status).toBe(401);
    // Two more wrong passwords lock Giulia: the count was kept.
    for (let i = 0; i < 2; i++) expect((await signInRoute(wrong)).status).toBe(401);
    const locked = await signInRoute(GIULIA);
    expect(locked.status).toBe(401);
    expect(cookieOf(locked) === undefined, "no session for a locked account").toBe(true);

    await restart();

    // Still locked after another restart, until Marco unlocks her.
    expect((await signInRoute(GIULIA)).status).toBe(401);
    as(cookies.marco);
    await expectEnds(unlockAction(form({ user: ids.giulia })), {
      redirect: "/settings?lockout=unlocked",
    });
    expect((await signInRoute(GIULIA)).status).toBe(200);
    as(cookies.marco);
    await expectEnds(reactivateAction(form({ person: ids.luca })), {
      redirect: "/settings?done=reactivated#team",
    });
    expect((await signInRoute(LUCA)).status).toBe(200);
  }, 15_000);

  // Shared-runner CI duration reached 4923 ms. Repeated password checks can
  // exceed the default five seconds.
  it("shares sessions, sign-out, deactivation and the lock count between two app instances, each with its own pool", async () => {
    const pools = [
      createPool(database.urlFor(RUNTIME_ROLE)),
      createPool(database.urlFor(RUNTIME_ROLE)),
    ];
    try {
      const [one, two] = pools.map((pool) => createAuth(pool, authSettings()));
      if (one === undefined || two === undefined) throw new Error("two instances");
      const on = (instance: typeof one, request: Request) => instance.handler(request);
      const session = async (instance: typeof one, cookie: string) =>
        (await on(instance, authRequest("GET", "/get-session", { cookie })).then((r) =>
          r.json(),
        )) !== null;
      const signInOn = (instance: typeof one, person: { email: string; password: string }) =>
        on(instance, authRequest("POST", "/sign-in/email", {}, person));

      // A session opened by one instance is a session for the other.
      const opened = await signInOn(one, LUCA);
      expect(opened.status).toBe(200);
      const luca = cookieOf(opened) as string;
      expect(await session(two, luca), "the other instance sees it").toBe(true);
      // Signing out on the other closes it for both.
      expect((await on(two, authRequest("POST", "/sign-out", { cookie: luca }, {}))).status).toBe(
        200,
      );
      expect(await session(one, luca), "closed for the first").toBe(false);

      // A deactivation the first instance's app commits closes the session on the other.
      const again = cookieOf(await signInOn(two, LUCA)) as string;
      expect(await session(one, again)).toBe(true);
      as(cookies.marco);
      await expectEnds(deactivateAction(form({ person: ids.luca })), {
        redirect: "/settings?done=deactivated#team",
      });
      expect(await session(two, again), "closed on the other instance").toBe(false);
      expect((await signInOn(one, LUCA)).status).toBe(401);
      as(cookies.marco);
      await expectEnds(reactivateAction(form({ person: ids.luca })), {
        redirect: "/settings?done=reactivated#team",
      });

      // Wrong passwords counted by both instances lock the account for both.
      const wrong = { email: GIULIA.email, password: "non è la password di Giulia" };
      for (const instance of [one, two, one, two, one]) {
        expect((await signInOn(instance, wrong)).status).toBe(401);
      }
      for (const instance of [one, two]) {
        const refused = await signInOn(instance, GIULIA);
        expect(refused.status).toBe(401);
        expect(cookieOf(refused) === undefined, "no session while locked").toBe(true);
      }
      as(cookies.marco);
      await expectEnds(unlockAction(form({ user: ids.giulia })), {
        redirect: "/settings?lockout=unlocked",
      });
      expect((await signInOn(two, GIULIA)).status).toBe(200);
    } finally {
      for (const pool of pools) await pool.end();
    }
  }, 15_000);
});
