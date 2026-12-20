// SPDX-License-Identifier: AGPL-3.0-only
// Pre-existing imported password credentials on the web (slice S64):
// Better Auth verifies recognized bcrypt hashes, atomically upgrades them to
// native scrypt on first valid sign-in, serializes concurrent sign-ins, lets a
// racing password reset prevail, preserves lockout without upgrading while
// locked, and works with TOTP second-factor enrolment and verification.
import { randomBytes, randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  closeImportSession,
  completePasswordReset,
  createOwnerWithImportedPasswordHash,
  createPerson,
  createSite,
  credentialVersionOf,
  importUserPasswordHash,
  isImportedPasswordHash,
  isNativeScryptHash,
  issueInstallCode,
  JOBS_ROLE,
  openImportSession,
  passwordResetJobs,
  RUNTIME_ROLE,
  readRoles,
  recordInstallation,
  requestPasswordReset,
  resetLinkKey,
  resetToken,
  runOnce,
  setPersonRoles,
  setPersonSites,
  totpCode,
  totpStep,
  unlockAccount,
  withCompany,
} from "@weft/core";
import {
  createTestDatabase,
  hashBcryptForTest,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import {
  enrolmentOfferFor,
  enrolSecondFactor,
  SIGN_IN_FAILURE_FLOOR_MS,
  verifySecondFactor,
} from "../../lib/auth";
import { closeBusinessPool, closeRuntimePool } from "../../lib/database";
import { resetFakeRequest } from "../fake-request";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";

let database: TestDatabase;
let admin: pg.Client;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let company: string;
let ownerId: string;
let owner: WebActor;
let milanoSiteId: string;
let salesRoleId: string;
const secret = randomBytes(32).toString("hex");
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  businessUrl: process.env.WEFT_BUSINESS_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

function decodeBase32Key(key: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = key.replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

async function signIn(email: string, password: string): Promise<Response> {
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

async function createImportedUser(
  name: string,
  email: string,
  legacyPassword: string,
  sourceKey: string,
): Promise<{ userId: string; bcryptHash: string }> {
  const userId = await createPerson(
    business,
    company,
    owner,
    { name, email },
    async () => "placeholder-pending-import",
  );
  await setPersonRoles(business, company, owner, userId, [salesRoleId]);
  await setPersonSites(business, company, owner, userId, [milanoSiteId]);
  const bcryptHash = await hashBcryptForTest(legacyPassword);
  const session = await openImportSession(business, company, owner, {
    source: "legacy_web_test",
    adapterKind: "credentials",
    batchKey: `batch-${sourceKey}`,
  });
  try {
    const res = await importUserPasswordHash(business, company, owner, session, {
      sourceTable: "users",
      sourceKey,
      userId,
      passwordHash: bcryptHash,
    });
    expect(res.outcome).toBe("applied");
  } finally {
    await closeImportSession(business, company, owner, session, "completed");
  }
  return { userId, bcryptHash };
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  jobs = database.pool(JOBS_ROLE);
  company = randomUUID();

  await withCompany(runtime, company, async (client) => {
    await client.query("insert into weft.companies (id, name) values ($1, $2)", [
      company,
      "Bottega Esempio",
    ]);
  });
  await recordInstallation(runtime, company);

  process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
  process.env.WEFT_BUSINESS_DATABASE_URL = database.urlFor(BUSINESS_ROLE);
  process.env.WEFT_COMPANY_ID = company;
  process.env.WEFT_AUTH_SECRET = secret;
  process.env.WEFT_BASE_URL = BASE;

  const ownerPassword = `Owner-${randomBytes(8).toString("hex")}`;
  const code = await issueInstallCode(runtime, company);
  ownerId = await createOwnerWithImportedPasswordHash(
    runtime,
    company,
    { code, name: "Marco Rossi", email: "marco@example.test" },
    await hashBcryptForTest(ownerPassword),
  );

  // First owner signs in with imported bcrypt password -> upgrades to native scrypt.
  const ownerSignIn = await signIn("marco@example.test", ownerPassword);
  expect(ownerSignIn.status).toBe(200);
  const ownerCookie = sessionCookie(ownerSignIn);
  expect(ownerCookie !== undefined).toBe(true);

  const ownerStored = await admin.query<{ password: string }>(
    "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
    [ownerId],
  );
  expect(isNativeScryptHash(ownerStored.rows[0]?.password)).toBe(true);

  // Enrol TOTP for the owner from the restricted session opened via imported bcrypt sign-in.
  const ownerSessionRow = await admin.query<{ id: string }>(
    "select id from weft_auth.sessions where user_id = $1 order by created_at desc limit 1",
    [ownerId],
  );
  const offer = enrolmentOfferFor({
    session: { id: ownerSessionRow.rows[0]?.id as string },
    user: { id: ownerId, email: "marco@example.test" },
  });
  const totpSecret = decodeBase32Key(offer.key);
  const step = totpStep(Date.now());
  const enrolled = await enrolSecondFactor(new Headers({ cookie: ownerCookie as string }), {
    code: totpCode(totpSecret, step),
    ticket: offer.ticket,
  });
  expect(enrolled.outcome).toBe("ok");
  expect(enrolled.recoveryCodes?.length).toBe(10);

  // Verify TOTP on a second sign-in (now using native scrypt!).
  const ownerSignIn2 = await signIn("marco@example.test", ownerPassword);
  expect(ownerSignIn2.status).toBe(200);
  const ownerCookie2 = sessionCookie(ownerSignIn2);
  const verified = await verifySecondFactor(new Headers({ cookie: ownerCookie2 as string }), {
    code: totpCode(totpSecret, step + 1),
  });
  expect(verified.outcome).toBe("ok");

  owner = {
    kind: "user",
    id: ownerId,
    credential: { kind: "web", session: await openFullSession(database, ownerId) },
  };
  milanoSiteId = await createSite(business, company, owner, "Milano");
  const roles = await readRoles(business, company, owner);
  const salesRole = roles.find((r) => r.readyKey === "sales");
  if (!salesRole) throw new Error("missing sales role");
  salesRoleId = salesRole.id;
});

beforeEach(() => {
  resetFakeRequest();
});

afterAll(async () => {
  await closeRuntimePool();
  await closeBusinessPool();
  process.env.WEFT_DATABASE_URL = saved.url;
  process.env.WEFT_BUSINESS_DATABASE_URL = saved.businessUrl;
  process.env.WEFT_COMPANY_ID = saved.company;
  process.env.WEFT_AUTH_SECRET = saved.secret;
  process.env.WEFT_BASE_URL = saved.base;
  await admin.end();
  await database.drop();
});

describe("imported password credentials on the web (S64)", () => {
  it("handles two concurrent sign-ins on an imported bcrypt account and upgrades once to native scrypt", async () => {
    const email = "concurrent@example.test";
    const password = `Concurrent-${randomBytes(8).toString("hex")}`;
    const { userId } = await createImportedUser("Giulia Concurrent", email, password, "u-conc");

    const [resA, resB] = await Promise.all([signIn(email, password), signIn(email, password)]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(sessionCookie(resA) !== undefined).toBe(true);
    expect(sessionCookie(resB) !== undefined).toBe(true);

    const stored = await admin.query<{ password: string }>(
      "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
      [userId],
    );
    expect(isNativeScryptHash(stored.rows[0]?.password)).toBe(true);
    expect(isImportedPasswordHash(stored.rows[0]?.password)).toBe(false);

    // Subsequent sign-in uses the upgraded native scrypt hash.
    const resC = await signIn(email, password);
    expect(resC.status).toBe(200);
    expect((await signIn(email, "wrong-password-here")).status).toBe(401);
  });

  it("lets a password reset prevail over a pre-existing bcrypt hash and blocks the old password", async () => {
    const email = "reset-wins@example.test";
    const oldPassword = `OldBcrypt-${randomBytes(8).toString("hex")}`;
    const newPassword = `NewScrypt-${randomBytes(8).toString("hex")}`;
    const { userId } = await createImportedUser("Luca Reset", email, oldPassword, "u-reset");

    const keys = resetLinkKey(secret);
    await requestPasswordReset(runtime, company, {
      email,
      locale: "en",
      linkBase: `${BASE}/reset-password`,
    });
    await runOnce(jobs, company, { handlers: passwordResetJobs(keys), owner: "test-worker" });
    const resetRow = await admin.query<{ id: string }>(
      "select id from weft_auth.password_resets where user_id = $1 and used_at is null and revoked_at is null",
      [userId],
    );
    const resetId = resetRow.rows[0]?.id as string;
    const completed = await completePasswordReset(
      runtime,
      company,
      keys,
      { token: resetToken(keys, resetId) },
      () => hashPassword(newPassword),
    );
    expect(completed).toEqual({ ok: true, userId });

    // Old bcrypt password is refused; new scrypt password signs in.
    expect((await signIn(email, oldPassword)).status).toBe(401);
    const afterReset = await signIn(email, newPassword);
    expect(afterReset.status).toBe(200);
    expect(sessionCookie(afterReset) !== undefined).toBe(true);

    const holder = await credentialVersionOf(runtime, email);
    expect(holder?.hasImportedPassword).toBe(false);
  });

  it("enforces lockout on an imported bcrypt account without upgrading while locked, then upgrades after unlock", async () => {
    const email = "lockout-bcrypt@example.test";
    const password = `Lockout-${randomBytes(8).toString("hex")}`;
    const { userId, bcryptHash } = await createImportedUser(
      "Sara Lockout",
      email,
      password,
      "u-lock",
    );

    // 5 wrong passwords lock the account.
    for (let i = 0; i < 5; i++) {
      expect((await signIn(email, `wrong-attempt-${i}`)).status).toBe(401);
    }

    // Right imported password is refused while locked and does NOT upgrade the stored bcrypt hash.
    const whileLocked = await signIn(email, password);
    expect(whileLocked.status).toBe(401);
    expect(sessionCookie(whileLocked)).toBeUndefined();

    const stillBcrypt = await admin.query<{ password: string }>(
      "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
      [userId],
    );
    expect(stillBcrypt.rows[0]?.password).toBe(bcryptHash);

    // Owner unlocks the account -> right imported password now signs in and upgrades to native scrypt.
    expect(await unlockAccount(business, company, { actor: owner, userId })).toBe(true);
    const afterUnlock = await signIn(email, password);
    expect(afterUnlock.status).toBe(200);
    expect(sessionCookie(afterUnlock) !== undefined).toBe(true);

    const upgraded = await admin.query<{ password: string }>(
      "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
      [userId],
    );
    expect(isNativeScryptHash(upgraded.rows[0]?.password)).toBe(true);
  });

  it("keeps refused sign-in timing indistinguishable between unknown addresses, native scrypt, and cost-04 bcrypt", async () => {
    const bcryptEmail = "timing-bcrypt@example.test";
    const nativeEmail = "timing-native@example.test";
    const unknownEmail = "timing-unknown@example.test";

    await createImportedUser(
      "Timing Bcrypt",
      bcryptEmail,
      `Bcrypt-${randomBytes(8).toString("hex")}`,
      "u-timing-bcrypt",
    );

    // Create a native scrypt account by signing in once on an imported account so it upgrades.
    const nativePassword = `Native-${randomBytes(8).toString("hex")}`;
    await createImportedUser("Timing Native", nativeEmail, nativePassword, "u-timing-native");
    const upgradeRes = await signIn(nativeEmail, nativePassword);
    expect(upgradeRes.status).toBe(200);

    const measureRefusal = async (email: string): Promise<number> => {
      const started = performance.now();
      const res = await signIn(email, "definitely-wrong-password");
      const elapsed = performance.now() - started;
      expect(res.status).toBe(401);
      return elapsed;
    };

    const unknownMs = await measureRefusal(unknownEmail);
    const nativeMs = await measureRefusal(nativeEmail);
    const bcryptMs = await measureRefusal(bcryptEmail);

    // Every refused sign-in must respect the constant minimum floor so a low-cost
    // imported bcrypt hash cannot return in ~1 ms and reveal account existence.
    const floorWithJitter = SIGN_IN_FAILURE_FLOOR_MS - 15;
    expect(unknownMs).toBeGreaterThanOrEqual(floorWithJitter);
    expect(nativeMs).toBeGreaterThanOrEqual(floorWithJitter);
    expect(bcryptMs).toBeGreaterThanOrEqual(floorWithJitter);
  });
});
