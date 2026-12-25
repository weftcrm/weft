// SPDX-License-Identifier: AGPL-3.0-only
// Weft's second window of a plugin screen, for a television. It has the frame of the same signed
// files and one button. It knows no contact: not in its address, not in its title, not in a word.
// Everything it shows comes from the first window, which has the rights (scene-script.ts).
import type { LivePluginScreen, PluginThemes } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { escapeHtml } from "../refusal";
import { dress, WEFT_THEMES } from "./dress";
import { framePath, NO_FEATURES } from "./frame";
import { shell } from "./page";
import { SCENE_SCRIPT } from "./scene-script";

/** This page can fill the display. Its frame still cannot: its own document refuses it. */
const FULL_SCREEN = {
  "Permissions-Policy": NO_FEATURES.replace("fullscreen=()", "fullscreen=(self)"),
};

const STYLE = `
:root{font-size:calc(100%*var(--text-scale))}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;background:var(--bg-surface);color:var(--text-primary);font:.875rem/1.3 var(--letters)}
header{display:flex;justify-content:flex-end;background:var(--bg-chrome);border-bottom:1px solid var(--line-default)}
:root:fullscreen header{display:none}
button{min-height:44px;padding:0 1rem;border:0;border-radius:var(--corner);background:none;color:var(--text-primary);font:inherit;text-decoration:underline;text-underline-offset:.2em;cursor:pointer}
:focus-visible{outline:3px solid var(--focus-ring);outline-offset:-3px}
main{display:flex;flex:1;position:relative}
#cover{position:absolute;z-index:1;inset:0;display:grid;place-content:center;margin:0;padding:1rem;background:var(--bg-surface);color:var(--text-secondary);font-size:clamp(1.25rem,2.5vw,3rem);text-align:center}
iframe{flex:1;width:100%;border:0;background:var(--bg-surface)}
[hidden]{display:none!important}
`;

/** `live` is absent when there is nothing to show: every such answer is the same page. */
export function scenePage(
  locale: Locale,
  origin: string,
  pluginId?: string,
  live?: LivePluginScreen,
  themes: PluginThemes = WEFT_THEMES,
): Response {
  const t = translator(locale);
  const style = dress(themes) + STYLE;
  const reopen = t("plugins.screen.scene.reopen");
  if (!pluginId || !live)
    return shell(
      locale,
      {
        title: t("plugins.screen.label"),
        style,
        body: `<main><p id="cover">${escapeHtml(reopen)}</p></main>`,
      },
      404,
    );
  const title = live.screen.title[locale];
  const frame = framePath(pluginId, live.screen.id);
  return shell(
    locale,
    {
      title,
      style,
      body: `<header><button id="full" type="button">${escapeHtml(t("plugins.screen.scene.full"))}</button></header>
<main><p id="cover" role="status">${escapeHtml(t("plugins.screen.scene.empty"))}</p></main>`,
      script: {
        code: SCENE_SCRIPT,
        config: {
          frame: `${frame}?package=${live.packageDigest}`,
          frameTitle: t("plugins.screen.frame", { title }),
          locale,
          themes,
          text: {
            empty: t("plugins.screen.scene.empty"),
            paused: t("plugins.screen.scene.paused"),
            closed: t("plugins.screen.scene.closed"),
            reopen,
          },
        },
      },
      frame: origin + frame,
    },
    200,
    FULL_SCREEN,
  );
}
