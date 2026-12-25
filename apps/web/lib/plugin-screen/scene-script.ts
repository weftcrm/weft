// SPDX-License-Identifier: AGPL-3.0-only
import { DRESS } from "./dress";

/**
 * Plain browser JavaScript of the second window (scene.ts). It asks the server for nothing about
 * the scene. The first window sends the present one, through a private port, and this page only
 * hands it to the frame. It never keeps a picture that the first window does not vouch for.
 *
 * To empty the window is to take the frame away, whatever the publisher's script would do. A new
 * frame starts blank and waits for the next scene.
 */
export const SCENE_SCRIPT = `
"use strict";
const config = JSON.parse(document.getElementById("config").textContent);
const el = (id) => document.getElementById(id);
const SECOND = 1000, SILENT = 3 * SECOND, GONE = 30 * SECOND;
// The frame of a publisher could reach the first window through the opener of this page. So that
// way is closed before there is a frame. A reload finds it closed too, and shows nothing.
const first = window.opener;
window.opener = null;
// A new window starts with a copy of the storage of the first, where an address has a contact.
try { sessionStorage.clear(); } catch {}

let link, over = false, paused = false, heardAt = Date.now(), lastTick = Date.now();
// The present scene and its number. Zero is none.
let scene, held = 0;
let frame, port, ready = false, startedAt = 0, silent = 0, messages = [];
const post = (message) => port && port.postMessage(JSON.stringify(message));

function paint() {
  const text = over ? config.text.closed : paused ? config.text.paused : scene && ready ? "" : config.text.empty;
  if (el("cover").textContent !== text) el("cover").textContent = text;
  el("cover").hidden = !text;
  if (frame) frame.style.visibility = text ? "hidden" : "visible";
}
function strip() {
  if (port) port.close();
  if (frame) frame.remove();
  port = frame = scene = undefined;
  ready = false;
  held = 0;
}
function end(text = config.text.closed) {
  if (over) return;
  over = true;
  strip();
  if (link) link.postMessage({ type: "end" });
  el("full").remove();
  paint();
  el("cover").textContent = text;
}

${DRESS}
function changed(part) {
  if (over || !ready) return;
  if (part === "font") port.postMessage(bytes);
  else post({ type: "theme", theme: look });
}
dress(config.themes);

// The frame can answer the ping, say that it is ready and ask to close. It has no other message
// here, and any other ends the window.
function receive({ data }) {
  if (over) return;
  const now = Date.now();
  messages = messages.filter((at) => now - at < 10 * SECOND);
  messages.push(now);
  const type = ["pong", "ready", "close"].find((type) => data === '{"type":"' + type + '"}');
  if (!type || type === "close" || messages.length > 60) return leave();
  silent = 0;
  if (type !== "ready" || ready) return;
  ready = true;
  post({ type: "open", view: "scene", locale: config.locale, theme: look });
  if (bytes) port.postMessage(bytes);
  if (scene) post({ type: "scene", scene });
  paint();
}
function mount() {
  startedAt = Date.now();
  silent = 0;
  let loaded = false;
  frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("allow", "");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = config.frameTitle;
  frame.src = config.frame;
  frame.style.visibility = "hidden";
  frame.onload = () => {
    // One document only. A second one means that the frame tried to go somewhere.
    if (loaded) return leave();
    loaded = true;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = receive;
    frame.contentWindow.postMessage("scene", "*", [channel.port2]);
  };
  document.querySelector("main").append(frame);
}
function leave() {
  end();
  window.close();
}

function hear({ data }) {
  if (over) return;
  heardAt = Date.now();
  if (data.type === "end") return leave();
  if (data.type === "themes") return dress(data.themes);
  paused = data.paused;
  if (data.number) {
    if (!data.scene) strip();
    held = data.number;
    scene = data.scene || undefined;
    if (!frame) mount();
    if (ready && scene) post({ type: "scene", scene });
  }
  paint();
}
function tick() {
  if (over) return;
  const now = Date.now();
  // This window or the whole computer slept: the picture goes until the first window answers.
  if (now - lastTick > 5 * SECOND) heardAt = now - SILENT - 1;
  lastTick = now;
  if (now - heardAt > GONE) return leave();
  if (now - heardAt > SILENT && held) {
    strip();
    paint();
  }
  link.postMessage({ type: "beat", held });
  if (!frame) return;
  // Without the network a frame does not come: the next one can.
  if (!ready) {
    if (now - startedAt > 15 * SECOND) {
      strip();
      mount();
      paint();
    }
    return;
  }
  if (++silent > 10) return leave();
  post({ type: "ping" });
}

addEventListener("pagehide", () => end());
addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
if (document.fullscreenEnabled) el("full").onclick = () => document.documentElement.requestFullscreen().catch(() => {});
else el("full").hidden = true;
if (!first || !isSecureContext) end(config.text.reopen);
else {
  const channel = new MessageChannel();
  link = channel.port1;
  link.onmessage = hear;
  first.postMessage("weft.scene", location.origin, [channel.port2]);
  mount();
  setInterval(tick, SECOND);
}
`;
