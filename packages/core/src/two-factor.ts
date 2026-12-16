// SPDX-License-Identifier: AGPL-3.0-only
// The second factor (slice S07): the code of an authenticator app (TOTP, RFC
// 6238) and 10 single-use recovery codes.
//
// Enrolment. The enrolment page offers a new secret (offerEnrolment). Nothing
// is stored yet: the offer travels in a ticket, sealed with a key derived from
// the sign-in secret and bound to the person, to the session that asked and to
// a short expiry, so a mistyped code can be tried again with the same secret.
// When the person types the current code of the app, enrolTwoFactor opens the
// ticket, checks the code, makes the 10 recovery codes and, in one action of
// the registry, stores the secret (sealed) and the SHA-256 of every recovery
// code, marks the person as enrolled, opens a new session that has passed the
// second factor and closes the one that asked. The recovery codes exist in
// clear only in the answer to that one call: they are shown once, after the
// enrolment succeeded, and never again.
//
// Sign-in. A password opens a session that has not passed the second factor:
// for an enrolled person it is restricted as before enrolment, to the second
// factor and sign-out. The code of the app (verifyTotpCode) or a recovery code
// (useRecoveryCode) then opens a new session that has passed it and closes the
// old one, in the same action. The new session keeps the expiry of the old one,
// so a step never lengthens a session (a sign-in that asked not to be
// remembered stays short). Nothing else sets a session as passed: the database
// refuses it for a person who has not enrolled, and refuses any later change of
// it (migration 0007).
//
// Attempt budget. Every wrong code of the app counts against the person, in
// the database, whichever process or session sent it; a right one resets the
// count. A wrong code counts only while the session that sent it is still
// open, restricted and the person's: the action locks that session first, so it
// waits for, or finds closed, a session a step or sign-out closes at the same
// time. The wrong code that spends TOTP_ATTEMPT_BUDGET locks the code of the app
// for the account in the same transaction, and its fact says so: from then on no
// code of the app is accepted, right or wrong, until a recovery code is used (or
// the owner resets the second factor, S11). A code is accepted once: a later
// sign-in needs a later code.
//
// Enrolment and the lock (S09). A wrong code typed while enrolling is counted
// towards the lock of the account (lockout.ts), bound to the restricted session
// that sent it: the person has no code of the app yet, so the budget above
// cannot apply. While the account is locked, enrolment is refused ("blocked")
// before the code is checked, and the enrolment action refuses it again once it
// holds the person's row.
//
// Every change is an action of the registry and leaves a fact: enrolled,
// verified, recovery code used, wrong code counted (and, on the last one,
// locked). The secret, the recovery codes, the codes typed and the session
// tokens are never logged and never in a fact.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import type pg from "pg";
import { ActionFailedError } from "./audit.ts";
import {
  performAction,
  SIGN_IN,
  TWO_FACTOR_CODE_REFUSED_REF,
  TWO_FACTOR_ENROLLED_REF,
  TWO_FACTOR_ENROLMENT_REFUSED_REF,
  TWO_FACTOR_RECOVERY_USED_REF,
  TWO_FACTOR_VERIFIED_REF,
} from "./core-actions.ts";
import { type FailureInput, type FailureOutput, isAccountLocked } from "./lockout.ts";
import { INSTALL_CODE_ALPHABET } from "./owner.ts";

/** The code of the app: 6 digits from HMAC-SHA1, a new one every 30 seconds (the apps' default). */
export const TOTP = Object.freeze({ digits: 6, periodSeconds: 30, secretBytes: 20 });
/** Steps accepted on either side of the current one, for clocks that drift. */
export const TOTP_WINDOW = 1;
/** Wrong codes of the app in a row that lock it for the account. **[proposal]** */
export const TOTP_ATTEMPT_BUDGET = 5;
/** Recovery codes made at enrolment. */
export const RECOVERY_CODE_COUNT = 10;
/** Characters in a recovery code (80 bits), shown in groups of four. */
export const RECOVERY_CODE_LENGTH = 16;
/** How long an enrolment offer can be confirmed. **[proposal]** */
export const ENROLMENT_VALID_MINUTES = 15;
/** The keys of the second factor, derived from the sign-in secret. Never printed. */
export interface TwoFactorKeys {
  /** Seals the secret of the app in the database. */
  readonly secret: Buffer;
  /** Seals an enrolment offer while it travels through the page. */
  readonly ticket: Buffer;
}

/**
 * The keys for `authSecret` (WEFT_AUTH_SECRET). Changing that secret makes the
 * stored secrets unreadable: people then sign in with a recovery code, and the
 * owner resets their second factor (S11).
 */
export function twoFactorKeys(authSecret: string): TwoFactorKeys {
  const derive = (purpose: string) =>
    Buffer.from(hkdfSync("sha256", authSecret, "weft", `weft two-factor ${purpose} v1`, 32));
  return Object.freeze({ secret: derive("secret"), ticket: derive("enrolment ticket") });
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** AES-256-GCM: nonce, ciphertext and tag together. `context` must match when it is opened. */
export function seal(key: Buffer, plain: Buffer, context: string): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

/** The plain bytes of `sealed`, or undefined when it was altered or sealed for another context. */
export function open(key: Buffer, sealed: Buffer, context: string): Buffer | undefined {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, NONCE_BYTES));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    return undefined;
  }
}

const secretContext = (userId: string) => `weft totp secret v1 ${userId.toLowerCase()}`;

export function matchSealedTotp(
  keys: TwoFactorKeys,
  userId: string,
  sealed: Buffer,
  code: unknown,
  now: number,
  after?: number | null,
) {
  const secret = open(keys.secret, sealed, secretContext(userId));
  if (secret === undefined) throw new TwoFactorKeyError();
  return matchTotp(secret, code, now, after);
}

/** The secret as the database keeps it: sealed, bound to the person. */
export function sealTotpSecret(keys: TwoFactorKeys, userId: string, secret: Buffer): Buffer {
  return seal(keys.secret, secret, secretContext(userId));
}

/** Raised when a stored secret cannot be opened: the sign-in secret changed. */
export class TwoFactorKeyError extends Error {
  constructor() {
    super("the stored second factor cannot be read with the current sign-in secret");
    this.name = "TwoFactorKeyError";
  }
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 without padding: how authenticator apps take a secret. */
export function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32.charAt((value << (5 - bits)) & 31);
  return out;
}

/** The time step of `now` (milliseconds). */
export function totpStep(now: number): number {
  return Math.floor(now / 1000 / TOTP.periodSeconds);
}

/** The code of `secret` at `step` (RFC 4226 and 6238). */
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = (mac[mac.length - 1] as number) & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP.digits).padStart(TOTP.digits, "0");
}

/** A typed code of the app, without spaces; undefined when it cannot be one. */
export function normalizeTotpCode(typed: unknown): string | undefined {
  if (typeof typed !== "string" || typed.length > 20) return undefined;
  const code = typed.replace(/\s/g, "");
  return new RegExp(`^[0-9]{${TOTP.digits}}$`).test(code) ? code : undefined;
}

/**
 * The step at which `typed` is the code of `secret`, within TOTP_WINDOW steps
 * of `now`, and later than `after` (the last step accepted, so a code works
 * once); undefined otherwise.
 */
export function matchTotp(
  secret: Buffer,
  typed: unknown,
  now: number,
  after?: number | null,
): number | undefined {
  const code = normalizeTotpCode(typed);
  if (code === undefined) return undefined;
  const current = totpStep(now);
  let matched: number | undefined;
  for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step++) {
    const same = timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code));
    if (same && (after === undefined || after === null || step > after)) matched = step;
  }
  return matched;
}

/** The address of a secret for an authenticator app (otpauth://). */
export function otpauthUri(secret: Buffer, account: string, issuer = "Weft"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = new URLSearchParams({
    secret: base32(secret),
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP.digits),
    period: String(TOTP.periodSeconds),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

/** New recovery codes, as the person reads them: four groups of four characters. */
export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    let code = "";
    for (let i = 0; i < RECOVERY_CODE_LENGTH; i++) {
      code += INSTALL_CODE_ALPHABET.charAt(randomInt(INSTALL_CODE_ALPHABET.length));
    }
    return code.match(/.{4}/g)?.join("-") ?? code;
  });
}

/** A recovery code in its one stored form (capitals, no spaces or dashes); undefined when it cannot be one. */
export function normalizeRecoveryCode(typed: unknown): string | undefined {
  if (typeof typed !== "string" || typed.length > 100) return undefined;
  const code = typed.replace(/[\s-]/g, "").toUpperCase();
  if (code.length !== RECOVERY_CODE_LENGTH) return undefined;
  for (const letter of code) if (!INSTALL_CODE_ALPHABET.includes(letter)) return undefined;
  return code;
}

/** SHA-256 of a normalized recovery code of `userId`: the only form the database keeps. */
export function hashRecoveryCode(userId: string, normalized: string): Buffer {
  return createHash("sha256")
    .update(`weft recovery code v1\0${userId.toLowerCase()}\0${normalized}`, "utf8")
    .digest();
}

const TOKEN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A new session token, shaped like Better Auth's own (32 letters and digits). */
function sessionToken(): string {
  let token = "";
  for (let i = 0; i < 32; i++) token += TOKEN_ALPHABET.charAt(randomInt(TOKEN_ALPHABET.length));
  return token;
}

/** What the enrolment page shows, and the ticket its form sends back. No recovery code. */
export interface EnrolmentOffer {
  /** The secret for typing into the app: base32, in groups of four. */
  readonly key: string;
  /** The same secret as an otpauth:// address, which a phone opens in the app. */
  readonly uri: string;
  /** The sealed offer, for the form; it holds the secret. */
  readonly ticket: string;
  readonly expiresAt: Date;
}

/** Who asks for an enrolment offer: the person and the session it is shown to. */
export interface EnrolmentAsker {
  readonly userId: string;
  readonly sessionId: string;
  /** Shown in the app next to the code, for example the email address. */
  readonly account: string;
}

const TICKET_CONTEXT = "weft enrolment ticket v2";

interface TicketBody {
  readonly u: string;
  readonly s: string;
  readonly k: string;
  readonly e: number;
}

/** What the page shows for an offer: the secret's key and address. */
function offerOf(
  secret: Buffer,
  account: string,
  ticket: string,
  expiresAt: number,
): EnrolmentOffer {
  const key = base32(secret);
  return Object.freeze({
    key: key.match(/.{1,4}/g)?.join(" ") ?? key,
    uri: otpauthUri(secret, account),
    ticket,
    expiresAt: new Date(expiresAt),
  });
}

/** A new secret for `asker`, sealed into a ticket. Stores nothing. */
export function offerEnrolment(
  keys: TwoFactorKeys,
  asker: EnrolmentAsker,
  now: number = Date.now(),
): EnrolmentOffer {
  const secret = randomBytes(TOTP.secretBytes);
  const expiresAt = now + ENROLMENT_VALID_MINUTES * 60_000;
  const body: TicketBody = {
    u: asker.userId.toLowerCase(),
    s: asker.sessionId.toLowerCase(),
    k: secret.toString("base64"),
    e: expiresAt,
  };
  const ticket = seal(keys.ticket, Buffer.from(JSON.stringify(body), "utf8"), TICKET_CONTEXT);
  return offerOf(secret, asker.account, ticket.toString("base64url"), expiresAt);
}

/**
 * The offer in `ticket` again, when it is intact, for `asker` and not expired:
 * after a mistyped code the page shows the same key, so the person need not add
 * it to the app a second time. Undefined otherwise. It never holds a recovery
 * code: those are made only when the enrolment succeeds.
 */
export function reopenEnrolment(
  keys: TwoFactorKeys,
  asker: EnrolmentAsker,
  ticket: unknown,
  now: number = Date.now(),
): EnrolmentOffer | undefined {
  const opened = openTicket(keys, ticket, asker.userId, asker.sessionId, now);
  if (opened === undefined) return undefined;
  return offerOf(opened.secret, asker.account, ticket as string, opened.expiresAt);
}

/** The offer in `ticket`, when it is intact, for this person and session, and not expired. */
function openTicket(
  keys: TwoFactorKeys,
  ticket: unknown,
  userId: string,
  sessionId: string,
  now: number,
): { secret: Buffer; expiresAt: number } | undefined {
  if (typeof ticket !== "string" || ticket.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(ticket)) {
    return undefined;
  }
  const plain = open(keys.ticket, Buffer.from(ticket, "base64url"), TICKET_CONTEXT);
  if (plain === undefined) return undefined;
  let body: TicketBody;
  try {
    body = JSON.parse(plain.toString("utf8")) as TicketBody;
  } catch {
    return undefined;
  }
  if (
    body.u !== userId.toLowerCase() ||
    body.s !== sessionId.toLowerCase() ||
    typeof body.e !== "number" ||
    body.e <= now ||
    typeof body.k !== "string"
  ) {
    return undefined;
  }
  const secret = Buffer.from(body.k, "base64");
  if (secret.length !== TOTP.secretBytes) return undefined;
  return { secret, expiresAt: body.e };
}

/** The session a step is taken from: the one the request holds. */
export interface SessionStep {
  readonly userId: string;
  /**
   * The token of the session the request holds. A step that succeeds closes it,
   * and a wrong code counts only while it is open; the new session keeps its
   * expiry.
   */
  readonly sessionToken: string;
}

/** Why a step was refused. */
export type StepRefusal = "ticket" | "code" | "locked" | "blocked" | "refused";

/**
 * The answer to a step. On success, the token of the new session, which has
 * passed the second factor; the session the request held is closed. On
 * refusal, why: "ticket" (the offer is altered, expired, or not for this
 * person and session), "code" (not the right code, or already used), "locked"
 * (the code of the app is locked for the account), "blocked" (enrolment only:
 * the account is locked after too many failed attempts, S09), "refused" (the account or
 * the session is not in the state the step needs, for example already
 * enrolled, or the session was closed meanwhile). A refusal changes no session.
 */
export type StepResult =
  | { readonly ok: true; readonly sessionToken: string }
  | { readonly ok: false; readonly reason: StepRefusal };

/**
 * The answer to an enrolment: on success also the 10 recovery codes, in clear,
 * for the one page that shows them. Nothing else ever holds them in clear.
 */
export type EnrolmentResult =
  | {
      readonly ok: true;
      readonly sessionToken: string;
      readonly recoveryCodes: readonly string[];
    }
  | { readonly ok: false; readonly reason: StepRefusal };

const refused = (reason: StepRefusal): { readonly ok: false; readonly reason: StepRefusal } =>
  Object.freeze({ ok: false, reason });

/**
 * Runs one step's action. A call that failed (and was recorded so) is a
 * refusal with `onFailure`; anything else is thrown.
 */
async function step<Output>(
  pool: pg.Pool,
  companyId: string,
  action: string,
  userId: string,
  input: unknown,
  onFailure: StepRefusal,
): Promise<{ readonly ok: true; readonly output: Output } | { ok: false; reason: StepRefusal }> {
  try {
    const output = await performAction<Output>(pool, {
      companyId,
      actor: SIGN_IN,
      via: "web",
      action,
      target: { kind: "user", id: userId },
      input,
    });
    return { ok: true, output };
  } catch (error) {
    if (error instanceof ActionFailedError && error.recorded === "failed")
      return refused(onFailure);
    throw error;
  }
}

/**
 * Enrols the code of an authenticator app for the person of a restricted
 * session, from the offer in `ticket` and the code the app shows now, and makes
 * the recovery codes. See the module comment.
 */
export async function enrolTwoFactor(
  pool: pg.Pool,
  companyId: string,
  keys: TwoFactorKeys,
  request: SessionStep & {
    readonly sessionId: string;
    readonly ticket: unknown;
    readonly code: unknown;
  },
  now: number = Date.now(),
): Promise<EnrolmentResult> {
  const offer = openTicket(keys, request.ticket, request.userId, request.sessionId, now);
  if (offer === undefined) return refused("ticket");
  if (await isAccountLocked(pool, request.userId)) return refused("blocked");
  const matched = matchTotp(offer.secret, request.code, now);
  if (matched === undefined) {
    // A wrong code: counted towards the lock of the account (S09), bound to
    // the session that sent it.
    const counted = await step<FailureOutput>(
      pool,
      companyId,
      TWO_FACTOR_ENROLMENT_REFUSED_REF,
      request.userId,
      { sessionToken: request.sessionToken } satisfies FailureInput,
      "refused",
    );
    if (!counted.ok) return refused(counted.reason);
    return refused(counted.output.locked ? "blocked" : "code");
  }
  const recoveryCodes = Object.freeze(generateRecoveryCodes());
  const token = sessionToken();
  const done = await step(
    pool,
    companyId,
    TWO_FACTOR_ENROLLED_REF,
    request.userId,
    {
      secret: sealTotpSecret(keys, request.userId, offer.secret),
      codeHashes: recoveryCodes.map((code) =>
        hashRecoveryCode(request.userId, normalizeRecoveryCode(code) as string),
      ),
      step: matched,
      oldToken: request.sessionToken,
      newToken: token,
    } satisfies EnrolmentInput,
    "refused",
  );
  if (done.ok) return Object.freeze({ ok: true, sessionToken: token, recoveryCodes });
  // Locked meanwhile by failures from elsewhere: say so.
  return refused((await isAccountLocked(pool, request.userId)) ? "blocked" : done.reason);
}

/** The second factor of a person, as the pages need it: never the secret or the codes. */
export interface TwoFactorState {
  readonly enrolled: boolean;
  /** The code of the app is locked for the account. */
  readonly locked: boolean;
  /** Recovery codes not used yet. */
  readonly recoveryCodesLeft: number;
}

/** The second factor of `userId`. */
export async function readTwoFactorState(pool: pg.Pool, userId: string): Promise<TwoFactorState> {
  const result = await pool.query<{ locked: boolean; left: number }>(
    `select (f.locked_at is not null or f.failed_attempts >= $2) as locked,
            (select count(*)::int from weft_auth.recovery_codes r
              where r.user_id = f.user_id and r.used_at is null) as left
       from weft_auth.two_factors f where f.user_id = $1`,
    [userId, TOTP_ATTEMPT_BUDGET],
  );
  const row = result.rows[0];
  return Object.freeze({
    enrolled: row !== undefined,
    locked: row?.locked === true,
    recoveryCodesLeft: row?.left ?? 0,
  });
}

/**
 * Signs in the second step with the code of the app: the session of the
 * request has passed the password and not the second factor. A wrong code is
 * counted against the account while that session is open, and the one that
 * spends the budget locks the code of the app in the same action. See the
 * module comment.
 */
export async function verifyTotpCode(
  pool: pg.Pool,
  companyId: string,
  keys: TwoFactorKeys,
  request: SessionStep & { readonly code: unknown },
  now: number = Date.now(),
): Promise<StepResult> {
  const stored = await pool.query<{
    secret: Buffer;
    last_step: string | null;
    failed_attempts: number;
    locked: boolean;
  }>(
    `select secret, last_step, failed_attempts, locked_at is not null as locked
       from weft_auth.two_factors where user_id = $1`,
    [request.userId],
  );
  const row = stored.rows[0];
  if (row === undefined) return refused("refused");
  if (row.locked || row.failed_attempts >= TOTP_ATTEMPT_BUDGET) return refused("locked");
  const after = row.last_step === null ? null : Number(row.last_step);
  const matched = matchSealedTotp(keys, request.userId, row.secret, request.code, now, after);

  if (matched !== undefined) {
    const token = sessionToken();
    const done = await step(
      pool,
      companyId,
      TWO_FACTOR_VERIFIED_REF,
      request.userId,
      {
        step: matched,
        budget: TOTP_ATTEMPT_BUDGET,
        oldToken: request.sessionToken,
        newToken: token,
      } satisfies VerifiedInput,
      "code",
    );
    return done.ok ? Object.freeze({ ok: true, sessionToken: token }) : refused(done.reason);
  }

  // A wrong code: count it, bound to the session that sent it; the one that
  // spends the budget locks in the same transaction.
  const counted = await step<CodeRefusedOutput>(
    pool,
    companyId,
    TWO_FACTOR_CODE_REFUSED_REF,
    request.userId,
    { budget: TOTP_ATTEMPT_BUDGET, token: request.sessionToken } satisfies CodeRefusedInput,
    "refused",
  );
  if (!counted.ok) return refused(counted.reason);
  return refused(counted.output.locked ? "locked" : "code");
}

/**
 * Signs in the second step with a recovery code, which then never works again,
 * also when two requests send it at once. It lifts a lock of the code of the
 * app and resets its count. See the module comment.
 */
export async function useRecoveryCode(
  pool: pg.Pool,
  companyId: string,
  request: SessionStep & { readonly code: unknown },
): Promise<StepResult> {
  const normalized = normalizeRecoveryCode(request.code);
  if (normalized === undefined) return refused("code");
  const codeHash = hashRecoveryCode(request.userId, normalized);
  const unused = await pool.query(
    `select 1 from weft_auth.recovery_codes
      where user_id = $1 and code_hash = $2 and used_at is null`,
    [request.userId, codeHash],
  );
  if (unused.rowCount !== 1) return refused("code");
  const token = sessionToken();
  const done = await step(
    pool,
    companyId,
    TWO_FACTOR_RECOVERY_USED_REF,
    request.userId,
    { codeHash, oldToken: request.sessionToken, newToken: token } satisfies RecoveryInput,
    "code",
  );
  return done.ok ? Object.freeze({ ok: true, sessionToken: token }) : refused(done.reason);
}

/** The session a step closes and the one it opens in its place. */
export interface RotationInput {
  readonly oldToken: string;
  readonly newToken: string;
}

/** What enrolment stores. The secret is sealed; the codes are hashed. */
export interface EnrolmentInput extends RotationInput {
  readonly secret: Buffer;
  readonly codeHashes: readonly Buffer[];
  /** The step of the code that confirmed the enrolment, so it cannot sign in again. */
  readonly step: number;
}

/** What signing in with the code of the app records. */
export interface VerifiedInput extends RotationInput {
  readonly step: number;
  readonly budget: number;
}

/** What using a recovery code records. */
export interface RecoveryInput extends RotationInput {
  readonly codeHash: Buffer;
}

/** What counting a wrong code of the app needs: the budget and the session that sent it. */
export interface CodeRefusedInput {
  readonly budget: number;
  readonly token: string;
}

/** The count after a wrong code (null when it was locked already), and whether this one locked. */
export interface CodeRefusedOutput {
  readonly attempts: number | null;
  readonly locked: boolean;
}
