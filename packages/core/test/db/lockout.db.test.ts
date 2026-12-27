// SPDX-License-Identifier: AGPL-3.0-only

// Lockout against a real database (slice S09): 5 failed checks of a person's
// secret in 15 minutes lock the account for 15 minutes; the window and the
// count live in PostgreSQL, so they hold across app processes and a restart,
// and failures sent at the same time are counted one after the other and lock
// once; a password that opens a session resets the count, and none opens while
// the account is locked; changing the password and enrolling the app count too;
// the lock writes one notice mail, sent through the allow-list of the driver;
// the owner, and only the owner, unlocks and changes the thresholds within
// their bounds, each with a fact; requests for a reset link have a budget per
// address that answers like any other request; a store that fails refuses.
// No write of the lock commits outside an admitted call of its action and
// without its fact; a lock that commits while a password opens a session has
// its own code; old rows are trimmed only past the retention; a change of
// password needs a recent second factor, and two at once never deadlock.
//
// The assertions hand the matcher booleans, counts and fixed labels, never an
// address, a password, a code, a session token or a body kept with a fact
// (bodies are compared inside SQL).
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BUSINESS_ROLE,
  changeLockoutSettings,
  changePassword,
  createOwner,
  createPool,
  credentialVersionOf,
  deliverPendingEffects,
  enrolTwoFactor,
  isAccountLocked,
  isCompanyOwner,
  issueInstallCode,
  JOBS_ROLE,
  LOCKED_SQLSTATE,
  LOCKOUT_DEFAULTS,
  lockedAccounts,
  lockoutSettingsFor,
  type MailSettings,
  mailSetup,
  offerEnrolment,
  passwordResetJobs,
  RECENT_SECOND_FACTOR_MINUTES,
  RUNTIME_ROLE,
  readLockoutSettings,
  readRoles,
  recordSignInFailure,
  requestPasswordReset,
  resetLinkKey,
  runOnce,
  setPersonRoles,
  totpCode,
  totpStep,
  twoFactorKeys,
  unlockAccount,
  withCompany,
} from "../../src/index.ts";
import type { WebActor } from "../../src/testing.ts";
import {
  createTestDatabase,
  mailText,
  type SmtpStub,
  startSmtpStub,
  type TestDatabase,
} from "../../src/testing.ts";

const AUTH_SECRET = randomBytes(32).toString("base64url");
const LINK_BASE = "http://localhost:3000/reset-password";

let database: TestDatabase;
let runtime: pg.Pool;
let other: pg.Pool;
let jobs: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;
let company: string;
let owner: Person;
let ownerToken: string;
/** Marco in his own name, with his full session: the owner's reads and changes (S10). */
let marco: WebActor;
let sequence = 0;

interface Person {
  id: string;
  email: string;
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  other = createPool(database.urlFor(RUNTIME_ROLE));
  jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
  business = createPool(database.urlFor(BUSINESS_ROLE), { role: BUSINESS_ROLE });
  admin = await database.connect("admin");
  company = randomUUID();
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  // Marco, the owner: the person the install code created (S06), who holds the
  // ready role "owner" (S10), enrolled (S07).
  const code = await issueInstallCode(runtime, company);
  const email = "marco.owner@example.test";
  owner = {
    id: await createOwner(
      runtime,
      company,
      { code, name: "Marco", email },
      async () => "the stored hash",
    ),
    email,
  };
  await enrolled(owner.id);
  ownerToken = await session(owner.id, { full: true });
  marco = asPerson(owner.id, ownerToken);
});

afterAll(async () => {
  await runtime?.end();
  await other?.end();
  await jobs?.end();
  await business?.end();
  await database?.drop();
});

/** A person with a password, as the first owner (S06) or a later sign-up has one. */
async function person(name = "Giulia"): Promise<Person> {
  sequence++;
  const email = `${name.toLowerCase()}.${sequence}@example.test`;
  const user = await admin.query<{ id: string }>(
    "insert into weft_auth.users (name, email) values ($1, $2) returning id",
    [name, email],
  );
  const id = user.rows[0]?.id as string;
  await admin.query(
    `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
     values ($1, $2, 'credential', 'the stored hash')`,
    [id, id],
  );
  return { id, email };
}

/** `userId` acting in their own name with the session `token` (S10). */
function asPerson(userId: string, token: string): WebActor {
  return { kind: "user", id: userId, credential: { kind: "web" as const, session: token } };
}

/** A person enrolled in the second factor, with a full session, in their own name. */
async function signedIn(name: string): Promise<{ who: Person; actor: WebActor }> {
  const who = await person(name);
  await enrolled(who.id);
  return { who, actor: asPerson(who.id, await session(who.id, { full: true })) };
}

/**
 * Runs `work` as the business role in a transaction of the company that
 * proved `actor`'s session, as the app's reads and changes do.
 */
async function provedAs<T>(actor: WebActor, work: (client: pg.PoolClient) => Promise<T>) {
  return withCompany(business, company, async (client) => {
    await client.query("select weft.prove_session($1)", [actor.credential.session]);
    return work(client);
  });
}

/**
 * Opens and commits the attempt of `actor`'s call of `action` ("id@version")
 * on `target`, as the registry does before the effect; returns the call's id.
 */
async function personCall(
  actor: WebActor,
  action: string,
  target: { kind: string; id: string },
): Promise<string> {
  const id = randomUUID();
  const [actionId, version] = action.split("@");
  await provedAs(actor, (client) =>
    client.query("select weft.open_person_attempt($1, 'web', $2, $3, $4, $5, 'lockout-test', 60)", [
      id,
      actionId,
      Number(version),
      target.kind,
      target.id,
    ]),
  );
  return id;
}

/** Marks `userId` as enrolled in the second factor, as S07 does. */
async function enrolled(userId: string): Promise<void> {
  await admin.query("begin");
  await admin.query("update weft_auth.users set two_factor_enabled = true where id = $1", [userId]);
  await admin.query("insert into weft_auth.two_factors (user_id, secret) values ($1, $2)", [
    userId,
    randomBytes(48),
  ]);
  await admin.query("commit");
}

/**
 * Opens a session as the runtime role, the way sign-in (a password: restricted)
 * or a second-factor step (full) writes it. Returns its token.
 */
async function session(
  userId: string,
  options: {
    full?: boolean;
    pool?: pg.Pool;
    passedMinutesAgo?: number;
    passedSecondsAgo?: number;
    expiresInSeconds?: number;
  } = {},
): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  await (options.pool ?? runtime).query(
    `insert into weft_auth.sessions
       (user_id, token, expires_at, created_at, updated_at, credential_version, second_factor_at)
     select $1, $2, pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => $5::integer),
            now(), now(), u.credential_version,
            case when $3 then now() - pg_catalog.make_interval(secs => $4::integer) end
       from weft_auth.users u where u.id = $1`,
    [
      userId,
      token,
      options.full === true,
      (options.passedMinutesAgo ?? 0) * 60 + (options.passedSecondsAgo ?? 0),
      options.expiresInSeconds ?? 86400,
    ],
  );
  return token;
}

/** Moves back the moment the session passed the second factor, which only a superuser bypassing the triggers can. */
async function agePassed(token: string, minutes: number): Promise<void> {
  await admin.query("set session_replication_role = replica");
  try {
    await admin.query(
      `update weft_auth.sessions
          set second_factor_at = second_factor_at - pg_catalog.make_interval(mins => $2::integer)
        where token = $1`,
      [token, minutes],
    );
  } finally {
    await admin.query("set session_replication_role = origin");
  }
}

/** SHA-256 of an address, as the core sends it. */
function hashOf(email: string): Buffer {
  return createHash("sha256").update(email).digest();
}

/** How many failures of `userId` are counted now. */
async function counted(userId: string): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::int as n from weft_auth.sign_in_failures where user_id = $1",
    [userId],
  );
  return result.rows[0]?.n ?? -1;
}

/** The facts about `userId`, as "outcome action", in order. */
async function facts(userId: string): Promise<string[]> {
  const result = await admin.query<{ fact: string }>(
    `select outcome || ' ' || actor_name || ' ' || action_id || '@' || action_version as fact
       from weft.audit_facts where target_kind = 'user' and target_id = $1
      order by occurred_at, id`,
    [userId],
  );
  return result.rows.map(({ fact }) => fact);
}

/**
 * Whether the bodies kept with the facts about `target` are exactly one, of
 * `action`, equal to `expected`. Compared in SQL: the matcher gets a boolean.
 */
async function keepsOnly(target: string, action: string, expected: unknown): Promise<boolean> {
  const result = await admin.query<{ only: boolean }>(
    `select count(*) = 1 and bool_and(f.action_id = $2 and c.body = $3::jsonb) as only
       from weft.audit_facts f
       join weft.audit_content c on c.company_id = f.company_id and c.fact_id = f.id
      where f.target_id = $1`,
    [target, action, JSON.stringify(expected)],
  );
  return result.rows[0]?.only === true;
}

/**
 * The refused sign-ins recorded on the company so far: facts (all succeeded),
 * and those that kept the body of a lock. Compared in SQL.
 */
async function signInFacts(): Promise<{ facts: number; locks: number; other: number }> {
  const result = await admin.query<{ facts: number; locks: number; other: number }>(
    `select count(*) filter (where f.outcome = 'succeeded' and f.target_kind = 'company'
                                and f.target_id = $1)::int as facts,
            count(c.fact_id) filter (where c.body = '{"locked": true}'::jsonb)::int as locks,
            count(*) filter (where f.outcome <> 'succeeded' or f.target_kind <> 'company'
                                or (c.fact_id is not null and c.body <> '{"locked": true}'::jsonb))::int as other
       from weft.audit_facts f
       left join weft.audit_content c on c.company_id = f.company_id and c.fact_id = f.id
      where f.action_id = 'core.sign_in.password_refused' and f.action_version = 1`,
    [company],
  );
  return result.rows[0] as { facts: number; locks: number; other: number };
}

/** What changed in signInFacts between two readings. */
function since(
  before: { facts: number; locks: number; other: number },
  after: { facts: number; locks: number; other: number },
) {
  return {
    facts: after.facts - before.facts,
    locks: after.locks - before.locks,
    other: after.other - before.other,
  };
}

/** The lock notices written for `email`. */
async function notices(email: string): Promise<number> {
  const result = await admin.query<{ n: number }>(
    `select count(*)::int as n from weft.external_effects
      where payload ->> 'template' = 'account_locked' and payload ->> 'to' = $1`,
    [email],
  );
  return result.rows[0]?.n ?? -1;
}

/**
 * Opens a call of core.sign_in.password_refused@1 and counts a wrong password
 * for `email` in it, with its fact, as performAction does, inside the
 * transaction `client` has open; the caller commits.
 */
async function countAsTheRegistryDoes(client: pg.PoolClient, email: string): Promise<void> {
  const call = randomUUID();
  const holder = await credentialVersionOf(runtime, email);
  await client.query(
    `select weft.open_action_attempt($1, 'system', 'sign_in', 'web',
                                     'core.sign_in.password_refused', 1, 'company', $2,
                                     'lockout-test', 60)`,
    [call, company],
  );
  await client.query("select * from weft.record_sign_in_failure($1, $2, $3, $4)", [
    call,
    hashOf(email),
    holder?.userId ?? null,
    holder?.credentialVersion ?? null,
  ]);
  await client.query(
    `select weft.record_action($1, 'succeeded', 'system', 'sign_in', 'web',
                               'core.sign_in.password_refused', 1, 'company', $2, null)`,
    [call, company],
  );
  await client.query("select weft.close_action_attempt($1)", [call]);
}

/** The credential version of `userId` now. */
async function versionOf(userId: string): Promise<number> {
  const result = await admin.query<{ v: number }>(
    "select credential_version as v from weft_auth.users where id = $1",
    [userId],
  );
  return result.rows[0]?.v ?? -1;
}

/** A refused sign-in of `email`, as the app records it: with the person the pre-check read for it. */
async function refuse(pool: pg.Pool, email: string) {
  return recordSignInFailure(pool, company, email, await credentialVersionOf(pool, email));
}

/**
 * Runs `work` and returns the text of every statement the app sent meanwhile,
 * and the SQLSTATE of every statement that failed.
 */
async function watchQueries(work: () => Promise<unknown>) {
  const statements: string[] = [];
  const codes: string[] = [];
  const original = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const first = args[0];
    statements.push(typeof first === "string" ? first : String((first as { text?: unknown }).text));
    const result = (original as (...given: unknown[]) => unknown).apply(this, args);
    if (result instanceof Promise) {
      result.catch((error: { code?: string }) => {
        codes.push(error.code ?? "thrown");
      });
    }
    return result;
  } as never);
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return { statements, codes };
}

/** The SQLSTATE `work` failed with, "committed", or "thrown" without one. */
async function outcomeOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
    return "committed";
  } catch (error) {
    return (error as { code?: string }).code ?? "thrown";
  }
}

/** Fails `times` passwords of `who` one after the other. */
async function fail(who: Person, times: number, pool: pg.Pool = runtime) {
  const answers = [];
  for (let i = 0; i < times; i++) answers.push(await refuse(pool, who.email));
  return answers;
}

/** Counts one wrong password in a separate node process, with its own pool. */
function failInAnotherProcess(who: Person): Promise<{ failures: number | null; locked: boolean }> {
  const script = fileURLToPath(new URL("./count-failure.ts", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        WEFT_DATABASE_URL: database.urlFor(RUNTIME_ROLE),
        WEFT_COMPANY_ID: company,
        WEFT_TEST_EMAIL: who.email,
      },
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`the other process ended with ${code}`));
      else resolve(JSON.parse(output) as { failures: number | null; locked: boolean });
    });
  });
}

describe("the lock", () => {
  it("is set by the fifth failure in fifteen minutes, for fifteen minutes, and only that failure says so", async () => {
    const giulia = await person();
    const start = await signInFacts();
    const answers = await fail(giulia, 5);
    expect(answers.map((each) => each.failures)).toEqual([1, 2, 3, 4, 5]);
    expect(answers.map((each) => each.locked)).toEqual([false, false, false, false, true]);
    expect(await isAccountLocked(runtime, giulia.id), "locked").toBe(true);
    const lock = await admin.query<{ minutes: number }>(
      `select extract(epoch from locked_until - locked_at)::int / 60 as minutes
         from weft_auth.account_locks where user_id = $1`,
      [giulia.id],
    );
    expect(lock.rows[0]?.minutes).toBe(LOCKOUT_DEFAULTS.lockMinutes);
    // Five facts on the company, naming no one, and only the last keeps a body.
    expect(since(start, await signInFacts())).toEqual({ facts: 5, locks: 1, other: 0 });
    expect(await facts(giulia.id)).toEqual([]);
    // The lock clears the count, and nothing more is counted while it holds.
    expect(await counted(giulia.id)).toBe(0);
    const more = await fail(giulia, 2);
    expect(more.every((each) => each.failures === null && each.locked)).toBe(true);
    expect(await counted(giulia.id)).toBe(0);
    expect(await notices(giulia.email)).toBe(1);
  });

  it("counts only the failures newer than the window", async () => {
    const giulia = await person();
    await admin.query(
      `insert into weft_auth.sign_in_failures (user_id, failed_at, check_kind)
       select $1, now() - interval '16 minutes', 'sign_in_password' from generate_series(1, 4)`,
      [giulia.id],
    );
    const [answer] = await fail(giulia, 1);
    expect(answer?.failures).toBe(1);
    expect(answer?.locked).toBe(false);
    expect(await isAccountLocked(runtime, giulia.id), "locked").toBe(false);
  });

  it("ends by itself after the lock time, and the count starts again", async () => {
    const giulia = await person();
    await fail(giulia, 5);
    await admin.query(
      `update weft_auth.account_locks
          set locked_at = now() - interval '20 minutes', locked_until = now() - interval '5 minutes'
        where user_id = $1`,
      [giulia.id],
    );
    expect(await isAccountLocked(runtime, giulia.id), "locked").toBe(false);
    const [answer] = await fail(giulia, 1);
    expect(answer?.failures).toBe(1);
    expect(answer?.locked).toBe(false);
  });

  it("holds the count across two app processes and a restart of the pool", async () => {
    const giulia = await person();
    const first = await failInAnotherProcess(giulia);
    const second = await failInAnotherProcess(giulia);
    expect([first.failures, second.failures]).toEqual([1, 2]);
    // A restart: this process's pool ends, a new one counts on.
    const before = createPool(database.urlFor(RUNTIME_ROLE));
    await fail(giulia, 1, before);
    await before.end();
    const after = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      const [fourth] = await fail(giulia, 1, after);
      expect(fourth?.failures).toBe(4);
      const fifth = await failInAnotherProcess(giulia);
      expect(fifth.locked).toBe(true);
      expect(await isAccountLocked(after, giulia.id), "locked").toBe(true);
    } finally {
      await after.end();
    }
  });

  it("counts failures sent at the same time one after the other, and locks once", async () => {
    const giulia = await person();
    const start = await signInFacts();
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, i) => refuse(i % 2 === 0 ? runtime : other, giulia.email)),
    );
    const numbers = answers
      .map((each) => each.failures)
      .filter((each): each is number => each !== null)
      .sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5]);
    expect(answers.filter((each) => each.locked).length).toBe(8);
    expect(since(start, await signInFacts())).toEqual({ facts: 12, locks: 1, other: 0 });
    expect(await notices(giulia.email)).toBe(1);
  });

  it("records a wrong password for an address without an account with the same statements, on the company", async () => {
    const giulia = await person();
    const unknown = `nobody.${randomUUID()}@example.test`;
    const start = await signInFacts();
    const answers: { failures: number | null; locked: boolean }[] = [];
    const sequences: string[] = [];
    for (const email of [giulia.email, unknown, giulia.email, unknown]) {
      const watched = await watchQueries(async () => {
        answers.push(await refuse(runtime, email));
      });
      sequences.push(watched.statements.join("\n"));
    }
    expect(
      sequences.every((each) => each === sequences[0]),
      "the same statements",
    ).toBe(true);
    expect(answers.map((each) => each.failures)).toEqual([1, 0, 2, 0]);
    expect(answers.some((each) => each.locked)).toBe(false);
    expect(since(start, await signInFacts())).toEqual({ facts: 4, locks: 0, other: 0 });
    expect(await counted(giulia.id)).toBe(2);
  });

  it("is reset by a password that opens a session, and no password opens one while it holds", async () => {
    const giulia = await person();
    await enrolled(giulia.id);
    await fail(giulia, 4);
    await session(giulia.id);
    expect(await counted(giulia.id)).toBe(0);
    await fail(giulia, 4);
    expect(await isAccountLocked(runtime, giulia.id), "locked after 4").toBe(false);
    await fail(giulia, 1);
    expect(await isAccountLocked(runtime, giulia.id), "locked after 5").toBe(true);
    let refused = "";
    try {
      await session(giulia.id);
    } catch (error) {
      refused = (error as { code?: string }).code ?? "thrown";
    }
    expect(refused).toBe(LOCKED_SQLSTATE);
    // A second-factor step from a session a password opened before the lock
    // is not refused: the lock is about guesses.
    await session(giulia.id, { full: true });
  });

  it("waits for a failure that is being counted before it opens a session, and then refuses it", async () => {
    const giulia = await person();
    await fail(giulia, 4);
    const holder = await other.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_catalog.set_config('weft.company_id', $1, true)", [company]);
      await countAsTheRegistryDoes(holder, giulia.email);
      const opening = session(giulia.id).then(
        () => "opened",
        (error: { code?: string }) => error.code ?? "thrown",
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await holder.query("commit");
      expect(await opening).toBe(LOCKED_SQLSTATE);
    } finally {
      holder.release();
    }
  });

  it("refuses when its store cannot be read or written: no answer says unlocked", async () => {
    const giulia = await person();
    await admin.query("revoke select on weft_auth.account_locks from weft_runtime");
    try {
      const fresh = createPool(database.urlFor(RUNTIME_ROLE));
      try {
        await expect(isAccountLocked(fresh, giulia.id)).rejects.toThrow();
      } finally {
        await fresh.end();
      }
    } finally {
      await admin.query("grant select on weft_auth.account_locks to weft_runtime");
    }
    await admin.query(
      "revoke execute on function weft.record_sign_in_failure(uuid, bytea, uuid, integer) from weft_runtime",
    );
    try {
      const fresh = createPool(database.urlFor(RUNTIME_ROLE));
      try {
        await expect(refuse(fresh, giulia.email)).rejects.toThrow();
      } finally {
        await fresh.end();
      }
    } finally {
      await admin.query(
        "grant execute on function weft.record_sign_in_failure(uuid, bytea, uuid, integer) to weft_runtime",
      );
    }
    // A database that does not answer at all.
    const nowhere = createPool("postgres://weft_runtime@127.0.0.1:1/none");
    try {
      await expect(isAccountLocked(nowhere, giulia.id)).rejects.toThrow();
    } finally {
      await nowhere.end();
    }
  });

  it("counts a refusal against the person and the password the sign-in read, not whoever has the address now", async () => {
    /** Runs `sql` as the admin with the triggers bypassed, as only a superuser can. */
    const bypassing = async (sql: string, params: unknown[]) => {
      await admin.query("set session_replication_role = replica");
      try {
        await admin.query(sql, params);
      } finally {
        await admin.query("set session_replication_role = origin");
      }
    };
    // A new password between the check and the count: counted for nobody.
    const giulia = await person();
    const read = await credentialVersionOf(runtime, giulia.email);
    await bypassing(
      "update weft_auth.users set credential_version = credential_version + 1 where id = $1",
      [giulia.id],
    );
    const afterNewPassword = await recordSignInFailure(runtime, company, giulia.email, read);
    // The address moved to another person between the check and the count:
    // neither the person read nor the new holder is counted.
    const luca = await person("Luca");
    const readLuca = await credentialVersionOf(runtime, luca.email);
    await bypassing("update weft_auth.users set email = $2 where id = $1", [
      luca.id,
      `moved.${luca.email}`,
    ]);
    const marco = await admin.query<{ id: string }>(
      "insert into weft_auth.users (name, email) values ('Marco', $1) returning id",
      [luca.email],
    );
    const marcoId = marco.rows[0]?.id as string;
    await admin.query(
      `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
       values ($1, $2, 'credential', 'the stored hash')`,
      [marcoId, marcoId],
    );
    const afterMove = await recordSignInFailure(runtime, company, luca.email, readLuca);
    expect([afterNewPassword.locked, afterMove.locked]).toEqual([false, false]);
    expect([await counted(giulia.id), await counted(luca.id), await counted(marcoId)]).toEqual([
      0, 0, 0,
    ]);
    // Read again, the count goes to the person who has the address now.
    await refuse(runtime, luca.email);
    expect([await counted(luca.id), await counted(marcoId)]).toEqual([0, 1]);
  });
});

describe("the budget", () => {
  it("also counts a wrong current password when changing it, and a locked account cannot change it", async () => {
    const giulia = await person();
    await enrolled(giulia.id);
    const token = await session(giulia.id, { full: true });
    await fail(giulia, 3);
    let hashed = 0;
    const hashNew = async () => {
      hashed++;
      return "a new hash";
    };
    const wrong = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: token },
      async () => false,
      hashNew,
    );
    expect(wrong).toEqual({ ok: false, reason: "password" });
    const last = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: token },
      async () => false,
      hashNew,
    );
    expect(last).toEqual({ ok: false, reason: "locked" });
    let checked = 0;
    const locked = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: token },
      async () => {
        checked++;
        return true;
      },
      hashNew,
    );
    expect(locked).toEqual({ ok: false, reason: "locked" });
    expect([checked, hashed]).toEqual([0, 0]);
    expect((await facts(giulia.id)).slice(-2)).toEqual([
      "succeeded sign_in core.password.change_refused@1",
      "succeeded sign_in core.password.change_refused@1",
    ]);
    expect(
      await keepsOnly(giulia.id, "core.password.change_refused", { locked: true }),
      "only the failure that locks keeps a body",
    ).toBe(true);
  });

  it("lets a right current password set the new one, raise the version and close every session", async () => {
    const giulia = await person();
    await enrolled(giulia.id);
    const token = await session(giulia.id, { full: true });
    await session(giulia.id);
    const changed = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: token },
      async () => true,
      async () => "the new hash",
    );
    expect(changed).toEqual({ ok: true });
    const state = await admin.query<{ version: number; sessions: number; replaced: boolean }>(
      `select u.credential_version as version,
              (select count(*)::int from weft_auth.sessions s where s.user_id = u.id) as sessions,
              (select a.password = 'the new hash' from weft_auth.accounts a where a.user_id = u.id) as replaced
         from weft_auth.users u where u.id = $1`,
      [giulia.id],
    );
    expect(state.rows[0]).toEqual({ version: 2, sessions: 0, replaced: true });
    expect((await facts(giulia.id)).at(-1)).toBe("succeeded sign_in core.password.changed@1");
  });

  it("refuses a change of password from a session that has not passed the second factor", async () => {
    const giulia = await person();
    await enrolled(giulia.id);
    const token = await session(giulia.id);
    const refused = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: token },
      async () => false,
      async () => "never",
    );
    expect(refused).toEqual({ ok: false, reason: "refused" });
    expect(await counted(giulia.id)).toBe(0);
  });

  it("also counts a wrong code while enrolling the app, and a locked account cannot enrol", async () => {
    const giulia = await person();
    const token = await session(giulia.id);
    const sessionId = (
      await admin.query<{ id: string }>("select id from weft_auth.sessions where token = $1", [
        token,
      ])
    ).rows[0]?.id as string;
    const keys = twoFactorKeys(AUTH_SECRET);
    const offer = offerEnrolment(keys, { userId: giulia.id, sessionId, account: giulia.email });
    const secret = base32Decode(offer.key.replace(/ /g, ""));
    const now = Date.now();
    // A code of the right shape that is not the app's code now.
    const right = new Set([-1, 0, 1].map((offset) => totpCode(secret, totpStep(now) + offset)));
    let wrongCode = "000000";
    for (let n = 0; right.has(wrongCode); n++) wrongCode = String(n).padStart(6, "0");
    await fail(giulia, 3);
    const enrol = (code: string) =>
      enrolTwoFactor(
        runtime,
        company,
        keys,
        { userId: giulia.id, sessionId, sessionToken: token, ticket: offer.ticket, code },
        now,
      );
    const wrong = await enrol(wrongCode);
    expect(wrong).toEqual({ ok: false, reason: "code" });
    const last = await enrol(wrongCode);
    expect(last).toEqual({ ok: false, reason: "blocked" });
    const rightCode = totpCode(secret, totpStep(now));
    const blocked = await enrol(rightCode);
    expect(blocked).toEqual({ ok: false, reason: "blocked" });
    const state = await admin.query<{ enrolled: boolean }>(
      "select two_factor_enabled as enrolled from weft_auth.users where id = $1",
      [giulia.id],
    );
    expect(state.rows[0]?.enrolled).toBe(false);
    expect((await facts(giulia.id)).slice(-2)).toEqual([
      "succeeded sign_in core.two_factor.enrolment_refused@1",
      "succeeded sign_in core.two_factor.enrolment_refused@1",
    ]);
  });
});

describe("a change of password", () => {
  it("keeps the same recent window in the app and in the database", async () => {
    const window = await admin.query<{ minutes: number }>(
      "select (extract(epoch from weft_auth.recent_second_factor()) / 60)::int as minutes",
    );
    expect(window.rows[0]?.minutes === RECENT_SECOND_FACTOR_MINUTES, "equal").toBe(true);
  });

  it("needs a session that passed the second factor recently, and the database checks it again", async () => {
    const giulia = await person();
    await enrolled(giulia.id);
    const old = await session(giulia.id, {
      full: true,
      passedMinutesAgo: RECENT_SECOND_FACTOR_MINUTES + 1,
    });
    let checked = 0;
    const stale = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: old },
      async () => {
        checked++;
        return false;
      },
      async () => "never",
    );
    expect(stale).toEqual({ ok: false, reason: "stale" });
    expect(checked, "the current password is not checked").toBe(0);
    expect(await counted(giulia.id)).toBe(0);
    // A session that stops being recent between the check of the app and the
    // action: the action refuses it, and the password stays.
    const recent = await session(giulia.id, { full: true });
    const late = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: recent },
      async () => {
        await agePassed(recent, RECENT_SECOND_FACTOR_MINUTES + 1);
        return true;
      },
      async () => "the new hash",
    );
    expect(late).toEqual({ ok: false, reason: "stale" });
    const kept = await admin.query<{ kept: boolean }>(
      `select a.password = 'the stored hash' as kept
         from weft_auth.accounts a where a.user_id = $1`,
      [giulia.id],
    );
    expect(kept.rows[0]?.kept, "the password stays").toBe(true);
    expect((await facts(giulia.id)).at(-1)).toBe("failed sign_in core.password.changed@1");
    // A wrong current password from a stale session is not counted either.
    const wrongLate = await changePassword(
      runtime,
      company,
      { userId: giulia.id, sessionToken: recent },
      async () => false,
      async () => "never",
    );
    expect(wrongLate).toEqual({ ok: false, reason: "stale" });
    expect(await counted(giulia.id)).toBe(0);
  });

  it("lets one of two changes sent at once from two sessions win; the other refuses cleanly, with no deadlock", async () => {
    for (let round = 0; round < 3; round++) {
      const giulia = await person();
      await enrolled(giulia.id);
      const first = await session(giulia.id, { full: true });
      const second = await session(giulia.id, { full: true });
      // Both reach the action together: each hashes only once the other has too.
      let arrived = 0;
      let release = () => {};
      const both = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hashNew = async () => {
        arrived++;
        if (arrived === 2) release();
        await both;
        return `the new hash ${arrived}`;
      };
      let results: Awaited<ReturnType<typeof changePassword>>[] = [];
      const watched = await watchQueries(async () => {
        results = await Promise.all([
          changePassword(
            runtime,
            company,
            { userId: giulia.id, sessionToken: first },
            async () => true,
            hashNew,
          ).finally(release),
          changePassword(
            other,
            company,
            { userId: giulia.id, sessionToken: second },
            async () => true,
            hashNew,
          ).finally(release),
        ]);
      });
      expect(watched.codes.includes("40P01"), "no deadlock").toBe(false);
      expect(results.map((each) => (each.ok ? "ok" : each.reason)).sort()).toEqual([
        "ok",
        "refused",
      ]);
      const state = await admin.query<{ version: number; sessions: number }>(
        `select u.credential_version as version,
                (select count(*)::int from weft_auth.sessions s where s.user_id = u.id) as sessions
           from weft_auth.users u where u.id = $1`,
        [giulia.id],
      );
      expect(state.rows[0]).toEqual({ version: 2, sessions: 0 });
      expect((await facts(giulia.id)).sort()).toEqual([
        "failed sign_in core.password.changed@1",
        "succeeded sign_in core.password.changed@1",
      ]);
    }
  });

  it("checks the session and its second factor again once it holds the person, for a right and a wrong password", async () => {
    // Four changes that wait for their person's row; meanwhile the second
    // factor of two sessions stops being recent and two sessions expire.
    const people = [await person(), await person(), await person(), await person()];
    for (const each of people) await enrolled(each.id);
    const nearlyStale = (who: Person) =>
      session(who.id, { full: true, passedSecondsAgo: RECENT_SECOND_FACTOR_MINUTES * 60 - 3 });
    const shortLived = (who: Person) => session(who.id, { full: true, expiresInSeconds: 3 });
    const [a, b, c, d] = people as [Person, Person, Person, Person];
    const tokens = [
      await nearlyStale(a),
      await nearlyStale(b),
      await shortLived(c),
      await shortLived(d),
    ];
    const right = [true, false, true, false];
    const holder = await database.connect("admin");
    let results: Awaited<ReturnType<typeof changePassword>>[] = [];
    let waited = 0;
    try {
      await holder.query("begin");
      await holder.query("select 1 from weft_auth.users where id = any($1::uuid[]) for update", [
        people.map((each) => each.id),
      ]);
      const changes = people.map((each, i) =>
        changePassword(
          runtime,
          company,
          { userId: each.id, sessionToken: tokens[i] as string },
          async () => right[i] as boolean,
          async () => "the new hash",
        ),
      );
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const blocked = await admin.query<{ n: number }>(
          `select count(*)::int as n from pg_catalog.pg_stat_activity
            where datname = pg_catalog.current_database() and wait_event_type = 'Lock'`,
        );
        waited = Math.max(waited, blocked.rows[0]?.n ?? 0);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await holder.query("commit");
      results = await Promise.all(changes);
    } finally {
      await holder.end();
    }
    expect(waited, "all four waited for the person").toBe(4);
    // A second factor no longer recent is "stale"; an expired session is refused.
    expect(results.map((each) => (each.ok ? "ok" : each.reason))).toEqual([
      "stale",
      "stale",
      "refused",
      "refused",
    ]);
    const state = await admin.query<{ kept: number; failures: number }>(
      `select count(*) filter (where a.password = 'the stored hash')::int as kept,
              (select count(*)::int from weft_auth.sign_in_failures f
                where f.user_id = any($1::uuid[])) as failures
         from weft_auth.accounts a where a.user_id = any($1::uuid[])`,
      [people.map((each) => each.id)],
    );
    expect(state.rows[0]).toEqual({ kept: 4, failures: 0 });
  }, 20_000);
});

describe("the writes of the lock", () => {
  it("are refused outside an admitted call of their action, also with the owner's own session", async () => {
    const giulia = await person();
    await fail(giulia, 5);
    const codes: string[] = [];
    for (const [statement, params] of [
      [
        "select * from weft.record_sign_in_failure(gen_random_uuid(), $1, null, null)",
        [hashOf(giulia.email)],
      ],
      [
        "select * from weft.record_secret_failure(gen_random_uuid(), $1, 'change_password', 'no session')",
        [giulia.id],
      ],
      ["select weft.unlock_account(gen_random_uuid(), $1, $2)", [ownerToken, giulia.id]],
      [
        "select * from weft.change_lockout_settings(gen_random_uuid(), $1, 3, 10, 30)",
        [ownerToken],
      ],
      [
        "select weft.request_password_reset(gen_random_uuid(), $1, 'it', $2)",
        [hashOf(giulia.email), LINK_BASE],
      ],
    ] as const) {
      codes.push(
        await outcomeOf(() =>
          withCompany(runtime, company, (client) => client.query(statement, [...params])),
        ),
      );
    }
    expect(codes).toEqual(["42501", "42501", "42501", "42501", "42501"]);
    // The owner's own functions (S10), with the owner's proven session.
    const owners: string[] = [];
    for (const statement of [
      "select weft.unlock_person_account(gen_random_uuid(), $1)",
      "select * from weft.change_person_lockout_settings(gen_random_uuid(), 3, 10, 30)",
    ]) {
      owners.push(
        await outcomeOf(() =>
          provedAs(marco, (client) =>
            client.query(statement, statement.includes("$1") ? [giulia.id] : []),
          ),
        ),
      );
    }
    expect(owners).toEqual(["42501", "42501"]);
    expect(await isAccountLocked(runtime, giulia.id), "still locked").toBe(true);
    expect(await readLockoutSettings(runtime)).toEqual(LOCKOUT_DEFAULTS);
  });

  it("are refused inside a call of another action, or of another target", async () => {
    const giulia = await person();
    const luca = await person("Luca");
    await fail(giulia, 5);
    const call = await personCall(marco, "core.account.unlocked@2", {
      kind: "user",
      id: luca.id,
    });
    const codes = [
      await outcomeOf(() =>
        provedAs(marco, (client) =>
          client.query("select weft.unlock_person_account($1, $2)", [call, giulia.id]),
        ),
      ),
      await outcomeOf(() =>
        withCompany(runtime, company, (client) =>
          client.query(
            "select * from weft.record_secret_failure($1, $2, 'change_password', 'none')",
            [call, luca.id],
          ),
        ),
      ),
    ];
    expect(codes).toEqual(["42501", "42501"]);
    expect(await isAccountLocked(runtime, giulia.id), "still locked").toBe(true);
  });

  it("do not commit without the fact of their call", async () => {
    const giulia = await person();
    await fail(giulia, 4);
    const client = await other.connect();
    let commit = "";
    try {
      await client.query("begin");
      await client.query("select pg_catalog.set_config('weft.company_id', $1, true)", [company]);
      const call = randomUUID();
      await client.query(
        `select weft.open_action_attempt($1, 'system', 'sign_in', 'web',
                                         'core.sign_in.password_refused', 1, 'company', $2,
                                         'lockout-test', 60)`,
        [call, company],
      );
      const counted5 = await client.query<{ locked: boolean }>(
        "select locked from weft.record_sign_in_failure($1, $2, $3, $4)",
        [call, hashOf(giulia.email), giulia.id, await versionOf(giulia.id)],
      );
      expect(counted5.rows[0]?.locked, "the fifth failure locks, inside the transaction").toBe(
        true,
      );
      commit = await outcomeOf(() => client.query("commit"));
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
    expect(commit).toBe("42501");
    expect(await isAccountLocked(runtime, giulia.id), "locked").toBe(false);
    expect(await counted(giulia.id)).toBe(4);
    expect(await notices(giulia.email)).toBe(0);
    // The thresholds, the same way.
    const settingsCall = randomUUID();
    const changed = await outcomeOf(() =>
      provedAs(marco, async (each) => {
        await each.query(
          `select weft.open_person_attempt($1, 'web', 'core.lockout.settings_changed', 2,
                                           'company', $2, 'lockout-test', 60)`,
          [settingsCall, company],
        );
        await each.query("select * from weft.change_person_lockout_settings($1, 3, 10, 30)", [
          settingsCall,
        ]);
      }),
    );
    expect(changed === "committed", "committed").toBe(false);
    expect(await readLockoutSettings(runtime)).toEqual(LOCKOUT_DEFAULTS);
  });

  /**
   * Opens, in one transaction on its own connection, a call of `action` by
   * `actor` on `target` and hands it to `work`; rolls back unless `work`
   * commits. Returns what `work` returns.
   */
  async function inOneCall<T>(
    call: {
      action: string;
      actor: string | WebActor;
      target: { kind: string; id: string };
    },
    work: (client: pg.PoolClient, id: string) => Promise<T>,
  ): Promise<T> {
    // A person's call runs as the business role, which proves the person first.
    const person = typeof call.actor === "string" ? undefined : call.actor;
    const client = await (person === undefined ? other : business).connect();
    try {
      await client.query("begin");
      await client.query("select pg_catalog.set_config('weft.company_id', $1, true)", [company]);
      const id = randomUUID();
      const [actionId, version] = call.action.split("@");
      if (person === undefined) {
        await client.query(
          `select weft.open_action_attempt($1, 'system', $2, 'web', $3, $4, $5, $6, 'lockout-test', 60)`,
          [id, call.actor, actionId, Number(version), call.target.kind, call.target.id],
        );
      } else {
        await client.query("select weft.prove_session($1)", [person.credential.session]);
        await client.query(
          "select weft.open_person_attempt($1, 'web', $2, $3, $4, $5, 'lockout-test', 60)",
          [id, actionId, Number(version), call.target.kind, call.target.id],
        );
      }
      return await work(client, id);
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  }

  /** The SQLSTATE of one statement inside a savepoint, or "ran"; the transaction goes on. */
  async function attempt(client: pg.PoolClient, sql: string, params: unknown[]): Promise<string> {
    await client.query("savepoint each");
    try {
      await client.query(sql, params);
      await client.query("release savepoint each");
      return "ran";
    } catch (error) {
      await client.query("rollback to savepoint each");
      return (error as { code?: string }).code ?? "thrown";
    }
  }

  it("record the owner's success only with the change of the lock its call made, and only with the body the database built", async () => {
    const giulia = await person();
    const locked = await person("Luca");
    await fail(locked, 5);
    // Opens marco's call of `action`@2 on `target`, runs `effect` inside it,
    // then records the call as succeeded with `body`, in one transaction.
    const succeeded = (
      action: string,
      target: { kind: string; id: string },
      effect: (client: pg.PoolClient, call: string) => Promise<unknown>,
      body: unknown,
    ) => {
      const call = randomUUID();
      return outcomeOf(() =>
        provedAs(marco, async (client) => {
          await client.query(
            "select weft.open_person_attempt($1, 'web', $2, 2, $3, $4, 'lockout-test', 60)",
            [call, action, target.kind, target.id],
          );
          await effect(client, call);
          await client.query("select weft.finish_person_call($1, $2)", [
            call,
            body === null ? null : JSON.stringify(body),
          ]);
        }),
      );
    };
    const nothing = async () => undefined;
    const thresholds = { kind: "company", id: company };
    const changed = {
      before: LOCKOUT_DEFAULTS,
      after: { maxFailures: 3, windowMinutes: 10, lockMinutes: 30 },
    };
    const outcomes = [
      // An unlock with no write at all.
      await succeeded("core.account.unlocked", { kind: "user", id: giulia.id }, nothing, null),
      // An unlock of an account that is not locked: the write found nothing to lift.
      await succeeded(
        "core.account.unlocked",
        { kind: "user", id: giulia.id },
        (client, call) =>
          client.query("select weft.unlock_person_account($1, $2)", [call, giulia.id]),
        null,
      ),
      // New thresholds with no write at all.
      await succeeded("core.lockout.settings_changed", thresholds, nothing, changed),
      // New thresholds whose fact keeps values the change did not write.
      await succeeded(
        "core.lockout.settings_changed",
        thresholds,
        (client, call) =>
          client.query("select * from weft.change_person_lockout_settings($1, 3, 10, 30)", [call]),
        { ...changed, after: { maxFailures: 9, windowMinutes: 10, lockMinutes: 30 } },
      ),
    ];
    expect(outcomes).toEqual(["42501", "42501", "42501", "42501"]);
    expect(await facts(giulia.id), "no fact names the account").toEqual([]);
    expect(await readLockoutSettings(runtime)).toEqual(LOCKOUT_DEFAULTS);
    // The calls that made their change, with the body the database built, commit.
    expect(
      await succeeded(
        "core.account.unlocked",
        { kind: "user", id: locked.id },
        (client, call) =>
          client.query("select weft.unlock_person_account($1, $2)", [call, locked.id]),
        null,
      ),
    ).toBe("committed");
    expect(await isAccountLocked(runtime, locked.id), "unlocked").toBe(false);
    expect(
      await succeeded(
        "core.lockout.settings_changed",
        thresholds,
        (client, call) =>
          client.query("select * from weft.change_person_lockout_settings($1, 3, 10, 30)", [call]),
        changed,
      ),
    ).toBe("committed");
    expect(await readLockoutSettings(runtime)).toEqual(changed.after);
    await changeLockoutSettings(business, company, { actor: marco, ...LOCKOUT_DEFAULTS });
    expect(await readLockoutSettings(runtime)).toEqual(LOCKOUT_DEFAULTS);
  });

  it("make one change for one call: a second write under the same call is refused, for every function", async () => {
    const giulia = await person();
    await fail(giulia, 5);
    const luca = await person("Luca");
    await enrolled(luca.id);
    const full = await session(luca.id, { full: true });
    const version = await versionOf(luca.id);
    const cases = [
      {
        call: {
          action: "core.sign_in.password_refused@1",
          actor: "sign_in",
          target: { kind: "company", id: company },
        },
        sql: "select * from weft.record_sign_in_failure($1, $2, $3, $4)",
        params: [hashOf(luca.email), luca.id, version],
      },
      {
        call: {
          action: "core.password.change_refused@1",
          actor: "sign_in",
          target: { kind: "user", id: luca.id },
        },
        sql: "select * from weft.record_secret_failure($1, $2, 'change_password', $3)",
        params: [luca.id, full],
      },
      {
        call: {
          action: "core.account.unlocked@2",
          actor: marco,
          target: { kind: "user", id: giulia.id },
        },
        sql: "select weft.unlock_person_account($1, $2)",
        params: [giulia.id],
      },
      {
        call: {
          action: "core.lockout.settings_changed@2",
          actor: marco,
          target: { kind: "company", id: company },
        },
        sql: "select * from weft.change_person_lockout_settings($1, 5, 15, 15)",
        params: [],
      },
      {
        call: {
          action: "core.password_reset.requested@2",
          actor: "sign_in",
          target: { kind: "company", id: company },
        },
        sql: "select weft.request_password_reset($1, $2, 'it', $3)",
        params: [hashOf(luca.email), LINK_BASE],
      },
    ];
    const outcomes: string[] = [];
    for (const each of cases) {
      outcomes.push(
        await inOneCall(each.call, async (client, id) => {
          const first = await attempt(client, each.sql, [id, ...each.params]);
          const second = await attempt(client, each.sql, [id, ...each.params]);
          return `${first} ${second}`;
        }),
      );
    }
    expect(outcomes).toEqual(Array(cases.length).fill("ran 42501"));
    expect(await counted(luca.id)).toBe(0);
    expect(await isAccountLocked(runtime, giulia.id), "still locked").toBe(true);
  });

  it("are not covered by a fact committed before them, nor by a fact with the attempt left pending", async () => {
    const giulia = await person();
    const call = {
      action: "core.sign_in.password_refused@1",
      actor: "sign_in",
      target: { kind: "company", id: company },
    };
    const record = (client: pg.PoolClient, id: string) =>
      client.query(
        `select weft.record_action($1, 'succeeded', 'system', 'sign_in', 'web',
                                   'core.sign_in.password_refused', 1, 'company', $2, null)`,
        [id, company],
      );
    const count = (client: pg.PoolClient, id: string) =>
      client.query("select * from weft.record_sign_in_failure($1, $2, $3, $4)", [
        id,
        hashOf(giulia.email),
        giulia.id,
        1,
      ]);
    // A fact committed first, its attempt still pending: no write may follow it.
    const early = await inOneCall(call, async (client, id) => {
      await record(client, id);
      await client.query("commit");
      await client.query("begin");
      await client.query("select pg_catalog.set_config('weft.company_id', $1, true)", [company]);
      return attempt(client, "select * from weft.record_sign_in_failure($1, $2, $3, $4)", [
        id,
        hashOf(giulia.email),
        giulia.id,
        1,
      ]);
    });
    // The fact in the same transaction, but the attempt not closed.
    const pending = await inOneCall(call, async (client, id) => {
      await count(client, id);
      await record(client, id);
      return outcomeOf(() => client.query("commit"));
    });
    // Checked early, before the attempt closes: refused, and the check does
    // not go away for a later write.
    const immediate = await inOneCall(call, async (client, id) => {
      await count(client, id);
      await record(client, id);
      return outcomeOf(() => client.query("set constraints all immediate"));
    });
    // Closed in the same transaction and checked early: it passes, and no
    // second write follows under the same call.
    const closed = await inOneCall(call, async (client, id) => {
      await count(client, id);
      await record(client, id);
      await client.query("select weft.close_action_attempt($1)", [id]);
      await client.query("set constraints all immediate");
      return attempt(client, "select * from weft.record_sign_in_failure($1, $2, $3, $4)", [
        id,
        hashOf(giulia.email),
        giulia.id,
        1,
      ]);
    });
    expect([early, pending, immediate, closed]).toEqual(["42501", "42501", "42501", "42501"]);
    expect(await counted(giulia.id)).toBe(0);
  });

  /** Waits until `n` statements of this database wait for a lock (at most `ms`); returns whether they did. */
  async function untilWaiting(n: number, ms = 3000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const blocked = await admin.query<{ n: number }>(
        `select count(*)::int as n from pg_catalog.pg_stat_activity
          where datname = pg_catalog.current_database() and wait_event_type = 'Lock'`,
      );
      if ((blocked.rows[0]?.n ?? 0) >= n) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  it("commit a fact and a close written inside a released savepoint, and not those of a savepoint rolled back or of another transaction", async () => {
    const giulia = await person();
    const call = {
      action: "core.sign_in.password_refused@1",
      actor: "sign_in",
      target: { kind: "company", id: company },
    };
    const record = (client: pg.PoolClient, id: string) =>
      client.query(
        `select weft.record_action($1, 'succeeded', 'system', 'sign_in', 'web',
                                   'core.sign_in.password_refused', 1, 'company', $2, null)`,
        [id, company],
      );
    const count = (client: pg.PoolClient, id: string) =>
      client.query("select * from weft.record_sign_in_failure($1, $2, $3, $4)", [
        id,
        hashOf(giulia.email),
        giulia.id,
        1,
      ]);
    const close = (client: pg.PoolClient, id: string) =>
      client.query("select weft.close_action_attempt($1)", [id]);
    // The write, its fact and the close inside a savepoint that is released.
    const released = await inOneCall(call, async (client, id) => {
      await client.query("savepoint work");
      await count(client, id);
      await record(client, id);
      await close(client, id);
      await client.query("release savepoint work");
      return outcomeOf(() => client.query("commit"));
    });
    // The fact and the close inside a savepoint rolled back: the write is left alone.
    const rolledBack = await inOneCall(call, async (client, id) => {
      await count(client, id);
      await client.query("savepoint work");
      await record(client, id);
      await close(client, id);
      await client.query("rollback to savepoint work");
      return outcomeOf(() => client.query("commit"));
    });
    // The fact written and committed by another transaction after the write.
    const elsewhere = await inOneCall(call, async (client, id) => {
      await count(client, id);
      await withCompany(runtime, company, (each) => record(each, id));
      await close(client, id);
      return outcomeOf(() => client.query("commit"));
    });
    expect([released, rolledBack, elsewhere]).toEqual(["committed", "42501", "42501"]);
    expect(await counted(giulia.id)).toBe(1);
  });

  it("refuse a call whose lease runs out while the write waits for its attempt", async () => {
    const giulia = await person();
    const id = randomUUID();
    await withCompany(runtime, company, (client) =>
      client.query(
        `select weft.open_action_attempt($1, 'system', 'sign_in', 'web',
                                         'core.sign_in.password_refused', 1, 'company', $2,
                                         'lockout-test', 2)`,
        [id, company],
      ),
    );
    const holder = await database.connect("admin");
    const client = await other.connect();
    let outcome = "";
    let waited = false;
    try {
      // The attempt's row is held, and not changed, until its lease has run out.
      await holder.query("begin");
      await holder.query("select 1 from weft.action_attempts where id = $1 for update", [id]);
      await client.query("begin");
      await client.query("select pg_catalog.set_config('weft.company_id', $1, true)", [company]);
      const writing = attempt(client, "select * from weft.record_sign_in_failure($1, $2, $3, $4)", [
        id,
        hashOf(giulia.email),
        giulia.id,
        1,
      ]);
      waited = await untilWaiting(1);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await holder.query("commit");
      outcome = await writing;
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
      await holder.end();
    }
    expect(waited, "the write waited for the attempt").toBe(true);
    expect(outcome).toBe("42501");
    expect(await counted(giulia.id)).toBe(0);
  }, 15_000);

  it("count a wrong secret only while the session that sent it, locked by the function, is open and in the state its check needs", async () => {
    const luca = await person("Luca");
    await enrolled(luca.id);
    const marco = await person("Marco");
    const changeCall = {
      action: "core.password.change_refused@1",
      actor: "sign_in",
      target: { kind: "user", id: luca.id },
    };
    const enrolCall = (userId: string) => ({
      action: "core.two_factor.enrolment_refused@1",
      actor: "sign_in",
      target: { kind: "user", id: userId },
    });
    const secret = "select * from weft.record_secret_failure($1, $2, $3, $4)";
    // A sign-out that closes the session while the function waits for it.
    const closing = await session(luca.id, { full: true });
    const holder = await database.connect("admin");
    let waited = false;
    let signedOut = "";
    try {
      await holder.query("begin");
      await holder.query("delete from weft_auth.sessions where token = $1", [closing]);
      signedOut = await inOneCall(changeCall, async (client, id) => {
        const writing = attempt(client, secret, [id, luca.id, "change_password", closing]);
        waited = await untilWaiting(1);
        await holder.query("commit");
        return writing;
      });
    } finally {
      await holder.end();
    }
    // Enrolling the app from a session that has passed the second factor
    // already, and, for comparison, from a restricted one.
    const full = await session(luca.id, { full: true });
    const fromFull = await inOneCall(enrolCall(luca.id), (client, id) =>
      attempt(client, secret, [id, luca.id, "enrolment_code", full]),
    );
    const restricted = await session(marco.id);
    const fromRestricted = await inOneCall(enrolCall(marco.id), (client, id) =>
      attempt(client, secret, [id, marco.id, "enrolment_code", restricted]),
    );
    expect(waited, "the function waited for the session").toBe(true);
    expect([signedOut, fromFull, fromRestricted]).toEqual(["42501", "42501", "ran"]);
    expect([await counted(luca.id), await counted(marco.id)]).toEqual([0, 0]);
  }, 15_000);

  it("check the owner's session again after waiting for the account", async () => {
    const giulia = await person();
    await fail(giulia, 5);
    // A session of the owner that expires while the unlock waits.
    const shortLived = await session(owner.id, { full: true, expiresInSeconds: 2 });
    const holder = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query("select 1 from weft_auth.users where id = $1 for update", [giulia.id]);
      const unlocking = unlockAccount(business, company, {
        actor: asPerson(owner.id, shortLived),
        userId: giulia.id,
      });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await holder.query("commit");
      expect(await unlocking, "unlocked").toBe(false);
    } finally {
      await holder.end();
    }
    expect(await isAccountLocked(runtime, giulia.id), "still locked").toBe(true);
  });
});

describe("the owner", () => {
  it("is a person whose roles update the lock: the install code's owner, not a person without a grant", async () => {
    const { actor: giulia } = await signedIn("Giulia");
    expect(await isCompanyOwner(business, company, marco), "owner").toBe(true);
    expect(await isCompanyOwner(business, company, giulia), "not owner").toBe(false);
    expect(
      await isCompanyOwner(business, company, asPerson(owner.id, "no such session")),
      "no session",
    ).toBe(false);
  });

  it("unlocks an account and clears its count, with a fact; nobody else can, and an open account is not unlocked", async () => {
    const giulia = await person();
    const { actor: luca } = await signedIn("Luca");
    const restrictedOwner = asPerson(owner.id, await session(owner.id));
    await fail(giulia, 5);
    expect(
      (await lockedAccounts(business, company, marco)).some((each) => each.userId === giulia.id),
      "listed",
    ).toBe(true);
    expect(
      await lockedAccounts(business, company, luca),
      "nothing for a person without a grant",
    ).toEqual([]);
    const tries = [
      await unlockAccount(business, company, { actor: luca, userId: giulia.id }),
      await unlockAccount(business, company, { actor: restrictedOwner, userId: giulia.id }),
      await unlockAccount(business, company, {
        actor: asPerson(owner.id, "no such session"),
        userId: giulia.id,
      }),
    ];
    expect(tries).toEqual([false, false, false]);
    expect(await isAccountLocked(runtime, giulia.id), "still locked").toBe(true);
    expect(await facts(giulia.id), "a refused person leaves no fact").toEqual([]);
    expect(await unlockAccount(business, company, { actor: marco, userId: giulia.id })).toBe(true);
    expect(await isAccountLocked(runtime, giulia.id), "locked").toBe(false);
    expect(await counted(giulia.id)).toBe(0);
    expect(await unlockAccount(business, company, { actor: marco, userId: giulia.id })).toBe(false);
    expect(await facts(giulia.id)).toEqual([
      `succeeded ${owner.id} core.account.unlocked@2`,
      `failed ${owner.id} core.account.unlocked@2`,
    ]);
    // After the unlock the count starts again.
    const [next] = await fail(giulia, 1);
    expect(next?.failures).toBe(1);
  });

  it("is whoever holds the role owner, and nobody once the role is taken away", async () => {
    const { who: luca, actor: lucaActor } = await signedIn("Luca");
    const giulia = await person();
    await fail(giulia, 5);
    expect(await isCompanyOwner(business, company, lucaActor), "before the role").toBe(false);
    const ownerRole = (await readRoles(business, company, marco)).find(
      (role) => role.readyKey === "owner",
    )?.id as string;
    await setPersonRoles(business, company, marco, luca.id, [ownerRole]);
    try {
      expect(await isCompanyOwner(business, company, lucaActor), "with the role").toBe(true);
      expect(await unlockAccount(business, company, { actor: lucaActor, userId: giulia.id })).toBe(
        true,
      );
      expect(await facts(giulia.id)).toEqual([`succeeded ${luca.id} core.account.unlocked@2`]);
    } finally {
      await setPersonRoles(business, company, marco, luca.id, []);
    }
    await fail(giulia, 5);
    expect(await isCompanyOwner(business, company, lucaActor), "after the role").toBe(false);
    expect(await unlockAccount(business, company, { actor: lucaActor, userId: giulia.id })).toBe(
      false,
    );
    expect(await isAccountLocked(runtime, giulia.id), "still locked").toBe(true);
  });

  it("changes the thresholds within their bounds, with a fact that keeps the values before and after", async () => {
    // Facts of earlier tests on the thresholds are not this test's.
    const since = (await admin.query<{ now: Date }>("select pg_catalog.clock_timestamp() as now"))
      .rows[0]?.now;
    const { actor: luca } = await signedIn("Luca");
    expect(await lockoutSettingsFor(business, company, marco)).toEqual(LOCKOUT_DEFAULTS);
    let unread = "";
    try {
      await lockoutSettingsFor(business, company, luca);
    } catch (error) {
      unread = (error as { code?: string }).code ?? "thrown";
    }
    expect(unread, "a person without a grant does not read them").toBe("42501");
    const outside = [
      { maxFailures: 2, windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: 11, windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: 5, windowMinutes: 4, lockMinutes: 15 },
      { maxFailures: 5, windowMinutes: 61, lockMinutes: 15 },
      { maxFailures: 5, windowMinutes: 15, lockMinutes: 4 },
      { maxFailures: 5, windowMinutes: 15, lockMinutes: 61 },
      { maxFailures: 4.5, windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: "5", windowMinutes: 15, lockMinutes: 15 },
    ];
    for (const values of outside) {
      expect(await changeLockoutSettings(business, company, { actor: marco, ...values })).toEqual({
        ok: false,
        reason: "bounds",
      });
    }
    expect(
      await changeLockoutSettings(business, company, {
        actor: luca,
        maxFailures: 3,
        windowMinutes: 10,
        lockMinutes: 30,
      }),
    ).toEqual({ ok: false, reason: "refused" });
    expect(await readLockoutSettings(runtime)).toEqual(LOCKOUT_DEFAULTS);
    expect(
      await changeLockoutSettings(business, company, {
        actor: marco,
        maxFailures: 3,
        windowMinutes: 10,
        lockMinutes: 30,
      }),
    ).toEqual({ ok: true });
    expect(await readLockoutSettings(runtime)).toEqual({
      maxFailures: 3,
      windowMinutes: 10,
      lockMinutes: 30,
    });
    const kept = await admin.query<{ only: boolean }>(
      `select count(*) = 1 and bool_and(c.body = $2::jsonb) as only
         from weft.audit_facts f
         join weft.audit_content c on c.company_id = f.company_id and c.fact_id = f.id
        where f.target_id = $1 and f.action_id = 'core.lockout.settings_changed'
          and f.occurred_at >= $3`,
      [
        company,
        JSON.stringify({
          before: { maxFailures: 5, windowMinutes: 15, lockMinutes: 15 },
          after: { maxFailures: 3, windowMinutes: 10, lockMinutes: 30 },
        }),
        since,
      ],
    );
    expect(kept.rows[0]?.only, "one fact keeps the values before and after").toBe(true);
    // The log keeps the body, with its expiry; the call's receipt keeps only
    // its marks, no copy of the values.
    const receipt = await admin.query<{ marks_only: boolean }>(
      `select count(*) = 1
              and bool_and(w.effect_body is null and w.effect_made and w.fact_xact is not null
                           and c.expires_at is not null) as marks_only
         from weft.audit_facts f
         join weft.audit_content c on c.company_id = f.company_id and c.fact_id = f.id
         join weft_auth.audited_writes w on w.call_id = f.id
        where f.target_id = $1 and f.action_id = 'core.lockout.settings_changed'
          and f.occurred_at >= $2`,
      [company, since],
    );
    expect(receipt.rows[0]?.marks_only, "the receipt keeps no copy of the body").toBe(true);
    // The database keeps the bounds too.
    let refused = "";
    try {
      await admin.query("update weft_auth.lockout_settings set max_failures = 100");
    } catch (error) {
      refused = (error as { code?: string }).code ?? "thrown";
    }
    expect(refused).toBe("23514");
    // Three failures now lock, for thirty minutes.
    const giulia = await person();
    const answers = await fail(giulia, 3);
    expect(answers.map((each) => each.locked)).toEqual([false, false, true]);
    const lock = await admin.query<{ minutes: number }>(
      `select extract(epoch from locked_until - locked_at)::int / 60 as minutes
         from weft_auth.account_locks where user_id = $1`,
      [giulia.id],
    );
    expect(lock.rows[0]?.minutes).toBe(30);
    expect(await lockoutSettingsFor(business, company, marco)).toEqual({
      maxFailures: 3,
      windowMinutes: 10,
      lockMinutes: 30,
    });
    await changeLockoutSettings(business, company, { actor: marco, ...LOCKOUT_DEFAULTS });
    expect(await readLockoutSettings(runtime)).toEqual(LOCKOUT_DEFAULTS);
  });

  it("keeps the actions of S09 that ran as owner_settings for their facts only: no new call of them is admitted, an open one still ends failed", async () => {
    const giulia = await person();
    const historical: [string, string, string][] = [
      ["core.account.unlocked", "user", giulia.id],
      ["core.lockout.settings_changed", "company", company],
    ];
    const codes: string[] = [];
    for (const [action, kind, target] of historical) {
      for (const statement of [
        "select weft.admit_action('system', 'owner_settings', $1, 1, $2, $3)",
        `select weft.open_action_attempt(gen_random_uuid(), 'system', 'owner_settings', 'web',
                                         $1, 1, $2, $3, 'lockout-test', 60)`,
        `select weft.record_action(gen_random_uuid(), 'succeeded', 'system', 'owner_settings', 'web',
                                   $1, 1, $2, $3, null)`,
      ]) {
        codes.push(
          await outcomeOf(() =>
            withCompany(runtime, company, (client) =>
              client.query(statement, [action, kind, target]),
            ),
          ),
        );
      }
    }
    expect(codes).toEqual(Array(6).fill("42501"));
    // The other calls of the system stay admitted.
    const admitted: string[] = [];
    for (const [actor, action, kind, target] of [
      ["sign_in", "core.sign_in.password_refused", "company", company],
      ["sign_in", "core.password.changed", "user", giulia.id],
      ["installer", "core.install_code.issued", "company", company],
    ] as const) {
      admitted.push(
        await outcomeOf(() =>
          withCompany(runtime, company, (client) =>
            client.query("select weft.admit_action('system', $1, $2, 1, $3, $4)", [
              actor,
              action,
              kind,
              target,
            ]),
          ),
        ),
      );
    }
    expect(admitted).toEqual(["committed", "committed", "committed"]);
    // A call of @1 left open before the upgrade is still recorded, as failed.
    const open = randomUUID();
    await admin.query(
      `insert into weft.action_attempts
         (company_id, id, actor_kind, actor_name, via, action_id, action_version, target_kind,
          target_id, state, lease_owner, lease_expires_at)
       values ($1, $2, 'system', 'owner_settings', 'web', 'core.account.unlocked', 1, 'user', $3,
               'pending', 'lockout-test', now() + interval '1 minute')`,
      [company, open, giulia.id],
    );
    const ended = await withCompany(runtime, company, (client) =>
      client.query<{ outcome: string }>("select weft.reconcile_action_attempt($1) as outcome", [
        open,
      ]),
    );
    expect(ended.rows[0]?.outcome).toBe("failed");
    expect(await facts(giulia.id)).toEqual(["failed owner_settings core.account.unlocked@1"]);
  });

  it("is the only one whose session the database accepts for these changes, also when the app is bypassed", async () => {
    const { actor: luca } = await signedIn("Luca");
    const giulia = await person();
    await fail(giulia, 5);
    // The functions of S09 took the owner's token on the runtime role; since
    // 0012 the runtime role cannot call them, not even with the owner's token.
    const codes: string[] = [];
    for (const token of [luca.credential.session, ownerToken]) {
      for (const statement of [
        "select weft.unlock_account(gen_random_uuid(), $1, $2)",
        "select * from weft.change_lockout_settings(gen_random_uuid(), $1, 3, 10, 30)",
      ]) {
        codes.push(
          await outcomeOf(() =>
            withCompany(runtime, company, (client) =>
              client.query(statement, statement.includes("$2") ? [token, giulia.id] : [token]),
            ),
          ),
        );
      }
    }
    expect(codes).toEqual(["42501", "42501", "42501", "42501"]);
    // A person without a grant, proven on the business role, inside a call of
    // their own: the database refuses to open it, and refuses the change.
    const own: string[] = [];
    for (const [action, target] of [
      ["core.account.unlocked", giulia.id],
      ["core.lockout.settings_changed", company],
    ] as const) {
      own.push(
        await outcomeOf(() =>
          provedAs(luca, (client) =>
            client.query(
              "select weft.open_person_attempt(gen_random_uuid(), 'web', $1, 2, $2, $3, 'lockout-test', 60)",
              [action, action.endsWith("unlocked") ? "user" : "company", target],
            ),
          ),
        ),
      );
    }
    expect(own).toEqual(["42501", "42501"]);
    const reads: string[] = [];
    for (const statement of [
      "select weft.manages_lockout() as manages",
      "select count(*)::int as n from weft.locked_accounts_for()",
    ]) {
      const rows = await provedAs(luca, (client) => client.query(statement));
      reads.push(JSON.stringify(rows.rows[0]));
    }
    expect(reads).toEqual(['{"manages":false}', '{"n":0}']);
    expect(await isAccountLocked(runtime, giulia.id), "still locked").toBe(true);
    // The runtime role cannot write the tables of the lock directly.
    const direct: string[] = [];
    for (const statement of [
      "update weft_auth.lockout_settings set max_failures = 10",
      "delete from weft_auth.account_locks",
      "delete from weft_auth.sign_in_failures",
      "insert into weft_auth.account_locks (user_id, locked_at, locked_until) values (gen_random_uuid(), now(), now() + interval '1 minute')",
      "select * from weft_auth.reset_request_events",
    ]) {
      try {
        await runtime.query(statement);
        direct.push("allowed");
      } catch (error) {
        direct.push((error as { code?: string }).code ?? "thrown");
      }
    }
    expect(direct).toEqual(["42501", "42501", "42501", "42501", "42501"]);
  });
});

describe("the notice of a lock", () => {
  let stub: SmtpStub;
  beforeAll(async () => {
    stub = await startSmtpStub();
  });
  afterAll(async () => {
    await stub.stop();
  });

  function settings(allowList: string[]): MailSettings {
    return {
      host: stub.host,
      port: stub.port,
      user: stub.user,
      password: stub.password,
      from: "noreply@example.test",
      allowList,
      security: "local",
    };
  }

  it("is sent by the worker through the local stub, once, in Italian and English", async () => {
    const giulia = await person();
    await fail(giulia, 5);
    const setup = mailSetup(settings([giulia.email]), AUTH_SECRET);
    await deliverPendingEffects(jobs, company, setup.deliver);
    const received = stub.received.filter((each) => each.to.includes(giulia.email));
    expect(received.length).toBe(1);
    const text = received[0] ? mailText(received[0]) : "";
    expect(/bloccato per 15 minuti/.test(text), "Italian").toBe(true);
    expect(/blocked for 15 minutes/.test(text), "English").toBe(true);
    const state = await admin.query<{ state: string }>(
      `select state from weft.external_effects
        where payload ->> 'template' = 'account_locked' and payload ->> 'to' = $1`,
      [giulia.email],
    );
    expect(state.rows.map((row) => row.state)).toEqual(["sent"]);
  });

  it("is refused before any SMTP call for an address off the allow-list", async () => {
    const giulia = await person();
    await fail(giulia, 5);
    const before = stub.connections();
    const setup = mailSetup(settings([`other.${giulia.email}`]), AUTH_SECRET);
    await deliverPendingEffects(jobs, company, setup.deliver);
    expect(stub.connections()).toBe(before);
    const state = await admin.query<{ state: string }>(
      `select state from weft.external_effects
        where payload ->> 'template' = 'account_locked' and payload ->> 'to' = $1`,
      [giulia.email],
    );
    expect(state.rows.map((row) => row.state)).toEqual(["failed"]);
  });

  it("leaves no address, password or token in a fact or on the console", async () => {
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        printed.push(args.map(String).join(" "));
      });
    }
    try {
      const giulia = await person();
      await fail(giulia, 5);
      await unlockAccount(business, company, { actor: marco, userId: giulia.id });
      const everything = await admin.query<{ text: string }>(
        `select concat_ws(' ', (select string_agg(f::text, ' ') from weft.audit_facts f),
                               (select string_agg(c::text, ' ') from weft.audit_content c)) as text`,
      );
      const text = everything.rows[0]?.text ?? "";
      expect(text.includes("@example.test"), "no address in the log").toBe(false);
      expect(text.includes(ownerToken), "no session token in the log").toBe(false);
      expect(
        printed.some((line) => line.includes("@") || line.includes(ownerToken)),
        "nothing on the console",
      ).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("the budget of reset requests per address", () => {
  /** Requests for `who`, then runs the worker; returns the links issued to them meanwhile. */
  async function requestAndIssue(who: Person, times: number): Promise<number> {
    const links = async () =>
      (
        await admin.query<{ n: number }>(
          "select count(*)::int as n from weft_auth.password_resets where user_id = $1",
          [who.id],
        )
      ).rows[0]?.n ?? 0;
    const before = await links();
    for (let i = 0; i < times; i++) {
      await requestPasswordReset(runtime, company, {
        email: who.email,
        locale: "it",
        linkBase: LINK_BASE,
      });
    }
    const handlers = passwordResetJobs(resetLinkKey(AUTH_SECRET));
    for (;;) {
      const pass = await runOnce(jobs, company, { handlers });
      if (pass.claimed === null) break;
    }
    return (await links()) - before;
  }

  it("accepts no age limit for a request longer than the rows are kept", async () => {
    const issue = (maxAge: number) =>
      outcomeOf(() =>
        withCompany(jobs, company, (client) =>
          client.query(
            "select weft.issue_password_reset(gen_random_uuid(), 'lockout-test', 1, gen_random_uuid(), $1, 30, $2)",
            [randomBytes(32), maxAge],
          ),
        ),
      );
    // 61 minutes is past the retention: refused as a bad argument. 60 passes
    // the check and finds no claim.
    expect([await issue(61), await issue(60)]).toEqual(["22023", "42501"]);
  });

  it("issues links for five requests in the window and none for the rest", async () => {
    const giulia = await person();
    expect(await requestAndIssue(giulia, 7)).toBe(LOCKOUT_DEFAULTS.maxFailures);
    // Out of the window, the address has its budget again.
    await admin.query(
      "update weft_auth.reset_request_events set requested_at = requested_at - interval '16 minutes' where email_hash = $1",
      [createHash("sha256").update(giulia.email).digest()],
    );
    expect(await requestAndIssue(giulia, 1)).toBe(1);
  });

  it("answers a request over the budget exactly like one within it: the same statements, the same rows, no error", async () => {
    const giulia = await person();
    const unknown = `nobody.${randomUUID()}@example.test`;
    const statements: string[] = [];
    const rows: string[] = [];
    const original = pg.Client.prototype.query;
    // Within the budget, over it, and for an address without an account.
    for (const [email, times] of [
      [giulia.email, 1],
      [giulia.email, 6],
      [unknown, 1],
      [unknown, 6],
    ] as const) {
      for (let i = 0; i < times - 1; i++) {
        await requestPasswordReset(runtime, company, { email, locale: "it", linkBase: LINK_BASE });
      }
      const count = async () =>
        (
          await admin.query<{ outbox: number; events: number }>(
            `select (select count(*)::int from weft.outbox) as outbox,
                    (select count(*)::int from weft_auth.reset_request_events) as events`,
          )
        ).rows[0] as { outbox: number; events: number };
      const start = await count();
      const sent: string[] = [];
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const first = args[0];
        sent.push(typeof first === "string" ? first : String((first as { text?: unknown }).text));
        return (original as (...given: unknown[]) => unknown).apply(this, args);
      } as never);
      try {
        await requestPasswordReset(runtime, company, { email, locale: "it", linkBase: LINK_BASE });
      } finally {
        spy.mockRestore();
      }
      const end = await count();
      rows.push(`${end.outbox - start.outbox} ${end.events - start.events}`);
      statements.push(sent.join("\n"));
    }
    expect(rows).toEqual(["1 1", "1 1", "1 1", "1 1"]);
    expect(
      statements.every((each) => each === statements[0]),
      "same statements",
    ).toBe(true);
    expect(/weft_auth/.test(statements[0] ?? ""), "no statement names the accounts").toBe(false);
  });

  it("keeps the verdict of a request the worker has not run yet, past the window", async () => {
    const giulia = await person();
    // The person had the password long before the requests (a superuser
    // bypassing the trigger that keeps the time of the credentials).
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        "update weft_auth.users set credentials_since = credentials_since - interval '1 hour' where id = $1",
        [giulia.id],
      );
      await admin.query(
        "update weft_auth.accounts set created_at = created_at - interval '1 hour' where user_id = $1",
        [giulia.id],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await requestPasswordReset(runtime, company, {
      email: giulia.email,
      locale: "it",
      linkBase: LINK_BASE,
    });
    // The worker was down for twenty minutes: the request and its verdict are
    // older than the window, not than the age the worker accepts.
    await admin.query(
      `update weft.outbox set created_at = created_at - interval '20 minutes'
        where id in (select outbox_id from weft_auth.reset_request_events where email_hash = $1)`,
      [hashOf(giulia.email)],
    );
    await admin.query(
      `update weft_auth.reset_request_events set requested_at = requested_at - interval '20 minutes'
        where email_hash = $1`,
      [hashOf(giulia.email)],
    );
    // A later request for the same address, before the worker is back: both issue.
    expect(await requestAndIssue(giulia, 1)).toBe(2);
  });

  it("counts every admitted request a wider window covers", async () => {
    const giulia = await person();
    expect(await requestAndIssue(giulia, 5)).toBe(5);
    await admin.query(
      `update weft_auth.reset_request_events set requested_at = requested_at - interval '40 minutes'
        where email_hash = $1`,
      [hashOf(giulia.email)],
    );
    // Outside a window of fifteen minutes: the address has its budget again.
    expect(await requestAndIssue(giulia, 1)).toBe(1);
    // A window of an hour covers all six: the next request is over budget.
    expect(
      await changeLockoutSettings(business, company, {
        actor: marco,
        maxFailures: 5,
        windowMinutes: 60,
        lockMinutes: 15,
      }),
    ).toEqual({ ok: true });
    try {
      expect(await requestAndIssue(giulia, 1)).toBe(0);
    } finally {
      await changeLockoutSettings(business, company, { actor: marco, ...LOCKOUT_DEFAULTS });
    }
  });

  it("removes rows older than the retention, of addresses and people that never come back", async () => {
    const giulia = await person();
    const gone = randomBytes(32);
    await admin.query(
      `insert into weft_auth.reset_request_events (email_hash, requested_at, outbox_id, admitted)
       values ($1, now() - interval '2 hours', gen_random_uuid(), true)`,
      [gone],
    );
    await admin.query(
      `insert into weft_auth.sign_in_failures (user_id, failed_at, check_kind)
       values ($1, now() - interval '2 hours', 'sign_in_password')`,
      [giulia.id],
    );
    await requestPasswordReset(runtime, company, {
      email: `someone.${randomUUID()}@example.test`,
      locale: "it",
      linkBase: LINK_BASE,
    });
    const left = await admin.query<{ events: number; failures: number }>(
      `select (select count(*)::int from weft_auth.reset_request_events where email_hash = $1) as events,
              (select count(*)::int from weft_auth.sign_in_failures where user_id = $2) as failures`,
      [gone, giulia.id],
    );
    expect(left.rows[0]).toEqual({ events: 0, failures: 0 });
  });

  it("issues no link for a request queued around the budget, straight into the outbox", async () => {
    const giulia = await person();
    const hash = createHash("sha256").update(giulia.email).digest("hex");
    await withCompany(runtime, company, (client) =>
      client.query(
        `select weft.append_outbox('core.password_reset.requested',
                  jsonb_build_object('email_hash', $1::text, 'locale', 'it', 'link', $2::text))`,
        [hash, LINK_BASE],
      ),
    );
    expect(await requestAndIssue(giulia, 0)).toBe(0);
  });

  it("issues the link of a request queued before the budget began (S08), which has no verdict", async () => {
    const giulia = await person();
    const hash = createHash("sha256").update(giulia.email).digest("hex");
    await withCompany(runtime, company, (client) =>
      client.query(
        `select weft.append_outbox('core.password_reset.requested',
                  jsonb_build_object('email_hash', $1::text, 'locale', 'it', 'link', $2::text))`,
        [hash, LINK_BASE],
      ),
    );
    // The budget begins after the request, as when migration 0009 runs on an
    // install with requests of S08 still queued.
    await admin.query("update weft_auth.lockout_settings set budget_since = clock_timestamp()");
    expect(await requestAndIssue(giulia, 0)).toBe(1);
  });
});

/** RFC 4648 base32 without padding, as the enrolment page shows the key. */
function base32Decode(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const letter of text) {
    value = (value << 5) | alphabet.indexOf(letter);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
