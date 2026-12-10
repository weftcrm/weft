// SPDX-License-Identifier: AGPL-3.0-only
// The rule of the required second factor (slice S11), as a pure function. The
// database holds the same rule (weft.second_factor_needed(), migration 0013)
// and decides; its tests are in test/db/second-factor-required.db.test.ts.
import { describe, expect, it } from "vitest";
import { type FirstFactor, secondFactorNeeded, standingOf } from "../src/standing.ts";

const BOTH: readonly boolean[] = [false, true];
const FIRST_FACTORS: readonly FirstFactor[] = ["password", "provider"];

describe("the required second factor", () => {
  it("needs it for an enrolled person, a required role, or any first factor but a password", () => {
    for (const enrolled of BOTH) {
      for (const roleRequires of BOTH) {
        for (const firstFactor of FIRST_FACTORS) {
          expect(secondFactorNeeded({ enrolled, roleRequires, firstFactor })).toBe(
            enrolled || roleRequires || firstFactor === "provider",
          );
        }
      }
    }
  });

  it("lets a password alone make a full session only for a person no role requires it of, who has none", () => {
    expect(
      standingOf({
        enrolled: false,
        roleRequires: false,
        firstFactor: "password",
        passedSecondFactor: false,
      }),
    ).toBe("full");
    expect(
      standingOf({
        enrolled: false,
        roleRequires: true,
        firstFactor: "password",
        passedSecondFactor: false,
      }),
    ).toBe("restricted");
    expect(
      standingOf({
        enrolled: true,
        roleRequires: false,
        firstFactor: "password",
        passedSecondFactor: false,
      }),
    ).toBe("restricted");
  });

  it("still needs the second factor after a sign-in provider (decision of 2026-12-07)", () => {
    expect(
      standingOf({
        enrolled: false,
        roleRequires: false,
        firstFactor: "provider",
        passedSecondFactor: false,
      }),
    ).toBe("restricted");
    expect(
      standingOf({
        enrolled: true,
        roleRequires: false,
        firstFactor: "provider",
        passedSecondFactor: true,
      }),
    ).toBe("full");
  });

  it("makes a session that passed the second factor full only while the person is enrolled", () => {
    for (const roleRequires of BOTH) {
      for (const firstFactor of FIRST_FACTORS) {
        expect(
          standingOf({ enrolled: true, roleRequires, firstFactor, passedSecondFactor: true }),
        ).toBe("full");
      }
    }
    // A reset removed the second factor: the mark of the session no longer counts.
    expect(
      standingOf({
        enrolled: false,
        roleRequires: true,
        firstFactor: "password",
        passedSecondFactor: true,
      }),
    ).toBe("restricted");
  });
});
