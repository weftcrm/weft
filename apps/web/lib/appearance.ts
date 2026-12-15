// SPDX-License-Identifier: AGPL-3.0-only
// Appearance on the web (slice S24b): how the root element carries the
// person's mode and the company theme, and how the forms of the preferences
// and of the theme editor are read. Every form is read here with the same rule
// as @weft/core and the database (packages/theme): what the browser offers is
// never trusted.
import type { Appearance, AppearanceMode } from "@weft/core";
import {
  type CompanyTheme,
  color,
  companyTheme,
  mix,
  ThemeInputError,
  type ThemeProblem,
  themeVariables,
  WHITE,
} from "@weft/theme";
import { SETTINGS_PATH } from "./access";

export const APPEARANCE_PATH = `${SETTINGS_PATH}/appearance`;
export const PREFERENCES_ANCHOR = "settings-preferences";

/**
 * Runs before the first paint, in the head: with the "system" choice it writes
 * data-mode from prefers-color-scheme, and follows its changes while the page
 * is open. A light or dark choice is already on the root, written by the server.
 * The choice is read again at each change, so a later choice of the person wins.
 */
export const MODE_SCRIPT = `(function(){var d=document.documentElement,m=window.matchMedia("(prefers-color-scheme: dark)");function s(){if(d.getAttribute("data-mode-choice")==="system"){d.setAttribute("data-mode",m.matches?"dark":"light")}}s();m.addEventListener("change",s)})();`;

/** The navigation stays dark in both modes. Keep the highest background and
 * the faintest text within known bounds even for very pale company accents. */
export function navigationTokens(accent: string) {
  const ink = mix(color("bg/chrome", "dark"), accent, 0.19);
  return {
    "--nav-ink": ink,
    "--nav-hover": mix(ink, WHITE, 0.07),
    "--nav-active": mix(ink, WHITE, 0.14),
    "--nav-edge": mix(ink, WHITE, 0.23),
    "--nav-key": mix(ink, WHITE, 0.77),
    "--nav-text": mix(ink, WHITE, 0.88),
    "--nav-mark": mix(accent, WHITE, 0.64),
    "--nav-bright": WHITE,
  };
}

/** The attributes of the root element of every page for an appearance. */
export function rootAttributes(appearance: Appearance): {
  "data-mode"?: "light" | "dark";
  "data-mode-choice": AppearanceMode;
  "data-theme": string;
  "data-shortcuts": "on" | "off";
  style: Record<string, string>;
} {
  return {
    // With "system" the server cannot know the mode: MODE_SCRIPT writes it.
    ...(appearance.mode === "system" ? {} : { "data-mode": appearance.mode }),
    "data-mode-choice": appearance.mode,
    "data-theme": "company",
    "data-shortcuts": appearance.singleKey ? "on" : "off",
    style: { ...themeVariables(appearance.theme), ...navigationTokens(appearance.theme.accent) },
  };
}

type Read<T, E> = { ok: true; value: T } | { ok: false; error: E };

const MODES: readonly AppearanceMode[] = ["light", "dark", "system"];

/** The person's preferences: a mode of the three, and the single-key switch (a box). */
export function readPreferencesForm(
  form: FormData,
): Read<{ mode: AppearanceMode; singleKey: boolean }, "mode" | "singleKey"> {
  const modes = form.getAll("mode");
  const mode = modes.length === 1 ? modes[0] : undefined;
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) {
    return { ok: false, error: "mode" };
  }
  const values = form.getAll("singleKey");
  if (values.length > 1 || (values.length === 1 && values[0] !== "on")) {
    return { ok: false, error: "singleKey" };
  }
  return { ok: true, value: { mode: mode as AppearanceMode, singleKey: values.length === 1 } };
}

/** One value of a form, or undefined when it is missing or sent twice. */
function single(form: FormData, name: string): string | undefined {
  const values = form.getAll(name);
  return values.length === 1 && typeof values[0] === "string" ? values[0] : undefined;
}

/**
 * A company theme from the editor's form: colour, text label, font, size and
 * corners, checked by the one validator, and the revision of the theme the
 * editor was opened on ("" or missing: the company had no theme of its own;
 * the database refuses a change made from a revision that is no longer the
 * theme's). The first problem only.
 */
export function readThemeForm(
  form: FormData,
): Read<CompanyTheme & { readonly expectedRevision: string | null }, ThemeProblem> {
  try {
    const theme = companyTheme({
      accent: single(form, "accent"),
      label: single(form, "label"),
      font: single(form, "font"),
      size: single(form, "size"),
      radius: single(form, "radius"),
    });
    const revision = single(form, "revision");
    return {
      ok: true,
      value: {
        ...theme,
        expectedRevision: revision === undefined || revision === "" ? null : revision,
      },
    };
  } catch (error) {
    if (error instanceof ThemeInputError) return { ok: false, error: error.problem };
    throw error;
  }
}

export const THEME_ANSWERS = [
  "applied",
  "denied",
  "stale",
  "unavailable",
  "accent",
  "label",
  "font",
  "size",
  "radius",
  "contrast",
] as const;
export type ThemeAnswer = (typeof THEME_ANSWERS)[number];

export const PREFERENCE_ANSWERS = ["saved", "mode", "singleKey", "unavailable"] as const;
export type PreferenceAnswer = (typeof PREFERENCE_ANSWERS)[number];

/** Where a theme form goes back to: the editor, with a fixed answer. */
export function themeAnswer(answer: ThemeAnswer): string {
  return `${APPEARANCE_PATH}?theme=${answer}`;
}

/** Where a preferences form goes back to: Settings, at the preferences, with a fixed answer. */
export function preferencesAnswer(answer: PreferenceAnswer): string {
  return `${SETTINGS_PATH}?preferences=${answer}#${PREFERENCES_ANCHOR}`;
}
