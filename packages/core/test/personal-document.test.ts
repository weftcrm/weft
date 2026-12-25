// SPDX-License-Identifier: AGPL-3.0-only
// What the page builds and what the exported file holds, from one frozen document.
import { checkPersonalDocument, DOCUMENT_TAGS, THEME_VARIABLES } from "@weft/plugin-manifest";
import { PRESETS } from "@weft/theme";
import { describe, expect, it } from "vitest";
import { documentFile, drawDocument, exportedDocuments } from "../src/personal-document.ts";
import { pluginTheme } from "../src/plugin-theme.ts";

const template = (patch: object = {}) =>
  JSON.stringify({ style: "p{color:#123456}", fonts: [], ...patch });
const draw = (body: unknown[], patch: object = {}, frozen: object = {}) =>
  drawDocument(JSON.stringify({ lang: "en", body, ...patch }), template(frozen));

describe("a frozen document", () => {
  it("gets its final form: shapes in their place, clips by a name of Weft, variables apart", () => {
    const drawn = draw(
      [
        ["h1", "Plan"],
        ["p", ["b", "one"], " two"],
        ["p", { class: "wide", vars: { share: "40%", n: 2 } }, "x"],
        [
          "svg",
          { viewBox: [0, -1, 10, 5.5], "aria-label": "Boards" },
          ["shape", { name: "board", clip: "edge", transform: "translate(4 0)" }],
          ["shape", { name: "own" }],
        ],
        ["svg", { viewBox: [0, 0, 1, 1], "aria-hidden": "true" }, ["rect", { width: 1 }]],
      ],
      { shapes: { own: [["circle", { r: 1 }]] }, clips: { edge: [["rect", { width: 4 }]] } },
      { drawings: { shapes: { board: [["path", { d: "M0 0" }]] } } },
    );
    expect(drawn).toEqual({
      lang: "en",
      body: [
        ["h1", {}, {}, ["Plan"]],
        ["p", {}, {}, [["b", {}, {}, ["one"]], " two"]],
        ["p", { class: "wide" }, { "--share": "40%", "--n": "2" }, ["x"]],
        [
          "svg",
          { viewBox: "0 -1 10 5.5", "aria-label": "Boards", role: "img" },
          {},
          [
            [
              "g",
              { transform: "translate(4 0)", "clip-path": "url(#weft-clip-edge)" },
              {},
              [["path", { d: "M0 0" }, {}, []]],
            ],
            ["g", {}, {}, [["circle", { r: "1" }, {}, []]]],
          ],
        ],
        [
          "svg",
          { viewBox: "0 0 1 1", "aria-hidden": "true" },
          {},
          [["rect", { width: "1" }, {}, []]],
        ],
      ],
      clips: [
        "svg",
        { "aria-hidden": "true", width: "0", height: "0" },
        {},
        [["clipPath", { id: "weft-clip-edge" }, {}, [["rect", { width: "4" }, {}, []]]]],
      ],
      style: "p{color:#123456}",
      vars: {},
      fonts: [],
    });
  });

  it("is not drawn when the stored content holds something outside the lists", () => {
    // The check refuses these before they are saved. This is the second look at the same lists.
    for (const node of [
      ["script", "x"],
      ["constructor"],
      ["p", { onclick: "x" }, "x"],
      ["p", { style: "x" }, "x"],
      ["a", { href: "#a", target: "_blank" }, "x"],
    ])
      expect(() => draw([node]), JSON.stringify(node)).toThrow(/^A personal document has/);
  });

  it("becomes a file that reads every text as text and loads nothing", () => {
    const hostile = `</style><script>x()</script>&amp;"'`;
    const body = [
      ["h1", hostile],
      ["p", "a", ["br"], "b"],
      ["nav", { "aria-label": hostile }, ["a", { href: "#x" }, "x"]],
      ["p", { id: "x", vars: { w: "2px" } }, "x"],
    ];
    expect(checkPersonalDocument({ lang: "it", body }).ok).toBe(true);
    const file = documentFile(
      draw(
        body,
        { lang: "it" },
        {
          fonts: [{ family: "Plan Sans", weight: 700, style: "normal", data: "d09GMg==" }],
        },
      ),
      "Il tuo documento",
    );
    expect(file).toContain('<html lang="it">');
    expect(file).toContain("<title>Il tuo documento</title>");
    expect(file).toContain("default-src 'none'; style-src 'unsafe-inline'; font-src data:");
    expect(file).toContain("<p>a<br>b</p>");
    expect(file).toContain('<p id="x" style="--w:2px">x</p>');
    expect(file).toContain("src:url(data:font/woff2;base64,d09GMg==)");
    expect(file).not.toContain("<script");
    // One style element, and nothing in the text ends it.
    expect(file.match(/<\/style>/g)).toHaveLength(1);
    const text = "&lt;/style&gt;&lt;script&gt;x()&lt;/script&gt;&amp;amp;&quot;'";
    expect(file).toContain(`<h1>${text}</h1>`);
    expect(file).toContain(`<nav aria-label="${text}">`);
  });

  it("has the look of the company that was frozen with it, also in the file", () => {
    const theme = pluginTheme(PRESETS.warm, "light");
    const own = { family: "Plan Sans", weight: 700, style: "normal", data: "d09GMg==" };
    const drawn = draw([["h1", "Plan"]], {}, { theme, themeFont: "d09GMkE=", fonts: [own] });
    expect(Object.keys(drawn.vars)).toEqual([...THEME_VARIABLES]);
    expect(drawn.vars).toMatchObject({
      "--weft-accent-default": "#B4532A",
      "--weft-radius": "10px",
      "--weft-font": '"weft·document",system-ui,sans-serif',
      "--weft-text-scale": "1.12",
    });
    const face = { family: "weft·document", weight: "100 900", style: "normal", data: "d09GMkE=" };
    expect(drawn.fonts).toEqual([own, face]);
    const file = documentFile(drawn, "Your document");
    for (const [name, value] of Object.entries(drawn.vars))
      expect(file).toContain(`${name}:${value};`);
    expect(file).toContain('font-family:"weft·document";font-weight:100 900;font-style:normal');
    // A document from before has neither, and looks as it did.
    const before = draw([["h1", "Plan"]]);
    expect([before.vars, before.fonts]).toEqual([{}, []]);
    expect(documentFile(before, "Your document")).not.toContain("--weft");
  });

  it("knows every element of the lists", () => {
    for (const tag of [...DOCUMENT_TAGS.html, ...DOCUMENT_TAGS.svg])
      expect(draw([[tag]]).body[0], tag).toEqual([tag === "shape" ? "g" : tag, {}, {}, []]);
  });

  it("has a neutral name in an export, in its own language", () => {
    const row = {
      id: "1",
      title: { en: "Panel plan", it: "Schema" },
      created: "2026-01-02T03:04:05Z",
      content: JSON.stringify({ lang: "it", body: [["h1", "Schema"]] }),
      template: template(),
      events: [{ event: "printed", at: "2026-01-03T03:04:05Z" }],
    };
    expect(
      exportedDocuments([
        { ...row, lang: "it" as const },
        { ...row, lang: "en" as const, events: [] },
        { id: "3" },
      ]).map(({ given }) => ({ ...given, bytes: undefined })),
    ).toEqual([
      {
        name: "documento-1.html",
        mediaType: "text/html",
        title: "Schema",
        created: row.created,
        history: [
          { event: "created", at: row.created },
          { event: "print_asked", at: row.events[0]?.at },
        ],
      },
      {
        name: "document-2.html",
        mediaType: "text/html",
        title: "Panel plan",
        created: row.created,
        history: [{ event: "created", at: row.created }],
      },
      // One that waits for a review keeps its place, and says nothing else.
      { status: "being_checked" },
    ]);
  });
});
