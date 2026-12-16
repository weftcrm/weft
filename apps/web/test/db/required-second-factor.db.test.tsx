// SPDX-License-Identifier: AGPL-3.0-only
// Required second factor and deactivation on the web, against a real database
// (slice S11). Marco, the owner, has the second factor. Giulia and Luca work in
// sales, which does not require it: a password alone gives each a full session.
//
// - The demo: Marco makes the second factor required for sales from the
//   settings; Giulia's open session is sent to enrolment at her next request,
//   and can do nothing else until she enrols.
// - Marco resets Giulia's second factor: her sessions close, and the reset is a
//   fact of his.
// - Marco deactivates Luca: Luca's open session is refused at its next request,
//   and signing in again fails as a wrong password does, counted for nobody.
//   Reactivated, Luca signs in again.
//
// People sign in for real, with the runtime role (sign-in); the team is read
// and changed with the business role, which proves each session again. The
// people are fixtures of the fictional company "Bottega Esempio". The
// assertions hand the matcher booleans, counts and fixed labels, never a page,
// a cookie or a session (test/secret-matchers.ts).
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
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
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as authGet, POST as authPost } from "../../app/api/auth/[...all]/route";
import {
  addPerson,
  addSite,
  deactivateAction,
  reactivateAction,
  resetSecondFactorAction,
  setRequirementAction,
  setRoles,
} from "../../app/settings/actions";
import SettingsPage from "../../app/settings/page";
import { readTeamFor } from "../../app/settings/team";
import { signIn as signInAction } from "../../app/sign-in/actions";
import { POST as enrolForm } from "../../app/two-factor/enrol/route";
import TwoFactorPage from "../../app/two-factor/page";
import { POST as recoverForm } from "../../app/two-factor/recover/route";
import { POST as verifyForm } from "../../app/two-factor/verify/route";
import { closeBusinessPool, closeRuntimePool } from "../../lib/database";
import { DESTINATION_COOKIE } from "../../lib/destination";
import { ForbiddenError, readSession, readVisitor } from "../../lib/visitor";
import { proxy } from "../../proxy";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectLacks, expectLocation } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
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
let marcoId: string;
const ids: Record<"giulia" | "luca", string> = { giulia: "", luca: "" };
/** Cookie headers of sessions, by person. */
const cookies = { marco: "", giulia: "", luca: "" };
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  business: process.env.WEFT_BUSINESS_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

function form(entries: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) {
    for (const each of Array.isArray(value) ? value : [value]) data.append(name, each);
  }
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

/** Signs in with a password through the sign-in route: the response. */
function signInRoute(person: { email: string; password: string }): Promise<Response> {
  return authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email: person.email, password: person.password }),
    }),
  );
}

/** Signs in with a password: the cookie of the session it opens. */
async function signIn(person: { email: string; password: string }): Promise<string> {
  const response = await signInRoute(person);
  expect(response.status).toBe(200);
  return cookieOf(response) as string;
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

/** The second-factor page as the browser holding `cookie` sees it. */
async function twoFactorPage(cookie: string): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await TwoFactorPage({ searchParams: Promise.resolve({}) }));
}

/** Enrols the second factor from the session of `cookie`: the cookie of the session it opens. */
async function enrol(cookie: string): Promise<string> {
  const html = await twoFactorPage(cookie);
  const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
  const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
  const code = totpCode(secretOfKey(key), Math.floor(Date.now() / 30_000));
  const enrolled = await enrolForm(
    new NextRequest(`${BASE}/two-factor/enrol`, {
      method: "POST",
      headers: { cookie, origin: BASE },
      body: new URLSearchParams({ ticket, code }),
    }),
  );
  expect(enrolled.status).toBe(200);
  const opened = cookieOf(enrolled);
  expect(opened !== undefined, "a new session after enrolment").toBe(true);
  return opened as string;
}

/** Acts as the browser holding `cookie`, or as one without a session. */
function as(cookie: string | undefined): void {
  resetFakeRequest();
  if (cookie !== undefined) fakeRequest.headers.set("cookie", cookie);
}

/** The settings page as the browser holding `cookie` sees it. */
async function settings(
  cookie: string | undefined,
  query: Record<string, string> = {},
): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve(query) }));
}

/** What the proxy answers a GET of `path` with `cookie`: "allow", or the status it refuses with. */
async function page(path: string, cookie: string): Promise<"allow" | number> {
  const response = await proxy(new NextRequest(`${BASE}${path}`, { headers: { cookie } }));
  return response === undefined ? "allow" : response.status;
}

/** The id of the ready role `key` of the company, read by the admin. */
async function readyRole(key: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft.roles where company_id = $1 and ready_key = $2",
    [company, key],
  );
  return found.rows[0]?.id as string;
}

/** Counts rows as the admin, past row-level security. */
async function count(sql: string, values: unknown[] = []): Promise<number> {
  const result = await admin.query<{ n: number }>(sql, values);
  return result.rows[0]?.n ?? -1;
}

/** The outcomes of the facts of Marco's calls of `action` on `target`. */
async function factsOf(action: string, target: string): Promise<string[]> {
  const result = await admin.query<{ outcome: string }>(
    `select outcome from weft.audit_facts
      where action_id || '@' || action_version = $1 and target_id = $2
        and actor_kind = 'user' and actor_name = $3 and via = 'web'
      order by occurred_at`,
    [action, target, marcoId],
  );
  return result.rows.map((row) => row.outcome);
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
  marcoId = await createOwner(runtime, company, { code, name: "Marco", email: MARCO.email }, () =>
    hashPassword(MARCO.password),
  );
  // The owner role requires the second factor: a password alone keeps Marco to enrolment.
  const restricted = await signIn(MARCO);
  as(restricted);
  expect(await readVisitor(fakeRequest.headers)).toBe("restricted");
  cookies.marco = await enrol(restricted);

  as(cookies.marco);
  await expectEnds(addSite(form({ name: "Milano" })), { redirect: "/settings?done=site#team" });
  const sales = await readyRole("sales");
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
    await expectEnds(setRoles(form({ person: id, role: sales })), {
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
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
});

beforeEach(() => resetFakeRequest());

// The tests run in order: each starts where the one before ended.
describe("required second factor on the web", () => {
  it("lets a salesperson in with a password alone while sales does not require the second factor", async () => {
    as(undefined);
    await expectEnds(
      signInAction(form({ email: GIULIA.email, password: GIULIA.password })),
      { redirect: "/" },
      "full",
    );
    cookies.giulia = await signIn(GIULIA);
    as(cookies.giulia);
    expect(await readVisitor(fakeRequest.headers)).toBe("full");
    expect(await page("/contacts", cookies.giulia)).toBe("allow");
    const own = await settings(cookies.giulia);
    expectHolds(own, 'id="team"');
    // Without the second factor the password changes only after enrolling it.
    expectLacks(own, 'name="current"');
    expectHolds(own, 'href="/two-factor"');
    // She may enrol by choice: the page offers it, with a way back.
    const offer = await twoFactorPage(cookies.giulia);
    expectHolds(offer, 'data-secret="key"');
    expectHolds(offer, "Not now: back to Weft");
    // Only the owner sees who has the second factor, and the switches.
    expectLacks(own, "data-second-factor");
    expectLacks(own, 'data-team="requirements"');
    const owners = await settings(cookies.marco);
    expectHolds(owners, 'data-team="requirements"');
    expectHolds(owners, 'data-second-factor="false"');
    expectHolds(owners, 'name="current"');
  });

  it("takes a person who opened a notification link signed out back to it after signing in", async () => {
    // The proxy kept the page of the notification (S24, lib/destination.ts).
    const target = "/notifications/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    as(undefined);
    fakeRequest.cookies.set(DESTINATION_COOKIE, target);
    await expectEnds(
      signInAction(form({ email: GIULIA.email, password: GIULIA.password })),
      { redirect: target },
      "full",
    );
    expect(fakeRequest.setCookies).toContainEqual({
      name: DESTINATION_COOKIE,
      value: "",
      options: { path: "/", maxAge: 0 },
    });
    // Anything else in that cookie is never followed.
    for (const kept of [
      "https://elsewhere.example.test/",
      "//elsewhere.example.test",
      "/contacts",
    ]) {
      as(undefined);
      fakeRequest.cookies.set(DESTINATION_COOKIE, kept);
      await expectEnds(
        signInAction(form({ email: GIULIA.email, password: GIULIA.password })),
        { redirect: "/" },
        kept,
      );
    }
  });

  it("demo: Marco makes the second factor required for sales, and Giulia must enrol at her next request", async () => {
    const sales = await readyRole("sales");
    // Only the owner may: Giulia's own attempt is denied and changes nothing.
    as(cookies.giulia);
    await expectEnds(setRequirementAction(form({ role: sales, required: "on" })), {
      redirect: "/settings?error=denied#team",
    });
    as(cookies.marco);
    await expectEnds(setRequirementAction(form({ role: sales, required: "on" })), {
      redirect: "/settings?done=requirement#team",
    });
    expect(await factsOf("core.role.second_factor_set@1", sales)).toEqual(["succeeded"]);
    // Her open session, at its next request: only enrolment and sign-out.
    as(cookies.giulia);
    expect(await readVisitor(fakeRequest.headers)).toBe("restricted");
    expect(await page("/contacts", cookies.giulia)).toBe(403);
    expect(await page("/settings", cookies.giulia)).toBe(403);
    expect(await page("/two-factor", cookies.giulia)).toBe("allow");
    as(cookies.giulia);
    const refused = await addSite(form({ name: "Torino" })).catch((caught: unknown) => caught);
    expect(refused instanceof ForbiddenError, "refused with 403").toBe(true);
    const enrolment = await twoFactorPage(cookies.giulia);
    expectHolds(enrolment, 'data-secret="key"');
    expectLacks(enrolment, "Not now: back to Weft");
    // Signing in again leads to enrolment too.
    as(undefined);
    await expectEnds(
      signInAction(form({ email: GIULIA.email, password: GIULIA.password })),
      { redirect: "/two-factor" },
      "restricted",
    );
    // Once she enrols, she is in.
    cookies.giulia = await enrol(cookies.giulia);
    expect(await page("/contacts", cookies.giulia)).toBe("allow");
  });

  it("lets the owner reset Giulia's second factor: her sessions close, and the reset is his fact", async () => {
    const before = await settings(cookies.marco);
    expectHolds(before, 'data-second-factor="true"');
    expectHolds(before, "Reset two-step sign-in");
    as(cookies.marco);
    await expectEnds(resetSecondFactorAction(form({ person: ids.giulia })), {
      redirect: "/settings?done=reset#team",
    });
    expect(await factsOf("core.person.second_factor_reset@1", ids.giulia)).toEqual(["succeeded"]);
    expect(
      await count("select count(*)::integer as n from weft_auth.two_factors where user_id = $1", [
        ids.giulia,
      ]),
    ).toBe(0);
    as(cookies.giulia);
    expect((await readSession(fakeRequest.headers)) === null, "her session is closed").toBe(true);
    // Sales still requires it: she enrols again at her next access.
    const again = await signIn(GIULIA);
    as(again);
    expect(await readVisitor(fakeRequest.headers)).toBe("restricted");
    cookies.giulia = await enrol(again);
    // Nobody resets their own.
    as(cookies.marco);
    await expectEnds(resetSecondFactorAction(form({ person: marcoId })), {
      redirect: "/settings?error=failed#team",
    });
    as(cookies.marco);
    await expectEnds(
      setRequirementAction(form({ role: await readyRole("sales"), required: "off" })),
      {
        redirect: "/settings?done=requirement#team",
      },
    );
  });

  it("refuses a deactivated person's live session at its next request, and every sign-in after", async () => {
    cookies.luca = await signIn(LUCA);
    as(cookies.luca);
    expect(await readVisitor(fakeRequest.headers)).toBe("full");
    const live = await admin.query<{ token: string }>(
      "select token from weft_auth.sessions where user_id = $1",
      [ids.luca],
    );
    const lucaActor = {
      kind: "user" as const,
      id: ids.luca,
      credential: { kind: "web" as const, session: live.rows[0]?.token ?? "" },
    };
    expect((await readTeamFor(lucaActor)) !== undefined, "the team, before").toBe(true);
    as(cookies.marco);
    await expectEnds(deactivateAction(form({ person: ids.luca })), {
      redirect: "/settings?done=deactivated#team",
    });
    // A render that read the session before the change and the team after it
    // shows no team, rather than failing.
    expect((await readTeamFor(lucaActor)) === undefined, "no team, after").toBe(true);
    expect(await factsOf("core.person.deactivated@1", ids.luca)).toEqual(["succeeded"]);
    // The same cookie at the next request: no session at all.
    as(cookies.luca);
    expect(await readVisitor(fakeRequest.headers)).toBe("anonymous");
    as(cookies.luca);
    const refused = await addSite(form({ name: "Torino" })).catch((caught: unknown) => caught);
    expect(refused instanceof ForbiddenError, "refused with 403").toBe(true);
    expectLacks(await settings(cookies.luca), 'id="team"');
    // Signing in with the right password answers as a wrong one, opens nothing,
    // and counts against no one: no lock, no mail.
    const response = await signInRoute(LUCA);
    expect(response.status).toBe(401);
    expect(cookieOf(response) === undefined, "no session cookie").toBe(true);
    as(undefined);
    await expectEnds(
      signInAction(form({ email: LUCA.email, password: LUCA.password })),
      { redirect: "/sign-in?error=credentials" },
      "deactivated",
    );
    expect(
      await count("select count(*)::integer as n from weft_auth.sessions where user_id = $1", [
        ids.luca,
      ]),
    ).toBe(0);
    expect(
      await count(
        "select count(*)::integer as n from weft_auth.sign_in_failures where user_id = $1",
        [ids.luca],
      ),
    ).toBe(0);
    expect(
      await count("select count(*)::integer as n from weft_auth.account_locks where user_id = $1", [
        ids.luca,
      ]),
    ).toBe(0);
    const owners = await settings(cookies.marco);
    expectHolds(owners, 'data-active="false"');
    expectHolds(owners, "Reactivate");
    // Nobody deactivates themselves.
    as(cookies.marco);
    await expectEnds(deactivateAction(form({ person: marcoId })), {
      redirect: "/settings?error=failed#team",
    });
    // Reactivated, Luca signs in again.
    as(cookies.marco);
    await expectEnds(reactivateAction(form({ person: ids.luca })), {
      redirect: "/settings?done=reactivated#team",
    });
    const back = await signIn(LUCA);
    as(back);
    expect(await readVisitor(fakeRequest.headers)).toBe("full");
  });

  it("answers the session route with no session for a session a change left as a row, as for no cookie, and still refuses a restricted session", async () => {
    const get = (cookie?: string) =>
      authGet(
        new Request(`${BASE}/api/auth/get-session`, {
          headers: cookie === undefined ? { origin: BASE } : { origin: BASE, cookie },
        }),
      );
    const none = await get();
    expect(none.status).toBe(200);
    expect((await none.json()) === null, "no session without a cookie").toBe(true);
    const luca = await signIn(LUCA);
    const live = await get(luca);
    expect(live.status).toBe(200);
    expect((await live.json()) !== null, "the session of a live cookie").toBe(true);
    // A change that closed Luca's sessions while a step held this one leaves
    // it as a row, under older credentials (migration 0013).
    await admin.query(
      "update weft_auth.users set credential_version = credential_version + 1 where id = $1",
      [ids.luca],
    );
    const expiries = async () =>
      (
        await admin.query<{ expires: Date }>(
          "select expires_at as expires from weft_auth.sessions where user_id = $1 order by id",
          [ids.luca],
        )
      ).rows.map((row) => row.expires.getTime());
    const before = await expiries();
    expect(before.length > 0, "the row is there").toBe(true);
    const stale = await get(luca);
    expect(stale.status).toBe(200);
    expect((await stale.json()) === null, "no session for the row").toBe(true);
    expect(await expiries()).toEqual(before);
    // A restricted session is still refused the route.
    const marco = await signIn(MARCO);
    expect((await get(marco)).status).toBe(403);
  });

  /** GET of the session route, with the cookie header `cookie`. */
  function getSessionRoute(cookie: string): Promise<Response> {
    return authGet(
      new Request(`${BASE}/api/auth/get-session`, { headers: { origin: BASE, cookie } }),
    );
  }

  /** Luca's new session, with its expiry an hour away: due for Better Auth's refresh. */
  async function dueForRefresh(): Promise<{ cookie: string; expiry: () => Promise<number> }> {
    const cookie = await signIn(LUCA);
    const token = decodeURIComponent(cookie.slice("weft.session_token=".length)).split(".")[0];
    await admin.query(
      "update weft_auth.sessions set expires_at = now() + interval '1 hour' where token = $1",
      [token],
    );
    const expiry = async () =>
      (
        await admin.query<{ expires: Date }>(
          "select expires_at as expires from weft_auth.sessions where token = $1",
          [token],
        )
      ).rows[0]?.expires.getTime() ?? -1;
    return { cookie, expiry };
  }

  it("answers the session route from Weft's reader, as Better Auth reads the session, and never extends a session due for refresh", async () => {
    const { cookie, expiry } = await dueForRefresh();
    const before = await expiry();
    const response = await getSessionRoute(cookie);
    expect(response.status).toBe(200);
    const answer: unknown = await response.json();
    const read = await readSession(new Headers({ cookie }));
    const { standing, ...expected } = read ?? { standing: undefined };
    expect(standing).toBe("full");
    expect(
      isDeepStrictEqual(answer, JSON.parse(JSON.stringify(expected))),
      "the session and the person Better Auth reads",
    ).toBe(true);
    expect(await expiry()).toBe(before);
  });

  it("answers the session route during a revocation with what held before it, and null after it, never extending the session", async () => {
    const { cookie, expiry } = await dueForRefresh();
    const before = await expiry();
    const token = decodeURIComponent(cookie.slice("weft.session_token=".length)).split(".")[0];
    // A change that closes Luca's sessions holds this one, and commits with
    // the row left, under older credentials (migration 0013).
    const change = await database.connect("admin");
    try {
      await change.query("begin");
      await change.query("select id from weft_auth.sessions where token = $1 for update", [token]);
      const request = getSessionRoute(cookie).then(async (response) => ({
        status: response.status,
        none: (await response.json()) === null,
      }));
      const first = await Promise.race([
        request.then(() => "answered"),
        new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 2000)),
      ]);
      await change.query(
        "update weft_auth.users set credential_version = credential_version + 1 where id = $1",
        [ids.luca],
      );
      await change.query("commit");
      const during = await request;
      // Answered before the revocation committed, or with no session.
      expect(first === "answered" || during.none, "no session after the revocation").toBe(true);
      expect(during.status).toBe(200);
    } finally {
      await change.end().catch(() => undefined);
    }
    const after = await getSessionRoute(cookie);
    expect(after.status).toBe(200);
    expect((await after.json()) === null, "no session after the revocation").toBe(true);
    expect(await expiry()).toBe(before);
  });

  /** The token of the session cookie `cookie`. */
  function tokenOf(cookie: string): string {
    return decodeURIComponent(cookie.slice("weft.session_token=".length)).split(".")[0] ?? "";
  }

  /** When the session of `cookie` expires, by the database; -1 when it is not there. */
  async function expiryOf(cookie: string): Promise<number> {
    const found = await admin.query<{ expires: Date }>(
      "select expires_at as expires from weft_auth.sessions where token = $1",
      [tokenOf(cookie)],
    );
    return found.rows[0]?.expires.getTime() ?? -1;
  }

  /** A form of the second-factor page, posted as the browser holding `cookie` posts it. */
  function stepForm(path: string, cookie: string, fields: Record<string, string>): NextRequest {
    return new NextRequest(`${BASE}${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE },
      body: new URLSearchParams(fields),
    });
  }

  /** How many requests on this database wait for a lock now. */
  async function waitingForLocks(): Promise<number> {
    return count(
      `select count(*)::integer as n from pg_catalog.pg_locks l
         join pg_catalog.pg_stat_activity a on a.pid = l.pid
        where not l.granted and a.datname = pg_catalog.current_database()`,
    );
  }

  /**
   * Sends `send` while a change that closes Luca's sessions holds the session
   * of `cookie`; once the request waits for that session (or after 2 seconds),
   * the change commits with the row left, under older credentials (migration
   * 0013). Returns what the request answered.
   */
  async function duringRevocation(cookie: string, send: () => Promise<Response>) {
    const change = await database.connect("admin");
    try {
      await change.query("begin");
      await change.query("select id from weft_auth.sessions where token = $1 for update", [
        tokenOf(cookie),
      ]);
      let settled = false;
      const sent = send().finally(() => {
        settled = true;
      });
      const deadline = Date.now() + 2000;
      while (!settled && Date.now() < deadline && (await waitingForLocks()) === 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await change.query(
        "update weft_auth.users set credential_version = credential_version + 1 where id = $1",
        [ids.luca],
      );
      await change.query("commit");
      return await sent;
    } finally {
      await change.end().catch(() => undefined);
    }
  }

  /** What enrolment showed Luca, once: the key he added to the app and his recovery codes. */
  const luca: { secret: Buffer; recoveryCodes: string[] } = {
    secret: Buffer.alloc(0),
    recoveryCodes: [],
  };

  /** The code Luca's app shows next: one step after the last one Weft accepted. */
  async function lucasNextCode(): Promise<string> {
    const last = await admin.query<{ last_step: string }>(
      "select last_step from weft_auth.two_factors where user_id = $1",
      [ids.luca],
    );
    return totpCode(luca.secret, Number(last.rows[0]?.last_step) + 1);
  }

  /** The enrolment the page offers the browser holding `cookie`: the key's secret, the ticket and the code now. */
  async function enrolmentOffer(cookie: string) {
    const html = await twoFactorPage(cookie);
    const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
    const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
    expect(key.length > 0 && ticket.length > 0, "the page offers a key and a ticket").toBe(true);
    const secret = secretOfKey(key);
    return { secret, ticket, code: totpCode(secret, Math.floor(Date.now() / 30_000)) };
  }

  /**
   * Gives Luca a second factor of his own, enrolled from a new session (not due
   * for refresh), and keeps its key and recovery codes in `luca`. The owner
   * resets the one he has first.
   */
  async function enrolLuca(): Promise<void> {
    const enrolled = await count(
      "select count(*)::integer as n from weft_auth.two_factors where user_id = $1",
      [ids.luca],
    );
    if (enrolled > 0) {
      as(cookies.marco);
      await expectEnds(resetSecondFactorAction(form({ person: ids.luca })), {
        redirect: "/settings?done=reset#team",
      });
    }
    const cookie = await signIn(LUCA);
    const offer = await enrolmentOffer(cookie);
    const answer = await enrolForm(
      stepForm("/two-factor/enrol", cookie, { ticket: offer.ticket, code: offer.code }),
    );
    expect(answer.status).toBe(200);
    luca.secret = offer.secret;
    luca.recoveryCodes = [
      ...(await answer.text()).matchAll(/[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}/g),
    ].map((match) => match[0]);
    expect(luca.recoveryCodes.length > 0, "the page shows the recovery codes").toBe(true);
  }

  it("enrols from a session due for refresh without extending it, and a revocation during the form leaves its expiry unchanged", async () => {
    // Luca, in sales, has no second factor: his full session may enrol.
    const held = await dueForRefresh();
    const heldExpiry = await held.expiry();
    const offer = await enrolmentOffer(held.cookie);
    const refused = await duringRevocation(held.cookie, () =>
      enrolForm(
        stepForm("/two-factor/enrol", held.cookie, { ticket: offer.ticket, code: offer.code }),
      ),
    );
    expect(await held.expiry()).toBe(heldExpiry);
    expectLocation(refused, `${BASE}/two-factor?error=refused`);
    expect(cookieOf(refused) === undefined, "no new session cookie").toBe(true);
    expect(
      await count("select count(*)::integer as n from weft_auth.two_factors where user_id = $1", [
        ids.luca,
      ]),
    ).toBe(0);

    // The same form from a live session: the new session keeps the old one's expiry.
    const live = await dueForRefresh();
    const liveExpiry = await live.expiry();
    const next = await enrolmentOffer(live.cookie);
    const enrolled = await enrolForm(
      stepForm("/two-factor/enrol", live.cookie, { ticket: next.ticket, code: next.code }),
    );
    expect(enrolled.status).toBe(200);
    const opened = cookieOf(enrolled);
    expect(opened !== undefined, "a new session after enrolment").toBe(true);
    expect(await expiryOf(opened as string)).toBe(liveExpiry);
  });

  it("passes the code of the app from a session due for refresh without extending it, and a revocation during the form leaves its expiry unchanged", async () => {
    // Enrolled, Luca's password opens a restricted session.
    await enrolLuca();
    const held = await dueForRefresh();
    as(held.cookie);
    expect(await readVisitor(fakeRequest.headers)).toBe("restricted");
    const heldExpiry = await held.expiry();
    const code = await lucasNextCode();
    const refused = await duringRevocation(held.cookie, () =>
      verifyForm(stepForm("/two-factor/verify", held.cookie, { code })),
    );
    expect(await held.expiry()).toBe(heldExpiry);
    // The core could not use the code for a session no longer open.
    expectLocation(refused, `${BASE}/two-factor?error=code`);
    expect(cookieOf(refused) === undefined, "no new session cookie").toBe(true);

    const live = await dueForRefresh();
    const liveExpiry = await live.expiry();
    const passed = await verifyForm(stepForm("/two-factor/verify", live.cookie, { code }));
    expectLocation(passed, `${BASE}/`);
    const opened = cookieOf(passed);
    expect(opened !== undefined, "a new session after the code").toBe(true);
    expect(await expiryOf(opened as string)).toBe(liveExpiry);
  });

  it("passes a recovery code from a session due for refresh without extending it, and a revocation during the form leaves its expiry unchanged", async () => {
    await enrolLuca();
    const held = await dueForRefresh();
    const heldExpiry = await held.expiry();
    const code = luca.recoveryCodes[0] as string;
    const refused = await duringRevocation(held.cookie, () =>
      recoverForm(stepForm("/two-factor/recover", held.cookie, { code })),
    );
    expect(await held.expiry()).toBe(heldExpiry);
    // The core could not use the code for a session no longer open.
    expectLocation(refused, `${BASE}/two-factor?error=code`);
    expect(cookieOf(refused) === undefined, "no new session cookie").toBe(true);

    // The code the refused form sent still works, once.
    const live = await dueForRefresh();
    const liveExpiry = await live.expiry();
    const passed = await recoverForm(stepForm("/two-factor/recover", live.cookie, { code }));
    expectLocation(passed, `${BASE}/`);
    const opened = cookieOf(passed);
    expect(opened !== undefined, "a new session after the recovery code").toBe(true);
    expect(await expiryOf(opened as string)).toBe(liveExpiry);
  });
});
