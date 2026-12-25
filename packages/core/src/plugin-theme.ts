// SPDX-License-Identifier: AGPL-3.0-only
// The look of the company as a plugin receives it, in a screen and in a personal document: a
// closed set of names with their values, already resolved for one mode.
import { type PluginTheme, THEME_COLORS } from "@weft/plugin-manifest";
import { type CompanyTheme, color, type Mode, SIZE_FACTORS, workspaceTokens } from "@weft/theme";
import type { Appearance, AppearanceMode } from "./appearance.ts";

/** The theme of the company in one mode. The names are those of Weft's own colours. */
export function pluginTheme(theme: CompanyTheme, mode: Mode): PluginTheme {
  const tokens = workspaceTokens(theme);
  return {
    mode,
    colors: Object.fromEntries(
      THEME_COLORS.map((name) => [name, color(name.replace("-", "/"), mode, tokens)]),
    ) as PluginTheme["colors"],
    radius: theme.radius,
    font: theme.font,
    textScale: SIZE_FACTORS[theme.size] as PluginTheme["textScale"],
  };
}

/** What a page needs to follow a person whose device decides the mode, without asking again. */
export interface PluginThemes {
  readonly mode: AppearanceMode;
  readonly light: PluginTheme;
  readonly dark: PluginTheme;
}
export const pluginThemes = ({ theme, mode }: Appearance): PluginThemes => ({
  mode,
  light: pluginTheme(theme, "light"),
  dark: pluginTheme(theme, "dark"),
});

/** The custom properties of a theme, as `THEME_VARIABLES` names them. */
export const themeVars = (theme: PluginTheme, family: string): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(theme.colors).map(([name, value]) => [`--weft-${name}`, value]),
  ),
  "--weft-radius": `${theme.radius}px`,
  "--weft-font": `"${family}",system-ui,sans-serif`,
  "--weft-text-scale": String(theme.textScale),
});
