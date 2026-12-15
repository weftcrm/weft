// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  checkNumbering,
  DEFAULT_TEMPLATE,
  documentKey,
  documentTrim,
  formatNumber,
  NumberingInputError,
  prefixProblem,
  samePrefix,
  templateProblem,
} from "../src/numbering.ts";

describe("document number format", () => {
  it("renders the default series and the documented example", () => {
    expect(formatNumber({ prefix: "PRV", template: DEFAULT_TEMPLATE }, 2027, 1)).toBe(
      "PRV-2027/0001",
    );
    expect(formatNumber({ prefix: "ORD", template: DEFAULT_TEMPLATE }, 2027, 1)).toBe(
      "ORD-2027/0001",
    );
    expect(formatNumber({ prefix: "P", template: "{prefix}-{year}-{seq:4}" }, 2027, 12)).toBe(
      "P-2027-0012",
    );
  });

  it("prints a sequence longer than N digits in full and {seq} unpadded", () => {
    expect(formatNumber({ prefix: "PRV", template: DEFAULT_TEMPLATE }, 2027, 123456)).toBe(
      "PRV-2027/123456",
    );
    expect(formatNumber({ prefix: "Q", template: "{year}{prefix}{seq}" }, 2027, 7)).toBe("2027Q7");
    expect(
      formatNumber({ prefix: " Q ", template: "{prefix}{year}/{year}-{seq:9}" }, 2027, 7),
    ).toBe("Q2027/2027-000000007");
  });

  it("names the rule a template breaks", () => {
    expect(templateProblem(DEFAULT_TEMPLATE)).toBeNull();
    expect(templateProblem("{prefix}-{year}")).toBe("template_seq");
    expect(templateProblem("{prefix}-{year}/{seq}/{seq:2}")).toBe("template_seq");
    expect(templateProblem("{year}/{seq}")).toBe("template_prefix");
    expect(templateProblem("{prefix}{prefix}{year}{seq}")).toBe("template_prefix");
    expect(templateProblem("{prefix}-{seq}")).toBe("template_year");
    expect(templateProblem("{prefix}-{year}/{seq:0}")).toBe("template_invalid");
    expect(templateProblem("{prefix}-{year}/{seq:10}")).toBe("template_invalid");
    expect(templateProblem("{prefix}-{anno}{year}{seq}")).toBe("template_invalid");
    expect(templateProblem("{prefix}-{year}{seq}}")).toBe("template_invalid");
    expect(templateProblem("")).toBe("template_invalid");
    expect(templateProblem(`{prefix}{year}{seq}${"x".repeat(60)}`)).toBe("template_invalid");
    expect(templateProblem("{prefix}\t{year}{seq}")).toBe("template_invalid");
  });

  it("names the rule a prefix breaks and compares prefixes trimmed and without case", () => {
    expect(prefixProblem("PRV")).toBeNull();
    expect(prefixProblem("  ")).toBe("prefix_empty");
    expect(prefixProblem("")).toBe("prefix_empty");
    expect(prefixProblem("P{")).toBe("prefix_invalid");
    expect(prefixProblem("x".repeat(17))).toBe("prefix_invalid");
    expect(samePrefix(" prv", "PRV ")).toBe(true);
    expect(samePrefix("PRV", "ORD")).toBe(false);
  });

  it("refuses the same prefix for both series and trims what it keeps", () => {
    const series = (prefix: string, kind: "quote" | "order") => ({
      kind,
      prefix,
      template: DEFAULT_TEMPLATE,
    });
    expect(() =>
      checkNumbering({ quote: series("prv", "quote"), order: series(" PRV ", "order") }),
    ).toThrow(NumberingInputError);
    expect(
      checkNumbering({ quote: series(" PRV ", "quote"), order: series("ORD", "order") }).quote
        .prefix,
    ).toBe("PRV");
  });
});

describe("prefix and number keys", () => {
  it("prints a prefix with $ patterns as typed, as the database does", () => {
    expect(formatNumber({ prefix: "$&", template: DEFAULT_TEMPLATE }, 2027, 1)).toBe(
      "$&-2027/0001",
    );
    expect(formatNumber({ prefix: "$1$$", template: "{prefix}{year}{seq}" }, 2027, 2)).toBe(
      "$1$$20272",
    );
  });

  it("trims every Unicode whitespace and compares keys without whitespace or case", () => {
    expect(documentTrim("\u00a0PRV\u3000")).toBe("PRV");
    expect(documentTrim("\u2007\u202fP R\ufeff")).toBe("P R");
    expect(documentKey("\u00a0prv\u00a0")).toBe("prv");
    expect(documentKey("\uff30\uff32\uff36")).toBe("prv");
    expect(documentKey("AB-2027/ 11")).toBe("ab-2027/11");
    expect(samePrefix("PRV", "\u00a0prv\u00a0")).toBe(true);
    expect(samePrefix("\u3000ORD\u00a0", "ord")).toBe(true);
    expect(prefixProblem("\u00a0\u3000")).toBe("prefix_empty");
    const error = (() => {
      try {
        checkNumbering({
          quote: { kind: "quote", prefix: "PRV", template: DEFAULT_TEMPLATE },
          order: { kind: "order", prefix: "\u00a0prv\u00a0", template: DEFAULT_TEMPLATE },
        });
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect((error as NumberingInputError).problem).toBe("prefix_same");
    expect(
      checkNumbering({
        quote: { kind: "quote", prefix: "\u00a0OFF\u3000", template: DEFAULT_TEMPLATE },
        order: { kind: "order", prefix: "ORD", template: DEFAULT_TEMPLATE },
      }).quote.prefix,
    ).toBe("OFF");
  });
});
