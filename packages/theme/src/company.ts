// SPDX-License-Identifier: AGPL-3.0-only
// A company theme (DESIGN.md, section 7): the four settings a company may
// change, the ready themes, and what the app writes on the root element. The
// same rule runs at every write boundary: the editor, the Server Action, the
// core and the database (weft.theme_failure_count, compared with this file by
// a database test).
import { mix, ratio } from "./contrast.ts";
import { type Correction, correction, derive, INK, until, WHITE } from "./derive.ts";
import {
  ACCENT_TOKENS,
  type AccentTokens,
  COLOR,
  color,
  failures,
  type Mode,
  type Pair,
  WORKSPACE,
} from "./tokens.ts";

/** The fonts of the short list. Inter is the default; the others load only when chosen. */
export const FONTS = Object.freeze(["inter", "geist", "ibm-plex-sans", "nunito"] as const);
export type FontKey = (typeof FONTS)[number];

/** The family each font key names in CSS, with its fallbacks. */
export const FONT_STACKS: Readonly<Record<FontKey, string>> = Object.freeze({
  inter: '"Inter", system-ui, sans-serif',
  geist: '"Geist", "Inter", system-ui, sans-serif',
  "ibm-plex-sans": '"IBM Plex Sans", "Inter", system-ui, sans-serif',
  nunito: '"Nunito", "Inter", system-ui, sans-serif',
});

/** The name of each font, shown as is in every language. */
export const FONT_NAMES: Readonly<Record<FontKey, string>> = Object.freeze({
  inter: "Inter",
  geist: "Geist",
  "ibm-plex-sans": "IBM Plex Sans",
  nunito: "Nunito",
});

/** Text size: one factor on every font size and line height. */
export const SIZES = Object.freeze(["compact", "normal", "large"] as const);
export type SizeKey = (typeof SIZES)[number];
export const SIZE_FACTORS: Readonly<Record<SizeKey, number>> = Object.freeze({
  compact: 0.92,
  normal: 1,
  large: 1.12,
});

/** The label on accent fills: by contrast (auto), always white, or always dark. */
export const LABELS = Object.freeze(["auto", "white", "dark"] as const);
export type LabelKey = (typeof LABELS)[number];
const LABEL_COLOURS: Readonly<Record<LabelKey, string | null>> = Object.freeze({
  auto: null,
  white: WHITE,
  dark: INK,
});

export const RADIUS_MIN = 0;
export const RADIUS_MAX = 14;

export interface CompanyTheme {
  /** "#RRGGBB", upper case. */
  readonly accent: string;
  readonly label: LabelKey;
  readonly font: FontKey;
  readonly size: SizeKey;
  /** The base of the corner scale, 0 to 14 px. */
  readonly radius: number;
}

/** The ready themes. Their names are interface strings, translated like any other. */
export const PRESETS = Object.freeze({
  indigo: Object.freeze({
    accent: "#4F5BD5",
    label: "auto",
    font: "inter",
    size: "normal",
    radius: 6,
  }),
  sober: Object.freeze({
    accent: "#3D4451",
    label: "auto",
    font: "ibm-plex-sans",
    size: "compact",
    radius: 4,
  }),
  warm: Object.freeze({
    accent: "#B4532A",
    label: "auto",
    font: "nunito",
    size: "large",
    radius: 10,
  }),
} as const satisfies Record<string, CompanyTheme>);
export type PresetKey = keyof typeof PRESETS;
export const PRESET_KEYS = Object.freeze(Object.keys(PRESETS) as PresetKey[]);

/** Weft's default: Indigo. */
export const DEFAULT_THEME: CompanyTheme = PRESETS.indigo;

/**
 * The eight suggested swatches of the editor, with their stable keys (the
 * names are UI strings). Same values as design/identity/source/extra.py.
 */
export const SWATCHES = Object.freeze([
  { key: "indigo", hex: "#4F5BD5" },
  { key: "blue", hex: "#2563EB" },
  { key: "teal", hex: "#0F766E" },
  { key: "green", hex: "#1C7A4B" },
  { key: "graphite", hex: "#3D4451" },
  { key: "plum", hex: "#7A3E8F" },
  { key: "raspberry", hex: "#B83266" },
  { key: "terracotta", hex: "#B4532A" },
] as const);

/** The public demo's first row. Orange needs a correction before applying,
 * just as when it is typed into the colour field. */
export const STUDIO_SWATCHES = Object.freeze([
  SWATCHES[0],
  { key: "petrol", hex: "#10786A" },
  { key: "orange", hex: "#FF9558" },
  { key: "damson", hex: "#8A3262" },
] as const);

/** A colour typed as "#RGB" or "#RRGGBB" (the # optional), as "#RRGGBB", or null. */
export function normalizeHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toUpperCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${[...raw]
      .map((c) => c + c)
      .join("")
      .toUpperCase()}`;
  }
  return null;
}

/** The theme's label colour for derive(): null (by contrast), white or INK. */
export function labelColour(label: LabelKey): string | null {
  return LABEL_COLOURS[label];
}

/** The label key of a label colour, as a proposal gives it. */
export function labelKey(colour: string | null | undefined): LabelKey {
  if (colour === WHITE) return "white";
  if (colour === INK) return "dark";
  return "auto";
}

const INDIGO_TOKENS: AccentTokens = Object.freeze(
  Object.fromEntries(ACCENT_TOKENS.map((k) => [k, COLOR[k] as Pair])),
) as AccentTokens;

/**
 * The seven accent tokens of a theme. Indigo keeps its hand-tuned values (with
 * the label by contrast or white, as it is drawn); every other colour gets the
 * derived ones.
 */
export function themeTokens(accent: string, label: LabelKey): AccentTokens {
  if (accent === DEFAULT_THEME.accent && label !== "dark") return INDIGO_TOKENS;
  return derive(accent, labelColour(label));
}

/** The validator's verdict on a theme's colour, with the editor's fixes. */
export function themeCorrection(accent: string, label: LabelKey): Correction {
  if (accent === DEFAULT_THEME.accent && label !== "dark") {
    const bad = failures(INDIGO_TOKENS);
    return { tokens: INDIGO_TOKENS, bad, canApply: bad.length === 0, proposals: [] };
  }
  return correction(accent, labelColour(label));
}

export type ThemeProblem = "accent" | "label" | "font" | "size" | "radius" | "contrast";

export class ThemeInputError extends Error {
  readonly problem: ThemeProblem;

  constructor(problem: ThemeProblem) {
    super(`invalid company theme: ${problem}`);
    this.name = "ThemeInputError";
    this.problem = problem;
  }
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

/**
 * A theme from untrusted values, or a ThemeInputError naming the first
 * problem: a malformed setting, or a colour whose set fails the validator.
 */
export function companyTheme(values: {
  accent: unknown;
  label: unknown;
  font: unknown;
  size: unknown;
  radius: unknown;
}): CompanyTheme {
  const accent = normalizeHex(values.accent);
  if (accent === null) throw new ThemeInputError("accent");
  if (!isOneOf(LABELS, values.label)) throw new ThemeInputError("label");
  if (!isOneOf(FONTS, values.font)) throw new ThemeInputError("font");
  if (!isOneOf(SIZES, values.size)) throw new ThemeInputError("size");
  const radius =
    typeof values.radius === "number"
      ? values.radius
      : typeof values.radius === "string" && /^\d{1,2}$/.test(values.radius.trim())
        ? Number(values.radius.trim())
        : Number.NaN;
  if (!Number.isInteger(radius) || radius < RADIUS_MIN || radius > RADIUS_MAX) {
    throw new ThemeInputError("radius");
  }
  if (!themeCorrection(accent, values.label).canApply) throw new ThemeInputError("contrast");
  return Object.freeze({
    accent,
    label: values.label,
    font: values.font,
    size: values.size,
    radius,
  });
}

/** The ready theme a theme equals, or null for a custom one. */
export function presetOf(theme: CompanyTheme): PresetKey | null {
  for (const key of PRESET_KEYS) {
    const p = PRESETS[key];
    if (
      p.accent === theme.accent &&
      p.label === theme.label &&
      p.font === theme.font &&
      p.size === theme.size &&
      p.radius === theme.radius
    ) {
      return key;
    }
  }
  return null;
}

/**
 * Resolve a validated theme for the current paper and desk. Keep custom action
 * fills and labels unchanged. A text accent also has to work on tinted tabs
 * and rows, which are outside the palette used by the storage validator.
 */
export function workspaceTokens(theme: CompanyTheme): Readonly<Record<string, Pair>> {
  if (theme.accent === DEFAULT_THEME.accent && theme.label !== "dark") return WORKSPACE;
  const tokens = themeTokens(theme.accent, theme.label);
  function modeTokens(mode: Mode) {
    const light = mode === "light";
    const text = color("accent/text", mode, tokens);
    const tintPercent = light ? 8 : 17;
    const active = mix(color("bg/surface", mode, WORKSPACE), text, tintPercent / 100);
    const grounds = [
      active,
      color("bg/subtle", mode, WORKSPACE),
      color("accent/soft", mode, tokens),
    ];
    const mark = until(text, light ? "#000000" : WHITE, (c) =>
      grounds.every((bg) => ratio(c, bg) >= 4.5),
    );
    return { active, mark };
  }
  const light = modeTokens("light");
  const dark = modeTokens("dark");
  const mark: Pair = [light.mark, dark.mark];
  return {
    ...WORKSPACE,
    ...tokens,
    "accent/text": mark,
    "focus/ring": mark,
    "desk/mark": mark,
    "bg/active": [light.active, dark.active],
  };
}

const VAR_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "accent/default": "default",
  "accent/hover": "hover",
  "accent/pressed": "pressed",
  "accent/soft": "soft",
  "accent/text": "text",
  "accent/on": "on",
  "focus/ring": "ring",
  "desk/mark": "mark",
  "bg/active": "active",
});

/**
 * The company theme's inputs as CSS custom properties, for the root element
 * (or the editor's preview): --theme-*-light and --theme-*-dark, --radius-base,
 * --font-sans and --text-scale. The derived tokens of weft-tokens.css follow.
 * Values are lower-case, as the generated stylesheet writes them.
 */
export function themeVariables(theme: CompanyTheme): Record<string, string> {
  const tokens = workspaceTokens(theme);
  const vars: Record<string, string> = {};
  for (const token of Object.keys(VAR_NAMES)) {
    const light = color(token, "light", tokens);
    const dark = color(token, "dark", tokens);
    vars[`--theme-${VAR_NAMES[token]}-light`] = light.toLowerCase();
    vars[`--theme-${VAR_NAMES[token]}-dark`] = dark.toLowerCase();
  }
  vars["--radius-base"] = `${theme.radius}px`;
  vars["--font-sans"] = FONT_STACKS[theme.font];
  vars["--text-scale"] = String(SIZE_FACTORS[theme.size]);
  return vars;
}

/** Round to the nearest 0.5 px, halves up (as CSS round(nearest, ..., 0.5px)). */
function half(value: number): number {
  return Math.floor(value * 2 + 0.5) / 2;
}

/**
 * (font size, line height) of a text style at a company text size: size =
 * max(11, round(size x factor, 0.5)); line = max(round(line x factor, 0.5),
 * round(size x 1.25, 0.5)). Ported from theme.py's scaled_style.
 */
export function scaledStyle(size: number, line: number, key: SizeKey): [number, number] {
  const f = SIZE_FACTORS[key];
  const s = Math.max(11, half(size * f));
  return [s, Math.max(half(line * f), half(s * 1.25))];
}

/** The settings that differ between two themes, in the editor's order. */
export function changedSettings(
  before: CompanyTheme,
  after: CompanyTheme,
): ("accent" | "font" | "size" | "radius")[] {
  const changed: ("accent" | "font" | "size" | "radius")[] = [];
  if (before.accent !== after.accent || before.label !== after.label) changed.push("accent");
  if (before.font !== after.font) changed.push("font");
  if (before.size !== after.size) changed.push("size");
  if (before.radius !== after.radius) changed.push("radius");
  return changed;
}
