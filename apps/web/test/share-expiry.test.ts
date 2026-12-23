// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { expiryOf } from "../app/files/s/form";

describe("supplier link expiry", () => {
  const stored = "2027-03-05T13:48:25.629Z";

  it("is written in the page language, with the zone named", () => {
    const italian = expiryOf(stored, "it", "Europe/Rome");
    const english = expiryOf(stored, "en", "Europe/Rome");
    expect(italian).toMatch(/5 mar 2027.*14:48.*(CET|GMT\+1)/);
    expect(english).toMatch(/Mar 5, 2027.*02:48.PM.*(GMT\+1|CET)/);
    expect(italian).not.toContain("T13:");
  });

  it("follows the zone it is given", () => {
    expect(expiryOf(stored, "it", "UTC")).toMatch(/13:48.*UTC/);
  });
});
