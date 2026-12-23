// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { color, DEFAULT_THEME, FONT_STACKS, WORKSPACE } from "@weft/theme";

export const privateHeaders = {
  "Cache-Control": "private, no-store, max-age=0",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

const ink = color("text/primary", "light", WORKSPACE);
const styles = `
* {box-sizing:border-box}
body {margin:0; color:${ink}; background:${color("bg/surface", "light", WORKSPACE)}; font: 1.125rem/1.5 ${FONT_STACKS[DEFAULT_THEME.font]};overflow-wrap:anywhere}
main,#choice {display:flex;flex-direction:column;min-height:100svh}
#drawing {display:block;overflow:hidden;width:100%;height:39svh;background:${color("bg/chrome", "dark", WORKSPACE)};color:${color("accent/text", "dark", WORKSPACE)}}
article {flex:1;display:grid;grid-template-columns:1.25fr 1fr;gap:5vw;padding:4.4vw 5vw;align-items:center}
h1,h2,p {margin:0;white-space:pre-line}
h1,h2 {font-size:clamp(2rem,3.9vw,4rem);line-height:1.1;letter-spacing:-.035em;font-weight:600;text-wrap:balance}
p {color:${color("text/secondary", "light", WORKSPACE)};font-size:clamp(1rem,1.8vw,1.5rem)}
section {display:grid;gap:1.25rem}
.pair {--gap:1.4vw;display:grid;grid-template-columns:repeat(2,calc(50% - var(--gap) / 2));gap:var(--gap)}
button {background:transparent;color:inherit;font:inherit;cursor:pointer;border:none;padding:0;min-height:44px;text-decoration:underline;text-underline-offset:.25em;text-align:left}
.pair button {border:2px solid currentColor;border-radius:.6rem;min-height:max(5rem,11vw);font-size:clamp(1.75rem,3.6vw,4rem);text-decoration:none;text-align:center;font-weight:550}
button:hover {background:${color("bg/subtle", "light", WORKSPACE)}}
button:active {background:${ink};color:white}
h1:focus,h2:focus {outline:none}
button:focus-visible {outline:3px solid ${color("focus/ring", "light", WORKSPACE)};outline-offset:4px}
#detail,#result {max-width:48rem;margin:auto;padding:2rem}
[hidden]{display:none!important}
@media (max-width:48rem) {
 #drawing {height:25svh}
 article {grid-template-columns:1fr;padding:1.5rem;gap:1.5rem;align-content:space-between}
 section {gap:1rem}
 .pair {--gap:.875rem}
 .pair button {min-height:4.75rem}
 h1,h2 {font-size:1.875rem}
}
@media (min-width:40rem) and (max-height:30rem) and (orientation:landscape) {
 article {grid-template-columns:1.25fr 1fr;padding:1rem 5vw;gap:5vw}
 section {gap:.625rem}
 h1,h2 {font-size:1.625rem}
 .pair button {min-height:4rem}
}
`;

// Static Weft code only. Neither markup nor script is interpolated from the card.
const script = `
const el = id => document.getElementById(id);
let token = location.hash.slice(1), busy = false;
history.replaceState(null, "", "/consent");
const present = (id,focus) => {
 for(const name of ["choice","detail","result"]) el(name).hidden=name!==id;
 el(focus).focus();
 window.scrollTo(0,0);
};
function finish(text,review,tablet){
 if(tablet) {
  text="Grazie, restituisci il tablet";
  setTimeout(()=>document.body.replaceChildren(),5000);
 }
 token=review || "";
 el("confirmation").textContent=text;
 el("review").hidden=!review;
 present("result","confirmation");
}
// Pick the closer crop for the 25svh phone strip or 39svh tablet strip.
const narrow=matchMedia("(max-width:48rem) and (max-aspect-ratio:2/3), (width > 48rem) and (orientation:portrait)");
function draw({illustration,appearance}){
 const svg=el("drawing");
 svg.toggleAttribute("hidden",!illustration);
 narrow.onchange=()=>{
  svg.replaceChildren();
  if(!illustration)return;
  const phone=narrow.matches && illustration.narrow;
  svg.setAttribute("viewBox",phone?"0 0 700 350":"0 0 1000 293");
  for(const line of phone||illustration.wide){
   const path=document.createElementNS("http://www.w3.org/2000/svg","path");
   path.setAttribute("d",line.d);
   path.setAttribute("stroke",line.tone==="highlight"?appearance.highlight:"currentColor");
   path.setAttribute("stroke-opacity",line.opacity);
   path.setAttribute("stroke-width",line.width);
   svg.append(path);
  }
 };
 narrow.onchange();
}
async function request(choice){
 if(busy)return;
 busy=true;
 try {
  const response=await fetch("/consent",{method:"POST",cache:"no-store",credentials:"omit",redirect:"error",headers:{"Content-Type":"application/json"},body:JSON.stringify({token,choice})});
  if(!response.ok) throw Error();
  const data=await response.json();
  if(choice) {
    // Notify open editors to reauthorize. Never share a token, identity or choice.
    try {
      const wake = new BroadcastChannel("weft.consent.changed");
      wake.postMessage(null);
      wake.close();
    } catch {}
    return finish(data.confirmation,data.review,data.tablet);
  }
  if(data.appearance){
    document.body.style.fontFamily=data.appearance.stack;
    el("drawing").style.color=data.appearance.stroke;
    const face=new FontFace(data.appearance.family,"url(/consent?font="+data.appearance.font+")",{weight:"100 900"});
    document.fonts.add(face);
    face.load().catch(()=>{});
  }
  for(const name of ["question","explanation","decline","detailText"]) el(name).textContent=data.text[name==="detailText"?"detail":name];
  el("previous").hidden=!data.previous;
  el("previous").textContent=data.previous==="yes"?"La tua scelta attuale è Sì.":"La tua scelta attuale è No.";
  draw(data);
  present("choice","question");
 }catch{finish("Collegamento non disponibile.");}
 finally{busy=false;}
}
el("more").onclick=()=>present("detail","title");
el("back").onclick=()=>present("choice","more");
el("yes").onclick=()=>request("yes");
el("no").onclick=()=>request("no");
el("review").onclick=()=>request();
// A second link pasted in this tab changes only the fragment. Discard the
// previous view and any in-flight response before opening that capability.
window.addEventListener("hashchange",()=>{token="";document.body.replaceChildren();location.reload()});
window.addEventListener("pagehide",()=>{token="";document.body.replaceChildren()});
request();
`;
export function screen() {
  const nonce = randomBytes(20).toString("base64");
  return new Response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>La tua scelta · Weft</title><style nonce="${nonce}">${styles}</style></head>
<body><main>
<div id="choice" hidden>
<svg id="drawing" preserveAspectRatio="xMidYMid slice" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"></svg>
<article><section><p id="previous" hidden></p><h1 id="question" tabindex="-1"></h1><p id="explanation"></p></section>
<section><div class="pair"><button id="yes">Sì</button><button id="no">No</button></div><p id="decline"></p><button id="more">Come usiamo i dati</button></section></article></div>
<section id="detail" hidden><h2 tabindex="-1" id="title">Come usiamo i dati</h2><p id="detailText"></p><button id="back">Torna alla domanda</button></section>
<section id="result" hidden><h2 tabindex="-1" id="confirmation" role="status"></h2><button id="review">Rivedi la scelta</button></section>
</main><script nonce="${nonce}">${script}</script></body></html>`,
    {
      headers: {
        ...privateHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          privateHeaders["Content-Security-Policy"] +
          `; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; font-src 'self'`,
      },
    },
  );
}
