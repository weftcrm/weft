// SPDX-License-Identifier: AGPL-3.0-only
// A guided picture for a person at the counter: choose the size of a set of panels, see it
// drawn to scale, then ask the plugin for the length to cut. `weft` is the only way out.
const TEXT = {
  en: {
    title: "How wide is each panel?",
    pieces: "How many panels?",
    ask: "Work out the length",
    asking: "Working it out…",
    result: "Length to cut: {n} mm",
    before: "Last time it was {n} mm.",
    slow: "The workshop is busy. Try again in a moment.",
    failed: "No answer this time. Your choice is still here: try again.",
    less: "Fewer",
    more: "More",
    picture: "{pieces} panels, {width} centimetres each",
  },
  it: {
    title: "Quanto è largo ogni pannello?",
    pieces: "Quanti pannelli?",
    ask: "Calcola la lunghezza",
    asking: "Calcolo in corso…",
    result: "Lunghezza da tagliare: {n} mm",
    before: "L'ultima volta era {n} mm.",
    slow: "Il laboratorio è occupato. Riprova tra poco.",
    failed: "Nessuna risposta questa volta. La tua scelta è ancora qui: riprova.",
    less: "Meno",
    more: "Più",
    picture: "{pieces} pannelli, {width} centimetri ciascuno",
  },
};

const SVG = "http://www.w3.org/2000/svg";
const make = (name, attributes = {}, text = "") => {
  const node = document.createElement(name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.textContent = text;
  return node;
};

// The style follows the theme by itself. This tells the browser how to draw its own controls.
weft.onTheme(({ mode }) => {
  document.documentElement.style.colorScheme = mode;
});

weft.opened.then(({ locale, view }) => {
  const text = TEXT[locale];
  const say = (key, values = {}) =>
    text[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
  document.documentElement.lang = locale;

  const picture = document.createElementNS(SVG, "svg");
  picture.setAttribute("role", "img");
  function drawPicture({ width, pieces }) {
    const gap = 8;
    picture.setAttribute("viewBox", `0 0 ${pieces * (width + gap) + gap} 140`);
    picture.setAttribute("aria-label", say("picture", { width, pieces }));
    picture.replaceChildren(
      ...Array.from({ length: pieces }, (_, index) => {
        const panel = document.createElementNS(SVG, "rect");
        panel.setAttribute("x", String(gap + index * (width + gap)));
        panel.setAttribute("y", "10");
        panel.setAttribute("width", String(width));
        panel.setAttribute("height", "120");
        panel.setAttribute("rx", "3");
        return panel;
      }),
    );
  }

  // The second window has only the picture and its words, for people who look from far away.
  if (view === "scene") {
    const words = make("p", { class: "words" });
    const shown = make("main", { class: "scene" });
    shown.append(picture, words);
    weft.onScene((scene) => {
      drawPicture(scene);
      words.textContent = say("picture", scene);
      document.body.replaceChildren(shown);
    });
    return;
  }

  const choice = { width: 60, pieces: 2 };
  const heading = make("h1", {}, text.title);
  const width = make("input", {
    type: "range",
    min: "10",
    max: "200",
    step: "5",
    value: String(choice.width),
    "aria-label": text.title,
  });
  const size = make("output");
  const fewer = make("button", { type: "button", "aria-label": text.less }, "−");
  const count = make("output", { "aria-live": "polite" });
  const more = make("button", { type: "button", "aria-label": text.more }, "+");
  const ask = make("button", { type: "button", class: "ask" }, text.ask);
  const answer = make("p", { role: "status" });

  function draw() {
    size.textContent = `${choice.width} cm`;
    count.textContent = String(choice.pieces);
    fewer.disabled = choice.pieces === 1;
    more.disabled = choice.pieces === 6;
    drawPicture(choice);
    // Weft keeps the newest scene for a second window, also when none is open yet.
    weft.show({ ...choice });
  }

  width.addEventListener("input", () => {
    choice.width = Number(width.value);
    draw();
  });
  for (const [button, step] of [
    [fewer, -1],
    [more, 1],
  ])
    button.addEventListener("click", () => {
      choice.pieces += step;
      draw();
    });
  ask.addEventListener("click", async () => {
    if (ask.getAttribute("aria-disabled") === "true") return;
    ask.setAttribute("aria-disabled", "true");
    answer.textContent = text.asking;
    let reply = await weft.call("workshop.estimate@1", { ...choice });
    // The first answer was lost on the way, and nothing keeps it: ask what is saved now.
    if (reply.status === "already_saved") reply = await weft.call("workshop.latest@1", {});
    ask.removeAttribute("aria-disabled");
    if (reply.status === "ok" && reply.output.millimetres !== undefined) {
      const { millimetres, previous } = reply.output;
      answer.textContent =
        say("result", { n: millimetres }) +
        (previous === undefined ? "" : ` ${say("before", { n: previous })}`);
    } else answer.textContent = reply.status === "busy" ? text.slow : text.failed;
  });

  const main = make("main");
  const controls = make("section");
  const pieces = make("div", { class: "pieces", role: "group", "aria-label": text.pieces });
  pieces.append(make("span", {}, text.pieces), fewer, count, more);
  controls.append(heading, width, size, pieces, ask, answer);
  main.append(picture, controls);
  document.body.append(main);
  draw();
});
