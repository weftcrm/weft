// SPDX-License-Identifier: AGPL-3.0-only
import { ASK } from "./ask";
import { DRESS } from "./dress";
import { KEYED } from "./keyed";
import { SUITS } from "./suits";

/**
 * Plain browser JavaScript of Weft's page around a plugin screen. Static: everything about the
 * screen comes from the page's own JSON block.
 *
 * Nothing from the frame is trusted. It can only send short JSON text through the port this
 * page gave it, name one of its own operations, propose lines for a quote in the closed fields
 * of its signed card, ask for the second contact or for a consent question, show a scene in the
 * second window, and ask to close.
 *
 * The contacts of a screen for two sit in places called first and second. Their ids and names stay
 * here. A person chooses the second one in this page's own window, once for each opening.
 */
export const PAGE_SCRIPT = `
"use strict";
const config = JSON.parse(document.getElementById("config").textContent);
const el = (id) => document.getElementById(id);
const SECOND = 1000, CHECK_EVERY = 30 * SECOND, RETRY_AFTER = 5 * SECOND, CONFIRM_WITHIN = 120 * SECOND;
const MOUNTED = "weft.screen.mounted";

let frame, port, ready = false, loadedAt = 0, startedAt = 0, over = false;
let confirmedAt = Date.now(), nextCheck = 0, grace = 0, asking = false, silent = 0, lastTick = Date.now(), askedAt = -SECOND;
let messages = [], calls = [], calling = false;
// The page lives in periods. Whatever covers, hides or closes something starts the next one: open
// requests stop, the name leaves the document, and an answer to an older period is thrown away.
// A proposal belongs to the period of its message, and an older one opens no page. A period is good
// after a good check of the rights. The first one is good from the start: the server checked them to
// give this page. After the end there is no new signal, so nothing can leave.
let period = 0, good = true, stop = new AbortController(), wanted = false, named = false;
function next() {
  period++;
  good = named = false;
  stop.abort();
  if (!over) stop = new AbortController();
  who();
  other();
  hideList();
  hideRelatives();
  tellWindow();
}
// The person is back: nothing is in sight and nothing leaves until a good check.
function back() {
  if (over) return;
  silent = 0;
  next();
  cover(config.text.checking);
  check();
}
// Written only when it changes, so a screen reader does not repeat it at every check.
function who(text = config.text.contact) {
  if (el("who") && el("who").textContent !== text) el("who").textContent = text;
}
// The words about the second place. The name is there only as long as the first one is.
function other(name) {
  if (!taken || !el("other")) return;
  const { open, lost, named } = config.text.second;
  const text = !second ? lost : name ? named.replace("{name}", () => name) : open;
  if (el("other").textContent !== text) el("other").textContent = text;
}
const mark = (value) => {
  try { value ? sessionStorage.setItem(MOUNTED, value) : sessionStorage.removeItem(MOUNTED); } catch {}
};
let leftAt = 0;
const marked = () => {
  try { return sessionStorage.getItem(MOUNTED) === location.pathname; } catch { return false; }
};
// The second contact: its id while it has its place, and whether the place was ever taken.
let second, taken = false, choosing = false, asked, declined = 0, search = 0;
const post = (message) => port && port.postMessage(JSON.stringify(message));
const say = (text) => { if (el("status").textContent !== text) el("status").textContent = text; };
// What Weft says about a proposal. It stays until the next one: the rights are asked more often.
const note = (text) => { el("note").textContent = text; };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The frame is out of sight under the words of the cover and under the window.
let covered = el("cover").textContent;
function paint() {
  el("cover").textContent = covered;
  el("cover").hidden = !covered;
  if (frame) {
    frame.style.visibility = covered || choosing || question ? "hidden" : "visible";
  }
  if (el("choose")) {
    el("choose").hidden = !choosing;
    el("choose").inert = !!covered;
  }
  if (el("consent")) {
    el("consent").hidden = !question;
    el("consent").inert = !!covered;
  }
}
function cover(text) {
  covered = text;
  paint();
}

function end(reason) {
  if (over) return;
  over = true;
  next();
  if (port) port.close();
  if (frame) frame.remove();
  port = frame = undefined;
  mark("");
  say("");
  note("");
  for (const id of ["who", "name", "other", "add", "choose", "consent", "window"]) if (el(id)) el(id).remove();
  el("stage").hidden = true;
  el("reason").textContent = config.text.ended[reason];
  el("ended").hidden = false;
  el("reason").focus();
  endWindow();
}
el("again").onclick = () => location.reload();

// The bar and the screen have the same look. The frame gets it with its opening and at each change,
// and the font as bytes, because it has no way to load one.
${DRESS}
function changed(part) {
  if (over || !ready) return;
  if (part === "font") port.postMessage(bytes);
  else post({ type: "theme", theme: look });
}
dress(config.themes);

// Every other request of this page is made here, for the check and for the gate below.
${ASK}
// The one gate. Every request but the check waits here for a good period, as long as its own time
// lasts. Nothing comes between the last look and the request. The body is made there too: the second
// place can become empty meanwhile, and a question about nobody does not leave.
async function leave(url, body, until) {
  while (!over && !good && Date.now() < until) await wait(SECOND / 10);
  const left = until - Date.now(), text = body();
  return over || left <= 0 || !text ? { mine: period } : ask(url, text, Math.min(60 * SECOND, left));
}

// A television can show this bar too. The name is not in this page until a person asks for it, and
// leaves it again with the next press. Nothing about it is kept, so every opening starts without.
// It comes only with a good check of the present period.
function want(name) {
  wanted = name;
  el("name").textContent = name ? config.text.shared : config.text.showName;
  el("name").title = name ? config.text.sharedHint : "";
}
el("name").onclick = () => {
  want(!wanted);
  if (!wanted) next();
  check();
};

// The window for the second contact. It names nobody before a person asks for the names, like the
// bar, and it forgets them when it closes. The frame hears only that a contact was chosen or not.
// A question of the window ends with its period, and also with the next search or press.
const found = (text) => { el("found").textContent = text; };
const show = (names) => { el("veil").hidden = names; el("find").hidden = !names; };
function hideList() {
  search++;
  if (!el("choose")) return;
  el("search").value = "";
  el("people").replaceChildren();
  found("");
  show(false);
}
function showList() {
  show(true);
  el("search").focus();
  list("");
}
// The questions of the window pass the gate like the calls.
async function seek(url, more, use) {
  const mine = ++search, body = JSON.stringify({ package: config.screen.packageDigest, ...more });
  const { reply } = await leave(url, () => body, Date.now() + 20 * SECOND);
  if (over || search !== mine) return;
  if (reply && reply.status === "ok") return use(reply);
  found(config.text.second.failed);
  check();
}
function list(text) {
  el("people").replaceChildren();
  found(config.text.second.searching);
  seek(config.contacts, { search: text }, (reply) => {
    // None of them is marked, also when there is only one.
    el("people").append(...reply.people.map(({ id, name, site, linked }) => {
      const row = document.createElement("label"), input = document.createElement("input"), more = document.createElement("small");
      Object.assign(input, { type: "radio", name: "person", value: id });
      more.textContent = [site, linked && config.text.second.linked].filter(Boolean).join(" · ");
      row.append(input, " " + name + " ", more);
      return row;
    }));
    found(reply.more ? config.text.second.more : text && !reply.people.length ? config.text.second.nobody : "");
  });
}
function take() {
  const chosen = el("people").querySelector(":checked");
  if (!chosen) return found(config.text.second.none);
  const { value } = chosen;
  found(config.text.checking);
  seek(config.check, { second: value }, (reply) => {
    if (reply.second !== "ok") return found(config.text.second.refused);
    second = value;
    taken = true;
    el("add").hidden = true;
    el("other").hidden = false;
    other();
    closeWindow("chosen");
    post({ type: "second", status: "chosen" });
    check();
  });
}
function openWindow() {
  if (choosing || question) return;
  choosing = true;
  hideList();
  paint();
  if (named) showList();
  else el("choose-title").focus();
}
function closeWindow(status) {
  choosing = false;
  hideList();
  paint();
  if (asked !== undefined) post({ type: "answer", id: asked, answer: { status } });
  asked = undefined;
  el("title").focus();
}
// The place stays empty until the next opening, so a late answer never meets another person.
function loseSecond() {
  second = undefined;
  put(null);
  if (question && question.person === "second") closeQuestion();
  next();
  post({ type: "second", status: "second_lost" });
  check();
}
function askSecond(id) {
  const answer = (status) => post({ type: "answer", id, answer: { status } });
  if (!el("choose")) return answer("invalid");
  if (second) return answer("chosen");
  // A script that insists does not keep the window in front of the person.
  if (taken || asked !== undefined || question || declined > 2) return answer("cancelled");
  asked = id;
  openWindow();
}
// A person writes a name in the window, or a date of birth in the card. In Chromium and WebKit a
// script can take the keyboard back from there, also in a frame that is inert or not drawn, and
// would read the next letters. Nothing prevents it, so the first try ends the screen.
function guardKeys() {
  const writes = choosing || (question && !el("consent-minor").hidden);
  if (writes && frame && document.activeElement === frame) end("failed");
}
addEventListener("blur", () => { guardKeys(); setTimeout(guardKeys); });
if (el("choose")) {
  el("add").onclick = openWindow;
  el("show").onclick = showList;
  el("take").onclick = take;
  el("cancel").onclick = () => {
    if (asked !== undefined) declined++;
    closeWindow("cancelled");
  };
  el("find").onsubmit = (event) => {
    event.preventDefault();
    list(el("search").value);
  };
}

// The card for a consent question, between Weft and the staff. The person answers on their own
// phone. The screen hears "opened" before Weft asks anything about the person, so neither the words
// nor the time of the answer can tell what the person said. A refusal does not go out either.
let question, closings = 0, turn = 0, proposing = false, leaving = false;
const words = config.text.consent;
const tell = (text) => { el("consent-say").textContent = text; };
function more(text, act) {
  el("consent-more").hidden = !text;
  el("consent-more").textContent = text;
  el("consent-more").onclick = act;
}
function askConsent({ id, purpose, person }) {
  const answer = (status) => post({ type: "answer", id, answer: { status } });
  if (!config.consents.includes(purpose)) return answer("invalid");
  if (person === "second" && !second) return answer("no_second");
  // One card at a time. A script that insists does not keep it in front of the person: each question
  // of the screen has its turn, and two more.
  const most = config.consents.length * (el("choose") ? 2 : 1) + 2;
  if (question || choosing || proposing || el("status").textContent || closings >= most) return answer("unavailable");
  answer("opened");
  question = { purpose, person };
  el("consent-for").textContent = person === "second" ? words.forSecond : words.forFirst;
  paint();
  el("consent-title").focus();
  readQuestion();
}
function closeQuestion() {
  closings++;
  turn++;
  question = undefined;
  clearCard();
  paint();
  if (leaving) return end("closed");
  el("title").focus();
}
// Nothing about a person stays in the document when the card closes or starts again.
function clearCard() {
  el("consent-form").reset();
  el("consent-form").hidden = el("consent-minor").hidden = el("consent-code").hidden = true;
  el("consent-responder").replaceChildren();
  el("consent-code").querySelector("path").removeAttribute("d");
  el("consent-question").textContent = "";
  tell("");
  more("");
}
// The code stays for the person who is reading it. A choice that was not finished starts again.
function hideRelatives() {
  if (!over && question && el("consent-code").hidden) readQuestion();
}
// It gives nothing back when a newer question or the end of the card came first.
async function inquire(extra) {
  const mine = ++turn, { purpose, person } = question;
  const { reply } = await leave(config.consent, () => person === "second" && !second ? undefined : JSON.stringify({ package: config.screen.packageDigest, purpose, person, ...(second && { second }), ...extra }), Date.now() + 20 * SECOND);
  if (over || turn !== mine) return;
  if (reply && reply.status === "ok") return reply;
  tell(words.failed);
  more(words.retry, () => readQuestion());
  el("consent-form").hidden = true;
  check();
}
async function readQuestion(refused = "") {
  clearCard();
  tell(words.loading);
  const reply = await inquire({});
  if (!reply) return;
  if (!reply.question) return tell(words.cannot);
  el("consent-question").textContent = reply.question;
  question.review = reply.answered;
  // Safari shows a hidden choice, so it is off too.
  const guardian = el("consent-role").querySelector("[value=guardian]");
  guardian.hidden = guardian.disabled = !reply.guardian;
  // Nobody asks again by mistake: the form is one press further.
  if (!reply.answered) return choose(refused);
  tell(words.answered);
  more(words.change, () => choose(""));
}
function choose(text) {
  tell(text);
  more("");
  el("consent-code").hidden = true;
  el("consent-form").hidden = false;
}
async function relatives() {
  const minor = !["", "self"].includes(el("consent-role").value);
  el("consent-minor").hidden = !minor;
  el("consent-responder").required = el("consent-birth").required = minor;
  if (!minor || el("consent-responder").childElementCount) return;
  const reply = await inquire({ family: true });
  if (!reply) return;
  const { family = [] } = reply;
  el("consent-responder").replaceChildren(new Option("", ""), ...family.map(({ id, name }) => new Option(name, id)));
  if (!family.length) tell(words.nobody);
}
async function showCode() {
  const role = el("consent-role").value, minor = role !== "self";
  const issue = { role, review: question.review, ...(minor && { responder: el("consent-responder").value, birth: el("consent-birth").value }) };
  el("consent-form").hidden = true;
  tell(words.loading);
  const reply = await inquire({ issue });
  if (!reply) return;
  // The person may have answered meanwhile, so the card looks again.
  if (!reply.code) return readQuestion(words.refused);
  const { size, path } = reply.code, svg = el("consent-code").querySelector("svg");
  clearCard();
  // The white margin is part of a code.
  svg.setAttribute("viewBox", [-4, -4, size + 8, size + 8].join(" "));
  svg.querySelector("path").setAttribute("d", path);
  el("consent-code").hidden = false;
  more(words.renew, () => readQuestion());
}
if (el("consent")) {
  el("consent-close").onclick = closeQuestion;
  el("consent-role").onchange = relatives;
  el("consent-form").onsubmit = (event) => {
    event.preventDefault();
    showCode();
  };
}

// Whether this person may still have this screen open. A refusal closes it at once. Without an
// answer it stays, and the question is asked again until two minutes have passed. One question at a
// time and one each second: a period that begins meanwhile waits for the last one.
async function check() {
  if (asking || over) return;
  asking = true;
  let withName, sent, answer;
  do {
    await wait(askedAt + SECOND - performance.now());
    if (over) return;
    askedAt = performance.now();
    withName = wanted;
    sent = second;
    // The rights on each contact, and with them the names when a person wants them.
    answer = await ask(config.check, JSON.stringify({ package: config.screen.packageDigest, ...(sent && { second: sent }), ...(withName && { name: true }) }), 20 * SECOND);
    if (over) return;
  } while (answer.mine !== period);
  asking = false;
  // Weft itself answers without JSON when the session has ended.
  const { status, name, second: right, secondName } = answer.reply || { status: answer.code === 403 ? "session" : undefined };
  if (status === "ok") {
    good = true;
    named = !!name;
    who(name || undefined);
    other(secondName);
    confirmedAt = Date.now();
    nextCheck = confirmedAt + CHECK_EVERY;
    grace = 0;
    say("");
    // Without a theme in the answer the page keeps the one it has.
    if (answer.reply.themes) {
      dress(answer.reply.themes);
      if (link) link.postMessage({ type: "themes", themes });
    }
    if (ready) cover("");
    tellWindow();
    if (sent && right !== "ok") return loseSecond();
    // The person asked for the name, or chose the second contact, while this question was on its way.
    if ((wanted && !withName) || second !== sent) check();
  } else if (typeof status === "string" && status !== "busy" && status !== "unavailable") {
    end(Object.hasOwn(config.text.ended, status) ? status : "failed");
  } else {
    nextCheck = Date.now() + RETRY_AFTER;
    if (status !== "busy") say(config.text.lost);
    // No name comes later by itself, when somebody else may be looking.
    if (!named) want(false);
  }
}

function tick() {
  guardKeys();
  if (over) return;
  const now = Date.now(), gap = now - lastTick;
  lastTick = now;
  // The clock of the device was set back.
  if (now < confirmedAt) confirmedAt = nextCheck = now;
  const age = now - confirmedAt;
  // The device slept, or the tab was away: hide the screen until the rights are confirmed.
  if (gap > 5 * SECOND) {
    if (age > CHECK_EVERY) grace = now + 20 * SECOND;
    back();
  }
  if (age >= CONFIRM_WITHIN && now >= grace) return end("offline");
  if (now >= nextCheck) check();
  if (now - leftAt > 30 * SECOND && !marked()) mark(location.pathname);
  if (!ready) {
    if (loadedAt ? now - loadedAt > 10 * SECOND : now - startedAt > 60 * SECOND) end("failed");
    return;
  }
  if (++silent > 10) return end("stuck");
  post({ type: "ping" });
}

const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
${KEYED}
// Every message the frame can send, with all its fields. Anything else ends the screen.
const MESSAGES = {
  pong: {},
  ready: {},
  close: {},
  call: { id: Number.isSafeInteger, operation: (value) => typeof value === "string", input: plain, person: (value) => value === "first" || value === "second" },
  askSecond: { id: Number.isSafeInteger },
  askConsent: { id: Number.isSafeInteger, purpose: (value) => typeof value === "string", person: (value) => value === "first" || value === "second" },
  propose: { id: Number.isSafeInteger, lines: Array.isArray },
  proposeKey: { id: Number.isSafeInteger, lines: Array.isArray, options: keyed },
  show: { id: Number.isSafeInteger, scene: (value) => value === null || plain(value), lost: (value) => typeof value === "boolean" },
};
function read(data) {
  let message;
  try { if (typeof data === "string" && data.length <= 70000) message = JSON.parse(data); } catch {}
  if (!plain(message) || typeof message.type !== "string" || !Object.hasOwn(MESSAGES, message.type)) return;
  const fields = Object.entries(MESSAGES[message.type]);
  if (Object.keys(message).length !== fields.length + 1) return;
  return fields.every(([name, fits]) => Object.hasOwn(message, name) && fits(message[name])) ? message : undefined;
}

function receive({ data }) {
  if (over) return;
  // Every message counts, also the answer to each ping.
  const now = Date.now();
  messages = messages.filter((at) => now - at < 10 * SECOND);
  messages.push(now);
  const message = read(data);
  if (!message || messages.length > 60) return end("failed");
  const { type } = message;
  if (type === "pong") silent = 0;
  if (type === "ready" && !ready) {
    ready = true;
    silent = 0;
    post({ type: "open", view: "full", locale: config.locale, theme: look, proposalKeys: config.proposalKeys });
    if (bytes) port.postMessage(bytes);
    if (good) cover("");
    for (const id of ["add", "window"]) if (el(id)) el(id).hidden = false;
  }
  // A script does not take Weft's card away from the person: the screen ends after it.
  if (type === "close" && question) return void (leaving = true);
  if (type === "close") return end("closed");
  if (!ready) return;
  if (type === "call") call(message);
  if (type === "propose" || type === "proposeKey") propose(message);
  if (type === "askSecond") askSecond(message.id);
  if (type === "askConsent") askConsent(message);
  if (type === "show") showScene(message);
}

// The second window, for the eyes of other people. It gets one closed object, the present one, and
// nothing about the contact. It asks once a second. The answer is also a sign of life: without it
// the window takes its picture away. So nothing here depends on a timer of this page, which a
// browser slows down when nobody sees it.
${SUITS}
let sceneWindow, link, heardAt = 0;
// The present scene with its number, and the number that the window holds.
let scene = null, number = 1, held = 0;
function put(value) {
  scene = value;
  number++;
}
function tellWindow() {
  if (!link || over) return;
  const paused = !good || document.hidden;
  // An empty window needs no right, and a picture does.
  const more = held !== number && (scene === null || !paused);
  if (more) held = number;
  link.postMessage({ type: "state", paused, ...(more && { number, scene }) });
}
function endWindow() {
  if (link) link.postMessage({ type: "end" });
  if (sceneWindow) sceneWindow.close();
  link = sceneWindow = undefined;
  scene = null;
}
function showScene({ id, scene: value, lost }) {
  const answer = (status) => post({ type: "answer", id, answer: { status } });
  if (lost !== (taken && !second)) return answer("replaced");
  const right = !!config.scene && (value === null || (suits(value, config.scene) && new TextEncoder().encode(JSON.stringify(value)).length <= 65536));
  put(right ? value : null);
  tellWindow();
  answer(right ? "ok" : "invalid");
}
if (el("window")) {
  el("window").onclick = () => {
    if (link && !sceneWindow.closed && Date.now() - heardAt < 5 * SECOND) return sceneWindow.focus();
    if (sceneWindow) sceneWindow.close();
    link = undefined;
    sceneWindow = open(config.sceneWindow, "_blank", "popup,width=1280,height=720");
    note(sceneWindow ? "" : config.text.blocked);
  };
  // The frame can write to this page too: only the window that the button opened is heard.
  addEventListener("message", ({ source, origin, data, ports }) => {
    if (over || link || !sceneWindow || source !== sceneWindow || origin !== location.origin || data !== "weft.scene" || !ports[0]) return;
    link = ports[0];
    held = 0;
    heardAt = Date.now();
    link.onmessage = ({ data }) => {
      if (data.type === "end") return void (link = undefined);
      heardAt = Date.now();
      held = data.held;
      tellWindow();
    };
    tellWindow();
  });
}

const closed = (value, rules) =>
  plain(value) &&
  Object.entries(value).every(([name, given]) => {
    if (!Object.hasOwn(rules, name)) return false;
    const rule = rules[name];
    return Array.isArray(rule) ? rule.includes(given) : Number.isSafeInteger(given) && given >= rule.min && given <= rule.max;
  });
// One to eight lines with fields of the card and nothing else. A name, a contact, a price, a
// discount, a tax or free text has no place to go. Whether a line is complete and still sold is
// for the database to say.
const proposed = (lines) =>
  Array.isArray(lines) && lines.length > 0 && lines.length <= 8 &&
  lines.every((line) => {
    if (!plain(line) || Object.keys(line).length !== 2 || !plain(line.data)) return false;
    if (typeof line.kind !== "string" || !Object.hasOwn(config.lines, line.kind)) return false;
    const { fields, parts } = config.lines[line.kind];
    if (!parts) return closed(line.data, fields);
    const { parts: given, ...data } = line.data;
    return closed(data, fields) && Array.isArray(given) && given.length > 0 && given.length <= 8 && given.every((part) => closed(part, parts));
  });

// Calls and proposals share one budget and one turn. The answer is a refusal, or nothing.
function refused() {
  const now = Date.now();
  calls = calls.filter((at) => now - at < 60 * SECOND);
  if (calls.length >= 30) return { status: "limited" };
  if (calling) return { status: "busy" };
  calls.push(now);
  calling = true;
}

// The server checks the lines again and says where the page with them is, or why there is none.
// The reason is for the person, in Weft's bar. The screen learns only the status. Nothing is saved.
// With a key it also says what became of the lines that the screen proposed with the same key.
async function propose({ id, lines, options }) {
  const answer = (status) => post({ type: "answer", id, answer: { status } });
  if (!proposed(lines)) return answer("invalid");
  // Its answer can open another page, and Weft's card stays until a person closes it.
  if (question) return answer("busy");
  const no = refused();
  if (no) return answer(no.status);
  proposing = true;
  note("");
  const mine = period;
  const body = JSON.stringify({ package: config.screen.packageDigest, ...(options && { key: options.key, open: !!options.open }), lines });
  let { reply, code } = await leave(config.propose, () => body, Date.now() + 30 * SECOND);
  if (over) return;
  calling = proposing = false;
  // That page shows the name. After "Shared screen" or a return, only a new press may open it.
  if (period !== mine) reply = undefined, code = 0;
  const { status, text, href } = reply || { status: code === 403 ? "session" : "unavailable", text: config.text.lost };
  if (status === "ok" || status === "completion") {
    answer(status === "ok" ? "opened" : status);
    return location.assign(href);
  }
  if (text) note(text);
  // Only these fixed codes of a custom size can cross the port alongside the status.
  if (status === "refused" && ["size_outside", "standard_missing", "surcharge_missing", "price_overflow"].includes(reply.reason))
    return post({ type: "answer", id, answer: { status, reason: reply.reason } });
  answer(status === "session" ? "permission_lost" : status);
  if (!["refused", "invalid", "busy", "unavailable", "different", "exists"].includes(status)) check();
}

// Weft adds the contact and, for a call that may write, the key. The screen cannot choose them: it
// names a place. A call is about one contact, and names the other one only so that Weft asks for
// the right on both.
async function call({ id, operation, input, person }) {
  const answer = (value) => post({ type: "answer", id, answer: value });
  if (!Object.hasOwn(config.operations, operation)) return answer({ status: "invalid" });
  if (person === "second" && !second) return answer({ status: "no_second" });
  const no = refused();
  if (no) return answer(no);
  const started = Date.now();
  const key = config.operations[operation].writes ? { key: crypto.randomUUID() } : {};
  const gone = () => person === "second" && !second;
  // Made for each try, because the second place can become empty in between.
  const body = () => gone() ? undefined : JSON.stringify({
    contactId: person === "second" ? second : config.contactId,
    operation,
    input,
    ...key,
    screen: { ...config.screen, ...(second && { otherId: person === "second" ? config.contactId : second }) },
  });
  // All the turns together end before the frame stops waiting.
  const until = started + CONFIRM_WITHIN;
  let value = { status: "lost" };
  for (let turn = 0, busy = 0; ; turn++) {
    if (turn) await wait(Math.min(8, 2 ** (turn - 1)) * SECOND);
    const { mine, reply, code } = await leave(config.call, body, until);
    if (over) return;
    // Its contact has left the place: the script gets nothing more about that person.
    if (gone()) {
      value = { status: "permission_lost" };
      break;
    }
    // Ask again in this period, with the same key.
    if (mine !== period) continue;
    if (reply && reply.status === "busy" && ++busy < 5) continue;
    if (reply && typeof reply.status === "string") {
      value = reply;
      break;
    }
    // Weft itself answers this one without JSON: the session has ended.
    if (code === 403) {
      value = { status: "permission_lost" };
      break;
    }
    if (Date.now() >= until) break;
    say(config.text.lost);
    check();
  }
  calling = false;
  answer(value);
  if (value.status === "permission_lost" || value.status.startsWith("plugin_")) check();
}

function start() {
  startedAt = Date.now();
  mark(location.pathname);
  frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("allow", "");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = config.frameTitle;
  frame.src = config.frame;
  frame.style.visibility = "hidden";
  frame.onload = () => {
    // One document only. A second one means that the frame tried to go somewhere.
    if (loadedAt) return end("failed");
    loadedAt = Date.now();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = receive;
    frame.contentWindow.postMessage("weft", "*", [channel.port2]);
  };
  el("stage").append(frame);
  nextCheck = Date.now() + CHECK_EVERY;
}

// Firefox gives the next page the storage as it was before "pagehide", so the mark goes earlier. The
// next page can be slow, so the mark comes back only after 30 seconds, when this page stayed after all.
addEventListener("beforeunload", () => {
  leftAt = Date.now();
  mark("");
});
addEventListener("pagehide", () => {
  over = true;
  next();
  if (frame) frame.remove();
  mark("");
  endWindow();
});
addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return tellWindow();
  back();
  tick();
});
addEventListener("online", () => check());
// The keyboard of a tablet covers part of the page: keep the frame in the part that is seen.
if (window.visualViewport) visualViewport.addEventListener("resize", () => {
  if (visualViewport.scale === 1) document.body.style.height = visualViewport.height + "px";
});

if (!isSecureContext) end("insecure");
else if (marked()) end("interrupted");
else start();
el("title").focus();
setInterval(tick, SECOND);
`;
