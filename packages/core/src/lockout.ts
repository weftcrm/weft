// SPDX-License-Identifier: AGPL-3.0-only
// Lockout (slice S09): too many failed checks of a person's secret lock the
// account for a while.
//
// What counts. A wrong password at sign-in (recordSignInFailure, called by the
// app whenever Better Auth refuses an address and password), a wrong current
// password when the person changes it (changePassword), and a wrong code of the
// app when the person enrols it (two-factor.ts, enrolTwoFactor). Each is an
// action of the registry with its own fact. A refused sign-in is recorded for
// every address, by the SHA-256 of the address: the database counts it for the
// person with a password who has it, or for nobody, with the same statements,
// so the work does not tell whether the address has an account. Its fact
// targets the company and names no one. The default is 5 failures in 15 minutes, which
// lock the account for 15 minutes; the owner can change the three numbers
// within LOCKOUT_BOUNDS (changeLockoutSettings).
//
// Where it is kept. In PostgreSQL (migration 0009): one row per failure with
// its time, so the window is per event (design §C.6), the same for every app
// process, and kept across a restart. weft_auth.count_failure (called by
// weft.record_sign_in_failure and weft.record_secret_failure) locks the
// person's row before it counts, so failures sent at the same time from any
// session or process are counted one after the other, and exactly one of them
// sets the lock. The failure that sets it clears the count and writes the mail
// that tells the person, as an external effect in the same transaction; the
// worker sends it through the SMTP driver of S08, whose allow-list applies.
//
// What a lock does. No password opens a session for the account until the lock
// ends: the app refuses it before the session is written, with the same answer
// as a wrong password, and the database refuses it too (trigger on
// weft_auth.sessions, with its own code, LOCKED_SQLSTATE, which the app
// answers the same way). Changing the password and enrolling the app are refused
// as well. A session that a password opened before the lock keeps working, and
// its second-factor steps too: a lock is about guesses, not about sessions.
// While the account is locked nothing more is counted.
//
// What clears it. A password that opens a session resets the count (the same
// trigger, in the transaction of the session). The lock ends by itself after
// the lock time; the owner can lift it earlier (unlockAccount), which also
// clears the count.
//
// The owner. Since migration 0012 the owner's reads and changes of the lock
// run in the owner's own name, as weft_business, for the session the
// transaction proved, and need a grant of S10: a bundle that reads or updates
// the field "lock" of a person, or "lockout" of the company. The ready role
// "owner" has them; nobody else does unless the company gives them. A completed password reset (S08) does not lift it: the
// new password opens a session once the lock ends or the owner lifts it.
//
// Changing the password needs a full session that passed the second factor
// within RECENT_SECOND_FACTOR_MINUTES (15 minutes, the P2 recent-second-factor rule); an older
// one is refused ("stale") and the person signs in again.
//
// How it relates to the second factor's own budget (S07). The code of the app
// at sign-in keeps the budget of two-factor.ts: TOTP_ATTEMPT_BUDGET wrong codes
// in a row lock the code of the app (not the account) until a recovery code is
// used. Those codes are not counted here, and this lock does not touch that
// one. Wrong codes while enrolling the app had no budget before; they count
// here, because the person has no code of the app to lock yet.
//
// Reset requests (S08). The same thresholds bound the requests for a reset
// link per address: at most maxFailures admitted requests in the window
// (weft.request_password_reset, migration 0009). A request over the budget
// does the same work and gets the same answer as any other, and its job issues
// no link.
//
// Every lock, unlock and change of the thresholds leaves a fact, and cannot be
// made without one: each function of the database that changes a count, a lock
// or the thresholds runs only inside an admitted call of its action, and its
// change commits only with the call's fact (migration 0009). No address,
// password, code or session token reaches a fact or a log.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import {
  ACCOUNT_UNLOCKED_REF,
  LOCKOUT_SETTINGS_CHANGED_REF,
  PASSWORD_CHANGE_REFUSED_REF,
  PASSWORD_CHANGED_REF,
  performAction,
  RECENT_SECOND_FACTOR_MINUTES,
  SIGN_IN,
  SIGN_IN_PASSWORD_REFUSED_REF,
} from "./core-actions.ts";
import type { PasswordHasher } from "./owner.ts";
import { emailHash } from "./password-reset.ts";
import { readAs } from "./team.ts";

export { RECENT_SECOND_FACTOR_MINUTES };

/**
 * The code PostgreSQL answers with when a password would open a session for a
 * locked account (the trigger of migration 0009). The app answers it as a
 * wrong password.
 */
export const LOCKED_SQLSTATE = "WFL01";

/** The thresholds of the lock. */
export interface LockoutSettings {
  /** Failures in the window that lock the account. */
  readonly maxFailures: number;
  /** How far back failures count, in minutes. */
  readonly windowMinutes: number;
  /** How long a lock lasts, in minutes. */
  readonly lockMinutes: number;
}

/** The thresholds of a new installation (plan, S09). */
export const LOCKOUT_DEFAULTS: LockoutSettings = Object.freeze({
  maxFailures: 5,
  windowMinutes: 15,
  lockMinutes: 15,
});

/**
 * What the owner may set. **[proposal]** The bounds keep the lock meaningful:
 * it cannot be turned off (at most 10 failures, a window of at least 5
 * minutes), and failed guesses cannot keep a person out for long (a lock of at
 * most 60 minutes). The database checks the same bounds (migration 0009).
 */
export const LOCKOUT_BOUNDS = Object.freeze({
  maxFailures: Object.freeze({ min: 3, max: 10 }),
  windowMinutes: Object.freeze({ min: 5, max: 60 }),
  lockMinutes: Object.freeze({ min: 5, max: 60 }),
});

/** Thresholds within LOCKOUT_BOUNDS, or undefined. Whole numbers only. */
export function checkLockoutSettings(values: {
  readonly maxFailures: unknown;
  readonly windowMinutes: unknown;
  readonly lockMinutes: unknown;
}): LockoutSettings | undefined {
  const within = (value: unknown, bounds: { min: number; max: number }) =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= bounds.min &&
    value <= bounds.max;
  if (
    !within(values.maxFailures, LOCKOUT_BOUNDS.maxFailures) ||
    !within(values.windowMinutes, LOCKOUT_BOUNDS.windowMinutes) ||
    !within(values.lockMinutes, LOCKOUT_BOUNDS.lockMinutes)
  ) {
    return undefined;
  }
  return Object.freeze({
    maxFailures: values.maxFailures as number,
    windowMinutes: values.windowMinutes as number,
    lockMinutes: values.lockMinutes as number,
  });
}

/** The thresholds in force. Throws when the store cannot be read. */
export async function readLockoutSettings(pool: pg.Pool): Promise<LockoutSettings> {
  const result = await pool.query<{
    max_failures: number;
    window_minutes: number;
    lock_minutes: number;
  }>("select max_failures, window_minutes, lock_minutes from weft_auth.lockout_settings");
  const row = result.rows[0];
  if (row === undefined) throw new Error("the thresholds of the lock are missing");
  return Object.freeze({
    maxFailures: row.max_failures,
    windowMinutes: row.window_minutes,
    lockMinutes: row.lock_minutes,
  });
}

/**
 * Whether the account of `userId` is locked now, by the database's clock.
 * Throws when the store cannot be read: the caller refuses (fails closed).
 */
export async function isAccountLocked(pool: pg.Pool, userId: string): Promise<boolean> {
  const result = await pool.query<{ locked: boolean }>(
    `select exists (
       select from weft_auth.account_locks
        where user_id = $1 and locked_until > pg_catalog.clock_timestamp()
     ) as locked`,
    [userId],
  );
  const locked = result.rows[0]?.locked;
  if (typeof locked !== "boolean") throw new Error("the lock of the account cannot be read");
  return locked;
}

/** A locked account, for the owner's settings page. */
export interface LockedAccount {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly lockedUntil: Date;
}

/**
 * The accounts locked now, the soonest to end first, as `viewer` may see them
 * (the business pool, migration 0012): only the people one bundle of the
 * viewer's roles reads the name, the address and the lock of. A session that
 * is not a full one of the viewer is refused.
 */
export async function lockedAccounts(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<readonly LockedAccount[]> {
  const rows = await readAs<{ id: string; name: string; email: string; locked_until: Date }>(
    pool,
    companyId,
    viewer,
    "select id, name, email, locked_until from weft.locked_accounts_for()",
  );
  return Object.freeze(
    rows.map((row) =>
      Object.freeze({
        userId: row.id,
        name: row.name,
        email: row.email,
        lockedUntil: row.locked_until,
      }),
    ),
  );
}

/**
 * The thresholds in force, for `viewer`, whose bundle must read them (the
 * owner's): anyone else is refused (42501). The business pool.
 */
export async function lockoutSettingsFor(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<LockoutSettings> {
  const rows = await readAs<{ max_failures: number; window_minutes: number; lock_minutes: number }>(
    pool,
    companyId,
    viewer,
    "select max_failures, window_minutes, lock_minutes from weft.lockout_settings_for()",
  );
  const row = rows[0];
  if (row === undefined) throw new Error("the thresholds of the lock are missing");
  return Object.freeze({
    maxFailures: row.max_failures,
    windowMinutes: row.window_minutes,
    lockMinutes: row.lock_minutes,
  });
}

/**
 * Whether `viewer` manages the lock of the company: one bundle of their roles
 * updates its thresholds (S10's ready role "owner" has it), asked of the
 * database with the viewer's session (the business pool). The settings page
 * asks it to decide what to show; the database checks every change again. A
 * session that proves no one gets false.
 */
export async function isCompanyOwner(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<boolean> {
  try {
    const rows = await readAs<{ manages: boolean }>(
      pool,
      companyId,
      viewer,
      "select weft.manages_lockout() as manages",
    );
    return rows[0]?.manages === true;
  } catch (error) {
    // A session that proves no one manages nothing.
    if ((error as { code?: unknown }).code === "42501") return false;
    throw error;
  }
}

/** What a counted failure needs: the session it was sent from, when it has one. */
export interface FailureInput {
  readonly sessionToken?: string;
}

/**
 * What a refused sign-in records: the SHA-256 of the address typed, in hex,
 * and the person with a password and the generation of their credentials that
 * the sign-in read for it before checking the password (null when none).
 */
export interface SignInFailureInput {
  readonly emailHash: string;
  readonly holder: { readonly userId: string; readonly credentialVersion: number } | null;
}

/** The count after a failure (null when the account was locked already), and whether it is locked now. */
export interface FailureOutput {
  readonly failures: number | null;
  readonly locked: boolean;
}

/**
 * Records a sign-in that Better Auth refused for `email`, any address.
 * `holder` is the person with a password and the generation of their
 * credentials that the sign-in read for that address before the password was
 * checked (credentialVersionOf), or undefined when it read none. The database
 * counts the failure for that person only while they still have that address,
 * that generation and a password; otherwise, or with no person, for nobody,
 * with the same work. Returns the count (0 when nothing was counted) and
 * whether the account is locked now. Throws when the failure could not be
 * recorded: the caller refuses the sign-in anyway.
 */
export async function recordSignInFailure(
  pool: pg.Pool,
  companyId: string,
  email: string,
  holder: { readonly userId: string; readonly credentialVersion: number } | undefined,
): Promise<FailureOutput> {
  return performAction<FailureOutput>(pool, {
    companyId,
    actor: SIGN_IN,
    via: "web",
    action: SIGN_IN_PASSWORD_REFUSED_REF,
    target: { kind: "company", id: companyId },
    input: {
      emailHash: emailHash(email),
      holder:
        holder === undefined
          ? null
          : { userId: holder.userId, credentialVersion: holder.credentialVersion },
    } satisfies SignInFailureInput,
  });
}

/** What changing the password stores: the new hash, never a password. */
export interface PasswordChangeInput {
  /** The full session the change was sent from; it is closed with the others. */
  readonly sessionToken: string;
  /** The password hash Better Auth verifies at sign-in (scrypt). */
  readonly passwordHash: string;
}

/**
 * Why a change of password was refused: a wrong current password, a locked
 * account, a session that passed the second factor too long ago ("stale": the
 * person signs in again), or a session that is not open any more.
 */
export type PasswordChangeRefusal = "password" | "locked" | "stale" | "refused";

export type PasswordChangeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PasswordChangeRefusal };

const refusedChange = (reason: PasswordChangeRefusal): PasswordChangeResult =>
  Object.freeze({ ok: false, reason });

/** Whether a call failed as a whole and was recorded so (it kept nothing). */
function failedAndRecorded(error: unknown): boolean {
  return error instanceof ActionFailedError && error.recorded === "failed";
}

/**
 * Changes the password of the person of a full session. `verifyCurrent` checks
 * the current password the person typed against the stored hash (Better
 * Auth's own check); `hashNew` hashes the new one, called only once the current
 * one is right. A locked account is refused before anything is checked
 * ("locked"). A wrong current password is counted towards the lock ("password",
 * or "locked" when it is the one that locks). "stale" means the session passed
 * the second factor more than RECENT_SECOND_FACTOR_MINUTES ago: nothing is
 * checked or counted, and the person signs in again. "refused" means the
 * session is not open any more or the person has no password. On success every
 * session of the person is closed, the one that asked included: the person
 * signs in again.
 */
export async function changePassword(
  pool: pg.Pool,
  companyId: string,
  request: { readonly userId: string; readonly sessionToken: string },
  verifyCurrent: (storedHash: string) => Promise<boolean>,
  hashNew: PasswordHasher,
): Promise<PasswordChangeResult> {
  if (await isAccountLocked(pool, request.userId)) return refusedChange("locked");
  const standing = await sessionStanding(pool, request);
  if (standing !== "recent") return refusedChange(standing);
  const stored = await pool.query<{ password: string | null }>(
    `select password from weft_auth.accounts
      where user_id = $1 and provider_id = 'credential'`,
    [request.userId],
  );
  const hash = stored.rows[0]?.password;
  if (typeof hash !== "string" || hash === "") return refusedChange("refused");

  if (!(await verifyCurrent(hash))) {
    try {
      const counted = await performAction<FailureOutput>(pool, {
        companyId,
        actor: SIGN_IN,
        via: "web",
        action: PASSWORD_CHANGE_REFUSED_REF,
        target: { kind: "user", id: request.userId },
        input: { sessionToken: request.sessionToken } satisfies FailureInput,
      });
      return refusedChange(counted.locked ? "locked" : "password");
    } catch (error) {
      if (failedAndRecorded(error)) {
        return refusedChange(
          (await sessionStanding(pool, request)) === "stale" ? "stale" : "refused",
        );
      }
      throw error;
    }
  }

  const passwordHash = await hashNew();
  try {
    await performAction(pool, {
      companyId,
      actor: SIGN_IN,
      via: "web",
      action: PASSWORD_CHANGED_REF,
      target: { kind: "user", id: request.userId },
      input: { sessionToken: request.sessionToken, passwordHash } satisfies PasswordChangeInput,
    });
  } catch (error) {
    if (failedAndRecorded(error)) {
      // Locked meanwhile by failures from elsewhere, the session no longer
      // recent, or the session closed (another change, a reset, a sign-out).
      if (await isAccountLocked(pool, request.userId)) return refusedChange("locked");
      return refusedChange(
        (await sessionStanding(pool, request)) === "stale" ? "stale" : "refused",
      );
    }
    throw error;
  }
  return Object.freeze({ ok: true });
}

/**
 * What `request.sessionToken` is for a change of password, by the clock of the
 * database: an open session of the person that passed the second factor within
 * RECENT_SECOND_FACTOR_MINUTES ("recent"), one that passed it earlier
 * ("stale"), or anything else ("refused": closed, expired, restricted, not
 * the person's, issued under older credentials, or of a deactivated person).
 * The action checks it again, with the sessions and the person's row locked.
 */
async function sessionStanding(
  pool: pg.Pool,
  request: { readonly userId: string; readonly sessionToken: string },
): Promise<"recent" | "stale" | "refused"> {
  const result = await pool.query<{ recent: boolean }>(
    `select s.second_factor_at > pg_catalog.clock_timestamp()
              - pg_catalog.make_interval(mins => $3::integer) as recent
       from weft_auth.sessions s
       join weft_auth.users u on u.id = s.user_id
      where s.token = $1 and s.user_id = $2
        and s.expires_at > pg_catalog.clock_timestamp()
        and s.second_factor_at is not null
        and s.credential_version = u.credential_version
        and u.deactivated_at is null`,
    [request.sessionToken, request.userId, RECENT_SECOND_FACTOR_MINUTES],
  );
  const recent = result.rows[0]?.recent;
  if (recent === undefined) return "refused";
  return recent ? "recent" : "stale";
}

/** What the unlock of S09 needed (@1): the owner's session, which the database checked. */
export interface UnlockInput {
  readonly ownerToken: string;
}

/** Whether the database refused the call before anything ran. */
function denied(error: unknown): boolean {
  return error instanceof ActionDeniedError;
}

/**
 * `actor` lifts the lock of `userId` and clears its count, in their own name
 * (core.account.unlocked@2, the business pool): the database admits the call
 * only with the actor's session and one bundle of their roles that updates the
 * lock of that person (the owner's). Returns false when nothing was unlocked:
 * the account is not locked (the call's fact says it failed), or the actor may
 * not unlock it (no fact).
 */
export async function unlockAccount(
  pool: pg.Pool,
  companyId: string,
  request: { readonly actor: PersonActor; readonly userId: string },
): Promise<boolean> {
  try {
    await performAction(pool, {
      companyId,
      actor: request.actor,
      via: "web",
      action: ACCOUNT_UNLOCKED_REF,
      target: { kind: "user", id: request.userId },
      input: {},
    });
    return true;
  } catch (error) {
    if (failedAndRecorded(error) || denied(error)) return false;
    throw error;
  }
}

/** What the thresholds of S09 needed (@1): the owner's session and the new values. */
export interface LockoutSettingsInput extends LockoutSettings {
  readonly ownerToken: string;
}

/**
 * `actor` sets the thresholds of the lock, in their own name
 * (core.lockout.settings_changed@2, the business pool). Values outside
 * LOCKOUT_BOUNDS are refused before any action ("bounds"); an actor whose
 * session or roles do not cover the change is refused by the database
 * ("refused"). New values apply to the next failure; a lock already set keeps
 * its end.
 */
export async function changeLockoutSettings(
  pool: pg.Pool,
  companyId: string,
  request: {
    readonly actor: PersonActor;
    readonly maxFailures: unknown;
    readonly windowMinutes: unknown;
    readonly lockMinutes: unknown;
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "bounds" | "refused" }> {
  const values = checkLockoutSettings(request);
  if (values === undefined) return Object.freeze({ ok: false, reason: "bounds" });
  try {
    await performAction(pool, {
      companyId,
      actor: request.actor,
      via: "web",
      action: LOCKOUT_SETTINGS_CHANGED_REF,
      target: { kind: "company", id: companyId },
      input: values,
    });
  } catch (error) {
    if (failedAndRecorded(error) || denied(error)) {
      return Object.freeze({ ok: false, reason: "refused" });
    }
    throw error;
  }
  return Object.freeze({ ok: true });
}
