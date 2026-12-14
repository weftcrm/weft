// SPDX-License-Identifier: AGPL-3.0-only
// Password reset on the web, against a real database (slice S08): the page
// "Forgot your password?" answers the same for every address, also when the
// request cannot be queued, and its request reads no account; the worker then
// writes one link and its mail for Giulia; the reset page sets the new password with the
// token from the page's memory, closes every session, and the old password no
// longer signs in; a sign-in that checked the old password while the reset ran
// gets no session, because the version it read is refused by the database.
//
// Giulia is a fixture row: people other than the first owner arrive with S10.
// The assertions hand the matcher booleans, counts and fixed labels, never a
// token, a password or a session cookie.
import { randomBytes, randomUUID } from "node:crypto";
import {
  completePasswordReset,
  createPool,
  isResetLinkUsable,
  JOBS_ROLE,
  passwordResetJobs,
  RUNTIME_ROLE,
  recordInstallation,
  requestPasswordReset,
  resetLinkKey,
  resetToken,
  runOnce,
  withCompany,
} from "@weft/core";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import { requestReset } from "../../app/forgot-password/actions";
import ForgotPasswordPage from "../../app/forgot-password/page";
import { resetPassword } from "../../app/reset-password/actions";
import ResetPasswordPage from "../../app/reset-password/page";
import SignInPage from "../../app/sign-in/page";
import { closeRuntimePool } from "../../lib/database";
import { readSession } from "../../lib/visitor";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectNone } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
const EMAIL = "giulia@example.test";
const OLD_PASSWORD = "la vecchia password di Giulia";
const NEW_PASSWORD = "la nuova password di Giulia";

let database: TestDatabase;
let admin: pg.Client;
let runtime: pg.Pool;
let jobs: pg.Pool;
let company: string;
let userId: string;
const secret = randomBytes(32).toString("hex");
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

const query = (values: Record<string, string> = {}) => ({ searchParams: Promise.resolve(values) });

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

async function signIn(password: string, email = EMAIL): Promise<Response> {
  return authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }),
  );
}

function sessionCookie(response: Response): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith("weft.session_token=") && pair !== "weft.session_token=") return pair;
  }
  return undefined;
}

/** The token of Giulia's newest link, derived as the worker derives it for the mail. */
async function newestToken(): Promise<string> {
  const result = await admin.query<{ id: string }>(
    "select id from weft_auth.password_resets where user_id = $1 order by created_at desc, id limit 1",
    [userId],
  );
  return resetToken(resetLinkKey(secret), result.rows[0]?.id as string);
}

/** Runs the worker's jobs until none is left: it issues the links of the queued requests. */
async function issueQueued(): Promise<number> {
  const handlers = passwordResetJobs(resetLinkKey(secret));
  let finished = 0;
  for (;;) {
    const pass = await runOnce(jobs, company, { handlers });
    if (pass.claimed === null) return finished;
    if (pass.finished !== null) finished++;
  }
}

/** How many rows the request path may have written, and how many only the worker writes. */
async function written(): Promise<{ outbox: number; links: number; mails: number }> {
  const result = await admin.query<{ outbox: number; links: number; mails: number }>(
    `select (select count(*)::int from weft.outbox) as outbox,
            (select count(*)::int from weft_auth.password_resets) as links,
            (select count(*)::int from weft.external_effects) as mails`,
  );
  return result.rows[0] as { outbox: number; links: number; mails: number };
}

async function sessions(): Promise<{ version: number }[]> {
  const result = await admin.query<{ version: number }>(
    "select credential_version as version from weft_auth.sessions where user_id = $1",
    [userId],
  );
  return result.rows;
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  await closeRuntimePool();
  process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
  process.env.WEFT_AUTH_SECRET = secret;
  process.env.WEFT_BASE_URL = BASE;
  company = randomUUID();
  process.env.WEFT_COMPANY_ID = company;
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  await recordInstallation(runtime, company);
  // Fixture: Giulia, with a password (people other than the first owner arrive with S10).
  const user = await admin.query<{ id: string }>(
    "insert into weft_auth.users (name, email) values ('Giulia', $1) returning id",
    [EMAIL],
  );
  userId = user.rows[0]?.id as string;
  await admin.query(
    `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
     values ($1, $2, 'credential', $3)`,
    [userId, userId, await hashPassword(OLD_PASSWORD)],
  );
});

afterAll(async () => {
  await closeRuntimePool();
  await runtime?.end();
  await jobs?.end();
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

// The tests run in order: Giulia's password changes along the way.
describe("password reset on the web", () => {
  it("opens a session that carries Giulia's credential version", async () => {
    const response = await signIn(OLD_PASSWORD);
    expect(response.status).toBe(200);
    expect(await sessions()).toEqual([{ version: 1 }]);
  });

  it("answers the same for every address and reads no account; the worker writes one link and one mail, in the page's language, for Giulia", async () => {
    resetFakeRequest({ acceptLanguage: "it-IT,it;q=0.9" });
    const before = await written();
    const outcomes: { label: string; queued: number }[] = [];
    for (const [label, email] of [
      ["no account", "nessuno@example.test"],
      ["Giulia", EMAIL],
      ["Giulia, as typed", ` ${EMAIL.toUpperCase()} `],
    ] as const) {
      const start = await written();
      await expectEnds(
        requestReset(form({ email })),
        { redirect: "/forgot-password?sent=1" },
        label,
      );
      const end = await written();
      // The request path wrote one outbox row, and nothing that depends on the account.
      expect(end.links === start.links && end.mails === start.mails, `${label}: no link`).toBe(
        true,
      );
      outcomes.push({ label, queued: end.outbox - start.outbox });
    }
    expect(
      outcomes.every((each) => each.queued === 1),
      "same answer and same work for every address",
    ).toBe(true);
    await expectEnds(
      requestReset(form({ email: "not an address" })),
      { redirect: "/forgot-password?error=email" },
      "form",
    );
    expect((await written()).outbox - before.outbox, "rows queued").toBe(3);

    expect(await issueQueued(), "jobs finished").toBe(3);
    const links = await admin.query<{ open: boolean }>(
      "select used_at is null and revoked_at is null as open from weft_auth.password_resets where user_id = $1 order by created_at",
      [userId],
    );
    // Two requests for Giulia: the newer link replaced the older one.
    expect(links.rows.map((row) => (row.open ? "open" : "closed")).join(" "), "links").toBe(
      "closed open",
    );
    const mails = await admin.query<{ fits: boolean }>(
      "select payload ->> 'locale' = 'it' and payload ->> 'link' = $1 and payload ->> 'to' = $2 as fits from weft.external_effects",
      [`${BASE}/reset-password`, EMAIL],
    );
    expect(mails.rows.length, "mails").toBe(2);
    expect(
      mails.rows.every((row) => row.fits),
      "mails for Giulia, in Italian",
    ).toBe(true);
  });

  it("answers the same, and logs no detail, when the request cannot be queued", async () => {
    resetFakeRequest({ acceptLanguage: "en" });
    const printed: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        printed.push(args.map(String).join(" "));
      }),
    );
    await admin.query(`
      create function pg_temp.no_outbox() returns trigger language plpgsql as $$
      begin raise exception 'the outbox is full for %', new.payload; end $$`);
    await admin.query(
      "create trigger no_outbox before insert on weft.outbox for each row execute function pg_temp.no_outbox()",
    );
    const before = await written();
    try {
      for (const [label, email] of [
        ["no account", "nessuno@example.test"],
        ["Giulia", EMAIL],
      ] as const) {
        await expectEnds(
          requestReset(form({ email })),
          { redirect: "/forgot-password?sent=1" },
          label,
        );
      }
    } finally {
      await admin.query("drop trigger no_outbox on weft.outbox");
      for (const spy of spies) spy.mockRestore();
    }
    const after = await written();
    expect(
      after.outbox === before.outbox &&
        after.links === before.links &&
        after.mails === before.mails,
      "nothing written",
    ).toBe(true);
    expect(printed.length, "log lines").toBe(2);
    expect(
      printed.every((line) => line.includes("password-reset.request-unavailable")),
      "the fixed event",
    ).toBe(true);
    expect(
      printed.some((line) => /nessuno|giulia|outbox is full|email_hash/i.test(line)),
      "no address, hash or message in the log",
    ).toBe(false);
  });

  it("refuses a form that is not right, and keeps the link", async () => {
    const token = await newestToken();
    const refusal = async (fields: Record<string, string>) =>
      (await resetPassword({}, form(fields))).error;
    expect(await refusal({ token, password: "corta", confirm: "corta" })).toBe("password");
    expect(await refusal({ token, password: NEW_PASSWORD, confirm: OLD_PASSWORD })).toBe("confirm");
    expect(await refusal({ token: "", password: NEW_PASSWORD, confirm: NEW_PASSWORD })).toBe(
      "link",
    );
    expect(
      await refusal({
        token: `wpr_${"A".repeat(43)}`,
        password: NEW_PASSWORD,
        confirm: NEW_PASSWORD,
      }),
    ).toBe("link");
    expect(await isResetLinkUsable(runtime, resetLinkKey(secret), token)).toBe(true);
  });

  it("sets the new password, closes every session, and the old password no longer signs in", async () => {
    const before = sessionCookie(await signIn(OLD_PASSWORD)) as string;
    expect((await readSession(new Headers({ cookie: before }))) === null).toBe(false);
    const token = await newestToken();
    await expectEnds(
      resetPassword({}, form({ token, password: NEW_PASSWORD, confirm: NEW_PASSWORD })),
      { redirect: "/sign-in?reset=done" },
    );
    expect(await sessions()).toEqual([]);
    expectNone(await readSession(new Headers({ cookie: before })), "the old session is closed");
    // The same link, a second time.
    expect(
      (await resetPassword({}, form({ token, password: NEW_PASSWORD, confirm: NEW_PASSWORD })))
        .error,
    ).toBe("link");
    expect((await signIn(OLD_PASSWORD)).status).toBe(401);
    expect((await signIn(NEW_PASSWORD)).status).toBe(200);
    expect(await sessions()).toEqual([{ version: 2 }]);
  });

  it("gives no session to a sign-in that checked the old password while a reset ran", async () => {
    await requestPasswordReset(runtime, company, {
      email: EMAIL,
      locale: "en",
      linkBase: `${BASE}/reset-password`,
    });
    expect(await issueQueued(), "jobs finished").toBe(1);
    const token = await newestToken();
    await admin.query("delete from weft_auth.sessions where user_id = $1", [userId]);
    // Hold the sign-in at the moment it opens the session: after it read the
    // credential version and checked the password.
    await admin.query(`
      create function pg_temp.hold_sign_in() returns trigger language plpgsql as $$
      begin perform pg_catalog.pg_advisory_xact_lock(8008); return new; end $$`);
    await admin.query(
      "create trigger a_hold_sign_in before insert on weft_auth.sessions for each row execute function pg_temp.hold_sign_in()",
    );
    await admin.query("select pg_advisory_lock(8008)");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const signingIn = signIn(NEW_PASSWORD);
      const deadline = Date.now() + 20_000;
      for (;;) {
        const waiting = await admin.query<{ n: number }>(
          "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted",
        );
        if ((waiting.rows[0]?.n ?? 0) > 0) break;
        if (Date.now() > deadline) throw new Error("the sign-in never reached its session");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const reset = await completePasswordReset(
        runtime,
        company,
        resetLinkKey(secret),
        { token },
        async () => await hashPassword("una terza password per Giulia"),
      );
      expect(reset.ok).toBe(true);
      await admin.query("select pg_advisory_unlock(8008)");
      const response = await signingIn;
      expect(response.status === 200).toBe(false);
      expectNone(sessionCookie(response), "no session cookie");
      expect(await sessions()).toEqual([]);
    } finally {
      await admin.query("select pg_advisory_unlock_all()");
      await admin.query("drop trigger if exists a_hold_sign_in on weft_auth.sessions");
      errors.mockRestore();
    }
  }, 30_000);
});

describe("password reset pages", () => {
  it("link the sign-in page to the reset, and say when the password has changed", async () => {
    const plain = renderToStaticMarkup(await SignInPage(query()));
    expect(plain).toContain('href="/forgot-password"');
    expect(plain.includes('role="status"')).toBe(false);
    const done = renderToStaticMarkup(await SignInPage(query({ reset: "done" })));
    expect(done).toContain('role="status"');
  });

  it("ask for the address, then say the same thing whatever it was", async () => {
    resetFakeRequest({ acceptLanguage: "en" });
    const page = renderToStaticMarkup(await ForgotPasswordPage(query()));
    expect(page).toContain('name="email"');
    const sent = renderToStaticMarkup(await ForgotPasswordPage(query({ sent: "1" })));
    expect(sent).toContain("If this address has a Weft account");
    expect(sent.includes('name="email"')).toBe(false);
    expect(fakeRequest.setCookies).toEqual([]);
  });

  it("render the reset page without a token: the form reads it in the browser", async () => {
    const page = renderToStaticMarkup(await ResetPasswordPage());
    expect(page).toContain('class="entry__reset"');
    expect(page.includes("wpr_")).toBe(false);
    expect(page.includes('name="token"')).toBe(false);
  });
});
