// SPDX-License-Identifier: AGPL-3.0-only
// Password reset (slice S08).
//
// Request. A person who forgot the password types the address on the page
// "Password dimenticata" (requestPasswordReset). Whatever the address, the
// request does the same work and gets the same answer: one action of the
// registry (core.password_reset.requested, on the company; @2 since S09, which
// also counts it against the budget of the address) writes one outbox row with
// the SHA-256 of the address, never the address. Nothing in the
// request reads the accounts, so neither its answer nor its time tells whether
// the address has one. The worker turns the row into a job
// (passwordResetJobs): only there is the address matched to a person with a
// password, and, when there is one, the person's open link revoked, a new one
// issued and the mail that carries it written to the external effects, in the
// job's transaction (weft.issue_password_reset, migration 0008). Two requests
// for one person run one after the other there: the later link replaces the
// earlier one. A request issues nothing when the account was created, its
// address changed or its credentials changed after it was queued, or when it
// waited longer than RESET_REQUEST_MAX_AGE_MINUTES: it was made against an
// account that is not the current one. The public answer was the same anyway.
//
// The link. Its token is derived, never stored: "wpr_" and the base64url HMAC-
// SHA256 of the id of the link under a key derived from the sign-in secret
// (WEFT_AUTH_SECRET). The database keeps the SHA-256 of the token only, and the
// mail effect names the id of the link: the worker that sends the mail derives
// the token again (src/mail/effects.ts). The job that issues the link derives
// it once too, to store its hash. So the token exists in clear only in
// the mail, in the address bar of the person who opens it, and in the form that
// sends it back. The database keeps the token's SHA-256 only to find the link;
// the app accepts a token only when the active key derives it from the link's
// id. The link puts it after "#", in the fragment, which a browser
// sends to no server and puts in no Referer: the reset page moves it from the
// fragment into its form and clears the address bar. Changing WEFT_AUTH_SECRET
// makes the open links unusable; the person asks for a new one.
//
// Completion. The reset page sends the token and the new password
// (completePasswordReset). A malformed, unknown, used, replaced or expired link
// is refused before the slow password hash runs and before any action, so it
// leaves no fact. Otherwise one action (core.password_reset.completed@1) spends
// the link, sets the new password hash, raises the person's credential version,
// revokes any other open link and closes every session of the person, in one
// transaction (see core-actions.ts). Two uses of the same link at once: one sets
// the password, the other fails as a whole and changes nothing.
//
// Credential version. Every session is issued under the person's current
// version, which the database checks when the session is written (migration
// 0008): sign-in reads it before the password is checked (credentialVersionOf),
// and a step of the second factor copies it from the session it replaces. A
// reset raises it, so a sign-in that checked the old password while the reset
// ran gets no session, and no step can revive a session the reset closed.
//
// The second factor is not touched: after a reset, the person signs in with
// the new password and then the code of the app or a recovery code, as before.
// Neither action keeps a body, and no token, password or hash reaches a fact or
// a log.
import { createHash, createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { ActionFailedError } from "./audit.ts";
import {
  PASSWORD_RESET_COMPLETED_REF,
  PASSWORD_RESET_JOB,
  PASSWORD_RESET_REQUESTED_REF,
  performAction,
  SIGN_IN,
} from "./core-actions.ts";
import type { ClaimedJob, JobHandlers } from "./jobs.ts";
import type { PasswordHasher } from "./owner.ts";
import { normalizeEmail } from "./owner.ts";

/** How long a reset link works. **[proposal]** */
export const RESET_LINK_VALID_MINUTES = 30;

/**
 * The oldest queued request the worker still turns into a link: an older one
 * (a worker that was down) issues none, and the person asks again. **[proposal]**
 */
export const RESET_REQUEST_MAX_AGE_MINUTES = 30;

/** What every token of a reset link starts with, so a scan can recognise one. */
export const RESET_TOKEN_PREFIX = "wpr_";

/** A token of a reset link: the prefix and 43 base64url characters (256 bits). */
export const RESET_TOKEN = /^wpr_[A-Za-z0-9_-]{43}$/;

/** The languages a reset mail is written in. */
export const RESET_MAIL_LOCALES = ["en", "it"] as const;
export type ResetMailLocale = (typeof RESET_MAIL_LOCALES)[number];

/** The key that derives the tokens of reset links, from the sign-in secret. */
export interface ResetLinkKey {
  readonly key: Buffer;
}

/**
 * The key for `authSecret` (WEFT_AUTH_SECRET), separate from every other key
 * derived from it. The app needs it to hash the token it issues, and the
 * worker to put the token in the mail.
 */
export function resetLinkKey(authSecret: string): ResetLinkKey {
  return Object.freeze({
    key: Buffer.from(hkdfSync("sha256", authSecret, "weft", "weft password reset link v1", 32)),
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The token of the link with id `resetId`. */
export function resetToken(links: ResetLinkKey, resetId: string): string {
  if (!UUID.test(resetId)) throw new TypeError("a reset link id is a uuid");
  const mac = createHmac("sha256", links.key).update(`reset link ${resetId}`, "utf8").digest();
  return `${RESET_TOKEN_PREFIX}${mac.toString("base64url")}`;
}

/** The token as it came back from the page, or undefined when it cannot be one. */
export function normalizeResetToken(typed: unknown): string | undefined {
  if (typeof typed !== "string") return undefined;
  const token = typed.trim();
  return RESET_TOKEN.test(token) ? token : undefined;
}

/** SHA-256 of a token: the only form the database keeps. */
export function hashResetToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * The address of the reset page for a link: `linkBase` (the reset page) with
 * the token in the fragment, which browsers send to no server.
 */
export function resetLink(linkBase: string, token: string): string {
  return `${linkBase}#token=${token}`;
}

/**
 * Checks the address of the reset page that goes into the mail: an absolute
 * https address, or http on this computer, with no query and no fragment.
 */
export function checkLinkBase(linkBase: string): string {
  let url: URL;
  try {
    url = new URL(linkBase);
  } catch {
    throw new TypeError("the reset page must be an absolute address");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new TypeError("the reset page must use https, except on this computer");
  }
  if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new TypeError("the reset page must have no query, fragment or user part");
  }
  return url.href;
}

/** What requesting a link needs: never the address, only its hash. */
export interface ResetRequestedInput {
  /** SHA-256 of the normalized address, in hex. */
  readonly emailHash: string;
  readonly locale: ResetMailLocale;
  /** The reset page, for the link in the mail. */
  readonly linkBase: string;
}

/** What setting the new password needs. The password arrives hashed. */
export interface ResetCompletedInput {
  /** The id of the link, whose token the app checked under the active key. */
  readonly resetId: string;
  readonly tokenHash: Buffer;
  /** The password hash Better Auth verifies at sign-in (scrypt). */
  readonly passwordHash: string;
}

/** The person with this address and a password, with the current credential version. */
export interface CredentialHolder {
  readonly userId: string;
  readonly credentialVersion: number;
  /**
   * Whether the account is locked now (S09), by the clock of the database, or
   * the person is deactivated (S11): either way sign-in opens no session.
   */
  readonly locked: boolean;
  /**
   * Whether the person is deactivated (S11). A refused sign-in of theirs is
   * counted for nobody: a deactivated person is not locked, nor mailed.
   */
  readonly deactivated: boolean;
  /**
   * Whether the person currently holds a pre-existing imported password hash
   * awaiting atomic upgrade to native scrypt on first valid sign-in (S64).
   */
  readonly hasImportedPassword?: boolean;
  /**
   * SHA-256 hex digest of the pending imported password hash, when present,
   * used to pin the exact verified hash during atomic upgrade (S64).
   */
  readonly importedHashSha256?: string | null;
}

/**
 * The person whose address is `email`, and who has a password, with the
 * credential version a new session must carry and whether the account is
 * locked (S09) or deactivated (S11); undefined when there is none. One query,
 * whatever the address. Sign-in reads it before the password is checked: a
 * reset that commits after this read makes the session it would open fail
 * (migration 0008), and so do a lock (migration 0009) and a deactivation
 * (migration 0013).
 */
export async function credentialVersionOf(
  pool: pg.Pool,
  email: string,
): Promise<CredentialHolder | undefined> {
  const result = await pool.query<{
    id: string;
    credential_version: number;
    locked: boolean;
    deactivated: boolean;
    imported_hash_sha256: string | null;
  }>(
    `select u.id, u.credential_version,
            exists (select from weft_auth.account_locks l
                     where l.user_id = u.id
                       and l.locked_until > pg_catalog.clock_timestamp()) as locked,
            u.deactivated_at is not null as deactivated,
            (select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(a.password, 'UTF8')), 'hex')
               from weft_auth.accounts a
               join weft_auth.imported_credentials ic on ic.user_id = a.user_id
              where a.user_id = u.id
                and a.provider_id = 'credential'
                and a.password is not null
                and ic.upgraded_at is null
              limit 1) as imported_hash_sha256
       from weft_auth.users u
      where u.email = $1
        and exists (select from weft_auth.accounts a
                     where a.user_id = u.id and a.provider_id = 'credential')`,
    [normalizeEmail(email)],
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : Object.freeze({
        userId: row.id,
        credentialVersion: row.credential_version,
        locked: row.locked === true || row.deactivated === true,
        deactivated: row.deactivated === true,
        hasImportedPassword: row.imported_hash_sha256 !== null,
        importedHashSha256: row.imported_hash_sha256,
      });
}

/** What the page "Password dimenticata" sends. */
export interface ResetRequest {
  /** The address as typed. */
  readonly email: string;
  /** The language of the page, for the mail. */
  readonly locale: ResetMailLocale;
  /** The address of the reset page (WEFT_BASE_URL and /reset-password). */
  readonly linkBase: string;
}

/** SHA-256 of the normalized address, in hex: what a request and a refused sign-in carry. */
export function emailHash(email: string): string {
  return createHash("sha256").update(normalizeEmail(email), "utf8").digest("hex");
}

/**
 * Asks for a reset link for `request.email`. Does the same work for every
 * address: records one action that queues the request, and reads no account.
 * The worker issues the link, when the address belongs to a person with a
 * password (passwordResetJobs). The page shows the same answer whatever
 * happens, a failure included. Throws ActionFailedError when the request could
 * not be queued; that failure does not depend on the address either.
 */
export async function requestPasswordReset(
  pool: pg.Pool,
  companyId: string,
  request: ResetRequest,
): Promise<void> {
  if (!(RESET_MAIL_LOCALES as readonly string[]).includes(request.locale)) {
    throw new TypeError("the language of a reset mail is en or it");
  }
  const linkBase = checkLinkBase(request.linkBase);
  await performAction(pool, {
    companyId,
    actor: SIGN_IN,
    via: "web",
    action: PASSWORD_RESET_REQUESTED_REF,
    target: { kind: "company", id: companyId },
    input: {
      emailHash: emailHash(request.email),
      locale: request.locale,
      linkBase,
    } satisfies ResetRequestedInput,
  });
}

/** A queued request, as the job reads it back from its payload. */
function queuedRequest(
  payload: unknown,
): { emailHash: Buffer; locale: ResetMailLocale; linkBase: string } | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { email_hash: hash, locale, link } = payload as Record<string, unknown>;
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
  if (typeof locale !== "string" || !(RESET_MAIL_LOCALES as readonly string[]).includes(locale)) {
    return undefined;
  }
  if (typeof link !== "string") return undefined;
  let linkBase: string;
  try {
    linkBase = checkLinkBase(link);
  } catch {
    return undefined;
  }
  return { emailHash: Buffer.from(hash, "hex"), locale: locale as ResetMailLocale, linkBase };
}

/**
 * The job of a queued request (`job`, which this claim holds): issues the link
 * and writes its mail, in the job's transaction (`client`), when the address
 * belongs to a person with a password whose account and credentials are the
 * ones the request was made against, and the request is not older than
 * RESET_REQUEST_MAX_AGE_MINUTES; otherwise writes nothing. The database reads
 * the request from the job and its outbox row, never from the caller
 * (weft.issue_password_reset, migration 0008). Returns whether a link was
 * issued. Throws for a payload it cannot read, or a job the claim does not hold.
 */
export async function issueRequestedReset(
  client: pg.ClientBase,
  links: ResetLinkKey,
  job: Pick<ClaimedJob, "id" | "owner" | "attempt" | "payload">,
): Promise<boolean> {
  if (queuedRequest(job.payload) === undefined) {
    throw new TypeError("a reset request job carries no usable request");
  }
  const resetId = randomUUID();
  const result = await client.query<{ issued: boolean }>(
    "select weft.issue_password_reset($1, $2, $3, $4, $5, $6, $7) as issued",
    [
      job.id,
      job.owner,
      job.attempt,
      resetId,
      hashResetToken(resetToken(links, resetId)),
      RESET_LINK_VALID_MINUTES,
      RESET_REQUEST_MAX_AGE_MINUTES,
    ],
  );
  return result.rows[0]?.issued === true;
}

/** The job handlers of password reset, for the worker (runOnce, runWorker). */
export function passwordResetJobs(links: ResetLinkKey): JobHandlers {
  return Object.freeze({
    [PASSWORD_RESET_JOB]: async (client: pg.PoolClient, job: ClaimedJob) => {
      await issueRequestedReset(client, links, job);
    },
  });
}

/** A link that can still be used: the person it resets and its id. */
interface UsableLink {
  readonly userId: string;
  readonly resetId: string;
}

/**
 * The link `token` opens, or undefined. The hash of the token only finds the
 * link: the token must also be the one the active key derives from the link's
 * id, so a hash written without that key, a token for another link, or a link
 * issued under an earlier WEFT_AUTH_SECRET opens nothing. The link must be
 * unused, not replaced, not expired, issued under the person's current
 * credential version, and issued after the person's address last changed: its
 * mail went to the address the person had then.
 */
async function usableLink(
  pool: pg.Pool,
  links: ResetLinkKey,
  token: string,
): Promise<UsableLink | undefined> {
  const tokenHash = hashResetToken(token);
  const result = await pool.query<{ id: string; user_id: string; token_hash: Buffer }>(
    `select r.id, r.user_id, r.token_hash from weft_auth.password_resets r
       join weft_auth.users u on u.id = r.user_id
      where r.token_hash = $1 and r.used_at is null and r.revoked_at is null
        and r.expires_at > pg_catalog.clock_timestamp()
        and r.credential_version = u.credential_version
        and r.created_at >= u.credentials_since`,
    [tokenHash],
  );
  const row = result.rows[0];
  if (row === undefined || !timingSafeEqual(row.token_hash, tokenHash)) return undefined;
  const expected = Buffer.from(resetToken(links, row.id), "utf8");
  const given = Buffer.from(token, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  return { userId: row.user_id, resetId: row.id };
}

/** Whether a link can still be used: the reset page asks before showing its form. */
export async function isResetLinkUsable(
  pool: pg.Pool,
  links: ResetLinkKey,
  token: unknown,
): Promise<boolean> {
  const normalized = normalizeResetToken(token);
  if (normalized === undefined) return false;
  return (await usableLink(pool, links, normalized)) !== undefined;
}

/** The answer of completePasswordReset. */
export type ResetResult = { ok: true; userId: string } | { ok: false; reason: "link" };

/**
 * Sets a new password with the token of a reset link. Refuses, with no fact
 * and without calling `hashPassword`, a token that is malformed, unknown, used,
 * replaced, expired, issued before the credentials last changed, or not the
 * one `links` (the key of the active WEFT_AUTH_SECRET) derives from the link's
 * id. Otherwise hashes the password and runs core.password_reset.completed@1:
 * the link is spent, by its id and hash, on a last conditional check in that
 * transaction, so of two uses at once one succeeds and the other is refused
 * (its call fails as a whole and leaves a failed fact). Every session of the
 * person is closed; the person signs in again with the new password and the
 * second factor.
 */
export async function completePasswordReset(
  pool: pg.Pool,
  companyId: string,
  links: ResetLinkKey,
  reset: { readonly token: unknown },
  hashPassword: PasswordHasher,
): Promise<ResetResult> {
  const token = normalizeResetToken(reset.token);
  if (token === undefined) return { ok: false, reason: "link" };
  const link = await usableLink(pool, links, token);
  if (link === undefined) return { ok: false, reason: "link" };
  const passwordHash = await hashPassword();
  try {
    await performAction(pool, {
      companyId,
      actor: SIGN_IN,
      via: "web",
      action: PASSWORD_RESET_COMPLETED_REF,
      target: { kind: "user", id: link.userId },
      input: {
        resetId: link.resetId,
        tokenHash: hashResetToken(token),
        passwordHash,
      } satisfies ResetCompletedInput,
    });
  } catch (error) {
    // The call failed as a whole and kept nothing. When the link was spent,
    // replaced or expired meanwhile, that is the answer; when it still works,
    // something else failed, and the person may try the same link again.
    if (
      error instanceof ActionFailedError &&
      error.recorded === "failed" &&
      (await usableLink(pool, links, token)) === undefined
    ) {
      return { ok: false, reason: "link" };
    }
    throw error;
  }
  return { ok: true, userId: link.userId };
}
