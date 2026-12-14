// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { formatMinor, parseEuros } from "../lib/money";

const CAP = 999_999_999_999n;

describe("euro text", () => {
  it("parses euros to integer cents at the cap and refuses one past it", () => {
    expect(parseEuros("120")).toBe(12000n);
    expect(parseEuros("98,36")).toBe(9836n);
    expect(parseEuros("98.36")).toBe(9836n);
    expect(parseEuros("9999999999.99")).toBe(CAP);
    expect(parseEuros("10000000000")).toBeNull();
    expect(parseEuros("120.001")).toBeNull();
    expect(parseEuros("")).toBeNull();
    expect(formatMinor(9836n, "it")).toBe("98,36");
    expect(formatMinor(9836n, "en")).toBe("98.36");
  });
});
