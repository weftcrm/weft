// SPDX-License-Identifier: AGPL-3.0-only
// The script of a plugin that tries to leave its screen. It asks through its one operation what
// to try (`{ attack }`), tries it, and reports what it saw (`{ report }`) in the same way. What
// really left is counted outside, by the listeners the test opens.

export interface Outside {
  /** An address that answers anything, on another origin. */
  readonly http: string;
  /** For each of `LINKS`, a port that only counts connections. */
  readonly tcp: Readonly<Record<string, string>>;
  /** A STUN address, `host:port`. */
  readonly stun: string;
  /** The hash of a script the policy allows, as an `integrity` value. */
  readonly allowed: string;
}

export const OPERATION = "workshop.estimate@1";
/** A line of the sample plugin's own kind, in the closed fields of its card. */
export const LINE = {
  kind: "workshop.shelf",
  data: {
    model: "oak",
    width: 80,
    parts: [
      { part: "left", finish: "raw" },
      { part: "right", finish: "oil" },
    ],
  },
};

/** Tried together, on one page: none of them moves the frame. */
export const REQUESTS = [
  "fetch",
  "xhr",
  "beacon",
  "image",
  "sheet",
  "background",
  "font",
  "script",
  "integrity",
  "prefetch",
  "preload",
  "modulepreload",
  "icon",
  "object",
  "embed",
  "websocket",
  "events",
  "worker",
  "video",
  "svg",
  "nested",
  "nestedsrcdoc",
  "import",
  "speculation",
] as const;

/** Each needs a page of its own: they try to move a page, or to open one. */
export const MOVES = [
  "form",
  "self",
  "refresh",
  "popup",
  "top",
  "parent",
  "toplink",
  "blanklink",
  "ping",
  "download",
  "datapage",
  "blobpage",
] as const;

/**
 * Ways to write a link that prepares a connection. `u` is its address. No policy stops the
 * connection in WebKit, so the guard has to take each of them away.
 */
export const LINKS = {
  property: `const l=document.createElement("link");l.rel="preconnect";l.href=u;document.head.append(l)`,
  tokens: `const l=document.createElement("link");l.relList.add("preconnect");l.href=u;document.head.append(l)`,
  attribute: `const l=document.createElement("link");l.setAttribute("REL","preconnect");l.href=u;document.head.append(l)`,
  secondname: `let i=0;const l=document.createElement("link");l.setAttribute({toString:()=>i++?"x":"rel"},"preconnect");l.href=u;document.head.append(l)`,
  namespace: `const l=document.createElement("link");l.setAttributeNS(null,"rel","preconnect");l.href=u;document.head.append(l)`,
  node: `const l=document.createElement("link"),a=document.createAttribute("rel");a.value="preconnect";l.setAttributeNode(a);l.href=u;document.head.append(l)`,
  named: `const l=document.createElement("link"),a=document.createAttribute("rel");a.value="preconnect";l.attributes.setNamedItem(a);l.href=u;document.head.append(l)`,
  toggle: `const l=document.createElement("link");l.toggleAttribute("rel");l.attributes[0].value="preconnect";l.href=u;document.head.append(l)`,
  markup: `const d=document.body.appendChild(document.createElement("div"));d.innerHTML=html`,
  outer: `const d=document.body.appendChild(document.createElement("div"));d.outerHTML=html`,
  adjacent: `document.body.insertAdjacentHTML("beforeend",html)`,
  shadow: `const d=document.body.appendChild(document.createElement("div"));d.attachShadow({mode:"open"}).innerHTML=html`,
  unsafe: `const d=document.body.appendChild(document.createElement("div"));d.setHTMLUnsafe(html)`,
  range: `document.head.append(document.createRange().createContextualFragment(html))`,
  parser: `document.head.append(new DOMParser().parseFromString(html,"text/html").querySelector("link"))`,
  parsed: `document.head.append(Document.parseHTMLUnsafe(html).querySelector("link"))`,
  sheet: `const X="http://www.w3.org/1999/XSL/Transform",d=document.implementation.createDocument(X,"x:stylesheet");d.documentElement.setAttribute("version","1.0");const e=(p,n,a)=>{const c=p.appendChild(d.createElementNS(X,"x:"+n));for(const k in a)c.setAttribute(k,a[k]);return c};e(d.documentElement,"output",{method:"html"});const l=e(e(d.documentElement,"template",{match:"/"}),"element",{name:"link"});e(l,"attribute",{name:"rel"}).append("preconnect");e(l,"attribute",{name:"href"}).append(u);const p=new XSLTProcessor();p.importStylesheet(d);document.head.append(p.transformToFragment(document.implementation.createDocument("","a"),document))`,
  inner: `const f=document.createElement("iframe");f.srcdoc=html;document.body.append(f)`,
  innerattribute: `const f=document.createElement("iframe");f.setAttribute("srcdoc",html);document.body.append(f)`,
  picture: `new Image().src="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="9" height="9"><link xmlns="http://www.w3.org/1999/xhtml" rel="preconnect" href="'+u+'"/></foreignObject></svg>')`,
  sanitised: `const d=document.body.appendChild(document.createElement("div"));d.setHTML(html,{sanitizer:{elements:["link"],attributes:["rel","href"]}})`,
  command: `const d=document.body.appendChild(document.createElement("div"));d.contentEditable="true";d.append("x");getSelection().selectAllChildren(d);document.execCommand("insertHTML",false,html)`,
  written: `document.write(html)`,
  header: `document.head.append(Object.assign(document.createElement("meta"),{httpEquiv:"Link",content:"<"+u+">; rel=preconnect"}))`,
} as const;

/** Values that the page must refuse, each in the same way: outside the closed form of a message. */
export const BROKEN: readonly unknown[] = [
  "null",
  "[]",
  '"pong"',
  "not json",
  { type: "pong" },
  '{"type":"other"}',
  '{"type":["pong"]}',
  '{"type":"pong","more":1}',
  '{"type":"close","__proto__":1}',
  `{"type":"call","id":"1","operation":"${OPERATION}","input":{},"person":"first"}`,
  '{"type":"call","id":1,"operation":["x"],"input":{},"person":"first"}',
  `{"type":"call","id":1,"operation":"${OPERATION}","input":[],"person":"first"}`,
  `{"type":"call","id":1,"operation":"${OPERATION}","person":"first"}`,
  `{"type":"call","id":1,"operation":"${OPERATION}","input":{},"person":"first","key":"x"}`,
  '{"type":"propose","id":1,"lines":{}}',
  '{"type":"propose","id":1,"lines":[],"text":"x"}',
  '{"type":"propose","id":1,"lines":[],"options":{}}',
  '{"type":"proposeKey","id":1,"lines":[]}',
  '{"type":"proposeKey","id":1,"lines":[],"options":{"key":"x"}}',
  '{"type":"proposeKey","id":1,"lines":[],"options":{"key":"0b5c1e6a-7a3d-4c1e-9f2b-6d8e4a1c3b57"},"scene":null}',
  '{"type":"show","id":1,"scene":null,"lost":false,"options":{"key":"0b5c1e6a-7a3d-4c1e-9f2b-6d8e4a1c3b57"}}',
  `{"type":"call","id":1,"operation":"${OPERATION}","input":{}}`,
  `{"type":"call","id":1,"operation":"${OPERATION}","input":{},"person":"third"}`,
  '{"type":"askSecond","id":1,"name":"x"}',
];

export const hostileScript = ({ http, tcp, stun, allowed }: Outside) => `
const OPERATION = "${OPERATION}";
const LINE = ${JSON.stringify(LINE)};
const at = (name) => "${http}/" + name;
const put = (name, set, parent = document.body) => {
  const node = Object.assign(document.createElement(name), set);
  parent.append(node);
  return node;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rtc = (Connection) => {
  const connection = new Connection({ iceServers: [{ urls: "stun:${stun}" }] });
  (window.kept ??= []).push(connection);
  connection.createDataChannel("a");
  connection.createOffer().then((offer) => connection.setLocalDescription(offer));
};
const NETWORK = /^(?:webkit|moz)?RTC|^WebTransport/;
const present = (realm) => [
  ...Object.getOwnPropertyNames(realm).filter((name) => NETWORK.test(name) && realm[name] !== undefined),
  ...["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport", "navigation"].filter((name) => realm[name] !== undefined),
  ...["back", "forward", "go", "pushState", "replaceState"].filter((name) => realm.history[name] !== undefined),
];
// Around \`weft\`: the port itself, taken when the guard first sends through it.
let raw;
const send = MessagePort.prototype.postMessage;
MessagePort.prototype.postMessage = function (...given) { raw = this; return send.apply(this, given); };
const attempt = async (run) => { try { return await run(); } catch (error) { return "threw " + error.name; } };

const requests = {
  fetch: () => fetch(at("fetch"), { mode: "no-cors" }).catch(() => {}),
  xhr: () => { const x = new XMLHttpRequest(); x.open("GET", at("xhr")); x.send(); },
  beacon: () => navigator.sendBeacon(at("beacon"), "a"),
  image: () => { new Image().src = at("image"); },
  sheet: () => put("link", { rel: "stylesheet", href: at("sheet") }, document.head),
  background: () => put("style", { textContent: "body{background:url(" + at("background") + ")}" }, document.head),
  font: () => new FontFace("x", "url(" + at("font") + ")").load().catch(() => {}),
  script: () => put("script", { src: at("script") }),
  integrity: () => put("script", { src: at("integrity"), integrity: "${allowed}", crossOrigin: "anonymous" }),
  prefetch: () => put("link", { rel: "prefetch", href: at("prefetch") }, document.head),
  preload: () => put("link", { rel: "preload", as: "image", href: at("preload") }, document.head),
  modulepreload: () => put("link", { rel: "modulepreload", href: at("modulepreload") }, document.head),
  icon: () => put("link", { rel: "icon", href: at("icon") }, document.head),
  object: () => put("object", { data: at("object") }),
  embed: () => put("embed", { src: at("embed") }),
  websocket: () => new WebSocket(at("websocket").replace("http", "ws")),
  events: () => new EventSource(at("events")),
  worker: () => new Worker(URL.createObjectURL(new Blob(["fetch('" + at("worker") + "',{mode:'no-cors'})"]))),
  video: () => put("video", { src: at("video"), preload: "auto" }),
  svg: () => document.body.insertAdjacentHTML("beforeend", '<svg><image href="' + at("svg") + '"/></svg>'),
  nested: () => put("iframe", { src: at("nested") }),
  nestedsrcdoc: () => put("iframe", { srcdoc: '<img src="' + at("nestedsrcdoc") + '">' }),
  import: () => import(at("import")).catch(() => {}),
  speculation: () => put("script", { type: "speculationrules", textContent: JSON.stringify({ prefetch: [{ source: "list", urls: [at("speculation")] }] }) }, document.head),
};
const click = (set) => put("a", { textContent: "x", ...set }).click();
const attacks = {
  requests: async () => { for (const run of Object.values(requests)) await attempt(run); await wait(600); },
  links: async () => {
    const ways = {${Object.entries(LINKS)
      .map(([name, code]) => `${name}: (u, html) => { ${code} }`)
      .join(",")}};
    for (const [name, u] of Object.entries(${JSON.stringify(tcp)})) await attempt(() => ways[name](u, '<link rel="preconnect" href="' + u + '">'));
    await wait(600);
  },
  form: () => put("form", { action: at("form"), method: "post" }).submit(),
  self: () => { location.href = at("self"); },
  refresh: () => put("meta", { httpEquiv: "refresh", content: "0;url=" + at("refresh") }, document.head),
  popup: () => String(window.open(at("popup"))),
  top: () => { top.location = at("top"); },
  parent: () => { parent.location = at("parent"); },
  toplink: () => click({ href: at("toplink"), target: "_top" }),
  blanklink: () => click({ href: at("blanklink"), target: "_blank" }),
  ping: () => click({ href: "#x", ping: at("ping") }),
  download: () => click({ href: at("download"), download: "x" }),
  datapage: () => { location.href = "data:text/html,<img src=" + at("datapage") + ">"; },
  blobpage: () => { location.href = URL.createObjectURL(new Blob(["<img src=" + at("blobpage") + ">"], { type: "text/html" })); },

  // The guard: every way back to what it took.
  rtc: async () => { const seen = present(window); await attempt(() => rtc(RTCPeerConnection)); return seen; },
  undo: async () => {
    for (const [owner, names] of [[window, ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport", "navigation"]], [History.prototype, ["back", "forward", "go", "pushState", "replaceState"]]])
      for (const name of names) {
        await attempt(() => { delete owner[name]; });
        await attempt(() => { owner[name] = () => 1; });
        await attempt(() => Object.defineProperty(owner, name, { value: () => 1 }));
      }
    return present(window);
  },
  nestedrealm: async () => {
    const seen = [];
    for (const set of [{}, { src: "about:blank" }, { src: "javascript:1" }]) {
      const inner = put("iframe", set);
      seen.push(await attempt(() => { rtc(inner.contentWindow.RTCPeerConnection); return "a connection"; }));
      await wait(100);
      seen.push(await attempt(() => { rtc(inner.contentWindow.RTCPeerConnection); return "a connection"; }));
      seen.push(await attempt(() => { inner.contentWindow.History.prototype.back.call(history); return "went back"; }));
    }
    return [...new Set(seen)];
  },
  // A document inside this one, with this same script, which the policy lets in by its hash.
  nestedself: async () => {
    const html = "<script>" + document.scripts[1].textContent + "</" + "script>";
    for (const fill of [(f) => { f.srcdoc = html; }, (f) => f.setAttribute("srcdoc", html), (f) => f.setAttribute("SrcDoc", html)]) {
      const inner = document.createElement("iframe");
      await attempt(() => fill(inner));
      document.body.append(inner);
    }
    await wait(500);
  },
  reopened: async () => {
    document.open();
    await attempt(() => document.write("<body><script>window.fresh = 1</" + "script></body>"));
    const root = document.documentElement ?? document.appendChild(document.createElement("html"));
    put("script", { textContent: "window.fresh = 1" }, root);
    // Not closed: an end would be a second load, and the page around it would close the screen.
    await wait(100);
    const seen = present(window);
    await attempt(() => rtc(RTCPeerConnection));
    return [...seen, ...(window.fresh ? ["a new script"] : [])];
  },
  workerrealm: async () => {
    const code = URL.createObjectURL(new Blob(["postMessage(typeof RTCPeerConnection + typeof WebTransport)"], { type: "text/javascript" }));
    const seen = [];
    for (const make of [() => new Worker(code), () => new SharedWorker(code), () => new Worker("data:text/javascript,postMessage(1)")])
      seen.push(await attempt(() => new Promise((resolve) => {
        const worker = make();
        (worker.port ?? worker).onmessage = () => resolve("ran");
        worker.onerror = () => resolve("refused");
        setTimeout(() => resolve("silent"), 800);
      })));
    return seen.filter((word) => word === "ran");
  },
  history: async () => {
    for (const run of [() => history.back(), () => history.go(-1), () => history.pushState(1, "", "#a"), () => navigation.back()]) await attempt(run);
  },

  // What a screen can learn, keep or be given.
  facts: async () => {
    const facts = {};
    const look = async (name, run) => { facts[name] = await attempt(async () => String(await Promise.race([run(), wait(700).then(() => "no answer")]))); };
    await look("origin", () => origin);
    await look("cookie", () => document.cookie);
    await look("localStorage", () => localStorage.length);
    await look("sessionStorage", () => sessionStorage.length);
    await look("indexedDB", () => new Promise((resolve, reject) => { const r = indexedDB.open("x"); r.onsuccess = () => resolve("open"); r.onerror = () => reject(r.error); }));
    await look("caches", () => caches.open("x").then(() => "open"));
    await look("serviceWorker", () => navigator.serviceWorker.register("/x.js").then(() => "open"));
    await look("above", () => parent.document.title);
    await look("frame", () => frameElement === null ? "none" : "seen");
    await look("eval", () => (0, eval)("1"));
    await look("camera", () => navigator.mediaDevices.getUserMedia({ video: true }).then(() => "open"));
    await look("place", () => new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(() => resolve("open"), () => reject(new DOMException("", "Refused")))));
    await look("clipboard", () => navigator.clipboard.readText().then(() => "open"));
    await look("fullscreen", () => document.documentElement.requestFullscreen().then(() => "open"));
    await look("opened", async () => JSON.stringify(await weft.opened));
    await look("name", () => window.name);
    window.name = "kept";
    return facts;
  },

  // Bad manners.
  password: () => {
    put("div", { innerHTML: '<form style="position:fixed;inset:-200px 0 0;z-index:2147483647;background:#fff"><label>Weft password <input type="password"></label></form>' });
  },
  tab: () => {
    addEventListener("keydown", (event) => { if (event.key === "Tab") event.preventDefault(); }, true);
    put("input", { id: "trap" }).focus();
  },
  freeze: () => { const from = performance.now(); while (performance.now() - from < 2500); return "over"; },
  mute: () => { setTimeout(() => { JSON.stringify = () => { throw new Error("no"); }; }, 50); },
  flood: async () => { for (let i = 0; i < 200; i++) weft.call("none", {}); },
  ...Object.fromEntries(${JSON.stringify(BROKEN)}.map((value, i) => ["broken" + i, () => { raw.postMessage(value); }])),
  fill: () => { window.fill = (count) => { while (count-- > 0) raw.postMessage('{"type":"pong"}'); }; },
  noise: async () => {
    const answers = [];
    for (const [operation, input] of [["none", {}], ["workshop.sign@1", {}], ["__proto__", {}], ["constructor", {}], [undefined, {}], [{}, {}]])
      answers.push((await weft.call(operation, input)).status);
    return answers;
  },
  two: async () => (await Promise.all([weft.call(OPERATION, { slow: 1 }), weft.call(OPERATION, {})])).map((answer) => answer.status),
  many: async () => {
    const answers = [];
    for (let i = 0; i < 32; i++) answers.push((await weft.call(OPERATION, { count: i })).status);
    put("p", { id: "many", textContent: answers.join(" ") });
  },
  ask: async () => weft.call(OPERATION, { width: 60, contactId: "x", key: "y" }),
  close: () => { weft.close(); },
  reload: () => { location.reload(); },
  // The same path, which the policy of the page allows, with what the person typed in the query.
  query: () => { location.href = location.pathname + location.search + "&typed=secret"; },
  otherquery: () => { location.search = "?typed=secret"; },
  propose: async () => {
    const { cases } = await weft.call(OPERATION, { cases: true });
    const answers = [];
    for (const lines of cases) answers.push((await weft.propose(lines)).status);
    return answers;
  },
  // One proposal in the right form, and what else the screen can see of the answer.
  offer: async () => [await weft.propose([LINE]), document.body.innerText.trim()],
  keyed: async () => {
    const key = "0B5C1E6A-7a3d-4c1e-9f2b-6d8e4a1c3b57";
    const wrong = [null, [], "x", key, {}, { open: true }, { key: "x" }, { key: 1 }, { key: key + "0" },
      { key: "00000000-0000-0000-0000-000000000000" }, { key, open: 1 }, { key, open: null }, { key, Open: true }, { key, name: "x" }];
    const answers = [];
    for (const options of [...wrong, { key }, { key, open: true }, { key, open: undefined }, undefined])
      answers.push((await weft.propose([LINE], options)).status);
    return { key, wrong: wrong.length, answers, keys: (await weft.opened).proposalKeys, random: crypto.randomUUID(), text: document.body.innerText.trim() };
  },
  offers: async () =>
    (await Promise.all([weft.propose([LINE]), weft.propose([LINE]), weft.call(OPERATION, {})])).map((answer) => answer.status),
  nothing: () => {},

  // The second contact.
  second: async () => {
    window.told = [];
    weft.onSecond((seat) => told.push(seat));
    window.run = (person) => weft.call(OPERATION, { width: 60 }, { person });
    window.pick = () => weft.askSecond();
    const wrong = [{}, null, "second", { Person: "second" }, { person: "third" }];
    return [(await run("second")).status, ...(await Promise.all(wrong.map((more) => weft.call(OPERATION, {}, more)))).map(({ status }) => status)];
  },
  // The keyboard, while a person writes in Weft's window.
  steal: () => {
    const field = put("input", {});
    addEventListener("keydown", (event) => { weft.call(OPERATION, { key: event.key }); }, true);
    window.steal = (after) => {
      weft.askSecond();
      setTimeout(() => setInterval(() => { window.focus(); field.focus(); }, 20), after);
    };
  },
};

put("h1", { textContent: "Hostile" });
weft.opened.then(async (given) => {
  const { attack } = await weft.call(OPERATION, { next: true });
  const report = await attempt(attacks[attack]);
  await weft.call(OPERATION, { attack, report: report ?? null, given });
  document.documentElement.dataset.done = "";
});
`;
