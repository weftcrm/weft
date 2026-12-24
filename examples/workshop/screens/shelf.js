// SPDX-License-Identifier: AGPL-3.0-only
// A shelf in two halves, chosen with the customer and then proposed for a quote. The screen sends
// only choices of the signed card. Weft finds the price and opens its own page with the line.
const TEXT = {
  en: {
    title: "Which shelf?",
    model: "Model",
    oak: "Oak",
    pine: "Pine",
    width: "Width",
    left: "Left half",
    right: "Right half",
    raw: "Raw",
    oil: "Oil",
    later: "To choose",
    propose: "Propose for the quote",
    asking: "One moment…",
    opened: "The proposal opens in Weft.",
    refused: "Weft says why at the top. Your choice is still here.",
    failed: "No answer this time. Your choice is still here: try again.",
  },
  it: {
    title: "Quale mensola?",
    model: "Modello",
    oak: "Rovere",
    pine: "Pino",
    width: "Larghezza",
    left: "Metà sinistra",
    right: "Metà destra",
    raw: "Grezza",
    oil: "Olio",
    later: "Da scegliere",
    propose: "Proponi per il preventivo",
    asking: "Un momento…",
    opened: "La proposta si apre in Weft.",
    refused: "Weft dice il motivo in alto. La tua scelta è ancora qui.",
    failed: "Nessuna risposta questa volta. La tua scelta è ancora qui: riprova.",
  },
};

const SVG = "http://www.w3.org/2000/svg";
const make = (name, attributes = {}, text = "") => {
  const node = document.createElement(name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.textContent = text;
  return node;
};

weft.opened.then(({ locale, colorScheme }) => {
  const text = TEXT[locale];
  document.documentElement.lang = locale;
  document.documentElement.dataset.scheme = colorScheme;
  const choice = { model: "oak", width: 80, left: "raw", right: "later" };
  const picture = document.createElementNS(SVG, "svg");
  picture.setAttribute("role", "img");
  const size = make("output");

  function draw() {
    const { model, width, left, right } = choice;
    size.textContent = `${width} cm`;
    picture.setAttribute("viewBox", `0 0 ${width + 10} 40`);
    picture.setAttribute(
      "aria-label",
      [
        text[model],
        `${width} cm`,
        `${text.left}: ${text[left]}`,
        `${text.right}: ${text[right]}`,
      ].join(", "),
    );
    picture.replaceChildren(
      ...[left, right].map((finish, index) => {
        const half = document.createElementNS(SVG, "rect");
        for (const [name, value] of Object.entries({
          x: 5 + (index * width) / 2,
          y: 15,
          width: width / 2,
          height: 8,
          class: `${model} ${finish}`,
        }))
          half.setAttribute(name, String(value));
        return half;
      }),
    );
  }

  const list = (key, label, values) => {
    const field = make("label", {}, label);
    const select = make("select");
    for (const value of values) select.append(make("option", { value }, text[value]));
    select.value = choice[key];
    select.addEventListener("change", () => {
      choice[key] = select.value;
      draw();
    });
    field.append(select);
    return field;
  };
  const width = make("input", {
    type: "range",
    min: "60",
    max: "120",
    step: "10",
    value: String(choice.width),
    "aria-label": text.width,
  });
  width.addEventListener("input", () => {
    choice.width = Number(width.value);
    draw();
  });

  const propose = make("button", { type: "button", class: "ask" }, text.propose);
  const answer = make("p", { role: "status" });
  propose.addEventListener("click", async () => {
    if (propose.getAttribute("aria-disabled") === "true") return;
    propose.setAttribute("aria-disabled", "true");
    answer.textContent = text.asking;
    const { model, width: centimetres, left, right } = choice;
    const { status } = await weft.propose([
      {
        kind: "workshop.shelf",
        data: {
          model,
          width: centimetres,
          parts: [
            { part: "left", finish: left },
            { part: "right", finish: right },
          ],
        },
      },
    ]);
    propose.removeAttribute("aria-disabled");
    answer.textContent = text[status] ?? text.failed;
  });

  const finishes = ["raw", "oil", "later"];
  const controls = make("section");
  controls.append(
    make("h1", {}, text.title),
    list("model", text.model, ["oak", "pine"]),
    width,
    size,
    list("left", text.left, finishes),
    list("right", text.right, finishes),
    propose,
    answer,
  );
  const main = make("main");
  main.append(picture, controls);
  document.body.append(main);
  draw();
});
