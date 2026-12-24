// SPDX-License-Identifier: AGPL-3.0-only
// These HTML responses cannot load the shell, scripts or external styles.
// Stay usable even before the company or the viewer can be read.
import { color, DEFAULT_THEME, FONT_STACKS, type Mode, WORKSPACE } from "@weft/theme";
import { MARK, WORD } from "./logo-paths";

function colors(mode: Mode) {
  return [
    "bg/chrome",
    "bg/surface",
    "bg/subtle",
    "text/primary",
    "text/secondary",
    "line/default",
    "line/control",
    "accent/default",
    "accent/text",
    "accent/on",
    "focus/ring",
    "danger/text",
    "danger/soft",
    "warning/text",
    "warning/soft",
  ]
    .map((token) => `--${token.replace("/", "-")}:${color(token, mode, WORKSPACE)};`)
    .join("");
}

export const STANDALONE_BRAND = `<svg role="img" aria-label="Weft" width="82" height="29" viewBox="0 0 219 77" focusable="false"><path fill="var(--accent-text)" d="${MARK}"/><path fill="currentColor" transform="translate(65 0)" d="${WORD}"/></svg>`;

export const STANDALONE_COLORS = `
:root{color-scheme:light;--corner:${DEFAULT_THEME.radius}px;${colors("light")}}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;${colors("dark")}}}
`;

export const STANDALONE_STYLE = `${STANDALONE_COLORS}
*{box-sizing:border-box}
body{font:1rem/1.5 ${FONT_STACKS[DEFAULT_THEME.font]};margin:0;background:var(--bg-chrome);color:var(--text-primary)}
main{max-width:42rem;margin:clamp(2rem,10vh,6rem) auto;padding:0 1.25rem;overflow-wrap:anywhere}
svg{display:block;margin-bottom:2rem}
h1{font-size:clamp(1.6rem,4vw,2rem);line-height:1.15;letter-spacing:-.04em;margin:1rem 0}
p,li{color:var(--text-secondary)}
strong{color:var(--text-primary)}
a{color:var(--accent-text);text-underline-offset:.2em}
form,label{display:grid;gap:.45rem}
form{gap:1rem;max-width:30rem}
label{font-weight:520;font-size:.875rem}
input,textarea,button,p a{font:inherit;font-size:1rem;padding:.65rem .875rem;border-radius:var(--corner)}
input,textarea{min-width:0;width:100%;border:1px solid var(--line-control);background:var(--bg-surface);color:var(--text-primary)}
textarea{min-height:8rem;resize:vertical}
button,p a{display:inline-block;justify-self:start;cursor:pointer;font-weight:580;background:var(--accent-default);color:var(--accent-on);text-decoration:none;border:1px solid transparent}
button:hover,a:hover{text-decoration:underline}
:focus-visible{outline:3px solid var(--focus-ring);outline-offset:3px}
ul{list-style:none;padding:0}
li{padding-block:.75rem;border-bottom:1px solid var(--line-default)}
[role=alert]{padding:.75rem;background:var(--danger-soft);color:var(--danger-text)}
[data-secret]{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(14rem,100%),1fr));gap:.5rem;padding:1rem;border-radius:var(--corner);background:var(--bg-surface);border:1px solid var(--line-default)}
[data-secret] li{padding:.35rem .5rem;font:1rem/1.4 ui-monospace,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums;color:var(--text-primary);border:0;background:var(--bg-subtle)}
[data-secret]+p{padding:1rem;border-radius:var(--corner);color:var(--warning-text);background:var(--warning-soft)}
@media(max-width:40rem){main{margin-block:2rem}svg{margin-bottom:1.5rem}[data-secret]{gap:.25rem;padding:.75rem}[data-secret] li{padding:.25rem .4rem}}
@media print{:root{color-scheme:light;${colors("light")}}body{background:var(--bg-surface);color:var(--text-primary)}p,[data-secret] li,[data-secret]+p{color:inherit;background:inherit}p:has(a){display:none}}
`;
