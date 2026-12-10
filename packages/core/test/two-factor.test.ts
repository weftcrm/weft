// SPDX-License-Identifier: AGPL-3.0-only
// The second factor without a database (slice S07): the code of the app against
// the vectors of RFC 6238, recovery codes, the keys, and the enrolment ticket.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { INSTALL_CODE_ALPHABET } from "../src/owner.ts";
import {
  base32,
  ENROLMENT_VALID_MINUTES,
  enrolTwoFactor,
  generateRecoveryCodes,
  hashRecoveryCode,
  matchTotp,
  normalizeRecoveryCode,
  normalizeTotpCode,
  offerEnrolment,
  otpauthUri,
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_LENGTH,
  reopenEnrolment,
  sealTotpSecret,
  TOTP,
  TOTP_ATTEMPT_BUDGET,
  totpCode,
  totpStep,
  twoFactorKeys,
  useRecoveryCode,
} from "../src/two-factor.ts";

const AUTH_SECRET = "a sign-in secret of the test, long enough";
const keys = twoFactorKeys(AUTH_SECRET);
/** The secret of the vectors of RFC 6238 (SHA-1). */
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");

/** Why a step was refused, or "ok": a fixed label, never the token or the codes of a success. */
const outcome = (result: { ok: boolean; reason?: string }): string =>
  result.ok ? "ok" : (result.reason ?? "");

/** A pool that fails the test if anything reaches the database. */
const noDatabase = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was reached");
    },
  },
) as pg.Pool;

/** The secret behind an offer, read back from its key as an app would. */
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

describe("code of the authenticator app", () => {
  it("matches the SHA-1 vectors of RFC 6238, cut to 6 digits", () => {
    for (const [seconds, code] of [
      [59, "287082"],
      [1111111109, "081804"],
      [1111111111, "050471"],
      [1234567890, "005924"],
      [2000000000, "279037"],
      [20000000000, "353130"],
    ] as const) {
      expect(totpCode(RFC_SECRET, totpStep(seconds * 1000)), String(seconds)).toBe(code);
    }
    expect(TOTP).toEqual({ digits: 6, periodSeconds: 30, secretBytes: 20 });
    expect(base32(RFC_SECRET)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });

  it("is accepted one step either side of now, and no further", () => {
    const now = 1_765_000_000_000;
    const step = totpStep(now);
    for (const offset of [-1, 0, 1]) {
      expect(matchTotp(RFC_SECRET, totpCode(RFC_SECRET, step + offset), now)).toBe(step + offset);
    }
    for (const offset of [-3, -2, 2, 3]) {
      expect(matchTotp(RFC_SECRET, totpCode(RFC_SECRET, step + offset), now)).toBeUndefined();
    }
  });

  it("is accepted once: a step already used, or an earlier one, is refused", () => {
    const now = 1_765_000_000_000;
    const step = totpStep(now);
    const code = totpCode(RFC_SECRET, step);
    expect(matchTotp(RFC_SECRET, code, now, null)).toBe(step);
    expect(matchTotp(RFC_SECRET, code, now, step - 1)).toBe(step);
    expect(matchTotp(RFC_SECRET, code, now, step)).toBeUndefined();
    expect(matchTotp(RFC_SECRET, totpCode(RFC_SECRET, step - 1), now, step)).toBeUndefined();
    expect(matchTotp(RFC_SECRET, totpCode(RFC_SECRET, step + 1), now, step)).toBe(step + 1);
  });

  it("is read with spaces, and refused when it is not six digits", () => {
    expect(normalizeTotpCode(" 287 082 ")).toBe("287082");
    for (const typed of [
      "28708",
      "2870821",
      "28708a",
      "",
      "２８７０８２",
      null,
      287082,
      undefined,
    ]) {
      expect(normalizeTotpCode(typed), String(typed)).toBeUndefined();
    }
    expect(normalizeTotpCode(`${"1".repeat(6)}${" ".repeat(30)}`)).toBeUndefined();
  });

  it("is offered to the app as an otpauth:// address with the base32 secret", () => {
    const uri = otpauthUri(RFC_SECRET, "marco@bottega-esempio.example");
    const url = new URL(uri);
    expect(url.protocol).toBe("otpauth:");
    expect(uri.startsWith("otpauth://totp/Weft:marco%40bottega-esempio.example?")).toBe(true);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      issuer: "Weft",
      algorithm: "SHA1",
      digits: "6",
      period: "30",
    });
  });

  it("locks after a budget of five wrong codes in a row", () => {
    expect(TOTP_ATTEMPT_BUDGET).toBe(5);
  });
});

describe("recovery codes", () => {
  it("are ten codes of 16 characters (80 bits) in four groups, all different", () => {
    const codes = generateRecoveryCodes();
    expect(codes.length).toBe(RECOVERY_CODE_COUNT);
    expect(RECOVERY_CODE_COUNT).toBe(10);
    const shape = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/;
    expect(
      codes.every((code) => shape.test(code)),
      "shape of every code",
    ).toBe(true);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    expect(RECOVERY_CODE_LENGTH * Math.log2(INSTALL_CODE_ALPHABET.length)).toBe(80);
  });

  it("are read back however they were typed, and refused when they cannot be one", () => {
    const [code] = generateRecoveryCodes() as [string];
    const plain = code.replaceAll("-", "");
    for (const [label, typed] of [
      ["as shown", code],
      ["lowercase, with spaces around", ` ${code.toLowerCase()} `],
      ["in pairs", plain.match(/.{2}/g)?.join(" ")],
    ] as const) {
      expect(normalizeRecoveryCode(typed) === plain, label).toBe(true);
    }
    for (const [label, typed] of [
      ["one short", plain.slice(1)],
      ["one long", `${plain}A`],
      ["a letter outside the alphabet", `${plain.slice(1)}U`],
      ["empty", ""],
      ["null", null],
      ["a number", 12],
    ] as const) {
      expect(normalizeRecoveryCode(typed) === undefined, label).toBe(true);
    }
  });

  it("are kept only as a SHA-256 bound to the person", () => {
    const user = randomUUID();
    const code = "ABCD0123EFGH4567";
    const hash = hashRecoveryCode(user, code);
    expect(hash.length).toBe(32);
    expect(hashRecoveryCode(user.toUpperCase(), code).equals(hash), "same person, any case").toBe(
      true,
    );
    expect(hashRecoveryCode(randomUUID(), code).equals(hash), "another person").toBe(false);
    expect(hashRecoveryCode(user, "ABCD0123EFGH4568").equals(hash), "another code").toBe(false);
    expect(hash.toString("latin1").includes(code), "the hash holds the code").toBe(false);
  });
});

describe("keys of the second factor", () => {
  it("are derived from the sign-in secret, one for each use, and differ with it", () => {
    const again = twoFactorKeys(AUTH_SECRET);
    expect(again.secret.equals(keys.secret), "the same secret key again").toBe(true);
    expect(again.ticket.equals(keys.ticket), "the same ticket key again").toBe(true);
    expect(keys.secret.length).toBe(32);
    expect(keys.secret.equals(keys.ticket), "one key for both uses").toBe(false);
    expect(twoFactorKeys(`${AUTH_SECRET}!`).secret.equals(keys.secret), "another secret").toBe(
      false,
    );
    expect(keys.secret.toString("latin1").includes(AUTH_SECRET), "the key holds the secret").toBe(
      false,
    );
  });

  it("seal the secret of the app, never the same bytes twice, never in the clear", () => {
    const user = randomUUID();
    const sealed = sealTotpSecret(keys, user, RFC_SECRET);
    expect(sealed.length).toBe(48);
    expect(sealed.includes(RFC_SECRET)).toBe(false);
    expect(sealTotpSecret(keys, user, RFC_SECRET).equals(sealed), "the same bytes twice").toBe(
      false,
    );
  });
});

describe("enrolment offer", () => {
  const asker = {
    userId: randomUUID(),
    sessionId: randomUUID(),
    account: "marco@bottega-esempio.example",
  };
  const now = 1_765_000_000_000;

  it("shows a new key and its address, and no recovery code, sealed into a ticket that holds no key in the clear", () => {
    const offer = offerEnrolment(keys, asker, now);
    // Secrets go to the matcher only as booleans, never as values (see secret-assertions.test.ts).
    expect(/^[A-Z2-7]{4}( [A-Z2-7]{4}){7}$/.test(offer.key), "key shape").toBe(true);
    const secret = secretOfKey(offer.key);
    expect(secret.length).toBe(TOTP.secretBytes);
    expect(offer.uri === otpauthUri(secret, asker.account), "address of the key").toBe(true);
    expect(Object.keys(offer).sort()).toEqual(["expiresAt", "key", "ticket", "uri"]);
    expect(offer.expiresAt.getTime()).toBe(now + ENROLMENT_VALID_MINUTES * 60_000);
    expect(/^[A-Za-z0-9_-]+$/.test(offer.ticket), "ticket shape").toBe(true);
    const ticket = Buffer.from(offer.ticket, "base64url");
    expect(ticket.includes(secret), "ticket holds the secret").toBe(false);
    expect(ticket.toString("latin1").includes(secret.toString("base64")), "ticket in clear").toBe(
      false,
    );
    // Each offer is new.
    expect(offerEnrolment(keys, asker, now).key === offer.key, "same key twice").toBe(false);
  });

  it("is shown again from its ticket, the same key, to the same person and session before it expires", () => {
    const offer = offerEnrolment(keys, asker, now);
    const again = reopenEnrolment(keys, asker, offer.ticket, now + 60_000);
    expect(again !== undefined && again.key === offer.key && again.uri === offer.uri, "same").toBe(
      true,
    );
    expect(again?.expiresAt.getTime()).toBe(offer.expiresAt.getTime());
    const later = offer.expiresAt.getTime();
    expect(reopenEnrolment(keys, asker, offer.ticket, later) === undefined, "expired").toBe(true);
    for (const other of [
      { ...asker, userId: randomUUID() },
      { ...asker, sessionId: randomUUID() },
    ]) {
      expect(reopenEnrolment(keys, other, offer.ticket, now) === undefined, "other asker").toBe(
        true,
      );
    }
    expect(
      reopenEnrolment(
        twoFactorKeys("another secret, long enough too"),
        asker,
        offer.ticket,
        now,
      ) === undefined,
      "other keys",
    ).toBe(true);
  });

  it("refuses a ticket that was altered or is not one", () => {
    const offer = offerEnrolment(keys, asker, now);
    const bytes = Buffer.from(offer.ticket, "base64url");
    for (const at of [0, 13, bytes.length - 1]) {
      const altered = Buffer.from(bytes);
      altered[at] = (altered[at] as number) ^ 1;
      expect(
        reopenEnrolment(keys, asker, altered.toString("base64url"), now) === undefined,
        `altered at byte ${at}`,
      ).toBe(true);
    }
    for (const [at, ticket] of [
      "",
      "x",
      `${offer.ticket}=`,
      "a".repeat(5000),
      null,
      42,
      {},
    ].entries()) {
      expect(reopenEnrolment(keys, asker, ticket, now) === undefined, `not a ticket ${at}`).toBe(
        true,
      );
    }
  });

  it("refuses a bad ticket before it reaches the database, where a wrong code of a valid offer is counted", async () => {
    const offer = offerEnrolment(keys, asker, now);
    const step = { userId: asker.userId, sessionToken: "t".repeat(32) };
    const right = totpCode(secretOfKey(offer.key), totpStep(now));
    const wrong = right === "000000" ? "000001" : "000000";
    const company = randomUUID();
    expect(
      outcome(
        await enrolTwoFactor(
          noDatabase,
          company,
          keys,
          { ...step, sessionId: asker.sessionId, ticket: "nope", code: right },
          now,
        ),
      ),
    ).toBe("ticket");
    expect(
      outcome(
        await enrolTwoFactor(
          noDatabase,
          company,
          keys,
          { ...step, sessionId: randomUUID(), ticket: offer.ticket, code: right },
          now,
        ),
      ),
    ).toBe("ticket");
    // A wrong code with a valid offer goes to the database: it counts towards
    // the lock of the account (S09), which the database also checks first.
    await expect(
      enrolTwoFactor(
        noDatabase,
        company,
        keys,
        { ...step, sessionId: asker.sessionId, ticket: offer.ticket, code: wrong },
        now,
      ),
    ).rejects.toThrow("the database was reached");
    expect(
      outcome(await useRecoveryCode(noDatabase, company, { ...step, code: "not a recovery code" })),
    ).toBe("code");
  });
});
