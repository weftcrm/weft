// SPDX-License-Identifier: AGPL-3.0-only
// The second factor on the web, against a real database (slice S07): Marco
// enrols the code of an authenticator app from the restricted session the
// password opened, and the session changes; the answer to that form is the one
// page that shows his recovery codes, and nothing shows them again; later he
// signs in with the password and then the code of the app, or a recovery code,
// and a sign-in that asked not to be remembered stays short; five wrong codes
// lock the code of the app until a recovery code is used. Every step is a plain
// form POST of Weft's own origin, and Better Auth's endpoints for the steps have
// no HTTP route.
//
// The assertions hand the matcher booleans, counts and fixed labels, never a
// key, a code, a ticket, a cookie or a session token, nor a page, a session or
// an address that holds one (test/secret-matchers.ts); the first test checks,
// with the real values, that a failing assertion of that kind prints none.
import { randomBytes, randomUUID } from "node:crypto";
import {
  createOwner,
  createPool,
  issueInstallCode,
  RECOVERY_CODE_COUNT,
  RUNTIME_ROLE,
  recordInstallation,
  TOTP_ATTEMPT_BUDGET,
  totpCode,
  withCompany,
} from "@weft/core";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as authGet, POST as authPost } from "../../app/api/auth/[...all]/route";
import { POST as enrolForm } from "../../app/two-factor/enrol/route";
import TwoFactorPage from "../../app/two-factor/page";
import { POST as recoverForm } from "../../app/two-factor/recover/route";
import { POST as verifyForm } from "../../app/two-factor/verify/route";
import { visitorOf } from "../../lib/access";
import { closeRuntimePool } from "../../lib/database";
import { readSession } from "../../lib/visitor";
import { proxy } from "../../proxy";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import {
  expectEnds,
  expectHolds,
  expectLacks,
  expectLocation,
  expectNone,
  leaked,
  printedBy,
} from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
const PASSWORD = "una password lunga per Marco";
const EMAIL = "marco@bottega-esempio.example";

let database: TestDatabase;
let admin: pg.Client;
let company: string;
let userId: string;
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

/** What enrolment showed Marco, once: the key he added to the app and his recovery codes. */
const marco: { secret: Buffer; recoveryCodes: string[] } = {
  secret: Buffer.alloc(0),
  recoveryCodes: [],
};

const query = (values: Record<string, string> = {}) => ({ searchParams: Promise.resolve(values) });

/** The cookie a response sets under `name`, as the browser sends it back. */
function cookieOf(response: Response, name = "weft.session_token"): string | undefined {
  return setCookieOf(response, name)?.split(";")[0];
}

/** The whole Set-Cookie line of `name`, unless it clears the cookie. */
function setCookieOf(response: Response, name: string): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith(`${name}=`) && pair !== `${name}=`) return cookie;
  }
  return undefined;
}

/**
 * Signs Marco in with the password; returns the Cookie header the browser then
 * sends: the session, and with `rememberMe: false` Better Auth's cookie that
 * says so.
 */
async function signIn(rememberMe?: boolean): Promise<string> {
  const response = await authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD, rememberMe }),
    }),
  );
  expect(response.status).toBe(200);
  const remember = cookieOf(response, "weft.dont_remember");
  const session = cookieOf(response) as string;
  return remember === undefined ? session : `${session}; ${remember}`;
}

/** A recovery code as the page shows it. */
const RECOVERY_CODE = /[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}/g;

/** The recovery codes `html` holds. */
const codesIn = (html: string) => [...html.matchAll(RECOVERY_CODE)].map((match) => match[0]);

/** A form of the second-factor page, posted as the browser posts it. */
function form(
  path: string,
  cookie: string,
  fields: Record<string, string>,
  origin: string | null = BASE,
): NextRequest {
  const headers = new Headers({ cookie });
  if (origin !== null) headers.set("origin", origin);
  return new NextRequest(`${BASE}${path}`, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields),
  });
}

/** What the proxy answers: "allow", or the status it refuses with. */
async function proxied(method: string, path: string, headers: Record<string, string> = {}) {
  const response = await proxy(new NextRequest(`${BASE}${path}`, { method, headers }));
  return response === undefined ? "allow" : response.status;
}

/** The second-factor page as the browser holding `cookie` sees it. */
async function page(cookie: string, values: Record<string, string> = {}, enrolment?: string) {
  resetFakeRequest();
  fakeRequest.headers.set("cookie", cookie);
  if (enrolment !== undefined) fakeRequest.cookies.set("weft.enrolment", enrolment);
  return renderToStaticMarkup(await TwoFactorPage(query(values)));
}

/** Marco's sessions, by id, and whether each passed the second factor: never the token. */
async function sessions(): Promise<{ id: string; passed: boolean; expires_at: string }[]> {
  const result = await admin.query(
    `select id::text, second_factor_at is not null as passed, expires_at::text as expires_at
       from weft_auth.sessions where user_id = $1 order by created_at, id`,
    [userId],
  );
  return result.rows;
}

/** The session token a Cookie header carries. */
function tokenOf(cookie: string): string {
  const pair = cookie.split("; ").find((each) => each.startsWith("weft.session_token=")) ?? "";
  return decodeURIComponent(pair.slice("weft.session_token=".length)).split(".")[0] ?? "";
}

/** The session that holds the token of `cookie`, if it is open. */
async function sessionOfCookie(cookie: string) {
  const result = await admin.query<{ passed: boolean; expires_at: string }>(
    `select second_factor_at is not null as passed, expires_at::text as expires_at
       from weft_auth.sessions where token = $1`,
    [tokenOf(cookie)],
  );
  return result.rows[0];
}

/** The secret behind a key shown on the page, read back as an authenticator app reads it. */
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

/** The code the app shows next: one step after the last one Weft accepted. */
async function nextCode(): Promise<string> {
  const last = await admin.query<{ last_step: string }>(
    "select last_step from weft_auth.two_factors where user_id = $1",
    [userId],
  );
  return totpCode(marco.secret, Number(last.rows[0]?.last_step) + 1);
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  await closeRuntimePool();
  process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
  process.env.WEFT_AUTH_SECRET = randomBytes(32).toString("hex");
  process.env.WEFT_BASE_URL = BASE;
  // Fixture: the fictional company "Bottega Esempio", and Marco, its owner.
  company = randomUUID();
  process.env.WEFT_COMPANY_ID = company;
  const setup = createPool(database.urlFor(RUNTIME_ROLE));
  try {
    await withCompany(setup, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
    await recordInstallation(setup, company);
    const code = await issueInstallCode(setup, company);
    userId = await createOwner(setup, company, { code, name: "Marco", email: EMAIL }, () =>
      hashPassword(PASSWORD),
    );
  } finally {
    await setup.end();
  }
});

afterAll(async () => {
  await closeRuntimePool();
  for (const [name, value] of [
    ["WEFT_DATABASE_URL", saved.url],
    ["WEFT_COMPANY_ID", saved.company],
    ["WEFT_AUTH_SECRET", saved.secret],
    ["WEFT_BASE_URL", saved.base],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
});

beforeEach(() => resetFakeRequest());

// The tests run in order: the first enrols Marco, the others sign in as him.
describe("second factor on the web", () => {
  it("enrols Marco from the restricted session, which is replaced by a new one, and shows the recovery codes once, in the answer", async () => {
    const restricted = await signIn();
    expect(await proxied("GET", "/contacts", { cookie: restricted })).toBe(403);
    // The forms of the page are open to the restricted session; server actions are not.
    for (const path of ["/two-factor/enrol", "/two-factor/verify", "/two-factor/recover"]) {
      expect(await proxied("POST", path, { cookie: restricted }), path).toBe("allow");
      expect(await proxied("POST", path, { cookie: restricted, "next-action": "7f00" }), path).toBe(
        403,
      );
    }

    const html = await page(restricted);
    expectHolds(html, '<form class="form" action="/two-factor/enrol" method="post">');
    const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
    const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
    expect(key.length > 0 && ticket.length > 0, "the page offers a key and a ticket").toBe(true);
    // The enrolment page holds no recovery code: they do not exist yet.
    expect(codesIn(html).length, "recovery codes on the enrolment page").toBe(0);
    expect(html.includes('data-secret="recovery-codes"'), "a list of recovery codes").toBe(false);
    expectHolds(html, "Once you confirm, Weft shows you 10 recovery codes, one time only.");
    expect(
      html.includes(`otpauth://totp/Weft:${encodeURIComponent(EMAIL)}?secret=`),
      "the page links the key for the app",
    ).toBe(true);
    marco.secret = secretOfKey(key);
    // A failing assertion on this page prints neither its key nor its ticket;
    // the page handed to the matcher itself would print both.
    expect(
      leaked(
        printedBy(() => expectLacks(html, 'data-secret="key"')),
        [key, ticket],
      ),
      "credentials printed by a failing assertion on the enrolment page",
    ).toBe(0);
    expect(
      leaked(
        printedBy(() => expect(html).not.toContain('data-secret="key"')),
        [key, ticket],
      ),
      "credentials printed when the page itself goes to the matcher",
    ).toBe(2);
    // Nothing is stored before the code confirms it.
    const none = await admin.query("select 1 from weft_auth.two_factors where user_id = $1", [
      userId,
    ]);
    expect(none.rowCount).toBe(0);

    // From another origin, or with no origin at all: refused, nothing happens.
    const step = Math.floor(Date.now() / 30_000);
    const right = totpCode(marco.secret, step);
    for (const origin of ["https://evil.example", null]) {
      const response = await enrolForm(
        form("/two-factor/enrol", restricted, { ticket, code: right }, origin),
      );
      expect(response.status, String(origin)).toBe(403);
    }

    // A mistyped code: back to the page with the same key kept in a cookie, and
    // still no recovery code anywhere.
    const wrong = right === "000000" ? "000001" : "000000";
    const mistyped = await enrolForm(
      form("/two-factor/enrol", restricted, { ticket, code: wrong }),
    );
    expect(mistyped.status).toBe(303);
    expectLocation(mistyped, `${BASE}/two-factor?error=code`);
    expect(codesIn(await mistyped.text()).length, "recovery codes in the redirect").toBe(0);
    expect(
      cookieOf(mistyped, "weft.enrolment") === `weft.enrolment=${ticket}`,
      "the cookie keeps the ticket of the offer",
    ).toBe(true);
    const keptCookie = setCookieOf(mistyped, "weft.enrolment") ?? "";
    expect(/HttpOnly/i.test(keptCookie), "HttpOnly").toBe(true);
    expect(/SameSite=strict/i.test(keptCookie), "SameSite=strict").toBe(true);
    expect(/Path=\/two-factor/.test(keptCookie), "Path=/two-factor").toBe(true);
    expect(cookieOf(mistyped) === undefined, "no new session cookie").toBe(true);
    const again = await page(restricted, { error: "code" }, ticket);
    expect(again.includes(`data-secret="key">${key}<`), "the same key is shown again").toBe(true);
    expectHolds(again, "The code is not right, or it was already used.");
    expect(codesIn(again).length, "recovery codes after a mistyped code").toBe(0);

    // The right code: the page of the recovery codes, with the cookie of a new session.
    const before = await sessions();
    expect(before).toHaveLength(1);
    const enrolled = await enrolForm(
      form("/two-factor/enrol", restricted, { ticket, code: right }),
    );
    expect(enrolled.status).toBe(200);
    expect(enrolled.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(enrolled.headers.get("cache-control")).toBe("no-store");
    expect(enrolled.headers.get("referrer-policy")).toBe("no-referrer");
    expect(enrolled.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(enrolled.headers.getSetCookie().some((each) => /^weft\.enrolment=;/.test(each))).toBe(
      true,
    );
    const shown = await enrolled.text();
    const codes = codesIn(shown);
    expect(codes.length).toBe(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    expectHolds(shown, "Your recovery codes");
    expectHolds(shown, '<a href="/">I have kept them: continue to Weft</a>');
    expect(shown.includes("<script"), "the page runs no script").toBe(false);
    marco.recoveryCodes = codes;
    expect(
      leaked(
        printedBy(() => expectHolds(shown, "a text the page does not hold")),
        codes,
      ),
      "codes printed by a failing assertion on the page of the codes",
    ).toBe(0);
    expect(
      leaked(
        printedBy(() => expect(shown).toContain("a text the page does not hold")),
        codes,
      ),
      "codes printed when the page itself goes to the matcher",
    ).toBe(RECOVERY_CODE_COUNT);
    // Weft keeps one hash for each code shown.
    const kept = await admin.query("select 1 from weft_auth.recovery_codes where user_id = $1", [
      userId,
    ]);
    expect(kept.rowCount).toBe(RECOVERY_CODE_COUNT);

    const full = cookieOf(enrolled) ?? "";
    expect(/^weft\.session_token=.+/.test(full), "a session cookie is set").toBe(true);
    expect(tokenOf(full) !== tokenOf(restricted), "the session token changed").toBe(true);

    // The session id changed, and the old session is revoked.
    const after = await sessions();
    expect(after).toHaveLength(1);
    expect(after[0]?.id).not.toBe(before[0]?.id);
    expect(after[0]?.passed).toBe(true);
    expectNone(await readSession(new Headers({ cookie: restricted })), "the old session is closed");
    const session = await readSession(new Headers({ cookie: full }));
    expect(visitorOf(session)).toBe("full");
    // A failing check that a session is closed prints no token of it; the
    // session handed to the matcher itself would print it.
    expect(
      leaked(
        printedBy(() => expectNone(session, "the session is closed")),
        [tokenOf(full)],
      ),
      "tokens printed by a failing check of a closed session",
    ).toBe(0);
    expect(
      leaked(
        printedBy(() => expect(session).toBeNull()),
        [tokenOf(full)],
      ),
      "tokens printed when the session itself goes to the matcher",
    ).toBe(1);
    expect(await proxied("GET", "/contacts", { cookie: full })).toBe("allow");

    // The codes are never shown again: not by going back to the page, not by
    // sending the same form again with either cookie, not to a new sign-in.
    await expectEnds(TwoFactorPage(query()), { redirect: "/sign-in" });
    resetFakeRequest();
    fakeRequest.headers.set("cookie", full);
    await expectEnds(TwoFactorPage(query()), { redirect: "/" });
    const resentOld = await enrolForm(
      form("/two-factor/enrol", restricted, { ticket, code: right }),
    );
    expect(resentOld.status).toBe(303);
    // The session that sent it is closed: refused, no new session.
    expectLocation(resentOld, `${BASE}/two-factor?error=refused`);
    expect(cookieOf(resentOld) === undefined, "no new session cookie").toBe(true);
    expect(codesIn(await resentOld.text()).length, "codes after resending, old cookie").toBe(0);
    const resentNew = await enrolForm(form("/two-factor/enrol", full, { ticket, code: right }));
    expectLocation(resentNew, `${BASE}/two-factor?error=refused`);
    expect(codesIn(await resentNew.text()).length, "codes after resending, new cookie").toBe(0);
    const other = await signIn();
    expect(codesIn(await page(other)).length, "codes on the page of a new sign-in").toBe(0);

    // The ticket cannot enrol a second time, from any session.
    const replay = await enrolForm(form("/two-factor/enrol", other, { ticket, code: right }));
    expectLocation(replay, `${BASE}/two-factor?error=ticket`);
    expect(codesIn(await replay.text()).length, "codes after a replayed ticket").toBe(0);
    // The step from a session that passed it already is refused.
    const twice = await verifyForm(form("/two-factor/verify", full, { code: await nextCode() }));
    expectLocation(twice, `${BASE}/two-factor?error=refused`);
    expect(cookieOf(twice) === undefined, "no new session cookie").toBe(true);
  });

  it("has no route over HTTP for Better Auth's step endpoints", async () => {
    const restricted = await signIn();
    for (const path of [
      "/weft/two-factor/enrol",
      "/weft/two-factor/verify",
      "/weft/two-factor/recover",
    ]) {
      const response = await authPost(
        new Request(`${BASE}/api/auth${path}`, {
          method: "POST",
          headers: { origin: BASE, cookie: restricted, "content-type": "application/json" },
          body: JSON.stringify({ code: "123456" }),
        }),
      );
      expect(response.status, path).toBe(404);
      const read = await authGet(
        new Request(`${BASE}/api/auth${path}`, { headers: { cookie: restricted } }),
      );
      expect(read.status, path).toBe(404);
    }
  });

  it("signs Marco in with the password, then the code of the app, in a new session", async () => {
    const restricted = await signIn();
    expect(await proxied("GET", "/contacts", { cookie: restricted })).toBe(403);
    const html = await page(restricted);
    expectHolds(html, '<form class="form" action="/two-factor/verify" method="post">');
    expectHolds(html, '<form class="form" action="/two-factor/recover" method="post">');
    expectLacks(html, 'data-secret="key"');
    expectLacks(html, 'name="ticket"');
    expectHolds(html, `You have ${RECOVERY_CODE_COUNT} left.`);

    const response = await verifyForm(
      form("/two-factor/verify", restricted, { code: await nextCode() }),
    );
    expect(response.status).toBe(303);
    expectLocation(response, `${BASE}/`);
    const full = cookieOf(response) ?? "";
    expect(tokenOf(full) !== tokenOf(restricted), "the session token changed").toBe(true);
    expectNone(await readSession(new Headers({ cookie: restricted })), "the old session is closed");
    expect(visitorOf(await readSession(new Headers({ cookie: full })))).toBe("full");
    expect(await proxied("GET", "/contacts", { cookie: full })).toBe("allow");
  });

  it("keeps a sign-in that asked not to be remembered short: the new session keeps its expiry, and its cookie ends with the browser", async () => {
    const remembered = await signIn();
    const short = await signIn(false);
    expect(short.includes("weft.dont_remember="), "Better Auth marks the sign-in").toBe(true);
    const longBefore = await sessionOfCookie(remembered);
    const shortBefore = await sessionOfCookie(short);
    // Better Auth gives the sign-in that is not remembered one day, the other more.
    expect(
      Date.parse(shortBefore?.expires_at ?? "") < Date.parse(longBefore?.expires_at ?? ""),
      "the short session ends first",
    ).toBe(true);

    const response = await recoverForm(
      form("/two-factor/recover", short, { code: marco.recoveryCodes[1] as string }),
    );
    expectLocation(response, `${BASE}/`);
    const full = cookieOf(response) ?? "";
    const opened = await sessionOfCookie(full);
    expect(opened?.passed).toBe(true);
    expect(opened?.expires_at).toBe(shortBefore?.expires_at);
    // The cookie of the new session has no lifetime of its own: it ends with the browser.
    const line = setCookieOf(response, "weft.session_token") ?? "";
    expect(line.length > 0, "a session cookie is set").toBe(true);
    expect(/;\s*(Max-Age|Expires)=/i.test(line), "the session cookie has a lifetime").toBe(false);

    // The remembered sign-in keeps its longer expiry and a lasting cookie.
    const kept = await recoverForm(
      form("/two-factor/recover", remembered, { code: marco.recoveryCodes[2] as string }),
    );
    expectLocation(kept, `${BASE}/`);
    const lasting = await sessionOfCookie(cookieOf(kept) ?? "");
    expect(lasting?.expires_at).toBe(longBefore?.expires_at);
    expect(
      /;\s*Max-Age=/i.test(setCookieOf(kept, "weft.session_token") ?? ""),
      "the remembered cookie lasts",
    ).toBe(true);
  });

  it("locks the code of the app after five wrong codes, until a recovery code signs Marco in", async () => {
    const restricted = await signIn();
    const right = await nextCode();
    const wrong = right === "000000" ? "000001" : "000000";
    const answers: string[] = [];
    for (let i = 0; i < TOTP_ATTEMPT_BUDGET; i++) {
      const response = await verifyForm(form("/two-factor/verify", restricted, { code: wrong }));
      expect(cookieOf(response) === undefined, "no new session cookie").toBe(true);
      const location = response.headers.get("location");
      answers.push(
        location === `${BASE}/two-factor?error=code`
          ? "code"
          : location === `${BASE}/two-factor?error=locked`
            ? "locked"
            : "elsewhere",
      );
    }
    expect(answers).toEqual([...Array(TOTP_ATTEMPT_BUDGET - 1).fill("code"), "locked"]);
    // The right code is refused too, and the page says why.
    const locked = await verifyForm(form("/two-factor/verify", restricted, { code: right }));
    expectLocation(locked, `${BASE}/two-factor?error=locked`);
    expect(cookieOf(locked) === undefined, "no new session cookie").toBe(true);
    const html = await page(restricted, { error: "locked" });
    expectHolds(html, "the code of the app is locked for your account");
    expectLacks(html, 'action="/two-factor/verify"');
    expect(await proxied("GET", "/contacts", { cookie: restricted })).toBe(403);

    // A recovery code signs Marco in, in a new session, and lifts the lock.
    const code = marco.recoveryCodes[0] as string;
    const recovered = await recoverForm(form("/two-factor/recover", restricted, { code }));
    expect(recovered.status).toBe(303);
    expectLocation(recovered, `${BASE}/`);
    const full = cookieOf(recovered) ?? "";
    expect(tokenOf(full) !== tokenOf(restricted), "the session token changed").toBe(true);
    expectNone(await readSession(new Headers({ cookie: restricted })), "the old session is closed");
    expect(visitorOf(await readSession(new Headers({ cookie: full })))).toBe("full");
    const state = await admin.query(
      "select failed_attempts, locked_at from weft_auth.two_factors where user_id = $1",
      [userId],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 0, locked_at: null });

    // The same recovery code never works again.
    const next = await signIn();
    const reused = await recoverForm(form("/two-factor/recover", next, { code }));
    expectLocation(reused, `${BASE}/two-factor?error=code`);
    expect(cookieOf(reused) === undefined, "no new session cookie").toBe(true);
    expectHolds(await page(next), `You have ${RECOVERY_CODE_COUNT - 3} left.`);

    // Every step left its fact, under the sign-in of Weft, and none holds a code.
    const facts = await admin.query<{ action: string; outcome: string }>(
      `select action_id as action, outcome from weft.audit_facts
        where target_kind = 'user' and target_id = $1 and action_id like 'core.two_factor.%'
        order by occurred_at, id`,
      [userId],
    );
    expect(facts.rows.map(({ action }) => action)).toEqual([
      // The mistyped code of the enrolment counts towards the lock of the account (S09).
      "core.two_factor.enrolment_refused",
      "core.two_factor.enrolled",
      "core.two_factor.verified",
      "core.two_factor.recovery_used",
      "core.two_factor.recovery_used",
      ...Array(TOTP_ATTEMPT_BUDGET).fill("core.two_factor.code_refused"),
      "core.two_factor.recovery_used",
    ]);
    // The fifth wrong code, and only it, keeps a body: the lock.
    const bodies = await admin.query<{ body: string }>(
      `select c.body::text as body from weft.audit_content c
         join weft.audit_facts f on f.company_id = c.company_id and f.id = c.fact_id
        where f.target_id = $1`,
      [userId],
    );
    expect(bodies.rows.length, "bodies kept").toBe(1);
    expect(bodies.rows[0]?.body === '{"locked": true}', "the one body is the lock").toBe(true);
    const dump = await admin.query<{ text: string }>(
      `select concat_ws(' ', (select string_agg(f::text, ' ') from weft.audit_facts f),
                             (select string_agg(c::text, ' ') from weft.audit_content c)) as text`,
    );
    const text = (dump.rows[0]?.text ?? "").toUpperCase();
    expect(
      marco.recoveryCodes.filter(
        (each) => text.includes(each) || text.includes(each.replaceAll("-", "")),
      ).length,
      "recovery codes in the action log",
    ).toBe(0);
  });
});
