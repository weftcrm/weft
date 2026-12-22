// SPDX-License-Identifier: AGPL-3.0-only
// Lockout on the web, against a real database (slice S09): five wrong passwords
// lock Giulia's account, and then her right password gets the very answer of a
// wrong one and opens no session; a right password before that resets the
// count; Marco, the owner, sees the locked accounts in Settings and unlocks
// Giulia, and changes the thresholds within their bounds, while nobody else
// sees or sends those forms; Giulia changes her own password in Settings, where
// a wrong current password counts too, and only shortly after the second
// factor; a lock that commits while a sign-in runs gets the answer of a wrong
// password too; a known and an unknown address, a locked account with a wrong
// or a right password, all send the same statements of Weft's own; a lock that
// cannot be read refuses the sign-in.
//
// The assertions hand the matcher booleans, counts and fixed labels, never a
// password, a cookie, a session token or a page that holds one
// (test/secret-matchers.ts).
import { randomBytes, randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  createOwner,
  createPool,
  credentialVersionOf,
  issueInstallCode,
  LOCKOUT_DEFAULTS,
  RECENT_SECOND_FACTOR_MINUTES,
  RUNTIME_ROLE,
  recordInstallation,
  recordSignInFailure,
  totpCode,
  withCompany,
} from "@weft/core";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import {
  changeOwnPasswordAction,
  changeThresholdsAction,
  unlockAction,
} from "../../app/settings/actions";
import SettingsPage from "../../app/settings/page";
import { signIn as signInAction } from "../../app/sign-in/actions";
import { POST as enrolForm } from "../../app/two-factor/enrol/route";
import TwoFactorPage from "../../app/two-factor/page";
import { closeBusinessPool, closeRuntimePool } from "../../lib/database";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectLacks, expectMatches } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
const MARCO = { email: "marco@bottega-esempio.example", password: "la password lunga di Marco" };
const GIULIA = { email: "giulia@example.test", password: "la password lunga di Giulia" };
const LUCA = { email: "luca@example.test", password: "la password lunga di Luca" };
const WRONG = "una password sbagliata";

let database: TestDatabase;
let admin: pg.Client;
let company: string;
const ids = { marco: "", giulia: "", luca: "" };
const cookies = { marco: "", giulia: "" };
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  business: process.env.WEFT_BUSINESS_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

/** A sign-in through Better Auth's HTTP route, as the browser sends it. */
function signIn(email: string, password: string): Promise<Response> {
  return authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }),
  );
}

/** The session cookie a response sets, as the browser sends it back. */
function sessionCookie(response: Response): string {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith("weft.session_token=") && pair !== "weft.session_token=") return pair;
  }
  return "";
}

/** The answers a sign-in may give that the tests name; anything else is UNEXPECTED. */
const ANSWERS = ["200", "401 INVALID_EMAIL_OR_PASSWORD", "403 FORBIDDEN", "404 NOT_FOUND"] as const;
const UNEXPECTED = "unexpected answer";

/** What a sign-in answers, as one of ANSWERS or UNEXPECTED: never a value of the response. */
async function answer(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { code?: unknown };
  const label = response.status === 200 ? "200" : `${response.status} ${String(body.code)}`;
  return (ANSWERS as readonly string[]).includes(label) ? label : UNEXPECTED;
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

/**
 * Signs in with the password and enrols the app on the second-factor page, as
 * the person does the first time; returns the cookie of the full session.
 */
async function signInFully(person: { email: string; password: string }): Promise<string> {
  const restricted = sessionCookie(await signIn(person.email, person.password));
  resetFakeRequest();
  fakeRequest.headers.set("cookie", restricted);
  const html = renderToStaticMarkup(await TwoFactorPage({ searchParams: Promise.resolve({}) }));
  const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
  const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
  const code = totpCode(secretOfKey(key), Math.floor(Date.now() / 30_000));
  const response = await enrolForm(
    new NextRequest(`${BASE}/two-factor/enrol`, {
      method: "POST",
      headers: { cookie: restricted, origin: BASE },
      body: new URLSearchParams({ ticket, code }),
    }),
  );
  expect(response.status, "the enrolment answers with the recovery codes").toBe(200);
  return sessionCookie(response);
}

/** The request the next page or server action reads: with `cookie`, or anonymous. */
function as(cookie: string | undefined): void {
  resetFakeRequest();
  if (cookie !== undefined) fakeRequest.headers.set("cookie", cookie);
}

/** Settings as the browser holding `cookie` sees it. */
async function settings(cookie?: string, values: Record<string, string> = {}): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve(values) }));
}

/** The open sessions of `userId`. */
async function sessionCount(userId: string): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::int as n from weft_auth.sessions where user_id = $1",
    [userId],
  );
  return result.rows[0]?.n ?? -1;
}

/** Whether `userId` is locked now. */
async function locked(userId: string): Promise<boolean> {
  const result = await admin.query(
    "select 1 from weft_auth.account_locks where user_id = $1 and locked_until > clock_timestamp()",
    [userId],
  );
  return result.rowCount === 1;
}

/** How many facts of `action` are about `userId`. */
async function factCount(userId: string, action: string): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::int as n from weft.audit_facts where target_id = $1 and action_id = $2",
    [userId, action],
  );
  return result.rows[0]?.n ?? -1;
}

/** How many refused sign-ins are recorded: their facts target the company and name no one. */
async function refusedSignIns(): Promise<number> {
  const result = await admin.query<{ n: number }>(
    `select count(*)::int as n from weft.audit_facts
      where action_id = 'core.sign_in.password_refused' and target_kind = 'company'
        and target_id = $1 and outcome = 'succeeded'`,
    [company],
  );
  return result.rows[0]?.n ?? -1;
}

/** Locks `email` from another app process's pool, as five wrong passwords from elsewhere do. */
async function lockFromElsewhere(email: string): Promise<void> {
  const elsewhere = createPool(database.urlFor(RUNTIME_ROLE));
  try {
    for (let i = 0; i < LOCKOUT_DEFAULTS.maxFailures; i++) {
      await recordSignInFailure(
        elsewhere,
        company,
        email,
        await credentialVersionOf(elsewhere, email),
      );
    }
  } finally {
    await elsewhere.end();
  }
}

/** Lifts every lock and count of `userId`, as the owner's unlock does. */
async function clearLock(userId: string): Promise<void> {
  await admin.query("delete from weft_auth.account_locks where user_id = $1", [userId]);
  await admin.query("delete from weft_auth.sign_in_failures where user_id = $1", [userId]);
}

/**
 * Runs `work` and returns the statements of Weft's own the app sent meanwhile:
 * not Better Auth's (Kysely names the schema in quotes) and not the start or
 * end of a transaction. With `afterQuery`, runs it once a statement whose text
 * holds `afterQuery.marker` has answered, before the app goes on.
 */
async function weftStatements(
  work: () => Promise<unknown>,
  afterQuery?: { marker: string; run: () => Promise<void> },
): Promise<string[]> {
  const sent: string[] = [];
  const original = pg.Client.prototype.query;
  let pending = afterQuery;
  const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const first = args[0];
    const text = typeof first === "string" ? first : String((first as { text?: unknown }).text);
    sent.push(text);
    const hook = pending;
    if (hook !== undefined && text.includes(hook.marker)) {
      pending = undefined;
      // pg's pool passes a callback; a client called directly answers a promise.
      const last = args.at(-1);
      if (typeof last === "function") {
        const callback = last as (error: unknown, value?: unknown) => void;
        args[args.length - 1] = (error: unknown, value: unknown) => {
          if (error) return callback(error, value);
          hook.run().then(
            () => callback(null, value),
            (failure: unknown) => callback(failure),
          );
        };
        return (original as (...given: unknown[]) => unknown).apply(this, args);
      }
      const result = (original as (...given: unknown[]) => unknown).apply(this, args);
      return (result as Promise<unknown>).then(async (value) => {
        await hook.run();
        return value;
      });
    }
    return (original as (...given: unknown[]) => unknown).apply(this, args);
  } as never);
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return sent.filter(
    (text) => !text.includes('"weft_auth".') && !/^\s*(begin|commit|rollback)\b/i.test(text),
  );
}

/** A person with a password, as the owner will add them (S11). */
async function person(name: string, who: { email: string; password: string }): Promise<string> {
  const user = await admin.query<{ id: string }>(
    "insert into weft_auth.users (name, email) values ($1, $2) returning id",
    [name, who.email],
  );
  const id = user.rows[0]?.id as string;
  await admin.query(
    `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
     values ($1, $2, 'credential', $3)`,
    [id, id, await hashPassword(who.password)],
  );
  return id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  await closeRuntimePool();
  await closeBusinessPool();
  process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
  // The owner's part of Settings reads and acts in the owner's name (S10).
  process.env.WEFT_BUSINESS_DATABASE_URL = database.urlFor(BUSINESS_ROLE);
  process.env.WEFT_AUTH_SECRET = randomBytes(32).toString("hex");
  process.env.WEFT_BASE_URL = BASE;
  // Fixture: the fictional company "Bottega Esempio", Marco its owner, Giulia and Luca.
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
    ids.marco = await createOwner(setup, company, { code, name: "Marco", ...MARCO }, () =>
      hashPassword(MARCO.password),
    );
  } finally {
    await setup.end();
  }
  ids.giulia = await person("Giulia", GIULIA);
  ids.luca = await person("Luca", LUCA);
});

afterAll(async () => {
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

// The tests run in order: Marco and Giulia enrol first, then Giulia is locked.
describe("lockout on the web", () => {
  it("lets Marco and Giulia enrol, and shows the owner's part of Settings to Marco only", async () => {
    cookies.marco = await signInFully(MARCO);
    cookies.giulia = await signInFully(GIULIA);
    const owner = await settings(cookies.marco);
    expectHolds(owner, '<h2 class="room__heading" id="settings-password">Password</h2>');
    expectHolds(owner, '<h2 class="room__heading" id="settings-lockout">Blocked sign-ins</h2>');
    expectHolds(owner, "No account is blocked now.");
    expectHolds(owner, 'name="maxFailures"');
    const other = await settings(cookies.giulia);
    expectHolds(other, 'id="settings-password"');
    expectLacks(other, 'id="settings-lockout"');
    const anonymous = await settings();
    expectLacks(anonymous, 'id="settings-password"');
    expectLacks(anonymous, 'id="settings-lockout"');
  });

  // Shared-runner CI duration reached 4947 ms. Repeated password checks can
  // exceed the default five seconds.
  it("locks Giulia after five wrong passwords: then her right one gets the answer of a wrong one, and opens nothing", async () => {
    const answers: string[] = [];
    for (let i = 0; i < 5; i++) answers.push(await answer(await signIn(GIULIA.email, WRONG)));
    expect(answers).toEqual(Array(5).fill("401 INVALID_EMAIL_OR_PASSWORD"));
    expect(await locked(ids.giulia), "locked").toBe(true);
    const sessionsBefore = await sessionCount(ids.giulia);
    const right = await signIn(GIULIA.email, GIULIA.password);
    expect(await answer(right)).toBe("401 INVALID_EMAIL_OR_PASSWORD");
    expect(sessionCookie(right) === "", "no session cookie").toBe(true);
    expect(await sessionCount(ids.giulia)).toBe(sessionsBefore);
    // The sign-in form says the same as for a wrong password.
    as(undefined);
    await expectEnds(
      signInAction(form({ email: GIULIA.email, password: GIULIA.password })),
      { redirect: "/sign-in?error=credentials" },
      "locked",
    );
    // The session she opened before the lock goes on.
    expectHolds(await settings(cookies.giulia), 'id="settings-password"');
    // One notice is queued for her, through the outbox and the mail driver.
    const notices = await admin.query<{ n: number }>(
      `select count(*)::int as n from weft.external_effects
        where payload ->> 'template' = 'account_locked'`,
    );
    expect(notices.rows[0]?.n).toBe(1);
    // Every refusal is recorded, the two of the locked account included.
    expect(await refusedSignIns()).toBe(7);
  }, 15_000);

  // Shared-runner CI duration reached 4751 ms. Repeated password checks can
  // exceed the default five seconds.
  it("resets the count when a right password opens a session, and counts nothing for an address without an account", async () => {
    for (let i = 0; i < 4; i++) await signIn(LUCA.email, WRONG);
    expect((await signIn(LUCA.email, LUCA.password)).status).toBe(200);
    for (let i = 0; i < 4; i++) await signIn(LUCA.email, WRONG);
    expect(await locked(ids.luca), "locked after a success and four more").toBe(false);
    const before = await admin.query<{ n: number }>(
      "select count(*)::int as n from weft_auth.sign_in_failures",
    );
    const facts = await refusedSignIns();
    const nobody = await signIn("nessuno@example.test", WRONG);
    expect(await answer(nobody)).toBe("401 INVALID_EMAIL_OR_PASSWORD");
    const after = await admin.query<{ n: number }>(
      "select count(*)::int as n from weft_auth.sign_in_failures",
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    // Recorded all the same, as a refusal on the company.
    expect(await refusedSignIns()).toBe(facts + 1);
    await admin.query("delete from weft_auth.sign_in_failures where user_id = $1", [ids.luca]);
  }, 15_000);

  it("lets Marco see Giulia blocked and unlock her; Giulia cannot unlock anyone", async () => {
    const owner = await settings(cookies.marco);
    expectHolds(owner, 'data-testid="locked-accounts"');
    expectHolds(owner, `name="user" value="${ids.giulia}"`);
    // The end of the lock with its time zone beside it.
    expectMatches(
      owner,
      /blocked until [^<]*\d{2}:\d{2}[^<]*\b(UTC|GMT(?:[+-]\d{1,2}(?::\d{2})?)?|[A-Z]{3,5})</,
      "the time zone beside the end of the lock",
    );
    as(cookies.giulia);
    await expectEnds(
      unlockAction(form({ user: ids.giulia })),
      { redirect: "/settings?lockout=refused" },
      "Giulia",
    );
    as(undefined);
    await expectEnds(
      unlockAction(form({ user: ids.giulia })),
      { redirect: "/settings?lockout=refused" },
      "anonymous",
    );
    expect(await locked(ids.giulia), "still locked").toBe(true);
    as(cookies.marco);
    await expectEnds(
      unlockAction(form({ user: ids.giulia })),
      { redirect: "/settings?lockout=unlocked" },
      "Marco",
    );
    expect(await locked(ids.giulia), "locked").toBe(false);
    expectHolds(
      await settings(cookies.marco, { lockout: "unlocked" }),
      "The account can sign in again.",
    );
    expect((await signIn(GIULIA.email, GIULIA.password)).status).toBe(200);
    // Marco's unlock only: the database denies Giulia before her call opens
    // (no grant, S10), and the anonymous one never reached the registry.
    expect(await factCount(ids.giulia, "core.account.unlocked")).toBe(1);
  });

  it("lets Marco change the thresholds within their bounds, and nobody else", async () => {
    const values = { maxFailures: "3", windowMinutes: "10", lockMinutes: "30" };
    as(cookies.marco);
    await expectEnds(
      changeThresholdsAction(form({ ...values, maxFailures: "11" })),
      { redirect: "/settings?lockout=bounds" },
      "out of bounds",
    );
    as(cookies.giulia);
    await expectEnds(
      changeThresholdsAction(form(values)),
      { redirect: "/settings?lockout=refused" },
      "Giulia",
    );
    as(cookies.marco);
    await expectEnds(
      changeThresholdsAction(form(values)),
      { redirect: "/settings?lockout=saved" },
      "Marco",
    );
    const owner = await settings(cookies.marco, { lockout: "saved" });
    expectHolds(owner, "The new limits apply from now.");
    expectMatches(owner, /name="lockMinutes"[^>]*value="30"/, "the form shows the new lock time");
    for (let i = 0; i < 3; i++) await signIn(LUCA.email, WRONG);
    expect(await locked(ids.luca), "three now lock").toBe(true);
    as(cookies.marco);
    await expectEnds(
      unlockAction(form({ user: ids.luca })),
      { redirect: "/settings?lockout=unlocked" },
      "Luca",
    );
    await expectEnds(
      changeThresholdsAction(
        form({
          maxFailures: String(LOCKOUT_DEFAULTS.maxFailures),
          windowMinutes: String(LOCKOUT_DEFAULTS.windowMinutes),
          lockMinutes: String(LOCKOUT_DEFAULTS.lockMinutes),
        }),
      ),
      { redirect: "/settings?lockout=saved" },
      "back to the defaults",
    );
    const facts = await admin.query<{ n: number }>(
      `select count(*)::int as n from weft.audit_facts
        where action_id = 'core.lockout.settings_changed' and outcome = 'succeeded'`,
    );
    expect(facts.rows[0]?.n).toBe(2);
  });

  it("answers a lock that commits while the sign-in runs as a wrong password, on the API and the form", async () => {
    // The lock commits right after the sign-in read Luca's account, before
    // Better Auth checks the password and writes the session.
    const holderQuery = "as locked";
    const before = await sessionCount(ids.luca);
    let response: Response | undefined;
    await weftStatements(
      async () => {
        response = await signIn(LUCA.email, LUCA.password);
      },
      { marker: holderQuery, run: () => lockFromElsewhere(LUCA.email) },
    );
    expect(await locked(ids.luca), "locked meanwhile").toBe(true);
    expect(response === undefined ? UNEXPECTED : await answer(response)).toBe(
      "401 INVALID_EMAIL_OR_PASSWORD",
    );
    expect(response !== undefined && sessionCookie(response) === "", "no session cookie").toBe(
      true,
    );
    expect(await sessionCount(ids.luca)).toBe(before);
    await clearLock(ids.luca);
    as(undefined);
    await weftStatements(
      () =>
        expectEnds(
          signInAction(form({ email: LUCA.email, password: LUCA.password })),
          { redirect: "/sign-in?error=credentials" },
          "locked meanwhile, on the form",
        ),
      { marker: holderQuery, run: () => lockFromElsewhere(LUCA.email) },
    );
    expect(await sessionCount(ids.luca)).toBe(before);
    await clearLock(ids.luca);
  });

  it("counts a wrong password against the password the sign-in read: a new one set meanwhile is not counted", async () => {
    // Luca's password changes right after the sign-in read his account, before
    // Better Auth checks the wrong one.
    const failures = async () => {
      const result = await admin.query<{ n: number }>(
        "select count(*)::int as n from weft_auth.sign_in_failures where user_id = $1",
        [ids.luca],
      );
      return result.rows[0]?.n ?? -1;
    };
    const before = await failures();
    const refusedBefore = await refusedSignIns();
    let response: Response | undefined;
    await weftStatements(
      async () => {
        response = await signIn(LUCA.email, WRONG);
      },
      {
        marker: "as locked",
        run: async () => {
          await admin.query("set session_replication_role = replica");
          try {
            await admin.query(
              "update weft_auth.users set credential_version = credential_version + 1 where id = $1",
              [ids.luca],
            );
          } finally {
            await admin.query("set session_replication_role = origin");
          }
        },
      },
    );
    expect(response === undefined ? UNEXPECTED : await answer(response)).toBe(
      "401 INVALID_EMAIL_OR_PASSWORD",
    );
    expect(await refusedSignIns(), "the refusal is recorded").toBe(refusedBefore + 1);
    expect(await failures(), "counted for nobody").toBe(before);
  });

  it("sends the same statements of its own for an unknown address, a wrong password, and a locked account with a wrong or a right password", async () => {
    const sequences: string[] = [];
    const answers: string[] = [];
    const run = async (email: string, password: string) => {
      const statements = await weftStatements(async () => {
        answers.push(await answer(await signIn(email, password)));
      });
      sequences.push(statements.join("\n"));
    };
    await run("nessuno@example.test", WRONG);
    await run(LUCA.email, WRONG);
    await clearLock(ids.luca);
    await lockFromElsewhere(LUCA.email);
    await run(LUCA.email, WRONG);
    await run(LUCA.email, LUCA.password);
    await clearLock(ids.luca);
    expect(answers).toEqual(Array(4).fill("401 INVALID_EMAIL_OR_PASSWORD"));
    expect(
      sequences.every((each) => each === sequences[0]),
      "the same statements",
    ).toBe(true);
    expect((sequences[0] ?? "") !== "", "some statements").toBe(true);
  });

  it("lets Giulia change her password: a wrong current one is counted, a right one closes every session", async () => {
    const giulia = sessionCookie(await signIn(GIULIA.email, GIULIA.password));
    expect(giulia !== "", "signed in").toBe(true);
    const next = "la nuova password lunga di Giulia";
    as(cookies.giulia);
    await expectEnds(
      changeOwnPasswordAction(form({ current: WRONG, password: next, confirm: next })),
      { redirect: "/settings?password=current" },
      "wrong current",
    );
    await expectEnds(
      changeOwnPasswordAction(form({ current: GIULIA.password, password: next, confirm: "x" })),
      { redirect: "/settings?password=confirm" },
      "confirm",
    );
    expect(await factCount(ids.giulia, "core.password.change_refused")).toBe(1);
    as(giulia);
    await expectEnds(
      changeOwnPasswordAction(form({ current: GIULIA.password, password: next, confirm: next })),
      { redirect: "/settings?password=refused" },
      "restricted session",
    );
    // A full session that passed the second factor too long ago.
    const ageFull = async (minutes: number) => {
      await admin.query("set session_replication_role = replica");
      try {
        await admin.query(
          `update weft_auth.sessions
              set second_factor_at = second_factor_at + pg_catalog.make_interval(mins => $2::integer)
            where user_id = $1 and second_factor_at is not null`,
          [ids.giulia, minutes],
        );
      } finally {
        await admin.query("set session_replication_role = origin");
      }
    };
    await ageFull(-(RECENT_SECOND_FACTOR_MINUTES + 1));
    try {
      as(cookies.giulia);
      await expectEnds(
        changeOwnPasswordAction(form({ current: GIULIA.password, password: next, confirm: next })),
        { redirect: "/settings?password=stale" },
        "stale session",
      );
    } finally {
      await ageFull(RECENT_SECOND_FACTOR_MINUTES + 1);
    }
    expectHolds(
      await settings(cookies.giulia, { password: "stale" }),
      "The password can be changed only shortly after signing in with the second factor.",
    );
    as(cookies.giulia);
    await expectEnds(
      changeOwnPasswordAction(form({ current: GIULIA.password, password: next, confirm: next })),
      { redirect: "/sign-in?password=changed" },
      "changed",
    );
    expect(await sessionCount(ids.giulia)).toBe(0);
    expect(await answer(await signIn(GIULIA.email, GIULIA.password))).toBe(
      "401 INVALID_EMAIL_OR_PASSWORD",
    );
    expect((await signIn(GIULIA.email, next)).status).toBe(200);
    GIULIA.password = next;
  });

  it("refuses the sign-in when the lock cannot be read: the right password opens nothing", async () => {
    await admin.query("revoke select on weft_auth.account_locks from weft_runtime");
    try {
      const before = await sessionCount(ids.luca);
      const response = await signIn(LUCA.email, LUCA.password);
      expect(response.status >= 400, "refused").toBe(true);
      expect(sessionCookie(response) === "", "no session cookie").toBe(true);
      expect(await sessionCount(ids.luca)).toBe(before);
      as(undefined);
      await expectEnds(
        signInAction(form({ email: LUCA.email, password: LUCA.password })),
        { redirect: "/sign-in?error=unavailable" },
        "store unreadable",
      );
    } finally {
      await admin.query("grant select on weft_auth.account_locks to weft_runtime");
    }
    expect((await signIn(LUCA.email, LUCA.password)).status).toBe(200);
  });
});
