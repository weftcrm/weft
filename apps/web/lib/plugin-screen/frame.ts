// SPDX-License-Identifier: AGPL-3.0-only
// The document of a plugin screen: one HTML file with the publisher's style and script, shown
// in a sandboxed frame. Two things keep it apart from Weft and from the network:
//
// - the headers. The sandbox gives the document an origin of its own, with no cookie, no
//   storage and no way to the page around it. The policy allows no address at all, and exactly
//   two scripts, by their hashes. The second policy allows only inline scripts: a hash alone
//   would also let in an external script that carries it, and that request would leave;
// - the guard, the first script. No policy stops WebRTC in the browsers of today, a frame can
//   move the history of the page around it, and WebKit obeys a `preconnect` against the policy.
//   The guard takes away WebRTC, the history and every known way to write the `rel` of a link,
//   which includes the functions that read markup. It runs before the publisher's script and
//   cannot be undone. The publisher's script starts with a check that throws when the guard has
//   not finished here: in this document, or in one made inside it.
//
// The page around the frame has two duties. It waits for a word that only a guarded document can
// send, so a document without its guard is never shown. And its own policy lets the frame load
// this one address (`frame-src`): a sandbox does not stop a frame from moving itself.
import { createHash } from "node:crypto";
import { KEYED } from "./keyed";

/** The longest message, in characters: the input of an operation and the few words around it. */
const MAX_MESSAGE = 70_000;
/** The largest scene, as JSON text. Weft's page counts it again, in bytes. */
export const MAX_SCENE = 64 * 1024;
/** About three scenes a second leave: a slider makes many more, and the page counts messages. */
const SCENE_EVERY_MS = 340;
/** The page around the frame gives up after two minutes. This is for a page that says nothing. */
const ANSWER_WITHIN_MS = 130_000;

/**
 * Plain browser JavaScript. It also gives the screen `weft`, its only way out: a port to the
 * page around it, which decides everything. Whatever a screen does to this object, or to the
 * functions under it, it can say no more than it could through it.
 */
export const GUARD = `(() => {
"use strict";
const gone = { value: undefined, writable: false, enumerable: false, configurable: false };
const network = /^(?:webkit|moz)?RTC|^WebTransport/;
const isGone = (owner, name) => {
  const found = Object.getOwnPropertyDescriptor(owner, name);
  return !!found && found.value === undefined && !found.get && !found.writable && !found.configurable;
};
const names = new Set(["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport", "navigation"]);
for (const name of Object.getOwnPropertyNames(window)) if (network.test(name)) names.add(name);
for (const name of names) Object.defineProperty(window, name, gone);
const steps = ["back", "forward", "go", "pushState", "replaceState"];
for (const name of steps) Object.defineProperty(History.prototype, name, gone);

// A link that says preconnect: no function that reads markup, and no attribute called rel.
const links = [
  [HTMLLinkElement.prototype, "rel", "relList"],
  [HTMLIFrameElement.prototype, "srcdoc"],
  [Element.prototype, "innerHTML", "outerHTML", "insertAdjacentHTML", "setAttributeNS", "setAttributeNode", "setAttributeNodeNS", "toggleAttribute"],
  [ShadowRoot.prototype, "innerHTML"],
  [NamedNodeMap.prototype, "setNamedItem", "setNamedItemNS"],
  [Range.prototype, "createContextualFragment"],
  [Document.prototype, "write", "writeln", "execCommand"],
  [Document],
  [window, "DOMParser", "XSLTProcessor"],
];
for (const [owner, ...taken] of links) {
  // The newer ones, such as setHTMLUnsafe, by the word in their name.
  if (owner !== window) taken.push(...Object.getOwnPropertyNames(owner).filter((name) => name.includes("HTML")));
  for (const name of new Set(taken)) Object.defineProperty(owner, name, gone);
}
const { apply } = Reflect, String = window.String, lower = String.prototype.toLowerCase, set = Element.prototype.setAttribute;
const setAttribute = function (name, value) {
  const text = String(name), known = apply(lower, text, []);
  if (known !== "rel" && known !== "srcdoc") apply(set, this, [text, value]);
};
Object.defineProperty(Element.prototype, "setAttribute", { ...gone, value: setAttribute });
const own = Object.getOwnPropertyDescriptor(Element.prototype, "setAttribute");
if (own.value !== setAttribute || own.writable || own.configurable) return;
if (!links.every(([owner, ...taken]) => taken.every((name) => isGone(owner, name)))) return;
if (links.some(([owner]) => owner !== window && Object.getOwnPropertyNames(owner).some((name) => name.includes("HTML") && !isGone(owner, name)))) return;
if (![...names].every((name) => isGone(window, name) && window[name] === undefined)) return;
if (!steps.every((name) => isGone(History.prototype, name) && history[name] === undefined)) return;
if (Object.getOwnPropertyNames(window).some((name) => network.test(name) && window[name] !== undefined)) return;

let port, last = 0, open, over = false;
const early = new Map(), waiting = new Map();
const opened = new Promise((resolve) => { open = resolve; });
const post = (text, id = ++last) => { port ? port.postMessage(text) : early.set(id, text); };
const send = (message) => post(JSON.stringify(message));
const receive = ({ data }) => {
  // The only thing that is not text is the font of the company.
  if (typeof data !== "string") return void letters(data);
  const message = JSON.parse(data);
  if (message.type === "ping") send({ type: "pong" });
  if (message.type === "theme" || message.type === "open") wear(message.theme);
  if (message.type === "open") open(Object.freeze({ locale: message.locale, colorScheme: theme.mode, view: message.view, theme, proposalKeys: message.proposalKeys }));
  if (message.type === "answer") settle(message.id, message.answer);
  if (message.type === "scene") {
    scene = message.scene;
    for (const listener of viewers) draw(listener);
  }
  if (message.type === "second") {
    lost = message.status === "second_lost";
    second = Object.freeze({ status: message.status });
    for (const listener of listeners) tell(listener);
  }
};
// The look of the company: for the style as custom properties, for the script as a frozen object.
let theme, face;
const { FontFace } = window, dressers = [];
const wear = (given) => {
  theme = Object.freeze({ ...given, colors: Object.freeze(given.colors) });
  const { style } = document.documentElement;
  for (const [name, value] of Object.entries(theme.colors)) style.setProperty("--weft-" + name, value);
  style.setProperty("--weft-radius", theme.radius + "px");
  style.setProperty("--weft-font", '"weft\\u00b7company",system-ui,sans-serif');
  style.setProperty("--weft-text-scale", theme.textScale);
  for (const listener of dressers) show(listener);
};
const show = (listener) => void Promise.resolve(theme).then(listener);
// A text changes its width with the font, so the listeners hear of it too.
const letters = async (bytes) => {
  const next = await new FontFace("weft\\u00b7company", bytes, { weight: "100 900" }).load();
  if (face) document.fonts.delete(face);
  document.fonts.add(face = next);
  for (const listener of dressers) show(listener);
};
// Whether a second contact sits there, and never who it is.
let second;
const listeners = [];
const tell = (listener) => void Promise.resolve(second).then(listener);
// The second window. Each listener gets a copy of its own, and only the newest scene.
let inWindow = false, scene, lost = false, next, sending = false;
const viewers = [];
const draw = (listener) => void Promise.resolve(JSON.parse(JSON.stringify(scene))).then(listener);
// The newest scene waits for its turn, and takes the place of the one that waits. The text is made
// at once, because the script can go on changing its object. A value that cannot be shown empties
// the window: the picture of before would say something that is no longer true.
const present = (value) => new Promise((resolve) => {
  if (inWindow) return resolve({ status: "invalid" });
  let made = null, good = false;
  try {
    const text = JSON.stringify(value);
    if (text.length <= ${MAX_SCENE}) made = JSON.parse(text);
    good = value === null || (made !== null && typeof made === "object" && !Array.isArray(made));
  } catch {}
  if (next) next.resolve({ status: "replaced" });
  // A scene from before the loss of the second contact must not come after it.
  next = { message: { type: "show", scene: good ? made : null, lost }, good, resolve };
  if (!sending) flush();
});
const flush = async () => {
  sending = !!next;
  if (!next) return;
  const { message, good, resolve } = next;
  next = undefined;
  setTimeout(flush, ${SCENE_EVERY_MS});
  const answer = await ask(message);
  resolve(!good && answer.status === "ok" ? { status: "invalid" } : answer);
};
// A call that has its answer is over: what still waits for the port must not leave after it.
const settle = (id, answer) => {
  early.delete(id);
  waiting.get(id)?.(answer);
  waiting.delete(id);
};
const finish = () => {
  over = true;
  for (const id of [...waiting.keys()]) settle(id, { status: "lost" });
  if (next) next.resolve({ status: "lost" });
  next = undefined;
};
addEventListener("pagehide", finish);
addEventListener("message", (event) => {
  event.stopImmediatePropagation();
  if (port || event.source !== parent || !event.ports[0]) return;
  port = event.ports[0];
  port.onmessage = receive;
  // The second window only shows: what was asked before this moment ends here.
  inWindow = event.data === "scene";
  if (inWindow) for (const id of [...waiting.keys()]) settle(id, { status: "invalid" });
  send({ type: "ready" });
  for (const text of early.values()) post(text);
  early.clear();
}, true);
${KEYED}
// The form that Weft's page takes. It closes the screen for any other.
const fits = ({ type, operation, input, person, lines, options, purpose }) =>
  type === "call"
    ? typeof operation === "string" && input !== null && typeof input === "object" && !Array.isArray(input) && (person === "first" || person === "second")
    : type === "askConsent"
      ? typeof purpose === "string" && (person === "first" || person === "second")
      : type === "propose"
        ? Array.isArray(lines)
        : type !== "proposeKey" || (Array.isArray(lines) && keyed(options));
const place = (options) => options === undefined ? "first" : options?.person;
// Always ends: with an answer, at once for a value that cannot be sent, when the time is over, or
// with the view. A person who looks for a contact has all the time.
const ask = (message, timed = true) => new Promise((resolve) => {
  const id = ++last;
  let text;
  try {
    const written = JSON.stringify({ ...message, id });
    if (fits(JSON.parse(written))) text = written;
  } catch {}
  if (inWindow || text === undefined || text.length > ${MAX_MESSAGE}) return resolve({ status: "invalid" });
  if (over) return resolve({ status: "lost" });
  waiting.set(id, resolve);
  if (timed) setTimeout(settle, ${ANSWER_WITHIN_MS}, id, { status: "lost" });
  post(text, id);
});
const weft = Object.freeze({
  opened,
  // A wrong third argument is refused: it must not become a call about the first contact.
  call: (operation, input, options) => ask({ type: "call", operation, input, person: place(options) }),
  askConsent: (purpose, options) => ask({ type: "askConsent", purpose, person: place(options) }),
  askSecond: () => ask({ type: "askSecond" }, false),
  onSecond: (listener) => {
    listeners.push(listener);
    if (second) tell(listener);
  },
  onTheme: (listener) => {
    dressers.push(listener);
    if (theme) show(listener);
  },
  // A wrong second argument is refused: it must not become a proposal without its key.
  propose: (lines, options) => ask(options === undefined ? { type: "propose", lines } : { type: "proposeKey", lines, options }),
  show: present,
  onScene: (listener) => {
    viewers.push(listener);
    if (scene) draw(listener);
  },
  close: () => {
    finish();
    send({ type: "close" });
  },
});
Object.defineProperty(window, "weft", { value: weft, writable: false, enumerable: true, configurable: false });
})();`;

/** On the first line of the publisher's script, so the numbers of its lines stay the same. */
export const PROOF =
  '"use strict";if(typeof weft!=="object"||typeof RTCPeerConnection!=="undefined"||typeof WebTransport!=="undefined"||typeof navigation!=="undefined"||typeof history.back!=="undefined"||typeof history.pushState!=="undefined")throw Error("This screen runs only inside Weft");';

const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

/** Every feature a page can hand to a frame, refused. An unknown name changes nothing. */
export const NO_FEATURES = [
  "accelerometer",
  "ambient-light-sensor",
  "autoplay",
  "bluetooth",
  "browsing-topics",
  "camera",
  "clipboard-read",
  "clipboard-write",
  "display-capture",
  "encrypted-media",
  "fullscreen",
  "gamepad",
  "geolocation",
  "gyroscope",
  "hid",
  "identity-credentials-get",
  "idle-detection",
  "local-fonts",
  "magnetometer",
  "microphone",
  "midi",
  "otp-credentials",
  "payment",
  "picture-in-picture",
  "publickey-credentials-create",
  "publickey-credentials-get",
  "screen-wake-lock",
  "serial",
  "storage-access",
  "usb",
  "web-share",
  "window-management",
  "xr-spatial-tracking",
]
  .map((name) => `${name}=()`)
  .join(", ");

export const SCREEN_HEADERS = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-DNS-Prefetch-Control": "off",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": NO_FEATURES,
};

/** The address of the document, for one package: another package is another address. */
export const framePath = (pluginId: string, screen: string) =>
  `/plugins/${encodeURIComponent(pluginId)}/screens/${encodeURIComponent(screen)}`;

export function frameDocument(files: { script: string; style: string }, origin: string): Response {
  const script = PROOF + files.script;
  const headers = new Headers({
    ...SCREEN_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
  });
  headers.append(
    "Content-Security-Policy",
    `sandbox allow-scripts; default-src 'none'; script-src ${hash(GUARD)} ${hash(script)}; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${origin}`,
  );
  headers.append("Content-Security-Policy", "script-src 'unsafe-inline'");
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><script>${GUARD}</script><meta name="viewport" content="width=device-width, initial-scale=1"><style>${files.style}</style></head><body><script>${script}</script></body></html>`,
    { headers },
  );
}
