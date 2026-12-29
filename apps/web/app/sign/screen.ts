// SPDX-License-Identifier: AGPL-3.0-only
// The customer screen of an electronic signature with a code sent by SMS. It is
// one static page: no link, no menu and no way back into the CRM. Everything it
// shows comes from one capability in the fragment, read with textContent only.
import { randomBytes } from "node:crypto";
import { color, DEFAULT_THEME, FONT_STACKS, WORKSPACE } from "@weft/theme";
import { privateHeaders } from "../consent/screen";

const ink = color("text/primary", "light", WORKSPACE);
const quiet = color("text/secondary", "light", WORKSPACE);
const line = color("line/default", "light", WORKSPACE);
const styles = `
* {box-sizing:border-box}
body {margin:0;color:${ink};background:${color("bg/surface", "light", WORKSPACE)};font:1rem/1.5 ${FONT_STACKS[DEFAULT_THEME.font]};overflow-wrap:anywhere}
main {max-width:56rem;margin:0 auto;padding:1.5rem 1.25rem 4rem}
h1,h2,p {margin:0}
h1 {font-size:1.75rem;line-height:1.2;font-weight:600;letter-spacing:-.02em;text-wrap:balance}
h2 {font-size:1.125rem;font-weight:600;margin-top:1.75rem}
h1:focus,h2:focus {outline:none}
.quiet {color:${quiet}}
dl {display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem;margin:.75rem 0 0}
dt {color:${quiet}}
dd {margin:0;white-space:pre-line}
.head {display:grid;gap:.125rem;margin-top:.75rem}
.head .company {font-weight:600;font-size:1.125rem;margin-top:.5rem}
.pre {white-space:pre-line}
.strong {font-weight:600}
table {width:100%;border-collapse:collapse;margin-top:.75rem}
th,td {text-align:left;padding:.5rem .25rem;border-bottom:1px solid ${line};vertical-align:top}
th {font-weight:600;color:${quiet}}
td.n,th.n {text-align:right;white-space:nowrap}
td small {display:block;color:${quiet};font-size:.875rem}
.sums td {border:0;padding:.125rem .25rem}
.sums .gap td {padding-top:.75rem}
.sums .strong td {font-weight:600}
.notes {margin:.75rem 0 0;padding-left:1.25rem;color:${quiet}}
.terms {white-space:pre-wrap;margin-top:.5rem}
blockquote {margin:.75rem 0 0;padding:1rem;border:2px solid ${ink};border-radius:.5rem;white-space:pre-line;font-size:1.125rem}
.act {display:grid;gap:1rem;margin-top:1.5rem}
label {font-weight:600}
input {font:inherit;font-size:1.75rem;letter-spacing:.3em;padding:.5rem .75rem;width:100%;max-width:14rem;border:2px solid ${line};border-radius:.5rem}
button {font:inherit;min-height:48px;padding:.6rem 1.25rem;border-radius:.5rem;border:2px solid ${ink};background:transparent;color:inherit;cursor:pointer;justify-self:start}
button.primary {background:${ink};color:white;font-weight:600}
button:disabled {opacity:.5;cursor:default}
input:focus-visible,button:focus-visible {outline:3px solid ${color("focus/ring", "light", WORKSPACE)};outline-offset:3px}
#message {min-height:1.5rem}
[hidden] {display:none!important}
@media (max-width:30rem) {dl {grid-template-columns:1fr} dt {margin-top:.25rem} h1 {font-size:1.5rem}}
@media (max-width:40rem) {
 table.lines thead {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
 table.lines tr {display:block;padding:.5rem 0;border-bottom:1px solid ${line}}
 table.lines td {display:grid;grid-template-columns:minmax(7rem,40%) 1fr;gap:.5rem;border:0;padding:.125rem .25rem;text-align:left;white-space:normal}
 table.lines td::before {content:attr(data-label);color:${quiet}}
 table.lines td.item {display:block;font-weight:600}
 table.lines td.item::before {content:none}
 table.lines td:empty {display:none}
}
`;

// Static Weft code only. Neither markup nor script is interpolated from the quote.
const script = `
const el = id => document.getElementById(id);
let token = location.hash.slice(1), busy = false;
history.replaceState(null, "", "/sign");
const WORDS = {
 it: {title:"Firma del preventivo",lines:"Righe",agree:"Il testo che accetti",signer:"Firmatario",sms:"Firma elettronica con un codice inviato via SMS",number:"Il codice arriva al numero che termina con ",send:"Invia il codice",resend:"Invia di nuovo",code:"Codice ricevuto",sign:"Firmo",cancel:"Annulla e restituisci il dispositivo",sent:"Codice inviato.",uncertain:"L'invio non è confermato. Attendi qualche minuto prima di chiedere un altro codice.",signed:"Firmato. Restituisci il dispositivo al venditore.",closed:"Firma annullata. Restituisci il dispositivo al venditore.",gone:"Questa firma non è più disponibile. Restituisci il dispositivo al venditore.",
  reasons:{invalid_format:"Il codice ha 6 cifre.",invalid_code:"Codice errato.",locked:"Troppi tentativi. Chiedi un nuovo codice.",expired:"Il codice è scaduto. Chiedi un nuovo codice.",none:"Chiedi prima un codice.",changed:"Il preventivo è cambiato. Restituisci il dispositivo al venditore.",cooldown:"Attendi prima di chiedere un altro codice.",limit:"Limite di invii raggiunto. Restituisci il dispositivo al venditore.",other:"Operazione non riuscita. Riprova o restituisci il dispositivo al venditore."}},
 en: {title:"Quote signature",lines:"Lines",agree:"The text you agree to",signer:"Signer",sms:"Electronic signature with a code sent by SMS",number:"The code goes to the number ending in ",send:"Send the code",resend:"Send again",code:"Code received",sign:"I sign",cancel:"Cancel and return the device",sent:"Code sent.",uncertain:"Sending is not confirmed. Wait a few minutes before asking for another code.",signed:"Signed. Please return the device to the salesperson.",closed:"Signature cancelled. Please return the device to the salesperson.",gone:"This signature is no longer available. Please return the device to the salesperson.",
  reasons:{invalid_format:"The code has 6 digits.",invalid_code:"Wrong code.",locked:"Too many attempts. Ask for a new code.",expired:"The code has expired. Ask for a new code.",none:"Ask for a code first.",changed:"The quote has changed. Please return the device to the salesperson.",cooldown:"Wait before asking for another code.",limit:"Sending limit reached. Please return the device to the salesperson.",other:"That did not work. Try again or return the device to the salesperson."}}
};
let words = WORDS.it;
const say = text => { el("message").textContent = text; };
const reason = r => words.reasons[r] || (/limit|_hour|_day|cap|quota|reserve/.test(r) ? words.reasons.limit : words.reasons.other);
const final = r => r === "changed" || r === "unavailable" || r === "signed";
function end(text){
 token = "";
 for (const id of ["sheet","act","cancel"]) el(id).hidden = true;
 el("end").textContent = text;
 el("end").hidden = false;
 el("end").focus();
 setTimeout(() => document.body.replaceChildren(), 15000);
}
async function call(op, extra){
 const response = await fetch("/sign", {method:"POST",cache:"no-store",credentials:"omit",redirect:"error",headers:{"Content-Type":"application/json"},body:JSON.stringify({token,op,...extra})});
 if (!response.ok) throw Error(String(response.status));
 return response.json();
}
// The document as the signed copy prints it: one content, read with textContent only.
function node(tag, text, className){
 const item = document.createElement(tag);
 if (text != null) item.textContent = String(text);
 if (className) item.className = className;
 return item;
}
function cell(row, text, label, className, note){
 const td = node("td", text, className);
 if (label) td.setAttribute("data-label", label);
 if (note) td.append(node("small", note));
 row.append(td);
}
function render(data){
 words = WORDS[data.locale] || WORDS.it;
 document.documentElement.lang = data.locale === "en" ? "en" : "it";
 document.title = words.title + " · Weft";
 for (const [id, key] of [["linesTitle","lines"],["agreeTitle","agree"],["method","sms"],["codeLabel","code"],["confirm","sign"],["cancel","cancel"],["signerLabel","signer"]]) el(id).textContent = words[key];
 const doc = data.document;
 if (doc.privacy) el("agreeTitle").textContent = data.locale === "en" ? "Signature statement" : "Dichiarazione di firma";
 el("heading").textContent = doc.heading;
 const head = el("head");
 head.replaceChildren(node("p", doc.number, "strong"), node("p", doc.revision), node("p", doc.date),
  node("p", doc.company, "company"));
 if (doc.details) head.append(node("p", doc.details, "pre quiet"));
 head.append(node("p", doc.to, "quiet"), node("p", doc.contact, "strong"), node("p", doc.title));
 el("signer").textContent = data.signer;
 const c = doc.columns;
 for (const [id, key] of [["hItem","item"],["hQty","quantity"],["hUnit","unit"],["hDiscount","discount"],["hVat","vat"],["hTotal","total"]]) el(id).textContent = c[key];
 el("hVat").hidden = !c.vat;
 const rows = el("lines");
 rows.replaceChildren();
 for (const item of doc.lines){
  const row = document.createElement("tr");
  cell(row, item.text, null, "item");
  cell(row, item.quantity, c.quantity, "n");
  cell(row, item.unit, c.unit, "n", item.mode);
  cell(row, item.discount, c.discount, "n");
  if (c.vat) cell(row, item.vat, c.vat, "n");
  cell(row, item.total, c.total, "n");
  rows.append(row);
 }
 const sums = el("sums");
 sums.replaceChildren();
 el("sumsTitle").textContent = doc.sums ? doc.sums.heading : "";
 el("sumsBlock").hidden = !doc.sums;
 for (const item of doc.sums ? doc.sums.rows : []){
  const row = document.createElement("tr");
  row.className = [item.gap ? "gap" : "", item.bold ? "strong" : ""].join(" ").trim();
  cell(row, item.label);
  cell(row, item.value, null, "n");
  sums.append(row);
 }
 const notes = el("notes");
 notes.replaceChildren(...doc.notes.map(note => node("li", note)));
 notes.hidden = doc.notes.length === 0;
 el("termsTitle").textContent = doc.termsHeading;
 el("terms").textContent = doc.terms;
 el("termsBlock").hidden = !doc.terms;
 el("privacyTitle").textContent = doc.privacyHeading || "";
 el("privacy").textContent = doc.privacy || "";
 el("privacyBlock").hidden = !doc.privacy;
 el("agree").textContent = data.text;
 el("number").textContent = words.number + data.last4;
 el("send").textContent = data.codeSent ? words.resend : words.send;
 for (const id of ["sheet","act","cancel"]) el(id).hidden = false;
 el("heading").focus();
}
async function guarded(work){
 if (busy || !token) return;
 busy = true;
 for (const id of ["send","confirm","cancel"]) el(id).disabled = true;
 try { await work(); }
 catch { if (token) say(words.reasons.other); }
 finally {
  busy = false;
  for (const id of ["send","confirm","cancel"]) el(id).disabled = false;
 }
}
async function open(){
 try {
  const data = await call("open");
  if (data.state === "open") return render(data);
  words = WORDS[data.locale] || WORDS.it;
  end(data.state === "signed" ? words.signed : words.gone);
 } catch { end(words.gone); }
}
const stop = r => end(r === "signed" ? words.signed : r === "changed" ? words.reasons.changed : words.gone);
el("send").onclick = () => guarded(async () => {
 const data = await call("send");
 if (data.ok){
  el("send").textContent = words.resend;
  say(data.uncertain ? words.uncertain : words.sent);
  el("code").focus();
  return;
 }
 if (final(data.reason)) return stop(data.reason);
 say(reason(data.reason));
});
el("form").onsubmit = event => {
 event.preventDefault();
 guarded(async () => {
  const code = el("code").value.replace(/\\s+/g, "");
  if (!/^[0-9]{6}$/.test(code)) { say(words.reasons.invalid_format); el("code").focus(); return; }
  const data = await call("confirm", {code});
  el("code").value = "";
  if (data.ok) return end(words.signed);
  if (final(data.reason)) return stop(data.reason);
  say(reason(data.reason));
  el("code").focus();
 });
};
el("cancel").onclick = () => guarded(async () => {
 await call("close");
 end(words.closed);
});
// A second link in this tab changes only the fragment: drop this view first.
window.addEventListener("hashchange", () => { token = ""; document.body.replaceChildren(); location.reload(); });
window.addEventListener("pagehide", () => { token = ""; document.body.replaceChildren(); });
if (token) open(); else end(words.gone);
`;

export function screen() {
  const nonce = randomBytes(20).toString("base64");
  return new Response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Weft</title><style nonce="${nonce}">${styles}</style></head>
<body><main>
<h1 id="end" tabindex="-1" role="status" hidden></h1>
<article id="sheet" hidden>
<h1 id="heading" tabindex="-1"></h1>
<div id="head" class="head"></div>
<dl><dt id="signerLabel"></dt><dd id="signer"></dd></dl>
<h2 id="linesTitle"></h2>
<table class="lines"><thead><tr><th id="hItem" scope="col"></th><th id="hQty" class="n" scope="col"></th><th id="hUnit" class="n" scope="col"></th><th id="hDiscount" class="n" scope="col"></th><th id="hVat" class="n" scope="col"></th><th id="hTotal" class="n" scope="col"></th></tr></thead><tbody id="lines"></tbody></table>
<div id="sumsBlock"><h2 id="sumsTitle"></h2>
<table class="sums"><tbody id="sums"></tbody></table></div>
<ul id="notes" class="notes"></ul>
<div id="termsBlock"><h2 id="termsTitle"></h2><p id="terms" class="terms"></p></div>
<div id="privacyBlock" hidden><h2 id="privacyTitle"></h2><p id="privacy" class="terms"></p></div>
<h2 id="agreeTitle"></h2>
<blockquote id="agree"></blockquote>
</article>
<section id="act" class="act" hidden>
<p id="method" class="quiet"></p>
<p id="number"></p>
<button id="send" type="button"></button>
<form id="form" class="act" novalidate>
<label id="codeLabel" for="code"></label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" aria-describedby="message">
<button id="confirm" class="primary" type="submit"></button>
</form>
<p id="message" role="status" aria-live="polite"></p>
</section>
<p><button id="cancel" type="button" hidden></button></p>
</main><script nonce="${nonce}">${script}</script></body></html>`,
    {
      headers: {
        ...privateHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          privateHeaders["Content-Security-Policy"] +
          `; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'`,
      },
    },
  );
}
