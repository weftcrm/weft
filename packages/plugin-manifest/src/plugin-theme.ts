// SPDX-License-Identifier: MIT

/**
 * The look of the company as a plugin receives it, in a screen and in a personal document. The
 * names are a promise to the authors: a later Weft may add one, and never takes one away.
 */
export const THEME_COLORS = Object.freeze([
  "bg-chrome",
  "bg-surface",
  "bg-subtle",
  "bg-raised",
  "line-default",
  "line-strong",
  "line-control",
  "text-primary",
  "text-secondary",
  "text-muted",
  "accent-default",
  "accent-hover",
  "accent-pressed",
  "accent-soft",
  "accent-text",
  "accent-on",
  "focus-ring",
  "success-text",
  "success-soft",
  "warning-text",
  "warning-soft",
  "danger-text",
  "danger-soft",
] as const);
export type ThemeColor = (typeof THEME_COLORS)[number];

export interface PluginTheme {
  readonly mode: "light" | "dark";
  /** Each one is `#RRGGBB`. */
  readonly colors: Readonly<Record<ThemeColor, string>>;
  /** The corner of a control, in pixels: a whole number from 0 to 14. */
  readonly radius: number;
  readonly font: "inter" | "geist" | "ibm-plex-sans" | "nunito";
  /** The text size of the company, to multiply yours with. */
  readonly textScale: 0.92 | 1 | 1.12;
}

/** The custom properties that Weft sets. A style sheet reads them and cannot set them. */
export const THEME_VARIABLES: readonly string[] = Object.freeze([
  ...THEME_COLORS.map((name) => `--weft-${name}`),
  "--weft-radius",
  "--weft-font",
  "--weft-text-scale",
]);
