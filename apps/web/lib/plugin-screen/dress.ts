// SPDX-License-Identifier: AGPL-3.0-only
// The look of the company on Weft's two pages around the work of a plugin: the one of a screen
// and the one of a personal document. They load nothing of the app, so the first look is written
// in their style and a small script follows the theme while they are open.
import {
  DEFAULT_APPEARANCE,
  type PersonActor,
  type PluginThemes,
  pluginThemes,
  readAppearance,
} from "@weft/core";
import type pg from "pg";
import { logEvent } from "../log";

/** The look for this person, or nothing when it cannot be read: a page then keeps what it has. */
export async function readThemes(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
): Promise<PluginThemes | undefined> {
  try {
    return pluginThemes(await readAppearance(pool, company, person));
  } catch (error) {
    logEvent("appearance.unavailable", error);
    return undefined;
  }
}

/** The look of Weft itself, for a page that opens when the theme cannot be read. */
export const WEFT_THEMES = pluginThemes(DEFAULT_APPEARANCE);

/** The font of the bar. No font of a document can take a name with this dot in the middle. */
const BAR_FONT = "weft\u00b7bar";

/** The style that a page starts with: its colours, its corner, its font and its text size. */
export function dress({ mode, light, dark }: PluginThemes): string {
  const look = (theme: PluginThemes["light"]) =>
    `:root{color-scheme:${theme.mode};--corner:${theme.radius}px;--letters:"${BAR_FONT}",system-ui,sans-serif;--text-scale:${theme.textScale};--bar-wrap:${theme.textScale > 1 ? "wrap" : "nowrap"};` +
    `${Object.entries(theme.colors)
      .map(([name, value]) => `--${name}:${value};`)
      .join("")}}`;
  if (mode !== "system") return look(mode === "dark" ? dark : light);
  return `${look(light)}@media(prefers-color-scheme:dark){${look(dark)}}`;
}

/**
 * Plain browser JavaScript. The page around it has `over`, and gives `dress` what the server says
 * about the theme. `changed` runs with the word look when that is another one, and with the word
 * font when its bytes are there.
 */
export const DRESS = `
const device = matchMedia("(prefers-color-scheme: dark)");
let themes, look, bytes, face, lettersOf, fetching = false;
// The mode is the choice of the person. Only "system" asks the device, and then follows it.
function dress(given = themes) {
  themes = given;
  const now = themes[themes.mode === "system" ? (device.matches ? "dark" : "light") : themes.mode];
  if (JSON.stringify(now) !== JSON.stringify(look)) {
    look = now;
    const { style } = document.documentElement;
    style.colorScheme = look.mode;
    for (const [name, value] of Object.entries(look.colors)) style.setProperty("--" + name, value);
    style.setProperty("--corner", look.radius + "px");
    style.setProperty("--text-scale", look.textScale);
    // Larger words take a second row in a wide bar, and none of them is cut.
    style.setProperty("--bar-wrap", look.textScale > 1 ? "wrap" : "nowrap");
    changed("look");
  }
  letters();
}
device.addEventListener("change", () => dress());
// The font comes from Weft once. Without it the text stays in the font it has, and the next answer
// about the theme tries again.
async function letters() {
  const key = look.font;
  if (over || fetching || key === lettersOf) return;
  fetching = true;
  try {
    const response = await fetch("/appearance/font?key=" + key, { redirect: "manual", signal: AbortSignal.timeout(20000) });
    if (response.ok) {
      const data = await response.arrayBuffer();
      const next = await new FontFace("weft\\u00b7bar", data.slice(0), { weight: "100 900" }).load();
      if (face) document.fonts.delete(face);
      document.fonts.add(face = next);
      bytes = data;
      lettersOf = key;
      changed("font");
    }
  } catch {}
  fetching = false;
  if (key !== look.font) letters();
}`;
