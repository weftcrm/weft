// SPDX-License-Identifier: AGPL-3.0-only
// The first owner of a company (slice S06).
//
// The installer issues a one-time install code from the command line
// (issueInstallCode, `pnpm install:code`). The code is shown once, to the
// installer only; the database keeps its SHA-256 and nothing else, and nothing
// logs it. Whoever holds the code opens the setup page and creates the owner
// (createOwner): the code is spent in the same transaction that creates the
// person and its password account, and the call leaves its fact in the action
// log. After that the company is set up: no code can be issued or used again,
// and the setup page is gone.
//
// A code lives INSTALL_CODE_VALID_HOURS hours; issuing a new one revokes the
// one before. A code holds INSTALL_CODE_LENGTH characters of a 32-letter
// alphabet (125 bits), so guessing one is out of reach without a rate limit.
import { createHash, randomInt, randomUUID } from "node:crypto";
import type pg from "pg";
import { withCompany } from "./context.ts";
import {
  INSTALL_CODE_ISSUED_REF,
  INSTALLER,
  OWNER_CREATED_REF,
  performAction,
} from "./core-actions.ts";

/** Letters of a code: digits and capitals without I, L, O and U, which are easy to misread. */
export const INSTALL_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Characters in a code, shown in groups of five. */
export const INSTALL_CODE_LENGTH = 25;
/** How long a code stays valid. **[proposal]** */
export const INSTALL_CODE_VALID_HOURS = 24;

/** A code refused by the setup page: unknown, already used, replaced or expired. */
export class InstallCodeRefusedError extends Error {
  constructor() {
    super("the install code is not valid: it is unknown, used, replaced or expired");
    this.name = "InstallCodeRefusedError";
  }
}

/** The company already has its owner: nothing more can be set up with a code. */
export class CompanySetUpError extends Error {
  constructor() {
    super("the company already has its owner");
    this.name = "CompanySetUpError";
  }
}

/** A new code, as the installer reads it: five groups of five characters. */
export function generateInstallCode(): string {
  let code = "";
  for (let i = 0; i < INSTALL_CODE_LENGTH; i++) {
    code += INSTALL_CODE_ALPHABET.charAt(randomInt(INSTALL_CODE_ALPHABET.length));
  }
  return code.match(/.{5}/g)?.join("-") ?? code;
}

/**
 * The code as it was typed, in its one stored form: capitals, without spaces or
 * dashes. Undefined when it cannot be a code.
 */
export function normalizeInstallCode(typed: unknown): string | undefined {
  if (typeof typed !== "string" || typed.length > 100) return undefined;
  const code = typed.replace(/[\s-]/g, "").toUpperCase();
  if (code.length !== INSTALL_CODE_LENGTH) return undefined;
  for (const letter of code) if (!INSTALL_CODE_ALPHABET.includes(letter)) return undefined;
  return code;
}

/** SHA-256 of a normalized code: the only form the database keeps. */
export function hashInstallCode(normalized: string): Buffer {
  return createHash("sha256").update(normalized, "utf8").digest();
}

/** Whether the company has its owner, that is, an install code was used. */
export async function isCompanySetUp(pool: pg.Pool, companyId: string): Promise<boolean> {
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ set_up: boolean }>(
      "select exists (select from weft.install_codes where used_at is not null) as set_up",
    );
    return result.rows[0]?.set_up === true;
  });
}

/**
 * Issues a new install code for `companyId`, as the installer from the command
 * line, and returns it. The caller shows it to the installer and nowhere else.
 * The code issued before, if any, stops working. Throws CompanySetUpError when
 * the company already has its owner.
 */
export async function issueInstallCode(pool: pg.Pool, companyId: string): Promise<string> {
  if (await isCompanySetUp(pool, companyId)) throw new CompanySetUpError();
  const code = generateInstallCode();
  await performAction(pool, {
    companyId,
    actor: INSTALLER,
    via: "cli",
    action: INSTALL_CODE_ISSUED_REF,
    target: { kind: "company", id: companyId },
    input: {
      codeHash: hashInstallCode(normalizeInstallCode(code) as string),
      validHours: INSTALL_CODE_VALID_HOURS,
    },
  });
  return code;
}

/** Whether `codeHash` is a code that can still create the owner. */
async function isUsable(pool: pg.Pool, companyId: string, codeHash: Buffer): Promise<boolean> {
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ usable: boolean }>(
      `select exists (
         select from weft.install_codes
          where code_hash = $1 and used_at is null and revoked_at is null and expires_at > now()
       ) as usable`,
      [codeHash],
    );
    return result.rows[0]?.usable === true;
  });
}

export interface NewOwner {
  /** The install code as typed. */
  readonly code: string;
  readonly name: string;
  readonly email: string;
}

/**
 * Makes the password hash Better Auth verifies at sign-in. createOwner calls it
 * only once the code has passed the cheap checks (form, hash, state), so a
 * request without a usable code never reaches the deliberately slow hash.
 */
export type PasswordHasher = () => Promise<string>;

/** The email as it is stored and looked up: trimmed, in lowercase. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Creates the first owner of `companyId` with an install code, from the setup
 * page, and returns the new user's id. The holder of the code acts as the
 * installer: the call goes through the action registry and leaves one fact.
 *
 * Throws InstallCodeRefusedError, before any action runs and so with no fact,
 * when the code is malformed, unknown, used, replaced or expired; in that case
 * `hashPassword` is never called. Only then is the password hashed, and the
 * action spends the code on a last, conditional check in its own transaction:
 * two calls racing with the same valid code are both admitted, and the one that
 * finds the code spent fails as a whole (ActionFailedError, a "failed" fact,
 * nothing kept).
 */
export async function createOwner(
  pool: pg.Pool,
  companyId: string,
  owner: NewOwner,
  hashPassword: PasswordHasher,
): Promise<string> {
  const normalized = normalizeInstallCode(owner.code);
  if (normalized === undefined) throw new InstallCodeRefusedError();
  const codeHash = hashInstallCode(normalized);
  if (!(await isUsable(pool, companyId, codeHash))) throw new InstallCodeRefusedError();
  const passwordHash = await hashPassword();
  const userId = randomUUID();
  await performAction(pool, {
    companyId,
    actor: INSTALLER,
    via: "web",
    action: OWNER_CREATED_REF,
    target: { kind: "user", id: userId },
    input: {
      codeHash,
      name: owner.name.trim(),
      email: normalizeEmail(owner.email),
      passwordHash,
    },
  });
  return userId;
}
