// SPDX-License-Identifier: AGPL-3.0-only
// Palettes and the shared contrast validator from design/identity/source/tokens.py.
// parity.test.ts checks both the saved theme contract and the rendered workspace.
import { ratio } from "./contrast.ts";

export type Mode = "light" | "dark";
export const MODES: readonly Mode[] = Object.freeze(["light", "dark"]);

/** A pair of values: [light, dark]. */
export type Pair = readonly [string, string];

/** Mode-dependent colours: name -> [light, dark]. */
export const COLOR: Readonly<Record<string, Pair>> = Object.freeze({
  // Surfaces
  "bg/chrome": ["#F7F7F9", "#101014"],
  "bg/surface": ["#FFFFFF", "#16161A"],
  "bg/subtle": ["#F2F2F5", "#1C1C22"],
  "bg/raised": ["#FFFFFF", "#1E1E24"],
  "bg/select": ["#EEF0FC", "#1D2036"],
  "bg/scrim": ["#1B1B2166", "#000000A6"],
  // Lines
  "line/default": ["#E8E8EC", "#26262C"],
  "line/strong": ["#D6D6DD", "#33333B"],
  "line/control": ["#858590", "#72727D"],
  // Text
  "text/primary": ["#1B1B21", "#E6E6EA"],
  "text/secondary": ["#5B5B66", "#A0A0AB"],
  "text/muted": ["#6B6B76", "#8A8A94"],
  // Accent (Indigo, tuned by hand). The company theme replaces accent/* as a set.
  "accent/default": ["#4F5BD5", "#5560D8"],
  "accent/hover": ["#4350C4", "#5D69E0"],
  "accent/pressed": ["#3A45AE", "#4450C8"],
  "accent/soft": ["#EEF0FC", "#1F2340"],
  "accent/text": ["#4350C4", "#8F98F5"],
  "accent/on": ["#FFFFFF", "#FFFFFF"],
  "focus/ring": ["#4F5BD5", "#8F98F5"],
  // Feedback
  "success/text": ["#17693F", "#6FD3A8"],
  "success/soft": ["#E3F5EC", "#14291F"],
  "success/solid": ["#1C7A4B", "#2F9E68"],
  "warning/text": ["#7F4F0B", "#E8B46A"],
  "warning/soft": ["#FBF0DE", "#2E2416"],
  "warning/solid": ["#B7791F", "#D69E2E"],
  "danger/text": ["#B42318", "#FF8A80"],
  "danger/soft": ["#FDECEA", "#331A1A"],
  "danger/solid": ["#C4320A", "#C2392F"],
  "danger/on": ["#FFFFFF", "#FFFFFF"],
} satisfies Record<string, Pair>);

/**
 * Rendered surfaces from tokens.py. COLOR stays in lockstep with the S24b
 * database validator so a saved company colour always has the same verdict.
 * Checked rows (bg/select) need more contrast than unmarked tabs (bg/active).
 */
export const WORKSPACE: Readonly<Record<string, Pair>> = Object.freeze({
  ...COLOR,
  "bg/chrome": ["#FCFCFA", "#11131F"],
  "bg/surface": ["#FFFFFF", "#191B2F"],
  "bg/raised": ["#FFFFFF", "#191B2F"],
  "bg/subtle": ["#F6F7FC", "#21253E"],
  "bg/select": ["#F0F1FC", "#161930"],
  "bg/active": ["#ECEEF9", "#303452"],
  "bg/scrim": ["#11132B99", "#11132B99"],
  "line/default": ["#DCDDE4", "#363950"],
  "line/strong": ["#DCDEEC", "#3B4160"],
  "text/primary": ["#141521", "#F7F8FF"],
  "text/secondary": ["#535664", "#BFC3D9"],
  "text/muted": ["#595E75", "#C0C6DC"],
  "accent/default": ["#4F5BD5", "#4F5BD5"],
  "accent/text": ["#3E4ABE", "#ADB6FF"],
  "accent/soft": ["#F0F1FC", "#1B1E33"],
  "desk/mark": ["#404DC3", "#BCC4FF"],
  "focus/ring": ["#4F5BD5", "#C0C8FF"],
  "selection/bg": ["#D6DBFF", "#D6DBFF"],
  "selection/text": ["#15183E", "#15183E"],
  "paper/dot": ["#CDCFDD", "#3C405D"],
  "shortcut/bg": ["#FFFFFF", "#202338"],
  "shortcut/line": ["#CFD1DD", "#40455F"],
  "shortcut/edge": ["#E1E2EA", "#343852"],
  "switch/off": ["#737786", "#737786"],
  "switch/thumb": ["#FFFFFF", "#FFFFFF"],
  "actor/stitch": ["#F66527", "#F66527"],
  "actor/text": ["#B13E0C", "#FF945B"],
} satisfies Record<string, Pair>);

/** The fixed status hues: [light bg, light text, dark bg, dark text]. */
export const HUES = Object.freeze({
  gray: ["#EFEFF2", "#4A4A55", "#24242B", "#B4B4BE"],
  blue: ["#E6F0FB", "#1D4F8C", "#152536", "#8CBDF2"],
  indigo: ["#ECEEFC", "#3A45AE", "#1F2340", "#A5ADF5"],
  violet: ["#F2ECFB", "#5B3A99", "#261D38", "#C3A8F0"],
  teal: ["#E2F4F3", "#145C59", "#132A29", "#7DD3CC"],
  green: ["#E3F5EC", "#17693F", "#14291F", "#6FD3A8"],
  amber: ["#FBF0DE", "#7F4F0B", "#2E2416", "#E8B46A"],
  red: ["#FDECEA", "#A32015", "#331A1A", "#FF8A80"],
} as const satisfies Record<string, readonly [string, string, string, string]>);

export type Hue = keyof typeof HUES;
export const HUE_NAMES = Object.freeze(Object.keys(HUES) as Hue[]);

export type PairKind = "text" | "large" | "ui";
export const MIN: Readonly<Record<PairKind, number>> = Object.freeze({
  text: 4.5,
  large: 3.0,
  ui: 3.0,
});

/** The pairs the validator checks: [foreground, background, kind]. */
export const PAIRS: readonly (readonly [string, string, PairKind])[] = Object.freeze([
  ["text/primary", "bg/surface", "text"],
  ["text/primary", "bg/chrome", "text"],
  ["text/primary", "bg/subtle", "text"],
  ["text/primary", "bg/raised", "text"],
  ["text/primary", "bg/select", "text"],
  ["text/secondary", "bg/surface", "text"],
  ["text/secondary", "bg/chrome", "text"],
  ["text/secondary", "bg/subtle", "text"],
  ["text/secondary", "bg/select", "text"],
  ["text/muted", "bg/surface", "text"],
  ["text/muted", "bg/chrome", "text"],
  ["text/muted", "bg/subtle", "text"],
  ["text/muted", "bg/raised", "text"],
  ["text/muted", "bg/select", "text"],
  ["accent/on", "accent/default", "text"],
  ["accent/on", "accent/hover", "text"],
  ["accent/on", "accent/pressed", "text"],
  ["accent/text", "bg/surface", "text"],
  ["accent/text", "bg/chrome", "text"],
  ["accent/text", "bg/select", "text"],
  ["accent/text", "accent/soft", "text"],
  ["success/text", "success/soft", "text"],
  ["success/text", "bg/surface", "text"],
  ["warning/text", "warning/soft", "text"],
  ["warning/text", "bg/surface", "text"],
  ["danger/text", "danger/soft", "text"],
  ["danger/text", "bg/surface", "text"],
  ["danger/on", "danger/solid", "text"],
  ["focus/ring", "bg/surface", "ui"],
  ["focus/ring", "bg/chrome", "ui"],
  ["focus/ring", "bg/select", "ui"],
  ["accent/default", "bg/surface", "ui"],
  ["accent/default", "bg/select", "ui"],
  ["success/solid", "bg/surface", "ui"],
  ["warning/solid", "bg/surface", "ui"],
  ["danger/solid", "bg/surface", "ui"],
  ["line/control", "bg/surface", "ui"],
  ["line/control", "bg/chrome", "ui"],
  ["line/control", "bg/subtle", "ui"],
  ["line/control", "bg/raised", "ui"],
] as const);

/** The seven tokens a company theme replaces, as a set. */
export const ACCENT_TOKENS = Object.freeze([
  "accent/default",
  "accent/hover",
  "accent/pressed",
  "accent/soft",
  "accent/text",
  "accent/on",
  "focus/ring",
] as const);
export type AccentToken = (typeof ACCENT_TOKENS)[number];
export type AccentTokens = Readonly<Record<AccentToken, Pair>>;

export function color(
  name: string,
  mode: Mode,
  overrides?: Readonly<Record<string, Pair>>,
): string {
  const pair = overrides?.[name] ?? COLOR[name];
  if (pair === undefined) throw new Error(`unknown colour token ${name}`);
  return mode === "light" ? pair[0] : pair[1];
}

export interface CheckRow {
  readonly mode: Mode;
  readonly fg: string;
  readonly bg: string;
  readonly kind: PairKind;
  readonly ratio: number;
  readonly ok: boolean;
}

/**
 * The one validator: every pair, in light and dark, on the final tokens (96
 * checks). A pair passes only when its exact ratio reaches the minimum.
 */
export function checkPairs(overrides?: Readonly<Record<string, Pair>>): CheckRow[] {
  const rows: CheckRow[] = [];
  for (const [fg, bg, kind] of PAIRS) {
    for (const mode of MODES) {
      const r = ratio(color(fg, mode, overrides), color(bg, mode, overrides));
      rows.push({ mode, fg, bg, kind, ratio: r, ok: r >= MIN[kind] });
    }
  }
  for (const [hue, [lb, lt, db, dt]] of Object.entries(HUES)) {
    const light = ratio(lt, lb);
    const dark = ratio(dt, db);
    const fg = `hue/${hue}/text`;
    const bg = `hue/${hue}/bg`;
    rows.push({ mode: "light", fg, bg, kind: "text", ratio: light, ok: light >= 4.5 });
    rows.push({ mode: "dark", fg, bg, kind: "text", ratio: dark, ok: dark >= 4.5 });
  }
  return rows;
}

export function failures(overrides?: Readonly<Record<string, Pair>>): CheckRow[] {
  return checkPairs(overrides).filter((row) => !row.ok);
}
