// SPDX-License-Identifier: AGPL-3.0-only
// Lockout without a database (slice S09): the bounds of the thresholds, and the
// notice mail of a lock. The database behaviour is in db/lockout.db.test.ts.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  accountLockedMail,
  checkLockoutSettings,
  LOCKOUT_BOUNDS,
  LOCKOUT_DEFAULTS,
  mailOfEffect,
  resetLinkKey,
} from "../src/index.ts";

const GIULIA = "giulia@example.test";

describe("lockout thresholds", () => {
  it("default to 5 failures in 15 minutes locking for 15 minutes, inside their bounds", () => {
    expect(LOCKOUT_DEFAULTS).toEqual({ maxFailures: 5, windowMinutes: 15, lockMinutes: 15 });
    expect(checkLockoutSettings(LOCKOUT_DEFAULTS)).toEqual(LOCKOUT_DEFAULTS);
    expect(LOCKOUT_BOUNDS).toEqual({
      maxFailures: { min: 3, max: 10 },
      windowMinutes: { min: 5, max: 60 },
      lockMinutes: { min: 5, max: 60 },
    });
  });

  it("accept each bound and refuse one step past it, a fraction, a text or a missing value", () => {
    const edges = [
      { maxFailures: 3, windowMinutes: 5, lockMinutes: 5 },
      { maxFailures: 10, windowMinutes: 60, lockMinutes: 60 },
    ];
    expect(edges.map((each) => checkLockoutSettings(each) !== undefined)).toEqual([true, true]);
    const refused = [
      { maxFailures: 2, windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: 11, windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: 5, windowMinutes: 4, lockMinutes: 15 },
      { maxFailures: 5, windowMinutes: 61, lockMinutes: 15 },
      { maxFailures: 5, windowMinutes: 15, lockMinutes: 4 },
      { maxFailures: 5, windowMinutes: 15, lockMinutes: 61 },
      { maxFailures: 5.5, windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: "5", windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: Number.NaN, windowMinutes: 15, lockMinutes: 15 },
      { maxFailures: 5, windowMinutes: undefined, lockMinutes: 15 },
    ];
    expect(refused.map((each) => checkLockoutSettings(each) === undefined)).toEqual(
      refused.map(() => true),
    );
  });
});

describe("lock notice mail", () => {
  it("is written in Italian and English together, names the minutes and carries no link", () => {
    const mail = accountLockedMail(GIULIA, 15);
    expect(mail.to === GIULIA, "addressed to the person").toBe(true);
    expect(mail.subject).toBe("Accesso bloccato / Sign-in blocked · Weft");
    expect(/bloccato per 15 minuti/.test(mail.text), "Italian").toBe(true);
    expect(/blocked for 15 minutes/.test(mail.text), "English").toBe(true);
    expect(/https?:\/\//.test(mail.text), "no link").toBe(false);
    expect(() => accountLockedMail(GIULIA, 0)).toThrow(TypeError);
    expect(() => accountLockedMail(GIULIA, 1.5)).toThrow(TypeError);
  });

  it("is what the adapter makes of a lock effect, and nothing is made of a malformed one", () => {
    const links = resetLinkKey(randomBytes(32).toString("base64url"));
    const made = mailOfEffect(
      { kind: "mail", template: "account_locked", to: GIULIA, minutes: 30 },
      links,
    );
    expect(made?.subject).toBe("Accesso bloccato / Sign-in blocked · Weft");
    expect(/bloccato per 30 minuti/.test(made?.text ?? ""), "the minutes of the lock").toBe(true);
    const malformed = [
      { kind: "mail", template: "account_locked", to: GIULIA },
      { kind: "mail", template: "account_locked", to: GIULIA, minutes: 0 },
      { kind: "mail", template: "account_locked", to: GIULIA, minutes: 2000 },
      { kind: "mail", template: "account_locked", to: GIULIA, minutes: "15" },
      { kind: "mail", template: "account_locked", to: 42, minutes: 15 },
      { kind: "mail", template: "account_unlocked", to: GIULIA, minutes: 15 },
    ];
    expect(malformed.map((each) => mailOfEffect(each, links) === undefined)).toEqual(
      malformed.map(() => true),
    );
  });
});
