// SPDX-License-Identifier: AGPL-3.0-only
// The actions of the core, and the registry the package exports:
// - "Weft installed", a system event that changes nothing; its fact is the first
//   line of the company's action log, and the status page shows it;
// - "install code issued" and "owner created" (S06, owner.ts): the installer
//   issues a one-time code from the command line, and whoever holds it acts as
//   the installer on the setup page to create the company's first owner;
// - the second factor (S07, two-factor.ts): enrolled, signed in with the code of
//   the app or with a recovery code, a wrong code counted, the code locked. The
//   sign-in of Weft carries them out for the person, who is their target.
// - password reset (S08, password-reset.ts): a reset link requested, with the
//   mail that carries it, and a new password set with that link. The sign-in of
//   Weft carries them out for the person, who is their target.
// - lockout (S09, lockout.ts): a failed check of a person's secret counted (a
//   wrong password at sign-in or when changing it, a wrong code when enrolling
//   the app), the last one locking the account; a password changed by the
//   person; and the owner's unlock and thresholds, in the owner's own name
//   since migration 0012, with a grant of S10 (@2; the settings of Weft
//   carried them out for the owner before, @1).
// - the team (S10, team.ts): a person creates a site or another person, and
//   sets someone's roles and sites, in their own name, with their session; the
//   database admits each call only for the person of that session, when one
//   bundle of their roles covers it.
// - contacts (S14, contacts.ts): a person creates a contact, assigned to them
//   at one of their sites, and adds notes to a contact, in their own name,
//   when one bundle of their roles covers it.
// - contact status (S15, contact-statuses.ts): a person changes the status of
//   a contact, or moves it to the first status of type "customer" (the action
//   a plugin calls when a deal is won); the owner adds, renames, recolours and
//   reorders the statuses. Each in the person's own name, when one bundle of
//   their roles covers it.
// - duplicates (S16, duplicates.ts): a person merges a contact into another,
//   and undoes the latest merge into a contact, when they read every field of
//   both and one bundle of their roles updates every field of both.
// - files (S23, files-actions.ts): a person attaches a file to a contact they
//   can update, removes it, restores it while the retention window is open,
//   and creates or revokes a download link. A revoked link stays revoked.
//
// authorize() and performAction() are bound to this registry: there is no way to
// hand them another one, and the definitions, handlers included, stay in this
// module and in the registry. Migration 0004 registers the same actions in the
// database (weft_meta.actions), where the audit writer checks every fact.

import type pg from "pg";
import type { ActionData, ActionDef, ActionInfo } from "./actions.ts";
import {
  type ActivityInput,
  type AppointmentChange,
  appointmentChangeInput,
  type TaskChange,
  taskChangeInput,
} from "./activities.ts";
import { APPEARANCE_ACTIONS } from "./appearance-actions.ts";
import { createActionRegistry } from "./audit.ts";
import { CATALOG_ACTIONS } from "./catalog-actions.ts";
import { CONTACT_CUSTOM_ACTIONS } from "./contact-custom-actions.ts";
import { HANDOVER_FAMILY_LIMIT, type HandoverInput, type TakeInput } from "./contact-handover.ts";
import { type ContactRelationChange, contactRelationChange } from "./contact-relations.ts";
import type {
  BecameCustomerOutput,
  BulkStatusInput,
  StatusChangeInput,
  StatusChangeOutput,
  StatusCreation,
  StatusEditInput,
  StatusMoveInput,
  StatusMoveOutput,
} from "./contact-statuses.ts";
import type { ContactCreation, NoteInput } from "./contacts.ts";
import { DEAL_ACTIONS } from "./deal-actions.ts";
import type { MergedContact, MergeInput } from "./duplicates.ts";
import { FILE_ACTIONS } from "./files-actions.ts";
import type { ActorHistory } from "./history.ts";
import type { ImportCredentialActionInput } from "./import/credentials.ts";
import type { ImportContactActionInput, ImportContactConflictInput } from "./import/map.ts";
import type {
  ImportSessionCloseInput,
  ImportSessionOpenInput,
  ImportSessionRevokeInput,
} from "./import/session.ts";
import type { TeamParameters, TeamReceipt } from "./import/team.ts";
import type {
  FailureInput,
  FailureOutput,
  LockoutSettings,
  LockoutSettingsInput,
  PasswordChangeInput,
  SignInFailureInput,
  UnlockInput,
} from "./lockout.ts";
import type { ResetCompletedInput, ResetRequestedInput } from "./password-reset.ts";
import { QUOTE_ACTIONS } from "./quote-actions.ts";
import { salesBarrierReady } from "./quote-gate.ts";
import { RECORD_ACTIONS } from "./record-actions.ts";
import type { SiteKeyChange } from "./site-key.ts";
import type { CustomRole } from "./team.ts";
import type {
  CodeRefusedInput,
  CodeRefusedOutput,
  EnrolmentInput,
  RecoveryInput,
  RotationInput,
  VerifiedInput,
} from "./two-factor.ts";

/** The installer: the system component that sets Weft up for a company. */
export const INSTALLER = Object.freeze({ kind: "system", name: "installer" } as const);

const INSTALLED: ActionDef = {
  id: "core.system.installed",
  version: 1,
  target: "company",
  allow: { system: [INSTALLER.name] },
  undo: {
    kind: "none",
    reason:
      "It records that Weft was installed and changes nothing, so there is nothing to put back.",
  },
  async run() {
    return {};
  },
};

/** What issuing an install code needs: the hash of the code, never the code. */
export interface InstallCodeInput {
  /** SHA-256 of the normalized code (owner.ts). */
  readonly codeHash: Buffer;
  /** How many hours the code stays valid. */
  readonly validHours: number;
}

const INSTALL_CODE_ISSUED: ActionDef<InstallCodeInput> = {
  id: "core.install_code.issued",
  version: 1,
  target: "company",
  allow: { system: [INSTALLER.name] },
  undo: {
    kind: "none",
    reason:
      "A code is shown once and cannot be taken back from whoever saw it; issuing a new one revokes it.",
  },
  statements: {
    revoke_open:
      "update weft.install_codes set revoked_at = now() where used_at is null and revoked_at is null",
    issue: `insert into weft.install_codes (company_id, code_hash, expires_at)
            select weft.current_company_id(), $1, now() + pg_catalog.make_interval(hours => $2)
             where not exists (select from weft.install_codes where used_at is not null)
            returning id`,
  },
  async run(data, call) {
    const { codeHash, validHours } = call.input;
    await data.run("revoke_open");
    const issued = await data.run("issue", [codeHash, validHours]);
    if (issued.rowCount !== 1) throw new Error("the company already has its owner");
    return {};
  },
};

/** What creating the first owner needs. The password arrives hashed. */
export interface OwnerInput {
  /** SHA-256 of the normalized install code. */
  readonly codeHash: Buffer;
  readonly name: string;
  /** Trimmed and in lowercase. */
  readonly email: string;
  /** The password hash Better Auth verifies at sign-in (scrypt). */
  readonly passwordHash: string;
}

const OWNER_CREATED: ActionDef<OwnerInput> = {
  id: "core.owner.created",
  version: 1,
  target: "user",
  allow: { system: [INSTALLER.name] },
  undo: {
    kind: "none",
    reason:
      "The install code is spent and the company has no other owner; someone who leaves is deactivated instead (S11).",
  },
  statements: {
    add_user: `insert into weft_auth.users (id, name, email, email_verified, created_at, updated_at)
               values ($1, $2, $3, false, now(), now())`,
    add_password: `insert into weft_auth.accounts (user_id, account_id, provider_id, password, created_at, updated_at)
                   values ($1::uuid, $1::uuid::text, 'credential', $2, now(), now())`,
    use_code: `update weft.install_codes set used_at = now(), owner_user_id = $2
                where code_hash = $1 and used_at is null and revoked_at is null and expires_at > now()
                returning id`,
  },
  async run(data, call) {
    const { codeHash, name, email, passwordHash } = call.input;
    const userId = call.target.id;
    await data.run("add_user", [userId, name, email]);
    await data.run("add_password", [userId, passwordHash]);
    const used = await data.run("use_code", [codeHash, userId]);
    // Spending the code gives the person the ready role "owner" (S10): the
    // database does it, for this call only (migration 0011).
    if (used.rowCount !== 1) throw new Error("the install code is not valid any more");
    return {};
  },
};

/**
 * The sign-in of Weft: the system component that carries out a person's steps
 * of the second factor (S07). The person is the target of each call. People act
 * in their own name once they have grants (S10).
 */
export const SIGN_IN = Object.freeze({ kind: "system", name: "sign_in" } as const);

// Every step of the second factor (two-factor.ts) is bound to the session the
// request holds: the first statement locks it, and finds it only while it is
// open, restricted (it has not passed the second factor) and the person's. The
// lock comes before any other row the step touches, in every step, so a step,
// a wrong code and a sign-out of the same session are serialised, and two
// steps of the same person never wait on each other in opposite orders.
//
// A step can wait for that lock (behind a sign-out, a rotation or another
// step). now() is the start of the transaction, so once the lock is held the
// step asks again whether the session is still open by the clock of the
// database at that moment (clock_timestamp()), before it changes anything: a
// session that expired while the step waited is not charged and opens nothing.
//
// Then the step locks the person's row, and only then touches the person's
// second factor (the secret of the app, its count, the recovery codes): the
// session, the person, then those rows, the order of the owner's reset of the
// second factor (migration 0013), so the two never wait on each other in
// opposite orders. With the person's row held, the session must still be one
// the person may use: issued under the current credential version, of an
// active person. A change that closes every session of the person leaves a
// session a step holds as a row (migration 0013, weft.team_close_sessions());
// that check makes it worth nothing here.
const SESSION_STATEMENTS = {
  lock_session: `select id from weft_auth.sessions
                  where token = $2 and user_id = $1
                    and expires_at > now() and second_factor_at is null
                  for update`,
  lock_person: "select id from weft_auth.users where id = $1 for update",
  session_open: `select s.id from weft_auth.sessions s
                   join weft_auth.users u on u.id = s.user_id
                  where s.token = $2 and s.user_id = $1
                    and s.expires_at > pg_catalog.clock_timestamp()
                    and s.credential_version = u.credential_version
                    and u.deactivated_at is null`,
} as const;

// The steps that open a session which has passed the second factor end with
// these two statements: the new session copies the address, the browser and the
// expiry of the locked one, so a step never lengthens a session; then that one
// is closed. The database refuses a passed session for a person who has not
// enrolled (migration 0007). The new session also carries the credential version
// of the locked one (S08): the database issues it only while that is still the
// person's version, so a step never revives the credentials a password reset
// replaced (migration 0008), and how the locked one was opened (first_factor,
// S11): a session a sign-in provider opened stays one after the second factor.
const ROTATE_SESSION = {
  ...SESSION_STATEMENTS,
  open_session: `insert into weft_auth.sessions
                   (user_id, token, expires_at, ip_address, user_agent, created_at, updated_at, second_factor_at,
                    credential_version, first_factor)
                 select s.user_id, $3, s.expires_at, s.ip_address, s.user_agent, now(), now(), now(),
                        s.credential_version, s.first_factor
                   from weft_auth.sessions s
                  where s.token = $2 and s.user_id = $1
                 returning id`,
  close_session: "delete from weft_auth.sessions where token = $2 and user_id = $1 returning id",
} as const;

const SESSION_GONE = "the session that asked is not open any more";

// Whether the account is locked (S09), by the clock of the database at the
// moment the statement runs. A step runs it once it holds the person's row.
const ACCOUNT_LOCK_STATEMENTS = {
  account_locked: `select 1 from weft_auth.account_locks
                    where user_id = $1 and locked_until > pg_catalog.clock_timestamp()`,
} as const;

const ACCOUNT_LOCKED = "the account is locked after too many failed attempts";

/** Throws when the account is locked: the call then keeps nothing. */
async function refuseLocked(data: ActionData, userId: string): Promise<void> {
  const locked = await data.run("account_locked", [userId]);
  if (locked.rowCount !== 0) throw new Error(ACCOUNT_LOCKED);
}

/**
 * Locks the session of the request, then the person's row, and checks, with
 * both held, that the session has not expired meanwhile and is still one the
 * person may use (current credentials, an active person); or throws: the call
 * then keeps nothing.
 */
async function lockSession(data: ActionData, userId: string, token: string): Promise<void> {
  const locked = await data.run("lock_session", [userId, token]);
  if (locked.rowCount !== 1) throw new Error(SESSION_GONE);
  const person = await data.run("lock_person", [userId]);
  if (person.rowCount !== 1) throw new Error(SESSION_GONE);
  const open = await data.run("session_open", [userId, token]);
  if (open.rowCount !== 1) throw new Error(SESSION_GONE);
}

/** Opens the new session in place of the locked one and closes it, or throws. */
async function rotateSession(
  data: ActionData,
  userId: string,
  input: RotationInput,
): Promise<void> {
  const opened = await data.run("open_session", [userId, input.oldToken, input.newToken]);
  if (opened.rowCount !== 1) throw new Error(SESSION_GONE);
  const closed = await data.run("close_session", [userId, input.oldToken]);
  if (closed.rowCount !== 1) throw new Error(SESSION_GONE);
}

const NO_UNDO_SIGN_IN =
  "It opened a session and closed the one before; signing out ends it, and nothing else is put back.";

const TWO_FACTOR_ENROLLED: ActionDef<EnrolmentInput> = {
  id: "core.two_factor.enrolled",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: {
    kind: "none",
    reason:
      "The person proved the code of the app; taking it away again is the owner's reset of the second factor (S11), a separate action.",
  },
  statements: {
    ...ROTATE_SESSION,
    enable: `update weft_auth.users set two_factor_enabled = true, updated_at = now()
              where id = $1 and not two_factor_enabled
             returning id`,
    store_secret: `insert into weft_auth.two_factors (user_id, secret, last_step)
                   values ($1, $2, $3)`,
    store_codes: `insert into weft_auth.recovery_codes (user_id, code_hash)
                  select $1, h from pg_catalog.unnest($2::bytea[]) as h`,
    ...ACCOUNT_LOCK_STATEMENTS,
  },
  async run(data, call) {
    const userId = call.target.id;
    const { secret, codeHashes, step } = call.input;
    await lockSession(data, userId, call.input.oldToken);
    const enabled = await data.run("enable", [userId]);
    if (enabled.rowCount !== 1) throw new Error("the person has enrolled already");
    // The update holds the person's row, so a failure that locks the account
    // (S09) either committed before, and is seen here, or waits for this step.
    await refuseLocked(data, userId);
    await data.run("store_secret", [userId, secret, step]);
    const codes = await data.run("store_codes", [userId, codeHashes]);
    if (codes.rowCount !== codeHashes.length) throw new Error("the recovery codes were not kept");
    await rotateSession(data, userId, call.input);
    return {};
  },
};

const TWO_FACTOR_VERIFIED: ActionDef<VerifiedInput> = {
  id: "core.two_factor.verified",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: { kind: "none", reason: NO_UNDO_SIGN_IN },
  statements: {
    ...ROTATE_SESSION,
    accept: `update weft_auth.two_factors set last_step = $2, failed_attempts = 0
              where user_id = $1 and locked_at is null and failed_attempts < $3
                and (last_step is null or last_step < $2)
             returning user_id`,
  },
  async run(data, call) {
    const userId = call.target.id;
    await lockSession(data, userId, call.input.oldToken);
    const accepted = await data.run("accept", [userId, call.input.step, call.input.budget]);
    if (accepted.rowCount !== 1)
      throw new Error("the code is used, or the code of the app is locked");
    await rotateSession(data, userId, call.input);
    return {};
  },
};

const TWO_FACTOR_RECOVERY_USED: ActionDef<RecoveryInput> = {
  id: "core.two_factor.recovery_used",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: {
    kind: "none",
    reason: "A recovery code works once; using it cannot be taken back.",
  },
  statements: {
    ...ROTATE_SESSION,
    use_code: `update weft_auth.recovery_codes set used_at = now()
                where user_id = $1 and code_hash = $2 and used_at is null
               returning user_id`,
    lift_lock: `update weft_auth.two_factors set failed_attempts = 0, locked_at = null
                 where user_id = $1`,
  },
  async run(data, call) {
    const userId = call.target.id;
    await lockSession(data, userId, call.input.oldToken);
    const used = await data.run("use_code", [userId, call.input.codeHash]);
    if (used.rowCount !== 1) throw new Error("the recovery code is not valid any more");
    await data.run("lift_lock", [userId]);
    await rotateSession(data, userId, call.input);
    return {};
  },
};

/** The body kept with the fact of the wrong code that locked the code of the app. */
export const LOCKED_BODY = Object.freeze({ locked: true });

const TWO_FACTOR_CODE_REFUSED: ActionDef<CodeRefusedInput, CodeRefusedOutput> = {
  id: "core.two_factor.code_refused",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: {
    kind: "none",
    reason:
      "It counts a wrong code against the account, and the last one locks the code of the app; a right code resets the count, and only a recovery code or the owner's reset (S11) lifts the lock.",
  },
  // Only the wrong code that locks keeps a body, { "locked": true }, so the fact
  // of the lock is the fact of that code, written in the same transaction. Kept
  // as long as the fact itself (12 months).
  content: { keepDays: 365 },
  statements: {
    ...SESSION_STATEMENTS,
    // The row lock of the count serialises wrong codes across sessions and
    // processes; once the budget is spent nothing more is counted. The code that
    // spends it locks in the same statement.
    count: `update weft_auth.two_factors
               set failed_attempts = failed_attempts + 1,
                   locked_at = case when failed_attempts + 1 >= $2 then now() end
             where user_id = $1 and locked_at is null and failed_attempts < $2
            returning failed_attempts, locked_at is not null as locked`,
  },
  async run(data, call) {
    const userId = call.target.id;
    await lockSession(data, userId, call.input.token);
    const counted = await data.run<{ failed_attempts: number; locked: boolean }>("count", [
      userId,
      call.input.budget,
    ]);
    const row = counted.rows[0];
    if (row === undefined) return { output: { attempts: null, locked: true } };
    return row.locked
      ? { output: { attempts: row.failed_attempts, locked: true }, content: LOCKED_BODY }
      : { output: { attempts: row.failed_attempts, locked: false } };
  },
};

/** The outbox and job kind of a reset request: the worker issues the link. */
export const PASSWORD_RESET_JOB = "core.password_reset.requested";

/**
 * A reset link requested (S08). It names the company, never a person, and does
 * the same work whatever the address: one outbox row with the SHA-256 of the
 * address, the language and the reset page. The worker turns the row into a
 * job, and the job alone matches the address to a person, revokes the open
 * link, issues the new one and writes its mail (weft.issue_password_reset,
 * migration 0008). So neither the answer nor the time of a request tells
 * whether the address has an account, and the address itself is kept nowhere.
 *
 * This is the request as S08 shipped it, with no budget. It stays registered
 * for the facts that name it; the app calls @2 since S09, and a request queued
 * by @1 after migration 0009 has no verdict, so its job issues no link.
 */
const PASSWORD_RESET_REQUESTED_V1: ActionDef<ResetRequestedInput> = {
  id: "core.password_reset.requested",
  version: 1,
  target: "company",
  allow: { system: [SIGN_IN.name] },
  undo: {
    kind: "none",
    reason:
      "The mail with the link has left, or will; the link expires by itself, and a newer request replaces it.",
  },
  statements: {
    enqueue: `select weft.append_outbox(
                     $1::text,
                     pg_catalog.jsonb_build_object(
                       'email_hash', $2::text, 'locale', $3::text, 'link', $4::text)) as id`,
  },
  async run(data, call) {
    const { emailHash, locale, linkBase } = call.input;
    const queued = await data.run("enqueue", [PASSWORD_RESET_JOB, emailHash, locale, linkBase]);
    if (queued.rowCount !== 1) throw new Error("the request was not queued");
    return {};
  },
};

/**
 * Asking for a reset link (S08) within the budget of the address (S09): the
 * same request as @1, written by weft.request_password_reset (migration 0009),
 * which also counts it against the budget of the address and keeps the
 * verdict for the worker. A request over budget is queued all the same and
 * issues no link, so it answers and takes as long as any other. The function
 * refuses unless it runs inside this call, and its change commits only with
 * the call's fact.
 */
const PASSWORD_RESET_REQUESTED: ActionDef<ResetRequestedInput> = {
  id: "core.password_reset.requested",
  version: 2,
  target: "company",
  allow: { system: [SIGN_IN.name] },
  undo: {
    kind: "none",
    reason:
      "The mail with the link has left, or will; the link expires by itself, and a newer request replaces it.",
  },
  statements: {
    enqueue: `select weft.request_password_reset(
                       $1::uuid, pg_catalog.decode($2::text, 'hex'), $3::text, $4::text) as id`,
  },
  async run(data, call) {
    const { emailHash, locale, linkBase } = call.input;
    const queued = await data.run("enqueue", [call.callId, emailHash, locale, linkBase]);
    if (queued.rowCount !== 1) throw new Error("the request was not queued");
    return {};
  },
};

/**
 * Every session of a person, locked in the order of their ids: a password reset
 * (S08) and a change of password (S09) lock them so, before the person's row,
 * and two of them never wait on each other in opposite orders.
 */
const LOCK_ALL_SESSIONS =
  "select id from weft_auth.sessions where user_id = $1 order by id for update";

/**
 * Closes every session of the person that no other transaction holds, without
 * waiting, once the person's row is held and the credential version raised. A
 * session opened after LOCK_ALL_SESSIONS read the sessions, and held now by a
 * step that waits for the person's row, stays: waiting for it would deadlock.
 * It was issued under the old version, so the database refuses it everywhere,
 * and the person's next session removes it (migration 0013).
 */
const CLOSE_ALL_SESSIONS = `delete from weft_auth.sessions
                             where id in (select id from weft_auth.sessions
                                           where user_id = $1 for update skip locked)`;

/**
 * A new password set with a reset link (S08). One transaction locks the
 * person's sessions and row, spends the link (only the unused, unrevoked,
 * unexpired link with this id and hash, issued under the current version and
 * after the person's address last changed), raises the credential version,
 * sets the password hash, revokes any other open link and closes every session
 * of the person. Two uses of one link at once: the second waits, then finds it
 * spent, and fails as a whole. A failure at any step keeps nothing: the link
 * stays usable, the password, the version and the sessions stay as they were.
 *
 * The sessions are locked before the person's row, as every step of the second
 * factor does (S07), so a reset and a step never wait on each other in opposite
 * orders; all of them at once, in the order of their ids, as a change of
 * password does (S09), so two of these never wait on each other either. A session a sign-in issues meanwhile is either refused by the
 * database (it checked the old version) or committed before the version rises,
 * and then closed by the last statement, unless a step holds it
 * (CLOSE_ALL_SESSIONS).
 */
const PASSWORD_RESET_COMPLETED: ActionDef<ResetCompletedInput> = {
  id: "core.password_reset.completed",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: {
    kind: "none",
    reason:
      "The old password is not kept, only its replacement; the person sets another one with a new link.",
  },
  statements: {
    lock_sessions: LOCK_ALL_SESSIONS,
    lock_person: "select id from weft_auth.users where id = $1 for update",
    raise_version: `update weft_auth.users
                       set credential_version = credential_version + 1, updated_at = now()
                     where id = $1
                    returning credential_version`,
    spend_link: `update weft_auth.password_resets r set used_at = pg_catalog.clock_timestamp()
                   from weft_auth.users u
                  where r.id = $3 and r.user_id = $1 and r.token_hash = $2
                    and u.id = r.user_id
                    and r.used_at is null and r.revoked_at is null
                    and r.expires_at > pg_catalog.clock_timestamp()
                    and r.credential_version = u.credential_version
                    and r.created_at >= u.credentials_since
                 returning r.id`,
    set_password: `update weft_auth.accounts set password = $2, updated_at = now()
                    where user_id = $1 and provider_id = 'credential'
                   returning id`,
    revoke_others: `update weft_auth.password_resets set revoked_at = now()
                     where user_id = $1 and used_at is null and revoked_at is null`,
    close_sessions: CLOSE_ALL_SESSIONS,
  },
  async run(data, call) {
    const userId = call.target.id;
    const { resetId, tokenHash, passwordHash } = call.input;
    await data.run("lock_sessions", [userId]);
    // The link is checked against the person's row under its lock, before the
    // reset raises the version. Both times are compared in PostgreSQL, at full
    // precision: a JavaScript Date keeps only milliseconds, and an address
    // changed in the same millisecond after the link was issued would pass.
    const person = await data.run("lock_person", [userId]);
    if (person.rowCount !== 1) throw new Error("the person does not exist");
    const spent = await data.run("spend_link", [userId, tokenHash, resetId]);
    if (spent.rowCount !== 1) throw new Error("the reset link is not valid any more");
    const raised = await data.run<{ credential_version: number }>("raise_version", [userId]);
    if (raised.rowCount !== 1) throw new Error("the person does not exist");
    const set = await data.run("set_password", [userId, passwordHash]);
    if (set.rowCount !== 1) throw new Error("the person has no password to replace");
    await data.run("revoke_others", [userId]);
    await data.run("close_sessions", [userId]);
    return {};
  },
};

// Lockout (S09). Every counted failure runs weft.record_sign_in_failure or
// weft.record_secret_failure (migrations 0009 and 0010), which lock the person's row, so
// failures of one person from any session or process are counted one after
// the other. The one that reaches the threshold locks the account, clears the
// count and writes the mail that tells the person, in the same transaction;
// its fact keeps LOCKED_BODY. While the account is locked nothing more is
// counted. Each function refuses unless it runs inside the call of its action
// (the call's id), and its change commits only with the call's fact.
const COUNT_SIGN_IN_FAILURE = {
  count_failure: `select failures, locked
                    from weft.record_sign_in_failure($1::uuid, pg_catalog.decode($2::text, 'hex'),
                                                     $3::uuid, $4::integer)`,
} as const;

// The database checks the session again with the person's row locked, right
// before it counts: open, the person's, and for a change of password a recent
// full session.
const COUNT_SECRET_FAILURE = {
  count_failure: "select failures, locked from weft.record_secret_failure($1, $2, $3, $4)",
} as const;

/** The checks of a person's secret whose failures count towards the lock. */
export type CountedCheck = "sign_in_password" | "change_password" | "enrolment_code";

async function countFailure(
  data: ActionData,
  params: readonly unknown[],
): Promise<{ output: FailureOutput; content?: typeof LOCKED_BODY }> {
  const counted = await data.run<{ failures: number | null; locked: boolean }>(
    "count_failure",
    params,
  );
  const row = counted.rows[0];
  if (row === undefined) throw new Error("the failure was not counted");
  // Locked before this failure: nothing was counted and nothing is kept.
  if (row.failures === null) return { output: { failures: null, locked: true } };
  return row.locked
    ? { output: { failures: row.failures, locked: true }, content: LOCKED_BODY }
    : { output: { failures: row.failures, locked: false } };
}

/**
 * How recently a session must have passed the second factor for the person to
 * change the password from it (the P2 recent-second-factor rule). **[proposal]** An older full
 * session is refused: the person signs in again, with the second factor.
 */
export const RECENT_SECOND_FACTOR_MINUTES = 15;

// The session a change of password is sent from: open, the person's, past the
// second factor (a full session), and past it within
// RECENT_SECOND_FACTOR_MINUTES, by the clock of the database when the
// statement runs (after the sessions are locked), issued under the person's
// current credential version, of an active person (S11): a session a change
// left as a row (migration 0013) never replaces the password.
const FULL_SESSION_STATEMENTS = {
  full_session_open: `select s.id from weft_auth.sessions s
                       join weft_auth.users u on u.id = s.user_id
                       where s.token = $2 and s.user_id = $1
                         and s.expires_at > pg_catalog.clock_timestamp()
                         and s.second_factor_at > pg_catalog.clock_timestamp()
                               - interval '${RECENT_SECOND_FACTOR_MINUTES} minutes'
                         and s.credential_version = u.credential_version
                         and u.deactivated_at is null`,
} as const;

/** Throws unless the session is a recent full session of the person: the call then keeps nothing. */
async function requireFullSession(data: ActionData, userId: string, token: string): Promise<void> {
  const open = await data.run("full_session_open", [userId, token]);
  if (open.rowCount !== 1) throw new Error(SESSION_GONE);
}

const NO_UNDO_FAILURE =
  "It counts a failed attempt against the account, and the last one locks it; a password that signs in clears the count, the lock ends by itself, and the owner can lift it.";

/**
 * A wrong password at sign-in (S09), for any address: the fact targets the
 * company and names no one. The database counts it for the person and the
 * credential generation the sign-in read before checking the password, while
 * they still have that address and password, or for nobody, with the same work.
 */
const SIGN_IN_PASSWORD_REFUSED: ActionDef<SignInFailureInput, FailureOutput> = {
  id: "core.sign_in.password_refused",
  version: 1,
  target: "company",
  allow: { system: [SIGN_IN.name] },
  undo: { kind: "none", reason: NO_UNDO_FAILURE },
  // Only the failure that locks keeps a body, { "locked": true }, as long as
  // the fact itself (12 months).
  content: { keepDays: 365 },
  statements: COUNT_SIGN_IN_FAILURE,
  async run(data, call) {
    const hash = call.input?.emailHash;
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error("a failed sign-in needs the hash of an address");
    }
    // The person and the generation of their credentials the sign-in read
    // before the password was checked, or neither.
    const holder = call.input.holder ?? null;
    if (
      holder !== null &&
      (typeof holder.userId !== "string" || !Number.isInteger(holder.credentialVersion))
    ) {
      throw new Error("a failed sign-in names the person it read, or none");
    }
    return countFailure(data, [
      call.callId,
      hash,
      holder?.userId ?? null,
      holder?.credentialVersion ?? null,
    ]);
  },
};

const PASSWORD_CHANGE_REFUSED: ActionDef<FailureInput, FailureOutput> = {
  id: "core.password.change_refused",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: { kind: "none", reason: NO_UNDO_FAILURE },
  content: { keepDays: 365 },
  statements: {
    lock_session: `select id from weft_auth.sessions where token = $2 and user_id = $1 for update`,
    ...FULL_SESSION_STATEMENTS,
    ...COUNT_SECRET_FAILURE,
  },
  async run(data, call) {
    const userId = call.target.id;
    const token = requiredToken(call.input);
    // Counted only while the session that sent it is open, the person's, and
    // a recent full session.
    const locked = await data.run("lock_session", [userId, token]);
    if (locked.rowCount !== 1) throw new Error(SESSION_GONE);
    await requireFullSession(data, userId, token);
    return countFailure(data, [call.callId, userId, "change_password", token]);
  },
};

const TWO_FACTOR_ENROLMENT_REFUSED: ActionDef<FailureInput, FailureOutput> = {
  id: "core.two_factor.enrolment_refused",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: { kind: "none", reason: NO_UNDO_FAILURE },
  content: { keepDays: 365 },
  statements: { ...SESSION_STATEMENTS, ...COUNT_SECRET_FAILURE },
  async run(data, call) {
    const userId = call.target.id;
    // Counted only while the restricted session that sent it is open.
    const token = requiredToken(call.input);
    await lockSession(data, userId, token);
    return countFailure(data, [call.callId, userId, "enrolment_code", token]);
  },
};

function requiredToken(input: FailureInput | undefined): string {
  const token = input?.sessionToken;
  if (typeof token !== "string" || token === "") throw new Error(SESSION_GONE);
  return token;
}

/**
 * A new password set by the person from a full session, with the current one
 * (S09). One transaction locks every session of the person in the order of
 * their ids, as a password reset does (S08), then checks that the session it
 * was sent from is still open and passed the second factor within
 * RECENT_SECOND_FACTOR_MINUTES; locks the person's row; refuses when the
 * account is locked;
 * sets the password hash; raises the credential version, so every session and
 * reset link issued before stops working (S08); revokes any open reset link;
 * and closes every session of the person, the one that asked included. The
 * person signs in again with the new password and the second factor.
 */
const PASSWORD_CHANGED: ActionDef<PasswordChangeInput> = {
  id: "core.password.changed",
  version: 1,
  target: "user",
  allow: { system: [SIGN_IN.name] },
  undo: {
    kind: "none",
    reason:
      "The old password is not kept, only its replacement; the person changes it again, or sets another one with a reset link.",
  },
  statements: {
    ...FULL_SESSION_STATEMENTS,
    ...ACCOUNT_LOCK_STATEMENTS,
    lock_sessions: LOCK_ALL_SESSIONS,
    lock_person: "select id from weft_auth.users where id = $1 for update",
    raise_version: `update weft_auth.users
                       set credential_version = credential_version + 1, updated_at = now()
                     where id = $1
                    returning credential_version`,
    set_password: `update weft_auth.accounts set password = $2, updated_at = now()
                    where user_id = $1 and provider_id = 'credential'
                   returning id`,
    revoke_links: `update weft_auth.password_resets set revoked_at = now()
                    where user_id = $1 and used_at is null and revoked_at is null`,
    close_sessions: CLOSE_ALL_SESSIONS,
  },
  async run(data, call) {
    const userId = call.target.id;
    const { sessionToken, passwordHash } = call.input;
    // Two changes from two sessions of the person: the second waits here for
    // the first, then finds its own session closed, and keeps nothing.
    await data.run("lock_sessions", [userId]);
    const person = await data.run("lock_person", [userId]);
    if (person.rowCount !== 1) throw new Error("the person does not exist");
    // With every lock held, by the clock of this moment: the wait for the
    // person's row may have outlasted the session or its recent second factor.
    await requireFullSession(data, userId, sessionToken);
    await refuseLocked(data, userId);
    const set = await data.run("set_password", [userId, passwordHash]);
    if (set.rowCount !== 1) throw new Error("the person has no password to replace");
    const raised = await data.run("raise_version", [userId]);
    if (raised.rowCount !== 1) throw new Error("the person does not exist");
    await data.run("revoke_links", [userId]);
    await data.run("close_sessions", [userId]);
    return {};
  },
};

/**
 * The settings of Weft, acting for the company's owner (S09): the system
 * component that carried out the owner's unlock and thresholds (@1), naming
 * the owner's open session. Since migration 0012 the owner acts in their own
 * name, with a grant of S10 (@2), and the database refuses the @1 calls
 * (weft.require_company_owner); they stay registered for the facts that name
 * them.
 */
export const OWNER_SETTINGS = Object.freeze({ kind: "system", name: "owner_settings" } as const);

/** The owner lifts the lock of an account and clears its count (S09, before migration 0012). */
const ACCOUNT_UNLOCKED_V1: ActionDef<UnlockInput> = {
  id: "core.account.unlocked",
  version: 1,
  target: "user",
  allow: { system: [OWNER_SETTINGS.name] },
  undo: {
    kind: "none",
    reason:
      "A lock is set by failed attempts, never by hand; the next failures lock the account again.",
  },
  statements: {
    unlock: "select weft.unlock_account($1, $2, $3) as unlocked",
  },
  async run(data, call) {
    const done = await data.run<{ unlocked: boolean }>("unlock", [
      call.callId,
      call.input.ownerToken,
      call.target.id,
    ]);
    if (done.rows[0]?.unlocked !== true) throw new Error("the account is not locked");
    return {};
  },
};

/**
 * The owner changes the thresholds of the lock (S09, before migration 0012).
 * Its fact keeps the values before and after.
 */
const LOCKOUT_SETTINGS_CHANGED_V1: ActionDef<LockoutSettingsInput> = {
  id: "core.lockout.settings_changed",
  version: 1,
  target: "company",
  allow: { system: [OWNER_SETTINGS.name] },
  // Setting the values before again is the same action, with the values the
  // fact keeps; S19 runs it against the grants of that moment.
  undo: { kind: "inverse", action: "core.lockout.settings_changed@1" },
  content: { keepDays: 365 },
  statements: {
    change: `select previous_max_failures, previous_window_minutes, previous_lock_minutes
               from weft.change_lockout_settings($1, $2, $3, $4, $5)`,
  },
  async run(data, call) {
    const { ownerToken, maxFailures, windowMinutes, lockMinutes } = call.input;
    const changed = await data.run<{
      previous_max_failures: number;
      previous_window_minutes: number;
      previous_lock_minutes: number;
    }>("change", [call.callId, ownerToken, maxFailures, windowMinutes, lockMinutes]);
    const before = changed.rows[0];
    if (before === undefined) throw new Error("the thresholds were not changed");
    return {
      content: {
        before: {
          maxFailures: before.previous_max_failures,
          windowMinutes: before.previous_window_minutes,
          lockMinutes: before.previous_lock_minutes,
        },
        after: { maxFailures, windowMinutes, lockMinutes },
      },
    };
  },
};

/**
 * A person lifts the lock of an account and clears its count, in their own
 * name: one bundle of their roles must update the field "lock" of that person
 * (the ready role "owner" has it). weft.unlock_person_account (migration 0012)
 * checks the person's session and the call again under the lock of the team,
 * before and after the wait for the account, and its change commits only with
 * the call's fact.
 */
const ACCOUNT_UNLOCKED: ActionDef<Record<string, never>> = {
  id: "core.account.unlocked",
  version: 2,
  target: "user",
  allow: { system: [], grant: { resource: "user", operation: "update", fields: ["lock"] } },
  undo: {
    kind: "none",
    reason:
      "A lock is set by failed attempts, never by hand; the next failures lock the account again.",
  },
  statements: {
    unlock: "select weft.unlock_person_account($1, $2) as unlocked",
  },
  async run(data, call) {
    const done = await data.run<{ unlocked: boolean }>("unlock", [call.callId, call.target.id]);
    if (done.rows[0]?.unlocked !== true) throw new Error("the account is not locked");
    return {};
  },
};

/**
 * A person changes the thresholds of the lock, in their own name: one bundle
 * of their roles must update the field "lockout" of the company (the ready role
 * "owner" has it). Its fact keeps the values before and after.
 */
const LOCKOUT_SETTINGS_CHANGED: ActionDef<LockoutSettings> = {
  id: "core.lockout.settings_changed",
  version: 2,
  target: "company",
  allow: {
    system: [],
    grant: { resource: "company", operation: "update", fields: ["lockout"] },
  },
  // Setting the values before again is the same action, with the values the
  // fact keeps; S19 runs it against the grants of that moment.
  undo: { kind: "inverse", action: "core.lockout.settings_changed@2" },
  content: { keepDays: 365 },
  statements: {
    change: `select previous_max_failures, previous_window_minutes, previous_lock_minutes
               from weft.change_person_lockout_settings($1, $2, $3, $4)`,
  },
  async run(data, call) {
    const { maxFailures, windowMinutes, lockMinutes } = call.input;
    const changed = await data.run<{
      previous_max_failures: number;
      previous_window_minutes: number;
      previous_lock_minutes: number;
    }>("change", [call.callId, maxFailures, windowMinutes, lockMinutes]);
    const before = changed.rows[0];
    if (before === undefined) throw new Error("the thresholds were not changed");
    return {
      content: {
        before: {
          maxFailures: before.previous_max_failures,
          windowMinutes: before.previous_window_minutes,
          lockMinutes: before.previous_lock_minutes,
        },
        after: { maxFailures, windowMinutes, lockMinutes },
      },
    };
  },
};

/** What creating a site needs. */
export interface SiteInput {
  /** Trimmed, not blank. */
  readonly name: string;
}

const SITE_CREATED: ActionDef<SiteInput> = {
  id: "core.site.created",
  version: 1,
  target: "site",
  allow: { system: [], grant: { resource: "site", operation: "create", fields: ["name"] } },
  undo: {
    kind: "none",
    reason:
      "People and records come to belong to a site; closing one is a separate decision of a later slice, not a step back.",
  },
  statements: {
    add_site: "select weft.team_create_site($1, $2, $3)",
  },
  async run(data, call) {
    await data.run("add_site", [call.callId, call.target.id, call.input.name]);
    return {};
  },
};

/** The opening hours of a site (site-hours.ts), checked already, and the ones they start from. */
export interface SiteHoursInput {
  readonly mark: string;
  readonly data: object;
}

const SITE_HOURS_SET: ActionDef<SiteHoursInput> = {
  id: "core.site.hours_set",
  version: 1,
  target: "site",
  allow: { system: [], grant: { resource: "site", operation: "update", fields: ["name"] } },
  undo: {
    kind: "none",
    reason: "A person sets the hours again in Settings; the fact keeps the ones it replaced.",
  },
  content: { keepDays: 365 },
  statements: {
    set_hours: "select weft.team_set_site_hours($1, $2, $3, $4::jsonb) as previous",
  },
  async run(data, call) {
    const set = await data.run<{ previous: string[] }>("set_hours", [
      call.callId,
      call.target.id,
      call.input.mark,
      JSON.stringify(call.input.data),
    ]);
    return { content: { previous: set.rows[0]?.previous ?? [] } };
  },
};

/** A change of the key of a website (site-key.ts). A new key arrives as its hash. */
export type SiteKeyInput = SiteKeyChange & {
  readonly seen: string | null;
  readonly digest?: string;
};

const SITE_KEY_SET: ActionDef<SiteKeyInput> = {
  id: "core.site.key_set",
  version: 1,
  target: "site",
  allow: { system: [], grant: { resource: "site", operation: "update", fields: ["name"] } },
  undo: { kind: "none", reason: "A key that was replaced must not work again." },
  content: { keepDays: 365 },
  statements: {
    set_key: "select weft.team_set_site_key($1, $2, $3::jsonb) as previous",
  },
  async run(data, call) {
    const set = await data.run<{ previous: string[] }>("set_key", [
      call.callId,
      call.target.id,
      JSON.stringify(call.input),
    ]);
    return { content: { previous: set.rows[0]?.previous ?? [] } };
  },
};

/** What creating a person needs. The password arrives hashed. */
export interface PersonInput {
  readonly name: string;
  /** Trimmed and in lowercase. */
  readonly email: string;
  /** The password hash Better Auth verifies at sign-in (scrypt). */
  readonly passwordHash: string;
}

const PERSON_CREATED: ActionDef<PersonInput> = {
  id: "core.person.created",
  version: 1,
  target: "user",
  allow: {
    system: [],
    grant: { resource: "user", operation: "create", fields: ["name", "email"] },
  },
  undo: {
    kind: "none",
    reason:
      "The person may already have signed in; someone who leaves is deactivated instead (S11).",
  },
  statements: {
    add_person: "select weft.team_create_person($1, $2, $3, $4, $5)",
  },
  async run(data, call) {
    const { name, email, passwordHash } = call.input;
    await data.run("add_person", [call.callId, call.target.id, name, email, passwordHash]);
    return {};
  },
};

/** The new set of roles, or of sites, of a person: ids, each once. */
export interface SetInput {
  readonly ids: readonly string[];
}

/** The body kept with the fact of a change of roles or sites: the set it replaced. */
export interface ReplacedSet {
  readonly previous: readonly string[];
}

// A change of roles or sites runs in the database, under the lock of the team
// of the company: the call is admitted again there, the set it replaces is
// read under the same lock, and the company keeps at least one owner
// (weft.team_set_roles(), weft.team_set_sites(), migration 0011). The fact
// keeps that set.
const PERSON_ROLES_SET: ActionDef<SetInput> = {
  id: "core.person.roles_set",
  version: 1,
  target: "user",
  allow: { system: [], grant: { resource: "user", operation: "update", fields: ["roles"] } },
  undo: { kind: "inverse", action: "core.person.roles_set@1" },
  content: { keepDays: 365 },
  statements: {
    set_roles: "select weft.team_set_roles($1, $2, $3::uuid[]) as previous",
  },
  async run(data, call) {
    const set = await data.run<{ previous: string[] }>("set_roles", [
      call.callId,
      call.target.id,
      [...call.input.ids],
    ]);
    const replaced: ReplacedSet = { previous: set.rows[0]?.previous ?? [] };
    return { content: replaced };
  },
};

/** The cap of the disk the owner authorises (S13), in bytes. */
export interface DiskCapInput {
  readonly capBytes: number;
}

/**
 * A person raises the disk cap of the instance, in their own name: one bundle
 * of their roles must update the field "disk_cap" of the company (the ready
 * role "owner" has it). It only raises the cap, never past what the disk holds
 * by the latest measurement (migration 0014); its fact keeps the cap it
 * replaced. Nothing else changes the cap: the measurement never does.
 */
const DISK_CAP_AUTHORISED: ActionDef<DiskCapInput> = {
  id: "core.disk.cap_authorised",
  version: 1,
  target: "company",
  allow: {
    system: [],
    grant: { resource: "company", operation: "update", fields: ["disk_cap"] },
  },
  undo: {
    kind: "none",
    reason:
      "The owner only raises the cap: a smaller one could refuse data Weft already keeps, so it is not offered.",
  },
  content: { keepDays: 365 },
  statements: {
    authorise: "select weft.authorise_disk_cap($1, $2::bigint) as previous",
  },
  async run(data, call) {
    const set = await data.run<{ previous: string[] }>("authorise", [
      call.callId,
      String(call.input.capBytes),
    ]);
    const replaced: ReplacedSet = { previous: set.rows[0]?.previous ?? [] };
    return { content: replaced };
  },
};

const PERSON_SITES_SET: ActionDef<SetInput> = {
  id: "core.person.sites_set",
  version: 1,
  target: "user",
  allow: { system: [], grant: { resource: "user", operation: "update", fields: ["sites"] } },
  undo: { kind: "inverse", action: "core.person.sites_set@1" },
  content: { keepDays: 365 },
  statements: {
    set_sites: "select weft.team_set_sites($1, $2, $3::uuid[]) as previous",
  },
  async run(data, call) {
    const set = await data.run<{ previous: string[] }>("set_sites", [
      call.callId,
      call.target.id,
      [...call.input.ids],
    ]);
    const replaced: ReplacedSet = { previous: set.rows[0]?.previous ?? [] };
    return { content: replaced };
  },
};

// The changes of S11 run in the database too, under the lock of the team
// (migration 0013): nobody does them to themselves, and the company keeps an
// active owner who has the second factor.

/** The person a change of S11 applies to is its target: it needs no input. */
export type NoInput = Record<string, never>;

const PERSON_SECOND_FACTOR_RESET: ActionDef<NoInput> = {
  id: "core.person.second_factor_reset",
  version: 1,
  target: "user",
  allow: {
    system: [],
    grant: { resource: "user", operation: "update", fields: ["second_factor"] },
  },
  undo: {
    kind: "none",
    reason:
      "The secret and the recovery codes are removed and never kept; the person enrols a new second factor instead.",
  },
  statements: {
    reset: "select weft.team_reset_second_factor($1, $2)",
  },
  async run(data, call) {
    await data.run("reset", [call.callId, call.target.id]);
    return {};
  },
};

const PERSON_DEACTIVATED: ActionDef<NoInput> = {
  id: "core.person.deactivated",
  version: 1,
  target: "user",
  allow: { system: [], grant: { resource: "user", operation: "update", fields: ["active"] } },
  undo: { kind: "inverse", action: "core.person.reactivated@1" },
  statements: {
    deactivate: "select weft.team_deactivate_person($1, $2)",
  },
  async run(data, call) {
    await data.run("deactivate", [call.callId, call.target.id]);
    return {};
  },
};

const PERSON_REACTIVATED: ActionDef<NoInput> = {
  id: "core.person.reactivated",
  version: 1,
  target: "user",
  allow: { system: [], grant: { resource: "user", operation: "update", fields: ["active"] } },
  undo: { kind: "inverse", action: "core.person.deactivated@1" },
  statements: {
    reactivate: "select weft.team_reactivate_person($1, $2)",
  },
  async run(data, call) {
    await data.run("reactivate", [call.callId, call.target.id]);
    return {};
  },
};

/** Whether a role requires the second factor. */
export interface RequirementInput {
  readonly required: boolean;
}

/** The body kept with the fact of a change of a role's requirement: the value it replaced. */
export interface ReplacedRequirement {
  /** ["true"] or ["false"]. */
  readonly previous: readonly string[];
}

const ROLE_SECOND_FACTOR_SET: ActionDef<RequirementInput> = {
  id: "core.role.second_factor_set",
  version: 1,
  target: "role",
  allow: {
    system: [],
    grant: { resource: "role", operation: "update", fields: ["second_factor"] },
  },
  undo: { kind: "inverse", action: "core.role.second_factor_set@1" },
  content: { keepDays: 365 },
  statements: {
    set_requirement: "select weft.team_set_role_second_factor($1, $2, $3) as previous",
  },
  async run(data, call) {
    const set = await data.run<{ previous: string[] }>("set_requirement", [
      call.callId,
      call.target.id,
      call.input.required,
    ]);
    const replaced: ReplacedRequirement = { previous: set.rows[0]?.previous ?? [] };
    return { content: replaced };
  },
};

// The contacts of S14 (contacts.ts) are written in the database too, inside
// the admitted call and under the lock of the team (migration 0015): the
// database places a new contact at one of the person's sites, assigns it to
// them, and checks again that one single bundle covers every field written.

/**
 * A person creates a contact, in their own name: one bundle of their roles
 * must create its name (with the scope the new contact will have: one of the
 * person's sites, the person as assignee), and the same bundle every other
 * field written. The target is the id the seed of the input gives
 * (contactIdFromSeed()); the database refuses any other.
 */
const CONTACT_CREATED: ActionDef<ContactCreation> = {
  id: "core.contact.created",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "create", fields: ["name"] } },
  undo: {
    kind: "none",
    reason:
      "Once it exists, a contact is worked on, noted and linked; removing one is a decision of a later slice, not a step back.",
  },
  statements: {
    add_contact: "select weft.contact_create($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
  },
  async run(data, call) {
    const { seed, kind, name, source, address, siteId, email, phone } = call.input;
    await data.run("add_contact", [
      call.callId,
      call.target.id,
      seed,
      kind,
      name,
      source,
      address,
      siteId,
      email,
      phone,
    ]);
    return { output: call.callId };
  },
};

/** A person adds a note to a contact: one bundle of their roles must update its notes. */
const CONTACT_NOTE_ADDED: ActionDef<NoteInput> = {
  id: "core.contact.note_added",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
  undo: {
    kind: "none",
    reason:
      "A note says what someone wrote at that moment and stays with the contact; a later note corrects it.",
  },
  statements: {
    protected_text: "select weft.add_subject_text($1,$2,$3,$4,$5,$6,$7)",
    add_note: "select weft.contact_add_note($1, $2, $3)",
  },
  async run(data, call) {
    if (call.input.policy !== undefined) {
      await data.run("protected_text", [
        call.callId,
        call.target.id,
        call.input.policy,
        call.input.body,
        null,
        null,
        null,
      ]);
      return {};
    }
    await data.run("add_note", [call.callId, call.target.id, call.input.body]);
    return {};
  },
};

/** Logically cancels an unchanged call using the history inverse. */
const CONTACT_CALL_CANCELLED: ActionDef<{ fact: string }> = {
  id: "core.contact.call_cancelled",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "update", fields: ["activities"] },
  },
  undo: { kind: "none", reason: "The cancelled call remains in history." },
  statements: { cancel: "select weft.cancel_unchanged_call($1,$2,$3)" },
  async run(data, call) {
    await data.run("cancel", [call.callId, call.target.id, call.input.fact]);
    return {};
  },
};

/** Schedules a call, meeting or task under the contact's activity grant. */
const CONTACT_ACTIVITY_ADDED: ActionDef<
  ActivityInput & { assistant?: { op: "request" | "confirm"; stamp: string; id?: string } }
> = {
  id: "core.contact.activity_added",
  version: 1,
  target: "contact",
  allow: {
    // Only the database worker can bind the responsible person and task.
    system: ["automation"],
    grant: { resource: "contact", operation: "update", fields: ["activities"] },
  },
  undo: { kind: "inverse", action: "core.contact.call_cancelled@1" },
  statements: {
    protected_text: "select weft.add_subject_text($1,$2,$3,$4,$5,$6,$7)",
    assistant_call: "select weft.record_ai($1,$2,$3) as event",
    with_outcome: "select weft.activity_with_outcome($1,$2,$3,$4,$5,$6,$7,$8)",
    add_activity: "select weft.contact_add_activity($1, $2, $3, $4, $5, $6)",
  },
  async run(data, call) {
    const { kind, title, localTime, assignee } = call.input;
    if (call.input.assistant) {
      const { op, stamp, id } = call.input.assistant;
      if (
        kind !== "call" ||
        assignee !== null ||
        call.input.policy ||
        call.input.outcome ||
        !["request", "confirm"].includes(op)
      )
        throw Error("invalid_call");
      const result = await data.run("assistant_call", [
        call.target.id,
        op,
        { stamp, id, fact: call.callId, values: { title, time: localTime } },
      ]);
      if (!result.rows[0]?.event) throw Error("stale_call");
      return { output: call.callId };
    }
    if (call.input.outcome) {
      await data.run("with_outcome", [
        call.callId,
        call.target.id,
        kind,
        title,
        localTime,
        assignee,
        call.input.policy ?? null,
        call.input.outcome,
      ]);
      return {};
    }
    if (call.input.policy !== undefined) {
      await data.run("protected_text", [
        call.callId,
        call.target.id,
        call.input.policy,
        title,
        kind,
        localTime,
        assignee,
      ]);
      return {};
    }
    await data.run("add_activity", [call.callId, call.target.id, kind, title, localTime, assignee]);
    return {};
  },
};

const CONTACT_TASK_CHANGED: ActionDef<TaskChange, string> = {
  id: "core.contact.task_changed",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "update", fields: ["activities"] },
  },
  undo: { kind: "inverse", action: "core.contact.task_changed@1" },
  content: { keepDays: 365 },
  statements: {
    change_task: "select weft.contact_change_task($1, $2, $3, $4, $5, $6, $7, $8) as previous",
  },
  async run(data, call) {
    const input = taskChangeInput(call.input);
    const result = await data.run<{ previous: string[] }>("change_task", [
      call.callId,
      call.target.id,
      input.operation,
      "task" in input ? input.task : null,
      input.revision,
      input.operation === "edit" ? input.title : null,
      input.operation === "edit" ? input.localTime : null,
      input.operation === "reassign" ? input.assignee : null,
    ]);
    return { output: call.callId, content: { previous: result.rows[0]?.previous } };
  },
};

const CONTACT_APPOINTMENT_CHANGED: ActionDef<AppointmentChange, string> = {
  id: "core.contact.appointment_changed",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "update", fields: ["activities"] },
  },
  undo: { kind: "inverse", action: "core.contact.appointment_changed@1" },
  content: { keepDays: 365 },
  statements: {
    change_appointment:
      "select weft.contact_change_appointment($1, $2, $3, $4, $5, $6, $7) as previous",
    // Apart, so that a database without 0155 still moves an appointment.
    hand_appointment:
      "select weft.contact_change_appointment($1, $2, $3, $4, $5, $6, $7, $8) as previous",
  },
  async run(data, call) {
    const input = appointmentChangeInput(call.input);
    const receiver = input.operation === "move" ? input.assignee : undefined;
    const statement = receiver ? "hand_appointment" : "change_appointment";
    const result = await data.run<{ previous: string[] }>(statement, [
      call.callId,
      call.target.id,
      input.operation,
      "appointment" in input ? input.appointment : null,
      input.revision,
      input.operation === "move" ? input.localTime : null,
      input.operation === "close" ? input.outcome : null,
      ...(receiver ? [receiver] : []),
    ]);
    return { output: call.callId, content: { previous: result.rows[0]?.previous } };
  },
};

export interface BookingSettledInput {
  readonly booking: string;
  /** Who receives the visit; null gives the hour back to the website. */
  readonly assignee: string | null;
}

/** A person decides about a booking of the website that could not have its appointment (site-booking.ts). */
const CONTACT_BOOKING_SETTLED: ActionDef<BookingSettledInput> = {
  id: "core.contact.booking_settled",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "update", fields: ["activities"] },
  },
  undo: { kind: "none", reason: "An hour that was given back can be booked by somebody else." },
  content: { keepDays: 365 },
  statements: {
    settle_booking: "select weft.contact_settle_booking($1, $2, $3, $4) as previous",
  },
  async run(data, call) {
    const set = await data.run<{ previous: string[] }>("settle_booking", [
      call.callId,
      call.target.id,
      call.input.booking,
      call.input.assignee,
    ]);
    return { content: { previous: set.rows[0]?.previous ?? [] } };
  },
};

// The status of a contact (S15, contact-statuses.ts), written in the database
// inside the admitted call and under the lock of the team (migration 0016),
// with the history of every change. The admission of a change of status is the
// one of any change of a contact: its scope, and its site for "own".

/**
 * A person sets the status of a contact: one bundle of their roles must update
 * its field "status" and read it (migration 0016). The history row of the call
 * keeps the status it replaced, so the inverse is this same action back to
 * that status; a call that changed nothing has no history row, and leaves
 * nothing to undo.
 */
const CONTACT_STATUS_CHANGED: ActionDef<StatusChangeInput, StatusChangeOutput> = {
  id: "core.contact.status_changed",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["status"] } },
  undo: { kind: "inverse", action: "core.contact.status_changed@1" },
  statements: {
    with_deadline: "select weft.status_with_deadline($1,$2,$3,$4) as changed",
    set_status: "select weft.contact_set_status($1, $2, $3) as changed",
  },
  async run(data, call) {
    const set = await data.run<{ changed: boolean }>(
      call.input.deadline !== undefined ? "with_deadline" : "set_status",
      [
        call.callId,
        call.target.id,
        call.input.statusId,
        ...(call.input.deadline !== undefined ? [call.input.deadline] : []),
      ],
    );
    return { output: { changed: set.rows[0]?.changed === true } };
  },
};

// Validate the whole ordered selection in SQL. Each follow uses the single
// contact writer so one refusal rolls back the batch and all of its facts.
const CONTACT_STATUS_CHANGED_MANY: ActionDef<BulkStatusInput> = {
  id: "core.contact.status_changed_many",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["status"] } },
  undo: { kind: "none", reason: "Change the selected contacts again." },
  statements: { batch: "select weft.contact_set_status_many($1, $2, $3) as contacts" },
  async run(data, call) {
    const { contacts, status } = call.input;
    const batch = await data.run<{ contacts: string[] }>("batch", [call.callId, contacts, status]);
    const ordered = batch.rows[0]?.contacts;
    if (!ordered?.length) throw new Error("Missing status batch");
    return {
      follow: ordered.map((id) => ({
        action: "core.contact.status_changed@1",
        target: { kind: "contact", id },
        input: { statusId: status },
      })),
    };
  },
};

/**
 * A contact becomes a customer: it moves to the first status of type
 * "customer", unless its status is of that type already. A won deal runs it
 * in the same transaction as the move (S34). A plugin may call it too.
 * Admitted on the same bundles as a change of status. The history row of the
 * call keeps the status it replaced;
 * a call that changed nothing has none, and leaves nothing to undo.
 */
const CONTACT_BECAME_CUSTOMER: ActionDef<NoInput, BecameCustomerOutput> = {
  id: "core.contact.became_customer",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["status"] } },
  undo: { kind: "inverse", action: "core.contact.status_changed@1" },
  statements: {
    become_customer: "select weft.contact_become_customer($1, $2) as status",
  },
  async run(data, call) {
    const moved = await data.run<{ status: string | null }>("become_customer", [
      call.callId,
      call.target.id,
    ]);
    return { output: { statusId: moved.rows[0]?.status ?? null } };
  },
};

// The merge of two contacts (S16, duplicates.ts), written in the database
// inside the admitted call and under the lock of the team (migration 0017).
// The admission matches the contact that stays (the target); the database
// checks both contacts again inside the call.

/**
 * A person merges a contact into another (the target): they read every field
 * of both, and one single bundle of their roles updates every field of both.
 * One bundle must also update deals of both. A deal moved after the merge
 * blocks undoing it.
 * What the target lacks of the absorbed contact moves to it, with its notes
 * and the history of its status; its shares stay with the absorbed contact,
 * which reads as missing from then on, so no one reads the target through
 * them. The fact keeps the absorbed contact; the inverse gives back exactly
 * what this merge moved, while every moved row is as the merge left it.
 */
const CONTACT_MERGED: ActionDef<MergeInput> = {
  id: "core.contact.merged",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: {
      resource: "contact",
      operation: "update",
      fields: ["address", "email", "name", "notes", "phone", "source", "status"],
    },
  },
  undo: { kind: "inverse", action: "core.contact.unmerged@1" },
  content: { keepDays: 365 },
  statements: {
    close_sales: "select pg_catalog.set_config('weft.sales_barrier','closed',true)",
    merge: "select weft.contact_merge($1, $2, $3) as previous",
  },
  async run(data, call) {
    if (!(await salesBarrierReady())) await data.run("close_sales", []);
    const merged = await data.run<{ previous: string[] }>("merge", [
      call.callId,
      call.target.id,
      call.input.absorbedId,
    ]);
    const kept: MergedContact = { previous: merged.rows[0]?.previous ?? [] };
    return { content: kept };
  },
};

/**
 * A person undoes the merge of a contact into the target: the latest merge
 * into it that is not undone, under the rules of the merge. What it moved
 * goes back, and the absorbed contact is one of its own again; the inverse is
 * the merge.
 */
const CONTACT_UNMERGED: ActionDef<MergeInput> = {
  id: "core.contact.unmerged",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: {
      resource: "contact",
      operation: "update",
      fields: ["address", "email", "name", "notes", "phone", "source", "status"],
    },
  },
  undo: { kind: "inverse", action: "core.contact.merged@1" },
  content: { keepDays: 365 },
  statements: {
    close_sales: "select pg_catalog.set_config('weft.sales_barrier','closed',true)",
    unmerge: "select weft.contact_unmerge($1, $2, $3) as previous",
  },
  async run(data, call) {
    if (!(await salesBarrierReady())) await data.run("close_sales", []);
    const unmerged = await data.run<{ previous: string[] }>("unmerge", [
      call.callId,
      call.target.id,
      call.input.absorbedId,
    ]);
    const kept: MergedContact = { previous: unmerged.rows[0]?.previous ?? [] };
    return { content: kept };
  },
};

/**
 * A label as a statement can bind it: PostgreSQL holds no NUL in a text, so
 * each one becomes a space, as statusLabel() makes of every control character;
 * the database applies the rest of that rule (weft.contact_status_label()).
 * A label written straight through the registry is kept as the form keeps it.
 */
function boundLabel(label: string | null): string | null {
  return typeof label === "string" ? label.replaceAll("\u0000", " ") : label;
}

/**
 * A person adds a status, or a sub-status, to the company: one bundle of their
 * roles must create its label and its colour (the owner). The target is the id
 * the seed of the input gives (contactStatusIdFromSeed()).
 */
const CONTACT_STATUS_CREATED: ActionDef<StatusCreation> = {
  id: "core.contact_status.created",
  version: 1,
  target: "contact_status",
  allow: {
    system: [],
    grant: { resource: "contact_status", operation: "create", fields: ["label", "colour"] },
  },
  undo: {
    kind: "none",
    reason:
      "Once it exists, contacts and their history may name a status; removing one is a decision of a later slice, not a step back.",
  },
  statements: {
    add_status: "select weft.contact_status_create($1, $2, $3, $4, $5, $6, $7)",
  },
  async run(data, call) {
    const { seed, type, parentId, label, colour } = call.input;
    await data.run("add_status", [
      call.callId,
      call.target.id,
      seed,
      type,
      parentId,
      boundLabel(label),
      colour,
    ]);
    return {};
  },
};

/** The body kept with the fact of a renamed or recoloured status: what it replaced. */
export interface ReplacedStatus {
  /** [label, colour]; "" for a ready status that had no label of its own. */
  readonly previous: readonly string[];
}

/**
 * A person renames a status, or changes its colour: one bundle of their roles
 * must update both (the owner). The type never changes. The fact keeps the
 * label and colour it replaced, so the inverse is this same action.
 */
const CONTACT_STATUS_EDITED: ActionDef<StatusEditInput> = {
  id: "core.contact_status.changed",
  version: 1,
  target: "contact_status",
  allow: {
    system: [],
    grant: { resource: "contact_status", operation: "update", fields: ["label", "colour"] },
  },
  undo: { kind: "inverse", action: "core.contact_status.changed@1" },
  content: { keepDays: 365 },
  statements: {
    edit_status: "select weft.contact_status_change($1, $2, $3, $4) as previous",
  },
  async run(data, call) {
    const edited = await data.run<{ previous: string[] }>("edit_status", [
      call.callId,
      call.target.id,
      boundLabel(call.input.label),
      call.input.colour,
    ]);
    const replaced: ReplacedStatus = { previous: edited.rows[0]?.previous ?? [] };
    return { content: replaced };
  },
};

/**
 * The body kept with the fact of a move that moved a status: [direction,
 * sibling it swapped with, position it left, position it took]. A move that
 * changed nothing keeps no body, and leaves nothing to undo.
 */
export interface MovedStatus {
  readonly previous: readonly string[];
}

/**
 * A person moves a status one place up or down among its siblings: one bundle
 * of their roles must update the position of every status (the owner), since
 * the sibling moves too. The fact keeps what the move did, so the inverse is
 * the move the other way, while the same sibling is still next to it.
 */
const CONTACT_STATUS_MOVED: ActionDef<StatusMoveInput, StatusMoveOutput> = {
  id: "core.contact_status.moved",
  version: 1,
  target: "contact_status",
  allow: {
    system: [],
    grant: { resource: "contact_status", operation: "update", fields: ["position"] },
  },
  undo: { kind: "inverse", action: "core.contact_status.moved@1" },
  content: { keepDays: 365 },
  statements: {
    move_status: "select weft.contact_status_move($1, $2, $3) as swapped",
  },
  async run(data, call) {
    const moved = await data.run<{ swapped: string[] | null }>("move_status", [
      call.callId,
      call.target.id,
      call.input.direction,
    ]);
    const swapped = moved.rows[0]?.swapped ?? null;
    if (swapped === null) return { output: { moved: false } };
    const kept: MovedStatus = { previous: swapped };
    return { output: { moved: true }, content: kept };
  },
};

const CONTACT_RELATION_CHANGED: ActionDef<ContactRelationChange> = {
  id: "core.contact.relation_changed",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "update", fields: ["relations"] },
  },
  undo: { kind: "inverse", action: "core.contact.relation_changed@1" },
  content: { keepDays: 365 },
  statements: {
    set_relation: "select weft.contact_relation_set($1, $2, $3, $4, $5, $6) as previous",
  },
  async run(data, call) {
    const { relatedId, expectedRevision, type, direction } = contactRelationChange(
      call.target.id,
      call.input?.relatedId,
      call.input?.expectedRevision,
      call.input?.type,
      call.input?.direction,
    );
    const result = await data.run<{ previous: (string | null)[] }>("set_relation", [
      call.callId,
      call.target.id,
      relatedId,
      expectedRevision,
      type,
      direction,
    ]);
    return { content: { previous: result.rows[0]?.previous } };
  },
};

/**
 * A person hands a contact to a colleague of its site. The relatives follow in
 * the same transaction, each with a fact of its own, once the database has found
 * the same ones again; the inverse is the same action the other way.
 */
const CONTACT_HANDED_OVER: ActionDef<HandoverInput> = {
  id: "core.contact.handed_over",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["assignee"] } },
  undo: { kind: "inverse", action: "core.contact.handed_over@1" },
  content: { keepDays: 365 },
  statements: {
    hand_over: "select weft.contact_hand_over($1, $2, $3, $4, $5, $6) as previous",
    hand_over_group: "select weft.contact_hand_over_group($1, $2, $3, $4, $5, $6) as previous",
  },
  async run(data, call) {
    const { from, to, reason, family = [], batch } = call.input;
    if (family.length > HANDOVER_FAMILY_LIMIT) throw new TypeError("too many relatives");
    const relatives = family.length ? family.map((member) => `${member.id}:${member.from}`) : null;
    const start = [call.callId, call.target.id, from, to];
    const result = await (batch === undefined
      ? data.run<{ previous: string[] }>("hand_over", [...start, reason, relatives])
      : data.run<{ previous: string[] }>("hand_over_group", [...start, relatives, batch]));
    return {
      content: { previous: result.rows[0]?.previous },
      follow: family.map((member) => ({
        action: "core.contact.handed_over@1",
        target: { kind: "contact", id: member.id },
        input: { from: member.from, to, reason, ...(batch === undefined ? {} : { batch }) },
      })),
    };
  },
};

/**
 * A colleague takes a contact over with the phone number or the email address
 * of the customer. The relatives follow in the same transaction. The inverse
 * gives the contact back.
 */
const CONTACT_TAKEN: ActionDef<TakeInput> = {
  id: "core.contact.taken",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "create", fields: ["name"] },
  },
  undo: { kind: "inverse", action: "core.contact.handed_over@1" },
  content: { keepDays: 365 },
  statements: { take: "select weft.contact_take($1, $2, $3, $4, $5, $6, $7, $8) as previous" },
  async run(data, call) {
    const { from, probe, via = null, family = [] } = call.input;
    if (family.length > HANDOVER_FAMILY_LIMIT) throw new TypeError("too many relatives");
    const result = await data.run<{ previous: string[] }>("take", [
      call.callId,
      call.target.id,
      from,
      probe?.name ?? null,
      probe?.email ?? null,
      probe?.phone ?? null,
      family.length ? family.map((member) => `${member.id}:${member.from}`) : null,
      via,
    ]);
    return {
      content: { previous: result.rows[0]?.previous },
      follow: family.map((member) => ({
        action: "core.contact.taken@1",
        target: { kind: "contact", id: member.id },
        input: { from: member.from, via: call.callId },
      })),
    };
  },
};

/** One save of the data of a contact (contact-details.ts): the inverse is another save. */
const CONTACT_DETAILS_CHANGED: ActionDef<{ changes: readonly unknown[] }> = {
  id: "core.contact.details_changed",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["name"] } },
  undo: { kind: "inverse", action: "core.contact.details_changed@1" },
  content: { keepDays: 365 },
  statements: { change_details: "select weft.contact_change_details($1, $2, $3) as previous" },
  async run(data, call) {
    const result = await data.run<{ previous: string[] }>("change_details", [
      call.callId,
      call.target.id,
      JSON.stringify(call.input.changes),
    ]);
    return { content: { previous: result.rows[0]?.previous } };
  },
};

/**
 * A person opened WhatsApp from the card of the contact (contacts.ts). Weft does not know whether
 * they sent anything. A second click within two minutes finds the first trace and leaves none.
 */
const CONTACT_WHATSAPP_OPENED: ActionDef = {
  id: "core.contact.whatsapp_opened",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["phone"] } },
  undo: { kind: "none", reason: "WhatsApp is already open: there is nothing to take back" },
  statements: { whatsapp_opened: "select weft.contact_whatsapp_opened($1, $2) as made" },
  async run(data, call) {
    const { rows } = await data.run<{ made: boolean }>("whatsapp_opened", [
      call.callId,
      call.target.id,
    ]);
    return rows[0]?.made === true ? {} : { unchanged: true };
  },
};

const CONTACT_PHONE_CHANGED: ActionDef<{ channel: string; phone: string }> = {
  id: "core.contact.phone_changed",
  version: 1,
  target: "contact",
  allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["phone"] } },
  undo: { kind: "inverse", action: "core.contact.phone_changed@1" },
  content: { keepDays: 365 },
  statements: { change_phone: "select weft.contact_change_phone($1, $2, $3, $4) as previous" },
  async run(data, call) {
    const { channel, phone } = call.input;
    const result = await data.run<{ previous: string[] | null }>("change_phone", [
      call.callId,
      call.target.id,
      channel,
      phone,
    ]);
    const previous = result.rows[0]?.previous;
    return previous == null ? {} : { content: { previous } };
  },
};

const AUDIT_SEARCH: ActionDef<
  { actor: string; reason: string; after: string | null },
  ActorHistory
> = {
  id: "core.audit.actor_searched",
  version: 1,
  target: "audit_search",
  allow: { system: [], grant: { resource: "audit_search", operation: "read", fields: ["facts"] } },
  undo: { kind: "none", reason: "A completed security investigation read cannot be taken back." },
  content: { keepDays: 365 },
  statements: { search_actor: "select weft.audit_search_actor($1, $2, $3, $4) as result" },
  async run(data, call) {
    const result = await data.run<{ result: ActorHistory & { previous: string[] } }>(
      "search_actor",
      [call.callId, call.input.actor, call.input.reason, call.input.after],
    );
    const row = result.rows[0]?.result;
    if (row === undefined) throw new Error("audit search returned no result");
    const { previous, ...output } = row;
    return { content: { previous }, output };
  },
};

const IMPORT_SESSION_OPENED: ActionDef<ImportSessionOpenInput, string> = {
  id: "core.import.session_opened",
  version: 1,
  target: "company",
  allow: {
    system: [],
    grant: { resource: "company", operation: "update", fields: ["import"] },
  },
  undo: {
    kind: "none",
    reason: "An opened import session is closed, aborted or revoked explicitly rather than undone.",
  },
  statements: {
    open: "select weft.import_session_open($1, $2, $3, $4, $5, $6, $7) as expires_at",
  },
  async run(data, call) {
    const { sessionId, source, adapterKind, adapterVersion, batchKey, tokenHash, validMinutes } =
      call.input;
    const res = await data.run<{ expires_at: string }>("open", [
      sessionId,
      source,
      adapterKind,
      adapterVersion,
      batchKey,
      tokenHash,
      validMinutes,
    ]);
    const expiresAt = res.rows[0]?.expires_at;
    if (!expiresAt) throw new Error("import session did not open");
    return { output: new Date(expiresAt).toISOString() };
  },
};

const IMPORT_SESSION_CLOSED: ActionDef<ImportSessionCloseInput, string> = {
  id: "core.import.session_closed",
  version: 1,
  target: "company",
  allow: {
    system: [],
    grant: { resource: "company", operation: "update", fields: ["import"] },
  },
  undo: {
    kind: "none",
    reason: "Closing an import session ends its authorization window permanently.",
  },
  statements: {
    close: "select weft.import_session_close($1, $2, $3) as closed_at",
  },
  async run(data, call) {
    const { sessionId, tokenHash, state } = call.input;
    const res = await data.run<{ closed_at: string }>("close", [sessionId, tokenHash, state]);
    const closedAt = res.rows[0]?.closed_at;
    if (!closedAt) throw new Error("import session did not close");
    return { output: new Date(closedAt).toISOString() };
  },
};

const IMPORT_SESSION_REVOKED: ActionDef<ImportSessionRevokeInput, string> = {
  id: "core.import.session_revoked",
  version: 1,
  target: "company",
  allow: {
    system: [],
    grant: { resource: "company", operation: "update", fields: ["import"] },
  },
  undo: {
    kind: "none",
    reason: "Revoking an import session permanently invalidates its authorization token.",
  },
  statements: {
    revoke: "select weft.import_session_revoke($1) as revoked_at",
  },
  async run(data, call) {
    const { sessionId } = call.input;
    const res = await data.run<{ revoked_at: string }>("revoke", [sessionId]);
    const revokedAt = res.rows[0]?.revoked_at;
    if (!revokedAt) throw new Error("import session did not revoke");
    return { output: new Date(revokedAt).toISOString() };
  },
};

const CONTACT_IMPORTED: ActionDef<
  ImportContactActionInput,
  { outcome: "applied" | "updated"; targetId: string; receiptId: string }
> = {
  id: "core.contact.imported",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "create", fields: ["name"] },
  },
  undo: {
    kind: "none",
    reason:
      "Historical import records are reconciled through the import ledger rather than interactive undo.",
  },
  statements: {
    apply:
      "select weft.import_apply_contact($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) as result",
    // The package declares that nobody recorded the author.
    apply_declared:
      "select weft.import_contact_declared($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,true) as result",
  },
  async run(data, call) {
    const i = call.input;
    const res = await data.run<{
      result: {
        outcome: "applied" | "updated";
        targetId: string;
        receiptId: string;
      };
    }>(i.createdById === null ? "apply_declared" : "apply", [
      call.callId,
      i.sessionId,
      i.tokenHash,
      i.sourceTable,
      i.sourceKey,
      i.transformVersion,
      i.fingerprint,
      i.batchKey,
      i.targetId,
      i.kind,
      i.name,
      i.source,
      i.address,
      i.siteId,
      i.assigneeId,
      i.createdById,
      i.createdAt,
      i.email,
      i.phone,
      i.statusId,
    ]);
    const out = res.rows[0]?.result;
    if (!out) throw new Error("contact import returned no receipt");
    return { output: out };
  },
};

const CONTACT_IMPORT_CONFLICT: ActionDef<
  ImportContactConflictInput,
  { outcome: "conflict"; targetId: string; receiptId: string }
> = {
  id: "core.contact.import_conflict",
  version: 1,
  target: "contact",
  allow: {
    system: [],
    grant: { resource: "contact", operation: "update", fields: ["name"] },
  },
  undo: {
    kind: "none",
    reason: "An import conflict records that explicit reconciliation is required.",
  },
  statements: {
    record: "select weft.import_record_contact_conflict($1,$2,$3,$4,$5,$6) as result",
  },
  async run(data, call) {
    const i = call.input;
    const res = await data.run<{
      result: { outcome: "conflict"; targetId: string; receiptId: string };
    }>("record", [call.callId, i.sessionId, i.tokenHash, i.sourceTable, i.sourceKey, i.batchKey]);
    const out = res.rows[0]?.result;
    if (!out) throw new Error("contact import conflict returned no receipt");
    return { output: out };
  },
};

const CREDENTIAL_IMPORTED: ActionDef<
  ImportCredentialActionInput,
  { outcome: "applied" | "updated"; targetId: string; receiptId: string }
> = {
  id: "core.credential.imported",
  version: 1,
  target: "company",
  allow: {
    system: [],
    grant: { resource: "company", operation: "update", fields: ["import"] },
  },
  undo: {
    kind: "none",
    reason:
      "An imported password hash is replaced on first valid sign-in, password reset, or password change.",
  },
  statements: {
    apply: "select weft.import_set_password_hash($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
  },
  async run(data, call) {
    const i = call.input;
    const res = await data.run<{
      result: { outcome: "applied" | "updated"; targetId: string; receiptId: string };
    }>("apply", [
      call.callId,
      i.sessionId,
      i.tokenHash,
      i.sourceTable,
      i.sourceKey,
      i.transformVersion,
      i.batchKey,
      i.userId,
      i.passwordHash,
    ]);
    const out = res.rows[0]?.result;
    if (!out) throw new Error("credential import returned no receipt");
    return { output: out };
  },
};

const ROLE_CREATED: ActionDef<CustomRole> = {
  id: "core.role.created",
  version: 1,
  target: "role",
  allow: {
    system: [],
    grant: { resource: "role", operation: "create", fields: ["name", "grants"] },
  },
  undo: { kind: "none", reason: "An assigned role may already protect access." },
  statements: { create_role: "select weft.team_create_role($1,$2,$3)" },
  async run(data, call) {
    await data.run("create_role", [call.callId, call.target.id, JSON.stringify(call.input)]);
    return {};
  },
};

function teamImport(
  kind: "role" | "site" | "person",
  fields: string[],
): ActionDef<TeamParameters, TeamReceipt> {
  const target = kind === "person" ? "user" : kind;
  return {
    id: `core.${kind}.imported`,
    version: 1,
    target,
    allow: { system: [], grant: { resource: target, operation: "create", fields } },
    undo: { kind: "none", reason: "Historical access changes require explicit reconciliation." },
    statements: { apply: "select weft.import_team($1,$2,$3,$4,$5,$6,$7,$8,$9) as result" },
    async run(data, call) {
      const output = (
        await data.run<{ result: TeamReceipt }>("apply", [
          call.callId,
          call.target.id,
          ...call.input,
        ])
      ).rows[0]?.result;
      if (!output) throw new Error("Missing team receipt");
      return { output };
    },
  };
}

const CORE = createActionRegistry([
  ROLE_CREATED,
  teamImport("role", ["name", "grants"]),
  teamImport("site", ["name"]),
  teamImport("person", ["name", "email"]),
  INSTALLED,
  {
    id: "core.sms.test",
    version: 1,
    target: "user",
    allow: { system: [], grant: { resource: "user", operation: "read", fields: ["name"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "A test SMS cannot be recalled." },
    async run() {
      throw new Error("Use the SMS connection test entry point");
    },
  },
  {
    id: "core.conversations.queue.merge_review",
    version: 1,
    target: "conversation_thread",
    allow: { system: ["policy"] },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "The queue requires a new identity decision after a merge." },
    async run() {
      throw new Error("Only database policy can reopen review on a contact merge");
    },
  },
  ...[
    "queue.assign",
    "queue.claim",
    "queue.cleared",
    "queue.join",
    "queue.link",
    "queue.oppose",
    "queue.release",
    "queue.restored",
    "queue.save",
    "mailbox.saved",
    "mail.linked",
    "mail.verified",
    "mail.opposed",
  ].map(
    (event): ActionDef<readonly unknown[]> => ({
      id: `core.conversations.${event}`,
      version: 1,
      target: "user",
      allow: { system: [], grant: { resource: "user", operation: "read", fields: ["name"] } },
      content: { keepDays: 365 },
      undo: {
        kind: "none",
        reason: "The mailbox records each explicit operator or owner decision.",
      },
      async run() {
        throw new Error("Use the mailbox entry point");
      },
    }),
  ),
  ...["held", "exported", "erased"].map(
    (event) =>
      ({
        id: `core.contact.data_${event}`,
        version: 1,
        target: "contact",
        allow: {
          // The job of 0148 ends the erasure that the owner asked for.
          system: event === "erased" ? ["purpose_erasures"] : [],
          grant: { resource: "contact", operation: "read", fields: ["name"] },
        },
        undo: { kind: "none", reason: "Personal data requests have no inverse." },
        async run() {
          throw new Error("Use the rights service");
        },
      }) as const,
  ),
  {
    id: "core.rights.retained_viewed",
    version: 1,
    target: "contact",
    allow: {
      system: [],
      grant: { resource: "contact", operation: "read", fields: ["name"] },
    },
    undo: { kind: "none", reason: "Viewing a retained sale has no inverse." },
    async run() {
      throw new Error("Use the rights service");
    },
  },
  ...["linked", "downloaded", "revoked", "declared_read"].map(
    (event) =>
      ({
        id: `core.asset.${event}`,
        version: 1,
        target: "contact",
        allow: { system: [], grant: { resource: "contact", operation: "read", fields: ["files"] } },
        // The details name the file, so that the history can ask for its access.
        ...(event === "declared_read" ? {} : { content: { keepDays: 365 } }),
        undo: { kind: "none", reason: "Original access is recorded by the file service." },
        async run() {
          throw new Error("Use the file service");
        },
      }) as const,
  ),
  {
    id: "core.asset.import_limit_set",
    version: 1,
    target: "company",
    allow: { system: [], grant: { resource: "company", operation: "update", fields: ["import"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "An owner can set the previous limit explicitly." },
    async run() {
      throw new Error("Use setAssetImportLimit to change the limit");
    },
  },
  IMPORT_SESSION_OPENED,
  IMPORT_SESSION_CLOSED,
  IMPORT_SESSION_REVOKED,
  CONTACT_IMPORTED,
  CONTACT_IMPORT_CONFLICT,
  CREDENTIAL_IMPORTED,
  {
    id: "core.assistant.revoked",
    version: 1,
    target: "assistant_connection",
    allow: { system: ["policy"] },
    undo: { kind: "none", reason: "The connection has lost its credentials." },
    async run() {
      throw new Error("Only database policy can retire a connection");
    },
  },
  INSTALL_CODE_ISSUED,
  OWNER_CREATED,
  TWO_FACTOR_ENROLLED,
  TWO_FACTOR_VERIFIED,
  TWO_FACTOR_RECOVERY_USED,
  TWO_FACTOR_CODE_REFUSED,
  PASSWORD_RESET_REQUESTED_V1,
  PASSWORD_RESET_REQUESTED,
  PASSWORD_RESET_COMPLETED,
  SIGN_IN_PASSWORD_REFUSED,
  PASSWORD_CHANGE_REFUSED,
  TWO_FACTOR_ENROLMENT_REFUSED,
  PASSWORD_CHANGED,
  ACCOUNT_UNLOCKED_V1,
  ACCOUNT_UNLOCKED,
  LOCKOUT_SETTINGS_CHANGED_V1,
  LOCKOUT_SETTINGS_CHANGED,
  SITE_CREATED,
  SITE_HOURS_SET,
  SITE_KEY_SET,
  PERSON_CREATED,
  PERSON_ROLES_SET,
  PERSON_SITES_SET,
  PERSON_SECOND_FACTOR_RESET,
  PERSON_DEACTIVATED,
  PERSON_REACTIVATED,
  ROLE_SECOND_FACTOR_SET,
  DISK_CAP_AUTHORISED,
  CONTACT_CREATED,
  CONTACT_NOTE_ADDED,
  CONTACT_ACTIVITY_ADDED,
  CONTACT_CALL_CANCELLED,
  CONTACT_TASK_CHANGED,
  CONTACT_APPOINTMENT_CHANGED,
  CONTACT_BOOKING_SETTLED,
  CONTACT_STATUS_CHANGED,
  CONTACT_STATUS_CHANGED_MANY,
  CONTACT_BECAME_CUSTOMER,
  CONTACT_STATUS_CREATED,
  CONTACT_STATUS_EDITED,
  CONTACT_STATUS_MOVED,
  CONTACT_MERGED,
  CONTACT_UNMERGED,
  CONTACT_RELATION_CHANGED,
  CONTACT_HANDED_OVER,
  CONTACT_TAKEN,
  CONTACT_DETAILS_CHANGED,
  CONTACT_WHATSAPP_OPENED,
  CONTACT_PHONE_CHANGED,
  AUDIT_SEARCH,
  ...RECORD_ACTIONS,
  ...CONTACT_CUSTOM_ACTIONS,
  {
    id: "core.contact.status_notified",
    version: 1,
    target: "contact",
    allow: { system: ["automation"] },
    undo: { kind: "none", reason: "The recipient may have read the notification." },
    async run() {
      throw new Error("Only the automation worker can notify a status change");
    },
  },
  {
    id: "core.record.notified",
    version: 1,
    target: "record",
    allow: { system: ["automation"] },
    undo: { kind: "none", reason: "The recipient may have read the notification." },
    async run() {
      throw new Error("Only the automation worker can notify a record save");
    },
  },
  ...FILE_ACTIONS,
  {
    id: "core.acceptance.changed",
    version: 1,
    target: "company",
    allow: {
      system: [],
      grant: { resource: "company", operation: "update", fields: ["acceptance"] },
    },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Revise the checklist in Settings." },
    async run() {
      throw new Error("use the owner checklist entry point");
    },
  },
  // For core.plugin.* facts, the S04 previous body holds the identity recorded
  // after the change. A restore records the version it installs.
  ...(
    [
      "read_enabled",
      "write_enabled",
      "write_disabled",
      "read_disabled",
      "automation_changed",
      "connector_changed",
      "bound",
      "suspended",
      "disabled",
      "enabled",
      "installed",
      "purged",
      "restored",
      "uninstalled",
    ] as const
  ).map(
    (event): ActionDef => ({
      id: `core.plugin.${event}`,
      version: 1,
      target: "plugin",
      allow: {
        system:
          event === "purged"
            ? ["plugin_retention"]
            : event === "suspended"
              ? ["plugin_integrity"]
              : [],
        grant: { resource: "plugin", operation: "update", fields: ["lifecycle"] },
      },
      content: { keepDays: 365 },
      undo: { kind: "none", reason: "Use the plugin lifecycle controls in Settings." },
      async run() {
        // The lifecycle selects its event and target together under the SQL lock.
        throw new Error("use the plugin lifecycle entry point");
      },
    }),
  ),
  {
    id: "core.plugin.integrity_mismatch",
    version: 1,
    target: "plugin",
    allow: {
      system: ["plugin_integrity"],
      grant: { resource: "plugin", operation: "update", fields: ["lifecycle"] },
    },
    undo: { kind: "none", reason: "Use a verified plugin release before enabling again." },
    async run() {
      throw new Error("use the official plugin host");
    },
  },
  {
    id: "core.plugin.data.created",
    version: 1,
    target: "plugin",
    allow: { system: ["plugin_runner"] },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Plugin data is managed by its installation." },
    async run() {
      throw new Error("use the plugin runner entry point");
    },
  },
  {
    id: "core.plugin.settings_imported",
    version: 1,
    target: "plugin",
    allow: {
      system: [],
      grant: { resource: "plugin", operation: "update", fields: ["lifecycle"] },
    },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Import a newer version of the file." },
    async run() {
      throw new Error("Use the settings import");
    },
  },
  {
    id: "core.plugin.calendar.settings",
    version: 1,
    target: "user",
    allow: { system: [], grant: { resource: "user", operation: "read", fields: ["name"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "The owner can save a new calendar policy." },
    async run() {
      throw new Error("Use calendar settings");
    },
  },
  {
    id: "core.plugin.after_sales.changed",
    version: 1,
    target: "contact",
    allow: {
      system: [],
      grant: { resource: "contact", operation: "update", fields: ["activities"] },
    },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Case transitions are retained in history." },
    async run() {
      throw new Error("use the after-sales entry point");
    },
  },
  {
    id: "core.plugin.after_sales.created",
    version: 1,
    target: "contact",
    allow: {
      system: [],
      grant: { resource: "contact", operation: "update", fields: ["activities"] },
    },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Case transitions are retained in history." },
    async run() {
      throw new Error("use the after-sales entry point");
    },
  },
  {
    id: "core.plugin.anchor.changed",
    version: 1,
    target: "contact",
    allow: {
      system: [],
      grant: { resource: "contact", operation: "update", fields: ["activities"] },
    },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Replace anchor metadata through the plugin context." },
    async run() {
      throw new Error("use the plugin anchor entry point");
    },
  },
  {
    id: "core.plugin.number.assigned",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Assigned plugin numbers are permanent." },
    async run() {
      throw new Error("use the plugin context number entry point");
    },
  },
  {
    id: "core.plugin.number.reserved",
    version: 1,
    target: "company",
    allow: { system: [], grant: { resource: "company", operation: "update", fields: ["import"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Plugin counters cannot decrease." },
    async run() {
      throw new Error("Use reservePluginNumber in an import session");
    },
  },
  {
    id: "core.plugin.number.initialized",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Assigned plugin numbers are permanent." },
    async run() {
      throw new Error("use the plugin context number entry point");
    },
  },
  ...(
    [
      ["channel.saved", "select weft.conversation_channel_upsert($1,$2,$3,$4) as result"],
      ["channel.toggled", "select weft.conversation_channel_set_active($1,$2,$3,$4) as result"],
      [
        "message.received",
        "select weft.conversation_message_receive($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) as result",
      ],
      ["message.sent", "select weft.conversation_message_send($1,$2,$3,$4,$5) as result"],
      ["template.saved", "select weft.conversation_template_save($1,$2,$3,$4,$5,$6,$7) as result"],
      [
        "sequence.saved",
        "select weft.conversation_sequence_save($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
      ],
      [
        "sequence.enrolled",
        "select weft.conversation_sequence_enroll($1,$2,$3,$4,$5,$6,$7) as result",
      ],
      [
        "sequence.changed",
        "select weft.conversation_sequence_enrollment_change($1,$2,$3,$4,$5) as result",
      ],
      ["wait_rule.saved", "select weft.conversation_wait_rule_save($1,$2,$3) as result"],
    ] as const
  ).map(
    ([event, sql]): ActionDef<readonly unknown[]> => ({
      id: `core.conversations.${event}`,
      version: 1,
      target: "user",
      allow: { system: [], grant: { resource: "user", operation: "read", fields: ["name"] } },
      undo: {
        kind: "none",
        reason: "Conversation operations are recorded at the time of the request.",
      },
      statements: {
        write: sql,
        ...(event === "sequence.changed"
          ? { transfer: "select weft.sequence_transfer($1,$2,$3,$4,$5) as result" }
          : {}),
      },
      async run(data, call) {
        const transfer = event === "sequence.changed" && call.input[0] === "definition";
        const { rows } = await data.run(transfer ? "transfer" : "write", [
          call.callId,
          ...(transfer ? call.input.slice(1) : call.input),
        ]);
        if (!rows[0]?.result) throw new Error("Missing conversation result");
        return { output: rows[0].result };
      },
    }),
  ),
  ...["created", "updated"].map(
    (event): ActionDef<readonly unknown[]> => ({
      id: `core.plugin.company_record.${event}`,
      version: 1,
      target: "user",
      allow: {
        system: [],
        grant: { resource: "user", operation: "read", fields: ["name"] },
      },
      content: { keepDays: 365 },
      undo: { kind: "none", reason: "Company records are versioned by their installation." },
      async run() {
        throw new Error("use the plugin context record write entry point");
      },
    }),
  ),
  ...(
    [
      ["sequence.enrolled", "Appointment and completion events enroll contacts automatically."],
      ["sequence.recalculated", "Sequence due timestamps are recalculated by the core lifecycle."],
      ["sequence.stopped", "Sequence enrollments are stopped by the core lifecycle."],
      ["reminder.outcome", "Appointment reminder outcomes are recorded by the reminder worker."],
    ] as const
  ).map(
    ([event, reason]): ActionDef<readonly unknown[]> => ({
      id: `core.conversations.${event}`,
      version: event === "sequence.enrolled" ? 2 : 1,
      target: "contact",
      allow: { system: ["sequence_lifecycle"] },
      content: { keepDays: 365 },
      undo: { kind: "none", reason },
      async run() {
        throw new Error("use the conversations lifecycle entry point");
      },
    }),
  ),
  {
    id: "core.consent.revoked",
    version: 1,
    target: "contact",
    allow: { system: ["policy"] },
    undo: { kind: "none", reason: "A fresh decision needs a new proof." },
    async run() {
      throw new Error("Only database policy can retire consent");
    },
  },
  {
    id: "core.consent.declared",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "A refusal or new evidence supersedes the declaration." },
    async run() {
      throw new Error("use the historical declaration entry point");
    },
  },
  {
    id: "core.plugin.record.created",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Plugin record creation is managed by its installation." },
    async run() {
      throw new Error("use the plugin context record write entry point");
    },
  },
  {
    id: "core.plugin.document.created",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "A frozen document never changes. A correction is a new one." },
    async run() {
      throw new Error("use the interactive operation entry point");
    },
  },
  {
    id: "core.plugin.document.printed",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "read", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: { kind: "none", reason: "Paper cannot be taken back." },
    async run() {
      throw new Error("use the page of the document");
    },
  },
  ...["make", "renew", "close"].map(
    (act): ActionDef => ({
      id: `core.plugin.document.link_${act}`,
      version: 1,
      target: "contact",
      allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
      content: { keepDays: 365 },
      undo: { kind: "none", reason: "A link is closed or renewed, never brought back." },
      async run() {
        throw new Error("use the page of the document");
      },
    }),
  ),
  {
    id: "core.plugin.record.updated",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: { kind: "inverse", action: "core.plugin.record.reverted@1" },
    async run() {
      throw new Error("use the plugin context record write entry point");
    },
  },
  {
    id: "core.plugin.record.reverted",
    version: 1,
    target: "contact",
    allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
    content: { keepDays: 365 },
    undo: {
      kind: "none",
      reason: "Reverting a plugin record is audited as its own versioned update.",
    },
    async run() {
      throw new Error("use the plugin context record undo entry point");
    },
  },
  ...(["applied", "reviewed", "reversed"] as const).map(
    (suffix): ActionDef<{ fact: string }> => ({
      id: `core.plugin.record.${suffix}`,
      version: 1,
      target: "contact",
      allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
      content: { keepDays: 365 },
      undo: { kind: "inverse", action: "core.plugin.record.reversed@1" },
      statements: {
        save:
          suffix === "reversed"
            ? "select weft.plugin_assistant_reverse($1,$2,$3) as body"
            : "select weft.plugin_assistant_apply($1,$2,$3,$4) as body",
      },
      async run(data, call) {
        const result = await data.run<{ body: Record<string, unknown> }>(
          "save",
          suffix === "reversed"
            ? [call.callId, call.target.id, call.input.fact]
            : [
                call.callId,
                `core.plugin.record.${suffix}`,
                call.target.id,
                JSON.stringify(call.input),
              ],
        );
        const body = result.rows[0]?.body;
        if (suffix !== "reversed") {
          const { verifyWrite } = await import("./plugin-runner/assistant-write.ts");
          await verifyWrite(body?.package as Parameters<typeof verifyWrite>[0]);
        }
        const content = body?.receipt;
        if (typeof content !== "string") throw new Error("Missing record receipt");
        return {
          content: { previous: [content] },
          output: { version: JSON.parse(content).version, fact: call.callId },
        };
      },
    }),
  ),
  ...APPEARANCE_ACTIONS,
  ...CATALOG_ACTIONS,
  ...DEAL_ACTIONS,
  ...QUOTE_ACTIONS,
]);

/** A wrong password at sign-in, counted against the account (lockout.ts). */
export const SIGN_IN_PASSWORD_REFUSED_REF = "core.sign_in.password_refused@1";
/** A wrong current password when changing it, counted against the account. */
export const PASSWORD_CHANGE_REFUSED_REF = "core.password.change_refused@1";
/** A wrong code of the app when enrolling it, counted against the account. */
export const TWO_FACTOR_ENROLMENT_REFUSED_REF = "core.two_factor.enrolment_refused@1";
/** A new password set by the person with the current one. */
export const PASSWORD_CHANGED_REF = "core.password.changed@1";
/** A person with the grant (the owner) lifts the lock of an account (lockout.ts). */
export const ACCOUNT_UNLOCKED_REF = "core.account.unlocked@2";
/** A person with the grant (the owner) changes the thresholds of the lock. */
export const LOCKOUT_SETTINGS_CHANGED_REF = "core.lockout.settings_changed@2";

/** Requesting a reset link within the budget of the address (password-reset.ts). */
export const PASSWORD_RESET_REQUESTED_REF = "core.password_reset.requested@2";
/** Setting a new password with a reset link (password-reset.ts). */
export const PASSWORD_RESET_COMPLETED_REF = "core.password_reset.completed@1";
/** A person creates a site (team.ts). */
export const SITE_CREATED_REF = "core.site.created@1";
/** A person sets the opening hours of a site and who receives its bookings (site-hours.ts). */
export const SITE_HOURS_SET_REF = "core.site.hours_set@1";
/** A person makes, replaces, stops or directs the key of a website (site-key.ts). */
export const SITE_KEY_SET_REF = "core.site.key_set@1";
/** A person creates another person who can sign in (team.ts). */
export const PERSON_CREATED_REF = "core.person.created@1";
/** A person sets the roles of a person; the fact keeps the set it replaced. */
export const PERSON_ROLES_SET_REF = "core.person.roles_set@1";
/** A person sets the sites of a person; the fact keeps the set it replaced. */
export const PERSON_SITES_SET_REF = "core.person.sites_set@1";

/** The owner removes the second factor of another person and closes their sessions (team.ts). */
export const PERSON_SECOND_FACTOR_RESET_REF = "core.person.second_factor_reset@1";
/** A person deactivates another person: every session closes, and none opens. */
export const PERSON_DEACTIVATED_REF = "core.person.deactivated@1";
/** A person reactivates a deactivated person. */
export const PERSON_REACTIVATED_REF = "core.person.reactivated@1";
/** A person turns the second factor of a role on or off; the fact keeps the value it replaced. */
export const ROLE_SECOND_FACTOR_SET_REF = "core.role.second_factor_set@1";
/** A person with the grant (the owner) raises the disk cap; the fact keeps the cap it replaced (disk.ts). */
export const DISK_CAP_AUTHORISED_REF = "core.disk.cap_authorised@1";
export const AUDIT_SEARCH_REF = "core.audit.actor_searched@1";
export const CONTACT_PHONE_CHANGED_REF = "core.contact.phone_changed@1";
/** A person creates a contact assigned to them, at one of their sites (contacts.ts). */
export const CONTACT_CREATED_REF = "core.contact.created@1";
/** A person adds a note to a contact (contacts.ts). */
export const CONTACT_NOTE_ADDED_REF = "core.contact.note_added@1";
export const CONTACT_TASK_CHANGED_REF = "core.contact.task_changed@1";
export const CONTACT_APPOINTMENT_CHANGED_REF = "core.contact.appointment_changed@1";
/** A person decides about a booking without an appointment (site-booking.ts). */
export const CONTACT_BOOKING_SETTLED_REF = "core.contact.booking_settled@1";
export const CONTACT_ACTIVITY_ADDED_REF = "core.contact.activity_added@1";
/** A person sets the status of a contact (contact-statuses.ts). */
export const CONTACT_STATUS_CHANGED_REF = "core.contact.status_changed@1";
/**
 * A contact moves to the first status of type "customer", unless it has one
 * already: the core action a plugin calls when a deal is won (S34, D7).
 */
export const CONTACT_BECAME_CUSTOMER_REF = "core.contact.became_customer@1";
/** A person adds a status or a sub-status (contact-statuses.ts). */
export const CONTACT_STATUS_CREATED_REF = "core.contact_status.created@1";
/** A person renames a status or changes its colour; the fact keeps what it replaced. */
export const CONTACT_STATUS_EDITED_REF = "core.contact_status.changed@1";
/** A person moves a status up or down among its siblings. */
export const CONTACT_STATUS_MOVED_REF = "core.contact_status.moved@1";
/**
 * A person merges a contact into another; the fact keeps the absorbed contact
 * (duplicates.ts).
 */
export const CONTACT_MERGED_REF = "core.contact.merged@1";
/** A person undoes the latest merge into a contact; the fact keeps the contact it gave back. */
export const CONTACT_UNMERGED_REF = "core.contact.unmerged@1";
/** A person creates, changes or removes a contact relation. */
export const CONTACT_RELATION_CHANGED_REF = "core.contact.relation_changed@1";
/** A person hands a contact to a colleague (contact-handover.ts). */
export const CONTACT_HANDED_OVER_REF = "core.contact.handed_over@1";
/** A colleague takes a contact over (contact-handover.ts). */
export const CONTACT_TAKEN_REF = "core.contact.taken@1";
/** A person corrects the data of a contact (contact-details.ts). */
export const CONTACT_DETAILS_CHANGED_REF = "core.contact.details_changed@1";
/** A person opens WhatsApp from the card of a contact (contacts.ts). */
export const CONTACT_WHATSAPP_OPENED_REF = "core.contact.whatsapp_opened@1";

/** Enrolling the code of an authenticator app (two-factor.ts). */
export const TWO_FACTOR_ENROLLED_REF = "core.two_factor.enrolled@1";
/** Signing in the second step with the code of the app. */
export const TWO_FACTOR_VERIFIED_REF = "core.two_factor.verified@1";
/** Signing in the second step with a recovery code. */
export const TWO_FACTOR_RECOVERY_USED_REF = "core.two_factor.recovery_used@1";
/**
 * A wrong code of the app, counted against the account; the one that spends the
 * budget also locks the code of the app, and its fact keeps LOCKED_BODY.
 */
export const TWO_FACTOR_CODE_REFUSED_REF = "core.two_factor.code_refused@1";

/** Issuing an install code (owner.ts). */
export const INSTALL_CODE_ISSUED_REF = "core.install_code.issued@1";
/** Creating the first owner with an install code (owner.ts). */
export const OWNER_CREATED_REF = "core.owner.created@1";

/** "core.system.installed@1"; weft.installed_at() (migration 0004) looks for this id and version. */
export const INSTALLED_REF = "core.system.installed@1";
/** Opening an isolated historical import session (import/session.ts). */
export const IMPORT_SESSION_OPENED_REF = "core.import.session_opened@1";
/** Closing or aborting an historical import session (import/session.ts). */
export const IMPORT_SESSION_CLOSED_REF = "core.import.session_closed@1";
/** Revoking an open historical import session without token (import/session.ts). */
export const IMPORT_SESSION_REVOKED_REF = "core.import.session_revoked@1";
/** Importing a historical contact through a controlled import session (import/map.ts). */
export const CONTACT_IMPORTED_REF = "core.contact.imported@1";
/** Recording a conflict when an imported contact was edited interactively (import/map.ts). */
export const CONTACT_IMPORT_CONFLICT_REF = "core.contact.import_conflict@1";
/** Pre-existing recognized password hash imported for a user (S64). */
export const CREDENTIAL_IMPORTED_REF = "core.credential.imported@1";

/** What every action of the core is, without its handler. */
export const CORE_ACTIONS: readonly ActionInfo[] = Object.freeze(
  CORE.refs.map((ref) => CORE.describe(ref) as ActionInfo),
);

/**
 * The decision on a call to an action of the core, deny by default. It describes
 * the action and carries no code: only performAction() runs an action.
 */
export const authorize = CORE.authorize;

/**
 * Carries out a call to an action of the core and records its fact: one
 * "succeeded" fact with the effect, or one "failed" fact and nothing else, or no
 * fact when the call is denied or finds everything as it asks (ActionOutcome.unchanged).
 * See ActionRegistry.perform (audit.ts).
 */
export const performAction = CORE.perform;

/**
 * Records that Weft was installed for `companyId`, as the installer, from the
 * command line. The company must exist. When it runs more than once, the first
 * fact is the installation time.
 */
export async function recordInstallation(pool: pg.Pool, companyId: string): Promise<void> {
  await performAction(pool, {
    companyId,
    actor: INSTALLER,
    via: "cli",
    action: INSTALLED_REF,
    target: { kind: "company", id: companyId },
  });
}
