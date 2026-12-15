// SPDX-License-Identifier: AGPL-3.0-only
// The TypeScript port against the Python reference (design/identity/source):
// python-reference.json is written by design/identity/source/parity.py, and
// every value here must be the same, to the last digit and the last hex letter.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkPairs,
  color,
  correction,
  derive,
  failures,
  INK,
  MODES,
  mix,
  PRESETS,
  ratio,
  type SizeKey,
  SWATCHES,
  scaledStyle,
  themeCorrection,
  themeTokens,
  WHITE,
  WORKSPACE,
  workspaceTokens,
} from "../src/index.ts";

type Tokens = Record<string, [string, string]>;
interface Reference {
  mix: [string, string, number, string][];
  ratio: [string, string, number][];
  default: [string, string, string, string, number, boolean][];
  workspace: Reference["default"];
  palette: Tokens;
  presets: Record<
    string,
    { accent: string; font: string; size: string; radius: number; tokens: Tokens; failures: number }
  >;
  yellow: { white: string; dark: string };
  corrections: {
    accent: string;
    on: string | null;
    tokens: Tokens;
    bad: [string, string, string, number][];
    canApply: boolean;
    proposals: [string, string][];
  }[];
  grid: { accent: string; on: string | null; tokens: Tokens; failures: number }[];
  scaled: [string, number, number, string, [number, number]][];
}

const REF = JSON.parse(
  readFileSync(new URL("./python-reference.json", import.meta.url), "utf8"),
) as Reference;

const FONT_KEYS: Record<string, string> = {
  Inter: "inter",
  Geist: "geist",
  "IBM Plex Sans": "ibm-plex-sans",
  Nunito: "nunito",
};

function plain(tokens: object): Tokens {
  return JSON.parse(JSON.stringify(tokens)) as Tokens;
}

describe("theme parity with the Python reference", () => {
  it("mixes and measures contrast exactly", () => {
    expect(REF.mix.length).toBeGreaterThan(200);
    for (const [a, b, t, out] of REF.mix) expect([a, b, t, mix(a, b, t)]).toEqual([a, b, t, out]);
    for (const [a, b, r] of REF.ratio) expect(ratio(a, b)).toBe(r);
  });

  it("checks the default palette with the same 96 rows", () => {
    expect(REF.default).toHaveLength(96);
    expect(checkPairs().map((r) => [r.mode, r.fg, r.bg, r.kind, r.ratio, r.ok])).toEqual(
      REF.default,
    );
    expect(failures()).toEqual([]);
  });

  it("matches the generated workspace and passes its 96 checks in both modes", () => {
    expect(WORKSPACE).toEqual(REF.palette);
    expect(REF.workspace).toHaveLength(96);
    expect(checkPairs(WORKSPACE).map((r) => [r.mode, r.fg, r.bg, r.kind, r.ratio, r.ok])).toEqual(
      REF.workspace,
    );
    expect(failures(WORKSPACE)).toEqual([]);
    for (const mode of MODES) {
      const read = (key: string) => color(key, mode, WORKSPACE);
      for (const background of ["bg/surface", "bg/subtle", "switch/thumb"]) {
        expect(ratio(read("switch/off"), read(background))).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it.each(["white", "dark", "auto"] as const)(
    "preserves every accepted grid colour with %s labels and keeps tint readable",
    (label) => {
      const colours = new Set([
        ...REF.grid.map((c) => c.accent),
        ...SWATCHES.map((s) => s.hex),
        "#10786A",
        "#8A3262",
        "#FF9558",
      ]);
      let accepted = 0;
      for (const accent of colours) {
        // Check the saved tokens directly. The proposals test below covers
        // finding replacement shades for colours the editor would reject.
        if (failures(themeTokens(accent, label)).length > 0) continue;
        expect(themeCorrection(accent, label).canApply, accent).toBe(true);
        accepted++;
        const rendered = workspaceTokens({ ...PRESETS.indigo, accent, label });
        expect(failures(rendered), accent).toEqual([]);
        for (const mode of MODES) {
          const read = (key: string) => color(key, mode, rendered);
          for (const bg of ["bg/subtle", "bg/active", "accent/soft"]) {
            expect(ratio(read("desk/mark"), read(bg)), accent).toBeGreaterThanOrEqual(4.5);
            expect(ratio(read("focus/ring"), read(bg)), accent).toBeGreaterThanOrEqual(3);
          }
        }
      }
      expect(accepted).toBeGreaterThan(0);
    },
  );

  it("derives the three ready themes exactly", () => {
    expect(Object.keys(REF.presets)).toEqual(["Indigo", "Sober", "Warm"]);
    const keys = { Indigo: "indigo", Sober: "sober", Warm: "warm" } as const;
    for (const [name, ref] of Object.entries(REF.presets)) {
      const preset = PRESETS[keys[name as keyof typeof keys]];
      expect(preset.accent).toBe(ref.accent);
      expect(preset.font).toBe(FONT_KEYS[ref.font]);
      expect(preset.size).toBe(ref.size.toLowerCase());
      expect(preset.radius).toBe(ref.radius);
      expect(preset.label).toBe("auto");
      expect(plain(derive(ref.accent))).toEqual(ref.tokens);
      expect(failures(derive(ref.accent))).toHaveLength(ref.failures);
    }
  });

  it("proposes the same corrections for the yellow and the edge colours", () => {
    expect(REF.yellow).toEqual({ white: "#966F26", dark: "#AE812C" });
    const yellow = correction("#F2B33D");
    expect(yellow.canApply).toBe(false);
    expect(yellow.proposals).toEqual([
      { shade: "#966F26", label: WHITE },
      { shade: "#AE812C", label: INK },
    ]);
    expect(REF.corrections.length).toBe(42);
    for (const ref of REF.corrections) {
      const fix = correction(ref.accent, ref.on);
      expect({
        accent: ref.accent,
        on: ref.on,
        tokens: plain(fix.tokens),
        bad: fix.bad.map((r) => [r.mode, r.fg, r.bg, r.ratio]),
        canApply: fix.canApply,
        proposals: fix.proposals.map((p) => [p.shade, p.label]),
      }).toEqual(ref);
    }
  });

  it("derives a spread of colours across the cube exactly", () => {
    expect(REF.grid.length).toBe(288);
    for (const ref of REF.grid) {
      const tokens = derive(ref.accent, ref.on);
      expect({ accent: ref.accent, on: ref.on, tokens: plain(tokens) }).toEqual({
        accent: ref.accent,
        on: ref.on,
        tokens: ref.tokens,
      });
      expect(failures(tokens)).toHaveLength(ref.failures);
    }
  });

  it("scales every text style the same way", () => {
    for (const [, size, line, mode, out] of REF.scaled) {
      expect(scaledStyle(size, line, mode.toLowerCase() as SizeKey)).toEqual(out);
    }
  });
});
