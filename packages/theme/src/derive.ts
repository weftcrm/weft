// SPDX-License-Identifier: AGPL-3.0-only
// How a company's action colour becomes the seven accent tokens, and the
// editor's correction flow, ported from design/identity/source/theme.py
// (DESIGN.md, section 7). Mixing is per sRGB channel, in 2 % steps.
import { mix, ratio } from "./contrast.ts";
import {
  ACCENT_TOKENS,
  type AccentToken,
  type AccentTokens,
  type CheckRow,
  COLOR,
  failures,
  MIN,
  MODES,
  type Mode,
  PAIRS,
  type Pair,
} from "./tokens.ts";

export const WHITE = "#FFFFFF";
export const INK = "#1B1B21";
const BLACK = "#000000";

function background(name: string, mode: Mode): string {
  const pair = COLOR[name];
  if (pair === undefined) throw new Error(`unknown colour token ${name}`);
  return mode === "light" ? pair[0] : pair[1];
}

/** The backgrounds a token is checked against, with the minimum; accent backgrounds left out. */
function targets(token: string): [string, number][] {
  return PAIRS.filter(([fg, bg]) => fg === token && !bg.startsWith("accent/")).map(
    ([, bg, kind]) => [bg, MIN[kind]],
  );
}

function passes(
  c: string,
  token: string,
  mode: Mode,
  extra: readonly (readonly [string, number])[] = [],
): boolean {
  return (
    targets(token).every(([bg, m]) => ratio(c, background(bg, mode)) >= m) &&
    extra.every(([x, m]) => ratio(c, x) >= m)
  );
}

/** The first colour from base toward `toward`, in 2 % steps, that passes test. */
export function until(base: string, toward: string, test: (c: string) => boolean): string {
  for (let i = 0; i <= 50; i += 1) {
    const c = mix(base, toward, i / 50);
    if (test(c)) return c;
  }
  return mix(base, toward, 1);
}

/**
 * One company colour to the seven accent tokens, name -> [light, dark].
 * `on` forces the label colour (white or INK); by default it is whichever of
 * the two contrasts more with the fill. The result is not checked here:
 * failures() is the one validator.
 */
export function derive(accent: string, on?: string | null): AccentTokens {
  const out = Object.fromEntries(ACCENT_TOKENS.map((k) => [k, ["", ""]])) as Record<
    AccentToken,
    [string, string]
  >;
  MODES.forEach((mode, i) => {
    const fill =
      mode === "light" ? accent : until(accent, WHITE, (c) => passes(c, "accent/default", "dark"));
    const label = on ?? (ratio(WHITE, fill) >= ratio(INK, fill) ? WHITE : INK);
    const away = label === WHITE ? BLACK : WHITE;
    let hover: string;
    let pressed: string;
    if (mode === "light") {
      hover = mix(fill, away, 0.12);
      pressed = mix(fill, away, 0.24);
    } else {
      const lighter = mix(fill, WHITE, 0.1);
      if (ratio(label, lighter) >= 4.5 && ratio(label, mix(fill, BLACK, 0.1)) >= 4.5) {
        hover = lighter;
        pressed = mix(fill, BLACK, 0.1);
      } else {
        hover = mix(fill, away, 0.12);
        pressed = mix(fill, away, 0.24);
      }
    }
    const soft =
      mode === "light" ? mix(fill, WHITE, 0.9) : mix(fill, background("bg/surface", "dark"), 0.8);
    const toward = mode === "light" ? BLACK : WHITE;
    const text = until(fill, toward, (c) => passes(c, "accent/text", mode, [[soft, 4.5]]));
    const ring = passes(fill, "focus/ring", mode) ? fill : text;
    const values: [AccentToken, string][] = [
      ["accent/default", fill],
      ["accent/hover", hover],
      ["accent/pressed", pressed],
      ["accent/soft", soft],
      ["accent/text", text],
      ["accent/on", label],
      ["focus/ring", ring],
    ];
    for (const [k, v] of values) out[k][i] = v;
  });
  return Object.freeze(
    Object.fromEntries(ACCENT_TOKENS.map((k) => [k, Object.freeze([...out[k]]) as Pair])),
  ) as AccentTokens;
}

/** Derive, then validate. */
export function check(accent: string, on?: string | null): [AccentTokens, CheckRow[]] {
  const tokens = derive(accent, on);
  return [tokens, failures(tokens)];
}

/**
 * The nearest shade of `accent` whose whole set passes the validator with this
 * label: darker and lighter at once, in 2 % steps; on a tie white text takes
 * the darker shade and dark text the lighter one. null when none passes.
 */
export function nearestPassing(accent: string, on: string): string | null {
  const sides = on === WHITE ? [BLACK, WHITE] : [WHITE, BLACK];
  for (let i = 0; i <= 50; i += 1) {
    for (const toward of sides) {
      const c = mix(accent, toward, i / 50);
      if (check(c, on)[1].length === 0) return c;
    }
  }
  return null;
}

export interface Proposal {
  readonly shade: string;
  readonly label: string;
}

export interface Correction {
  readonly tokens: AccentTokens;
  readonly bad: readonly CheckRow[];
  /** True only when nothing fails: Apply, its shortcut and the confirmation read it. */
  readonly canApply: boolean;
  /** 0 to 2 fixes, each passing the validator: white text first, then dark text. */
  readonly proposals: readonly Proposal[];
}

/** What the editor shows for a colour: the validator's verdict and the fixes. */
export function correction(accent: string, on?: string | null): Correction {
  const tokens = derive(accent, on);
  const bad = failures(tokens);
  const proposals: Proposal[] = [];
  if (bad.length > 0) {
    for (const label of [WHITE, INK]) {
      const c = nearestPassing(accent, label);
      if (
        c !== null &&
        failures(derive(c, label)).length === 0 &&
        !proposals.some((p) => p.shade === c && p.label === label)
      ) {
        proposals.push({ shade: c, label });
      }
    }
  }
  return { tokens, bad, canApply: bad.length === 0, proposals };
}
