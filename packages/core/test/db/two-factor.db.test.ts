// SPDX-License-Identifier: AGPL-3.0-only
// The second factor against a real database (slice S07): enrolment keeps only
// the sealed secret and the hashes of the recovery codes, which it returns once;
// every step that passes the second factor opens a new session, with the expiry
// of the old one, and closes the old one; a wrong code counts only while its
// session is open (also when it expires while the step waits for it, which
// opens no session either), and the one that spends the budget locks the code of the app
// in the same transaction as its fact; the database keeps the lock for every
// pool; a recovery code works once, also when sent twice at once; and the
// database itself refuses a person enrolled without a secret or a session
// passed by any other way.
//
// The assertions hand the matcher booleans, counts and fixed labels, never a
// secret, a code, a ticket or a session token: a failing test prints nothing a
// CI log should not keep (test/secret-assertions.test.ts).
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPool,
  enrolTwoFactor,
  offerEnrolment,
  RECOVERY_CODE_COUNT,
  RUNTIME_ROLE,
  readTwoFactorState,
  type StepResult,
  TOTP_ATTEMPT_BUDGET,
  TwoFactorKeyError,
  twoFactorKeys,
  useRecoveryCode,
  verifyTotpCode,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
import { base32, hashRecoveryCode, totpCode, totpStep } from "../../src/two-factor.ts";

const keys = twoFactorKeys("the sign-in secret of this test, long enough");
const STEP_MS = 30_000;

let database: TestDatabase;
let runtime: pg.Pool;
let admin: pg.Client;
let company: string;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  admin = await database.connect("admin");
  company = randomUUID();
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
});

afterAll(async () => {
  await runtime?.end();
  await database?.drop();
});

/** A person of the fixture, with an address of their own in each test. */
async function person(): Promise<string> {
  sequence++;
  const result = await admin.query<{ id: string }>(
    "insert into weft_auth.users (name, email) values ('Marco', $1) returning id",
    [`marco.${sequence}@bottega-esempio.example`],
  );
  return result.rows[0]?.id as string;
}

/**
 * A session a password opens: it has not passed the second factor. `lasts` is
 * how long it lives, as Better Auth sets it: a day for a sign-in that asked not
 * to be remembered, longer otherwise.
 */
async function passwordSession(
  userId: string,
  lasts = "7 days",
): Promise<{ id: string; token: string }> {
  const token = randomBytes(24).toString("base64url");
  const result = await admin.query<{ id: string }>(
    `insert into weft_auth.sessions
       (user_id, token, expires_at, ip_address, user_agent, credential_version)
     select $1, $2, now() + $3::interval, '127.0.0.1', 'test browser', u.credential_version
       from weft_auth.users u where u.id = $1
     returning id`,
    [userId, token, lasts],
  );
  return { id: result.rows[0]?.id as string, token };
}

/** A session as the tests compare it: never its token. */
interface SessionRow {
  id: string;
  passed: boolean;
  ip_address: string | null;
  user_agent: string | null;
  expires_at: string;
}

async function sessions(userId: string): Promise<SessionRow[]> {
  const result = await admin.query<SessionRow>(
    `select id::text, second_factor_at is not null as passed, ip_address, user_agent,
            expires_at::text as expires_at
       from weft_auth.sessions where user_id = $1 order by created_at, id`,
    [userId],
  );
  return result.rows;
}

/** The session that holds `token`, if it is open. */
async function sessionOf(token: string): Promise<SessionRow | undefined> {
  const result = await admin.query<SessionRow>(
    `select id::text, second_factor_at is not null as passed, ip_address, user_agent,
            expires_at::text as expires_at
       from weft_auth.sessions where token = $1`,
    [token],
  );
  return result.rows[0];
}

/** The facts about `userId`: outcome, actor and action. */
async function facts(userId: string): Promise<string[]> {
  const result = await admin.query<{ fact: string }>(
    `select outcome || ' ' || actor_kind || ':' || actor_name || ' ' || via || ' '
            || action_id || '@' || action_version as fact
       from weft.audit_facts where target_kind = 'user' and target_id = $1
      order by occurred_at, id`,
    [userId],
  );
  return result.rows.map(({ fact }) => fact);
}

/** The bodies kept with the facts about `userId`, as text, in order. */
async function bodies(userId: string): Promise<string[]> {
  const result = await admin.query<{ body: string }>(
    `select f.action_id || ' ' || c.body::text as body
       from weft.audit_facts f
       join weft.audit_content c on c.company_id = f.company_id and c.fact_id = f.id
      where f.target_kind = 'user' and f.target_id = $1
      order by f.occurred_at, f.id`,
    [userId],
  );
  return result.rows.map(({ body }) => body);
}

const LOCK_BODY = 'core.two_factor.code_refused {"locked": true}';

const fact = (outcome: string, action: string) => `${outcome} system:sign_in web ${action}@1`;

/** The count of wrong codes and whether the code of the app is locked. */
async function budget(userId: string): Promise<{ failed_attempts: number; locked: boolean }> {
  const result = await admin.query<{ failed_attempts: number; locked: boolean }>(
    `select failed_attempts, locked_at is not null as locked
       from weft_auth.two_factors where user_id = $1`,
    [userId],
  );
  return result.rows[0] as { failed_attempts: number; locked: boolean };
}

/** Waits until `count` statements of this database wait for a lock. */
async function waitingForLocks(count: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const result = await admin.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if ((result.rows[0]?.n ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${count} statements waited for a lock`);
}

/** How long a session lives that is to expire while a step waits for it. */
const SHORT_LIFE = "2 seconds";

/** Enough time for a test that waits for SHORT_LIFE once or more. */
const WAITS = 20_000;

/**
 * Runs `request` (a step on the first pool) while a second pool holds the row
 * of the session of `token`, and lets the row go only once the clock of the
 * database has passed its expiry, changing nothing in it. The step's
 * transaction began while the session was open, so now() inside it is still
 * before the expiry when it gets the lock.
 */
async function expiringWhileHeld<T>(
  two: pg.Pool,
  token: string,
  request: () => Promise<T>,
): Promise<T> {
  const holder = await two.connect();
  try {
    await holder.query("begin");
    const held = await holder.query(
      `select id from weft_auth.sessions
        where token = $1 and expires_at > pg_catalog.clock_timestamp() for update`,
      [token],
    );
    expect(held.rowCount, "the session is open when the step starts").toBe(1);
    const waiting = request();
    await waitingForLocks(1);
    for (;;) {
      const expired = await admin.query<{ expired: boolean }>(
        `select expires_at <= pg_catalog.clock_timestamp() as expired
           from weft_auth.sessions where token = $1`,
        [token],
      );
      if (expired.rows[0]?.expired === true) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await holder.query("commit");
    return await waiting;
  } finally {
    holder.release();
  }
}

/** The secret behind a key, read back as an authenticator app reads it. */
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

/** A code that is not the code of `secret` anywhere near `now`. */
function wrongCode(secret: Buffer, now: number): string {
  const near = new Set([-2, -1, 0, 1, 2].map((d) => totpCode(secret, totpStep(now) + d)));
  for (let n = 0; ; n++) {
    const code = String(n).padStart(6, "0");
    if (!near.has(code)) return code;
  }
}

/** Why a step was refused, or "ok": a fixed label, never the new token. */
const outcome = (result: StepResult): string => (result.ok ? "ok" : result.reason);

interface Enrolled {
  userId: string;
  secret: Buffer;
  recoveryCodes: readonly string[];
  /** The session enrolment opened. */
  token: string;
  /** When enrolment happened, for the clock of the codes. */
  at: number;
}

/** A person who enrolled the code of the app from a password session. */
async function enrolled(): Promise<Enrolled> {
  const userId = await person();
  const session = await passwordSession(userId);
  const at = Date.now();
  const offer = offerEnrolment(
    keys,
    { userId, sessionId: session.id, account: `marco.${sequence}@bottega-esempio.example` },
    at,
  );
  const secret = secretOfKey(offer.key);
  const result = await enrolTwoFactor(
    runtime,
    company,
    keys,
    {
      userId,
      sessionId: session.id,
      sessionToken: session.token,
      ticket: offer.ticket,
      code: totpCode(secret, totpStep(at)),
    },
    at,
  );
  if (!result.ok) throw new Error(`enrolment refused: ${result.reason}`);
  return {
    userId,
    secret,
    recoveryCodes: result.recoveryCodes,
    token: result.sessionToken,
    at,
  };
}

/** One step of a later sign-in, from a new password session of `userId`. */
async function signIn(userId: string, lasts?: string) {
  const session = await passwordSession(userId, lasts);
  return { userId, sessionToken: session.token, session };
}

/** Spends all but the last attempt of the budget, from one password session. */
async function almostLocked(marco: Enrolled, now: number): Promise<void> {
  const session = await signIn(marco.userId);
  const wrong = wrongCode(marco.secret, now);
  for (let i = 1; i < TOTP_ATTEMPT_BUDGET; i++) {
    const result = await verifyTotpCode(runtime, company, keys, { ...session, code: wrong }, now);
    expect(outcome(result)).toBe("code");
  }
  expect(await budget(marco.userId)).toEqual({
    failed_attempts: TOTP_ATTEMPT_BUDGET - 1,
    locked: false,
  });
}

describe("enrolment", () => {
  it("keeps only the sealed secret and the hashes of the codes it returns once, and opens a new session for the old one, with its expiry", async () => {
    const userId = await person();
    const session = await passwordSession(userId, "1 day");
    const [before] = await sessions(userId);
    const now = Date.now();
    const offer = offerEnrolment(
      keys,
      { userId, sessionId: session.id, account: "marco@bottega-esempio.example" },
      now,
    );
    expect(Object.keys(offer).sort()).toEqual(["expiresAt", "key", "ticket", "uri"]);
    const secret = secretOfKey(offer.key);
    const result = await enrolTwoFactor(
      runtime,
      company,
      keys,
      {
        userId,
        sessionId: session.id,
        sessionToken: session.token,
        ticket: offer.ticket,
        code: totpCode(secret, totpStep(now)),
      },
      now,
    );
    expect(outcome(result)).toBe("ok");
    const token = result.ok ? result.sessionToken : "";
    const codes = result.ok ? result.recoveryCodes : [];
    expect(/^[A-Za-z0-9]{32}$/.test(token), "the new token is 32 letters and digits").toBe(true);
    expect(codes.length).toBe(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);

    // The session id changed, the old session is gone, and the new one keeps
    // the address, the browser and the expiry of the old one.
    const after = await sessions(userId);
    expect(after).toHaveLength(1);
    const opened = after[0] as SessionRow;
    expect(opened.id).not.toBe(session.id);
    expect((await sessionOf(token))?.id === opened.id, "the new session holds the token").toBe(
      true,
    );
    expect(opened.passed).toBe(true);
    expect(opened.ip_address).toBe("127.0.0.1");
    expect(opened.user_agent).toBe("test browser");
    expect(opened.expires_at).toBe(before?.expires_at);

    const user = await admin.query("select two_factor_enabled from weft_auth.users where id = $1", [
      userId,
    ]);
    expect(user.rows[0]?.two_factor_enabled).toBe(true);

    // The secret is sealed, the codes are hashed: nothing in clear, in any column.
    const stored = await admin.query<{ secret: Buffer; last_step: string }>(
      "select secret, last_step from weft_auth.two_factors where user_id = $1",
      [userId],
    );
    expect(stored.rows[0]?.secret.length).toBe(48);
    expect(stored.rows[0]?.secret.includes(secret), "the stored secret is sealed").toBe(false);
    expect(Number(stored.rows[0]?.last_step)).toBe(totpStep(now));
    const hashes = await admin.query<{ code_hash: Buffer }>(
      "select code_hash from weft_auth.recovery_codes where user_id = $1 and used_at is null",
      [userId],
    );
    const kept = new Set(hashes.rows.map(({ code_hash }) => code_hash.toString("hex")));
    const returned = new Set(
      codes.map((code) => hashRecoveryCode(userId, code.replaceAll("-", "")).toString("hex")),
    );
    expect(kept.size).toBe(RECOVERY_CODE_COUNT);
    expect(
      [...returned].every((hash) => kept.has(hash)),
      "the codes returned are the codes kept",
    ).toBe(true);
    const everything = await admin.query<{ text: string }>(
      `select concat_ws(' ', (select string_agg(t::text, ' ') from weft_auth.two_factors t),
                             (select string_agg(r::text, ' ') from weft_auth.recovery_codes r),
                             (select string_agg(f::text, ' ') from weft.audit_facts f),
                             (select string_agg(c::text, ' ') from weft.audit_content c)) as text`,
    );
    const dump = (everything.rows[0]?.text ?? "").toUpperCase();
    const clear = [
      base32(secret),
      secret.toString("hex"),
      secret.toString("base64"),
      ...codes.map((code) => code.replaceAll("-", "")),
      ...codes,
      token,
      session.token,
    ];
    expect(
      clear.filter((value) => dump.includes(value.toUpperCase())).length,
      "values in clear found in the tables",
    ).toBe(0);

    expect(await facts(userId)).toEqual([fact("succeeded", "core.two_factor.enrolled")]);
    expect(await bodies(userId)).toEqual([]);
    expect(await readTwoFactorState(runtime, userId)).toEqual({
      enrolled: true,
      locked: false,
      recoveryCodesLeft: RECOVERY_CODE_COUNT,
    });
  });

  it("happens once: a second offer is refused and changes nothing", async () => {
    const marco = await enrolled();
    const again = await passwordSession(marco.userId);
    const now = marco.at + 2 * STEP_MS;
    const offer = offerEnrolment(
      keys,
      { userId: marco.userId, sessionId: again.id, account: "marco@bottega-esempio.example" },
      now,
    );
    const before = await sessions(marco.userId);
    const result = await enrolTwoFactor(
      runtime,
      company,
      keys,
      {
        userId: marco.userId,
        sessionId: again.id,
        sessionToken: again.token,
        ticket: offer.ticket,
        code: totpCode(secretOfKey(offer.key), totpStep(now)),
      },
      now,
    );
    expect(outcome(result)).toBe("refused");
    expect("recoveryCodes" in result, "a refusal holds no recovery code").toBe(false);
    expect(await sessions(marco.userId)).toEqual(before);
    const codes = await admin.query("select 1 from weft_auth.recovery_codes where user_id = $1", [
      marco.userId,
    ]);
    expect(codes.rowCount).toBe(RECOVERY_CODE_COUNT);
    expect(await facts(marco.userId)).toEqual([
      fact("succeeded", "core.two_factor.enrolled"),
      fact("failed", "core.two_factor.enrolled"),
    ]);
  });

  it("is refused, with no fact, for a session that was closed meanwhile", async () => {
    const userId = await person();
    const session = await passwordSession(userId);
    const now = Date.now();
    const offer = offerEnrolment(keys, { userId, sessionId: session.id, account: "m" }, now);
    await admin.query("delete from weft_auth.sessions where id = $1", [session.id]);
    const result = await enrolTwoFactor(
      runtime,
      company,
      keys,
      {
        userId,
        sessionId: session.id,
        sessionToken: session.token,
        ticket: offer.ticket,
        code: totpCode(secretOfKey(offer.key), totpStep(now)),
      },
      now,
    );
    expect(outcome(result)).toBe("refused");
    expect(await readTwoFactorState(runtime, userId)).toEqual({
      enrolled: false,
      locked: false,
      recoveryCodesLeft: 0,
    });
    expect(await sessions(userId)).toEqual([]);
    // The call ran and failed: one failed fact, and nothing it wrote was kept.
    expect(await facts(userId)).toEqual([fact("failed", "core.two_factor.enrolled")]);
  });
});

describe("the database", () => {
  it("refuses a person enrolled without a stored secret", async () => {
    const userId = await person();
    await expect(
      admin.query("update weft_auth.users set two_factor_enabled = true where id = $1", [userId]),
    ).rejects.toMatchObject({ code: "23514" });
    const client = await runtime.connect();
    try {
      await expect(
        client.query("update weft_auth.users set two_factor_enabled = true where id = $1", [
          userId,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      client.release();
    }
  });

  it("refuses a passed session for a person who has not enrolled, and any later change of it", async () => {
    const userId = await person();
    await expect(
      admin.query(
        `insert into weft_auth.sessions
           (user_id, token, expires_at, second_factor_at, credential_version)
         values ($1, $2, now() + interval '1 hour', now(), 1)`,
        [userId, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const restricted = await passwordSession(userId);
    await expect(
      admin.query("update weft_auth.sessions set second_factor_at = now() where id = $1", [
        restricted.id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    // Not even for a person who enrolled: only the steps open a passed session.
    const marco = await enrolled();
    const password = await passwordSession(marco.userId);
    await expect(
      admin.query("update weft_auth.sessions set second_factor_at = now() where id = $1", [
        password.id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      admin.query("update weft_auth.sessions set second_factor_at = null where token = $1", [
        marco.token,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    // Better Auth's own updates of a session still work.
    await admin.query("update weft_auth.sessions set updated_at = now() where token = $1", [
      marco.token,
    ]);
  });

  it("lets the runtime role neither read the secrets back to change them nor remove them", async () => {
    const marco = await enrolled();
    const client = await runtime.connect();
    try {
      for (const statement of [
        "update weft_auth.two_factors set secret = secret where user_id = $1",
        "delete from weft_auth.two_factors where user_id = $1",
        "update weft_auth.recovery_codes set code_hash = code_hash where user_id = $1",
        "delete from weft_auth.recovery_codes where user_id = $1",
      ]) {
        await expect(client.query(statement, [marco.userId]), statement).rejects.toMatchObject({
          code: "42501",
        });
      }
    } finally {
      client.release();
    }
  });
});

describe("sign-in with the code of the app", () => {
  it("opens a new session for the password session, and accepts each code once", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const first = await signIn(marco.userId);
    const code = totpCode(marco.secret, totpStep(now));
    const result = await verifyTotpCode(runtime, company, keys, { ...first, code }, now);
    expect(outcome(result)).toBe("ok");
    const after = await sessions(marco.userId);
    expect(after.map(({ id }) => id)).not.toContain(first.session.id);
    expect(after.filter(({ passed }) => passed)).toHaveLength(2);
    expect((await sessionOf(result.ok ? result.sessionToken : ""))?.passed).toBe(true);

    // The same code again, from another password session: refused, counted, no session.
    const second = await signIn(marco.userId);
    expect(outcome(await verifyTotpCode(runtime, company, keys, { ...second, code }, now))).toBe(
      "code",
    );
    expect((await sessionOf(second.sessionToken))?.passed).toBe(false);
    // A later code works, and resets the count.
    const later = now + STEP_MS;
    const next = await verifyTotpCode(
      runtime,
      company,
      keys,
      { ...second, code: totpCode(marco.secret, totpStep(later)) },
      later,
    );
    expect(outcome(next)).toBe("ok");
    expect((await budget(marco.userId)).failed_attempts).toBe(0);
    expect(await facts(marco.userId)).toEqual([
      fact("succeeded", "core.two_factor.enrolled"),
      fact("succeeded", "core.two_factor.verified"),
      fact("succeeded", "core.two_factor.code_refused"),
      fact("succeeded", "core.two_factor.verified"),
    ]);
    // A wrong code that does not lock keeps no body.
    expect(await bodies(marco.userId)).toEqual([]);
  });

  it("keeps the expiry of a session that was not to be remembered, for the code of the app and a recovery code", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    // Better Auth gives a sign-in with rememberMe: false a session of one day.
    const short = await signIn(marco.userId, "1 day");
    const shortBefore = (await sessionOf(short.sessionToken))?.expires_at;
    const verified = await verifyTotpCode(
      runtime,
      company,
      keys,
      { ...short, code: totpCode(marco.secret, totpStep(now)) },
      now,
    );
    expect(outcome(verified)).toBe("ok");
    const shortAfter = await sessionOf(verified.ok ? verified.sessionToken : "");
    expect(shortAfter?.passed).toBe(true);
    expect(shortAfter?.expires_at).toBe(shortBefore);

    const brief = await signIn(marco.userId, "2 hours");
    const briefBefore = (await sessionOf(brief.sessionToken))?.expires_at;
    const recovered = await useRecoveryCode(runtime, company, {
      ...brief,
      code: marco.recoveryCodes[0],
    });
    expect(outcome(recovered)).toBe("ok");
    expect((await sessionOf(recovered.ok ? recovered.sessionToken : ""))?.expires_at).toBe(
      briefBefore,
    );
  });

  it("is refused to a session that passed already, and to a person who has not enrolled", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const result = await verifyTotpCode(
      runtime,
      company,
      keys,
      {
        userId: marco.userId,
        sessionToken: marco.token,
        code: totpCode(marco.secret, totpStep(now)),
      },
      now,
    );
    expect(outcome(result)).toBe("code");
    const left = await sessions(marco.userId);
    expect(left).toHaveLength(1);
    expect((await sessionOf(marco.token))?.id === left[0]?.id, "the passed session is kept").toBe(
      true,
    );

    const stranger = await person();
    const session = await signIn(stranger);
    expect(
      outcome(await verifyTotpCode(runtime, company, keys, { ...session, code: "123456" }, now)),
    ).toBe("refused");
    expect(await facts(stranger)).toEqual([]);
  });

  it("cannot read a secret sealed under another sign-in secret, and says so without the secret", async () => {
    const marco = await enrolled();
    const session = await signIn(marco.userId);
    const other = twoFactorKeys("another sign-in secret, long enough too");
    const error = await verifyTotpCode(runtime, company, other, {
      ...session,
      code: "123456",
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error instanceof TwoFactorKeyError, "the error is TwoFactorKeyError").toBe(true);
    expect(String(error).includes(base32(marco.secret)), "the error holds the secret").toBe(false);
  });

  it("cannot open a sealed secret copied into another person's row: the seal is bound to the person", async () => {
    const anna = await enrolled();
    const marco = await enrolled();
    // Someone with write access to the table moves Anna's sealed secret to Marco.
    await admin.query(
      `update weft_auth.two_factors
          set secret = (select secret from weft_auth.two_factors where user_id = $1)
        where user_id = $2`,
      [anna.userId, marco.userId],
    );
    const now = anna.at + 2 * STEP_MS;
    const session = await signIn(marco.userId);
    const error = await verifyTotpCode(
      runtime,
      company,
      keys,
      { ...session, code: totpCode(anna.secret, totpStep(now)) },
      now,
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error instanceof TwoFactorKeyError, "Anna's secret does not open for Marco").toBe(true);
    expect((await sessionOf(session.sessionToken))?.passed).toBe(false);
    expect(await facts(marco.userId)).toEqual([fact("succeeded", "core.two_factor.enrolled")]);
  });
});

describe("attempt budget", () => {
  it("locks the code of the app with the fifth wrong code, whose fact keeps the lock, and refuses even the right one", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const session = await signIn(marco.userId);
    const wrong = wrongCode(marco.secret, now);
    const reasons: string[] = [];
    for (let i = 0; i < TOTP_ATTEMPT_BUDGET; i++) {
      reasons.push(
        outcome(await verifyTotpCode(runtime, company, keys, { ...session, code: wrong }, now)),
      );
    }
    expect(reasons).toEqual(["code", "code", "code", "code", "locked"]);
    const right = totpCode(marco.secret, totpStep(now));
    expect(
      outcome(await verifyTotpCode(runtime, company, keys, { ...session, code: right }, now)),
    ).toBe("locked");
    expect((await sessionOf(session.sessionToken))?.passed).toBe(false);
    expect(await budget(marco.userId)).toEqual({
      failed_attempts: TOTP_ATTEMPT_BUDGET,
      locked: true,
    });
    // Five wrong codes, five facts; the fifth, and only it, keeps the lock.
    const all = await facts(marco.userId);
    expect(all.filter((each) => each.endsWith("code_refused@1"))).toHaveLength(TOTP_ATTEMPT_BUDGET);
    expect(await bodies(marco.userId)).toEqual([LOCK_BODY]);
    const kept = await admin.query<{ position: number }>(
      `select n as position from (
         select f.id, row_number() over (order by f.occurred_at, f.id)::int as n
           from weft.audit_facts f
          where f.target_id = $1 and f.action_id = 'core.two_factor.code_refused') f
        join weft.audit_content c on c.fact_id = f.id`,
      [marco.userId],
    );
    expect(kept.rows).toEqual([{ position: TOTP_ATTEMPT_BUDGET }]);
  });

  it("keeps the lock in the database: a new pool (not a new process) finds it and refuses the right code", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const session = await signIn(marco.userId);
    const wrong = wrongCode(marco.secret, now);
    for (let i = 0; i < TOTP_ATTEMPT_BUDGET; i++) {
      await verifyTotpCode(runtime, company, keys, { ...session, code: wrong }, now);
    }
    // A new pool shares nothing with the first one in memory: what it finds is in
    // the database. A restart of the app would find the same.
    const reopened = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      expect((await readTwoFactorState(reopened, marco.userId)).locked).toBe(true);
      const again = await signIn(marco.userId);
      const later = now + STEP_MS;
      expect(
        outcome(
          await verifyTotpCode(
            reopened,
            company,
            keys,
            { ...again, code: totpCode(marco.secret, totpStep(later)) },
            later,
          ),
        ),
      ).toBe("locked");
    } finally {
      await reopened.end();
    }
  });

  it("counts the wrong codes of two pools together, and locks once", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const wrong = wrongCode(marco.secret, now);
    const one = createPool(database.urlFor(RUNTIME_ROLE));
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      // The password sessions first (one admin connection), then every code at once.
      const signedIn = [];
      for (let i = 0; i < 8; i++) signedIn.push(await signIn(marco.userId));
      const tries = await Promise.all(
        signedIn.map((session, i) =>
          verifyTotpCode(i % 2 === 0 ? one : two, company, keys, { ...session, code: wrong }, now),
        ),
      );
      expect(tries.every((result) => !result.ok)).toBe(true);
      expect(await budget(marco.userId)).toEqual({
        failed_attempts: TOTP_ATTEMPT_BUDGET,
        locked: true,
      });
      expect(await bodies(marco.userId)).toEqual([LOCK_BODY]);
      // The right code, from either pool, is refused.
      const session = await signIn(marco.userId);
      const right = totpCode(marco.secret, totpStep(now));
      for (const pool of [one, two]) {
        expect(
          outcome(await verifyTotpCode(pool, company, keys, { ...session, code: right }, now)),
        ).toBe("locked");
      }
    } finally {
      await Promise.all([one.end(), two.end()]);
    }
  });

  it("charges a wrong code only to a session still open: one signed out while the charge waits is not charged", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const wrong = wrongCode(marco.secret, now);
    const right = totpCode(marco.secret, totpStep(now));
    const one = createPool(database.urlFor(RUNTIME_ROLE));
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      for (const code of [wrong, right]) {
        const session = await signIn(marco.userId);
        // Sign-out, on the second pool, holds the session while the request on
        // the first one has passed every check before the action and reaches it.
        const signOut = await two.connect();
        try {
          await signOut.query("begin");
          await signOut.query("select id from weft_auth.sessions where token = $1 for update", [
            session.sessionToken,
          ]);
          const request = verifyTotpCode(one, company, keys, { ...session, code }, now);
          await waitingForLocks(1);
          await signOut.query("delete from weft_auth.sessions where token = $1", [
            session.sessionToken,
          ]);
          await signOut.query("commit");
          const result = await request;
          expect(outcome(result)).toBe(code === wrong ? "refused" : "code");
        } finally {
          signOut.release();
        }
        expect(await budget(marco.userId)).toEqual({ failed_attempts: 0, locked: false });
        expect(await sessions(marco.userId)).toHaveLength(1);
      }
      expect(await facts(marco.userId)).toEqual([
        fact("succeeded", "core.two_factor.enrolled"),
        fact("failed", "core.two_factor.code_refused"),
        fact("failed", "core.two_factor.verified"),
      ]);
    } finally {
      await Promise.all([one.end(), two.end()]);
    }
  });

  it("charges nothing to a session a recovery code closed first, while the charge waited", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const wrong = wrongCode(marco.secret, now);
    await almostLocked(marco, now);
    const one = createPool(database.urlFor(RUNTIME_ROLE));
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      const session = await signIn(marco.userId);
      const holder = await two.connect();
      try {
        await holder.query("begin");
        await holder.query("select id from weft_auth.sessions where token = $1 for update", [
          session.sessionToken,
        ]);
        // The recovery code queues first, on the second pool; the wrong code from
        // the same session queues behind it, on the first.
        const recovery = useRecoveryCode(two, company, {
          ...session,
          code: marco.recoveryCodes[1],
        });
        await waitingForLocks(1);
        const charge = verifyTotpCode(one, company, keys, { ...session, code: wrong }, now);
        await waitingForLocks(2);
        await holder.query("commit");
        expect(outcome(await recovery)).toBe("ok");
        expect(outcome(await charge)).toBe("refused");
      } finally {
        holder.release();
      }
      // The recovery code reset the count, and the session it closed was not charged.
      expect(await budget(marco.userId)).toEqual({ failed_attempts: 0, locked: false });
      expect((await facts(marco.userId)).slice(-2)).toEqual([
        fact("succeeded", "core.two_factor.recovery_used"),
        fact("failed", "core.two_factor.code_refused"),
      ]);
      expect(await bodies(marco.userId)).toEqual([]);
    } finally {
      await Promise.all([one.end(), two.end()]);
    }
  });

  it("keeps nothing of the fifth wrong code when its fact cannot be written: no count and no lock", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const wrong = wrongCode(marco.secret, now);
    await almostLocked(marco, now);
    // The body of the lock cannot be written: the whole transition fails.
    await admin.query(
      `create function weft.test_refuse_body() returns trigger language plpgsql as $$
         begin raise exception 'test: the body cannot be written'; end $$`,
    );
    await admin.query(
      `create trigger test_refuse_body before insert on weft.audit_content
         for each row execute function weft.test_refuse_body()`,
    );
    const session = await signIn(marco.userId);
    try {
      expect(
        outcome(await verifyTotpCode(runtime, company, keys, { ...session, code: wrong }, now)),
      ).toBe("refused");
    } finally {
      await admin.query("drop trigger test_refuse_body on weft.audit_content");
      await admin.query("drop function weft.test_refuse_body()");
    }
    expect(await budget(marco.userId)).toEqual({
      failed_attempts: TOTP_ATTEMPT_BUDGET - 1,
      locked: false,
    });
    expect((await facts(marco.userId)).at(-1)).toBe(fact("failed", "core.two_factor.code_refused"));
    expect(await bodies(marco.userId)).toEqual([]);

    // The next wrong code is the fifth again: it locks, with one fact that says so.
    expect(
      outcome(await verifyTotpCode(runtime, company, keys, { ...session, code: wrong }, now)),
    ).toBe("locked");
    expect(await budget(marco.userId)).toEqual({
      failed_attempts: TOTP_ATTEMPT_BUDGET,
      locked: true,
    });
    expect((await facts(marco.userId)).at(-1)).toBe(
      fact("succeeded", "core.two_factor.code_refused"),
    );
    expect(await bodies(marco.userId)).toEqual([LOCK_BODY]);
  });

  it("settles a fifth wrong code and a recovery code that race, in either order", async () => {
    const one = createPool(database.urlFor(RUNTIME_ROLE));
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    const holder = await database.connect("admin");
    try {
      for (const first of ["wrong code", "recovery code"] as const) {
        const marco = await enrolled();
        const now = marco.at + 2 * STEP_MS;
        const wrong = wrongCode(marco.secret, now);
        await almostLocked(marco, now);
        const charged = await signIn(marco.userId);
        const recovering = await signIn(marco.userId);
        // Both reach the count of the person; the holder lets them in, in the
        // order they queued.
        await holder.query("begin");
        await holder.query("select 1 from weft_auth.two_factors where user_id = $1 for update", [
          marco.userId,
        ]);
        const steps: Promise<StepResult>[] = [];
        const charge = () => verifyTotpCode(one, company, keys, { ...charged, code: wrong }, now);
        const recovery = () =>
          useRecoveryCode(two, company, { ...recovering, code: marco.recoveryCodes[2] });
        steps.push(first === "wrong code" ? charge() : recovery());
        await waitingForLocks(1);
        steps.push(first === "wrong code" ? recovery() : charge());
        await waitingForLocks(2);
        await holder.query("commit");
        const [early, late] = (await Promise.all(steps)) as [StepResult, StepResult];
        const charging = first === "wrong code" ? early : late;
        const recovered = first === "wrong code" ? late : early;
        expect(outcome(recovered), first).toBe("ok");
        if (first === "wrong code") {
          // The fifth wrong code locked, with its fact; the recovery code lifted it.
          expect(outcome(charging), first).toBe("locked");
          expect(await budget(marco.userId), first).toEqual({ failed_attempts: 0, locked: false });
          expect(await bodies(marco.userId), first).toEqual([LOCK_BODY]);
          expect((await facts(marco.userId)).slice(-2), first).toEqual([
            fact("succeeded", "core.two_factor.code_refused"),
            fact("succeeded", "core.two_factor.recovery_used"),
          ]);
        } else {
          // The recovery code reset the count; the wrong code is then the first.
          expect(outcome(charging), first).toBe("code");
          expect(await budget(marco.userId), first).toEqual({ failed_attempts: 1, locked: false });
          expect(await bodies(marco.userId), first).toEqual([]);
          expect((await facts(marco.userId)).slice(-2), first).toEqual([
            fact("succeeded", "core.two_factor.recovery_used"),
            fact("succeeded", "core.two_factor.code_refused"),
          ]);
        }
        expect((await readTwoFactorState(runtime, marco.userId)).locked, first).toBe(false);
      }
    } finally {
      await holder.query("rollback").catch(() => undefined);
      await Promise.all([one.end(), two.end()]);
    }
  });
});

describe("a session that expires while a step waits for its lock", () => {
  it("is not charged: the wrong code is refused and the count stays", {
    timeout: WAITS,
  }, async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const wrong = wrongCode(marco.secret, now);
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      const session = await signIn(marco.userId, SHORT_LIFE);
      const before = (await sessions(marco.userId)).map(({ id }) => id);
      const result = await expiringWhileHeld(two, session.sessionToken, () =>
        verifyTotpCode(runtime, company, keys, { ...session, code: wrong }, now),
      );
      expect(outcome(result)).toBe("refused");
      expect(await budget(marco.userId)).toEqual({ failed_attempts: 0, locked: false });
      expect((await sessions(marco.userId)).map(({ id }) => id)).toEqual(before);
      expect((await facts(marco.userId)).slice(-1)).toEqual([
        fact("failed", "core.two_factor.code_refused"),
      ]);
      expect(await bodies(marco.userId)).toEqual([]);
    } finally {
      await two.end();
    }
  });

  it("opens no session with the code of the app", { timeout: WAITS }, async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const right = totpCode(marco.secret, totpStep(now));
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      const session = await signIn(marco.userId, SHORT_LIFE);
      const before = (await sessions(marco.userId)).map(({ id }) => id);
      const result = await expiringWhileHeld(two, session.sessionToken, () =>
        verifyTotpCode(runtime, company, keys, { ...session, code: right }, now),
      );
      expect(outcome(result)).toBe("code");
      expect((await sessions(marco.userId)).map(({ id }) => id)).toEqual(before);
      expect(await budget(marco.userId)).toEqual({ failed_attempts: 0, locked: false });
      expect((await facts(marco.userId)).slice(-1)).toEqual([
        fact("failed", "core.two_factor.verified"),
      ]);
    } finally {
      await two.end();
    }
  });

  it("opens no session with a recovery code, which stays unused", { timeout: WAITS }, async () => {
    const marco = await enrolled();
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      const session = await signIn(marco.userId, SHORT_LIFE);
      const before = (await sessions(marco.userId)).map(({ id }) => id);
      const result = await expiringWhileHeld(two, session.sessionToken, () =>
        useRecoveryCode(runtime, company, { ...session, code: marco.recoveryCodes[0] }),
      );
      expect(outcome(result)).toBe("code");
      expect((await sessions(marco.userId)).map(({ id }) => id)).toEqual(before);
      expect((await readTwoFactorState(runtime, marco.userId)).recoveryCodesLeft).toBe(
        RECOVERY_CODE_COUNT,
      );
      expect((await facts(marco.userId)).slice(-1)).toEqual([
        fact("failed", "core.two_factor.recovery_used"),
      ]);
    } finally {
      await two.end();
    }
  });

  it("enrols nothing and opens no session", { timeout: WAITS }, async () => {
    const anna = await person();
    const session = await passwordSession(anna, SHORT_LIFE);
    const at = Date.now();
    const offer = offerEnrolment(keys, { userId: anna, sessionId: session.id, account: "a" }, at);
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      const result = await expiringWhileHeld(two, session.token, () =>
        enrolTwoFactor(
          runtime,
          company,
          keys,
          {
            userId: anna,
            sessionId: session.id,
            sessionToken: session.token,
            ticket: offer.ticket,
            code: totpCode(secretOfKey(offer.key), totpStep(at)),
          },
          at,
        ),
      );
      expect(outcome(result)).toBe("refused");
      expect(await readTwoFactorState(runtime, anna)).toEqual({
        enrolled: false,
        locked: false,
        recoveryCodesLeft: 0,
      });
      expect((await sessions(anna)).map(({ passed }) => passed)).toEqual([false]);
      expect(await facts(anna)).toEqual([fact("failed", "core.two_factor.enrolled")]);
    } finally {
      await two.end();
    }
  });
});

describe("recovery codes", () => {
  it("sign in once each, lift the lock, and are refused the second time without a fact", async () => {
    const marco = await enrolled();
    const now = marco.at + 2 * STEP_MS;
    const wrong = wrongCode(marco.secret, now);
    const locked = await signIn(marco.userId);
    for (let i = 0; i < TOTP_ATTEMPT_BUDGET; i++) {
      await verifyTotpCode(runtime, company, keys, { ...locked, code: wrong }, now);
    }
    expect((await readTwoFactorState(runtime, marco.userId)).locked).toBe(true);

    const code = (marco.recoveryCodes[3] as string).toLowerCase().replaceAll("-", " ");
    const result = await useRecoveryCode(runtime, company, { ...locked, code });
    expect(outcome(result)).toBe("ok");
    const after = await sessions(marco.userId);
    expect(after.map(({ id }) => id)).not.toContain(locked.session.id);
    expect((await sessionOf(result.ok ? result.sessionToken : ""))?.passed).toBe(true);
    expect(await readTwoFactorState(runtime, marco.userId)).toEqual({
      enrolled: true,
      locked: false,
      recoveryCodesLeft: RECOVERY_CODE_COUNT - 1,
    });

    const before = await facts(marco.userId);
    expect(before.at(-1)).toBe(fact("succeeded", "core.two_factor.recovery_used"));
    const again = await signIn(marco.userId);
    expect(outcome(await useRecoveryCode(runtime, company, { ...again, code }))).toBe("code");
    // A code that is not one of Marco's: refused as well, no fact either.
    expect(
      outcome(await useRecoveryCode(runtime, company, { ...again, code: "ABCD-EFGH-JKMN-PQRS" })),
    ).toBe("code");
    expect(await facts(marco.userId)).toEqual(before);
    expect((await sessionOf(again.sessionToken))?.passed).toBe(false);

    // The code of the app works again after the lock was lifted.
    const later = now + STEP_MS;
    expect(
      outcome(
        await verifyTotpCode(
          runtime,
          company,
          keys,
          { ...again, code: totpCode(marco.secret, totpStep(later)) },
          later,
        ),
      ),
    ).toBe("ok");
  });

  it("works once when the same code is sent twice at once, from two pools", async () => {
    const marco = await enrolled();
    const one = createPool(database.urlFor(RUNTIME_ROLE));
    const two = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      for (let round = 0; round < 3; round++) {
        const recovery = marco.recoveryCodes[round] as string;
        const a = await signIn(marco.userId);
        const b = await signIn(marco.userId);
        const results = await Promise.all([
          useRecoveryCode(one, company, { ...a, code: recovery }),
          useRecoveryCode(two, company, { ...b, code: recovery }),
        ]);
        expect(results.map(outcome).sort(), `round ${round}`).toEqual(["code", "ok"]);
        const left = await sessions(marco.userId);
        const passed = left.filter(({ id }) => id === a.session.id || id === b.session.id);
        // One of the two password sessions was closed; the other is still restricted.
        expect(passed).toHaveLength(1);
        expect(passed[0]?.passed).toBe(false);
      }
      const used = await admin.query(
        "select 1 from weft_auth.recovery_codes where user_id = $1 and used_at is not null",
        [marco.userId],
      );
      expect(used.rowCount).toBe(3);
      const all = await facts(marco.userId);
      expect(
        all.filter((each) => each === fact("succeeded", "core.two_factor.recovery_used")),
      ).toHaveLength(3);
    } finally {
      await Promise.all([one.end(), two.end()]);
    }
  });
});
