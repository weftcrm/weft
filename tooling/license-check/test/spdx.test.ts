// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { analyzeHeader } from "../src/header.ts";
import { isSatisfiedBy, parseSpdx } from "../src/spdx.ts";

const ALLOWED = new Set(["MIT", "Apache-2.0"]);

describe("SPDX expressions", () => {
  it("evaluates AND, OR, WITH and parentheses", () => {
    expect(isSatisfiedBy(parseSpdx("MIT"), ALLOWED)).toBe(true);
    expect(isSatisfiedBy(parseSpdx("(MIT OR GPL-3.0-only)"), ALLOWED)).toBe(true);
    expect(isSatisfiedBy(parseSpdx("MIT AND GPL-3.0-only"), ALLOWED)).toBe(false);
    expect(isSatisfiedBy(parseSpdx("Apache-2.0 WITH LLVM-exception"), ALLOWED)).toBe(false);
    expect(
      isSatisfiedBy(
        parseSpdx("Apache-2.0 WITH LLVM-exception"),
        ALLOWED,
        new Set(["LLVM-exception"]),
      ),
    ).toBe(true);
  });

  it("rejects invalid expressions", () => {
    for (const bad of ["", "MIT OR", "(MIT", "SEE LICENSE IN COPYING", "MIT WITH", "AND MIT"]) {
      expect(() => parseSpdx(bad), bad).toThrow();
    }
  });
});

describe("SPDX headers", () => {
  it("reads the one leading tag in each comment style", () => {
    expect(
      analyzeHeader("a.ts", "#!/usr/bin/env node\n// SPDX-License-Identifier: MIT\n").expression,
    ).toBe("MIT");
    expect(
      analyzeHeader("a.css", "/* SPDX-License-Identifier: AGPL-3.0-only */\n").expression,
    ).toBe("AGPL-3.0-only");
    expect(analyzeHeader("a.sh", "#!/bin/sh\n# SPDX-License-Identifier: MIT\n").expression).toBe(
      "MIT",
    );
    expect(analyzeHeader("a.ts", "// SPDX-License-Identifier: MIT OR GPL-2.0\n").expression).toBe(
      "MIT OR GPL-2.0",
    );
    expect(analyzeHeader("a.ts", "export {};\n").expression).toBeUndefined();
  });
});
