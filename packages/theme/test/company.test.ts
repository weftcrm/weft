// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COLOR,
  companyTheme,
  DEFAULT_THEME,
  derive,
  failures,
  normalizeHex,
  PRESET_KEYS,
  PRESETS,
  presetOf,
  SWATCHES,
  ThemeInputError,
  themeCorrection,
  themeTokens,
  themeVariables,
} from "../src/index.ts";

const valid = { accent: "#B4532A", label: "auto", font: "nunito", size: "large", radius: 10 };

describe("company theme", () => {
  it("accepts the three ready themes and names them", () => {
    expect(PRESET_KEYS).toEqual(["indigo", "sober", "warm"]);
    for (const key of PRESET_KEYS) {
      const theme = companyTheme(PRESETS[key]);
      expect(theme).toEqual(PRESETS[key]);
      expect(presetOf(theme)).toBe(key);
    }
    expect(presetOf({ ...PRESETS.warm, radius: 9 })).toBeNull();
    expect(DEFAULT_THEME).toEqual({
      accent: "#4F5BD5",
      label: "auto",
      font: "inter",
      size: "normal",
      radius: 6,
    });
  });

  it("refuses a theme whose colour fails the validator", () => {
    expect(() => companyTheme({ ...valid, accent: "#F2B33D" })).toThrow(
      new ThemeInputError("contrast"),
    );
    expect(() => companyTheme({ ...valid, accent: "#FFFF00" })).toThrow(
      new ThemeInputError("contrast"),
    );
    // The proposals of the warning pass, each with its own label.
    expect(companyTheme({ ...valid, accent: "#966F26", label: "white" }).accent).toBe("#966F26");
    expect(companyTheme({ ...valid, accent: "#AE812C", label: "dark" }).accent).toBe("#AE812C");
    // Forcing white text on the light yellow proposal is refused.
    expect(() => companyTheme({ ...valid, accent: "#AE812C", label: "white" })).toThrow(
      new ThemeInputError("contrast"),
    );
  });

  it("refuses every malformed setting by name", () => {
    const cases: [Partial<typeof valid> | Record<string, unknown>, string][] = [
      [{ accent: "red" }, "accent"],
      [{ accent: "#12345" }, "accent"],
      [{ accent: 0x4f5bd5 }, "accent"],
      [{ label: "black" }, "label"],
      [{ font: "comic-sans" }, "font"],
      [{ font: "Inter" }, "font"],
      [{ size: "huge" }, "size"],
      [{ radius: 15 }, "radius"],
      [{ radius: -1 }, "radius"],
      [{ radius: 2.5 }, "radius"],
      [{ radius: "1e1" }, "radius"],
    ];
    for (const [change, problem] of cases) {
      expect(() => companyTheme({ ...valid, ...change })).toThrow(
        new ThemeInputError(problem as never),
      );
    }
    expect(companyTheme({ ...valid, accent: " b4532a ", radius: "0" })).toEqual({
      ...valid,
      radius: 0,
    });
  });

  it("normalizes typed colours", () => {
    expect(normalizeHex("#abc")).toBe("#AABBCC");
    expect(normalizeHex("4f5bd5")).toBe("#4F5BD5");
    expect(normalizeHex("#4f5bd5ff")).toBeNull();
    expect(normalizeHex(null)).toBeNull();
  });

  it("pins the raw-input contract: only this boundary takes a colour as typed", () => {
    // The boundary (the editor, the form, the core) canonicalises what a
    // person types; the validators behind it take "#RRGGBB" in capitals only:
    // the database's answers -1 to anything else, and the Python reference
    // is run on canonical colours only (README).
    for (const [typed, canonical] of [
      ["#b4532a", "#B4532A"],
      [" #B4532A ", "#B4532A"],
      ["#445", "#444455"],
      ["B4532A", "#B4532A"],
    ] as const) {
      expect(normalizeHex(typed), typed).toBe(canonical);
      expect(companyTheme({ ...PRESETS.warm, accent: typed }).accent, typed).toBe(
        typed === "#445" ? "#444455" : "#B4532A",
      );
    }
    for (const refused of ["#G", "#B4532", "#B4532AA", "rgb(180,83,42)", "", "#", undefined]) {
      expect(normalizeHex(refused), String(refused)).toBeNull();
      expect(() => companyTheme({ ...PRESETS.warm, accent: refused }), String(refused)).toThrow(
        new ThemeInputError("accent"),
      );
    }
  });

  it("keeps Indigo's hand-tuned tokens and derives every other colour", () => {
    expect(themeTokens("#4F5BD5", "auto")["accent/text"]).toEqual(COLOR["accent/text"]);
    expect(themeTokens("#4F5BD5", "white")["accent/default"]).toEqual(COLOR["accent/default"]);
    expect(themeTokens("#B4532A", "auto")).toEqual(derive("#B4532A"));
    expect(themeCorrection("#4F5BD5", "auto")).toMatchObject({ canApply: true, proposals: [] });
    expect(failures(themeTokens("#4F5BD5", "auto"))).toEqual([]);
  });

  it("offers only swatches that pass", () => {
    expect(SWATCHES.map((s) => s.hex)).toEqual([
      "#4F5BD5",
      "#2563EB",
      "#0F766E",
      "#1C7A4B",
      "#3D4451",
      "#7A3E8F",
      "#B83266",
      "#B4532A",
    ]);
    for (const s of SWATCHES) expect(themeCorrection(s.hex, "auto").canApply).toBe(true);
  });

  it("writes the same variables as the generated stylesheet for Indigo", () => {
    const vars = themeVariables(DEFAULT_THEME);
    const css = readFileSync(
      new URL("../../../design/identity/weft-tokens.css", import.meta.url),
      "utf8",
    );
    for (const [name, value] of Object.entries(vars)) {
      const m = new RegExp(`${name}:\\s*([^;]+);`).exec(css);
      expect([name, m?.[1]?.trim()]).toEqual([name, value]);
    }
    expect(themeVariables(PRESETS.warm)).toMatchObject({
      "--radius-base": "10px",
      "--text-scale": "1.12",
      "--theme-default-light": derive("#B4532A")["accent/default"][0].toLowerCase(),
    });
  });
});
