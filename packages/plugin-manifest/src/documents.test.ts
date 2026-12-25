// SPDX-License-Identifier: MIT
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import {
  checkDocumentDrawings,
  checkDocumentStyle,
  checkManifest,
  checkPersonalDocument,
  DOCUMENT_LIMITS,
  DOCUMENT_PROBLEMS,
  isWoff2,
  MANIFEST_SCHEMA,
  MAX_STYLE_BYTES,
  STYLE_LIMITS,
  THEME_VARIABLES,
} from "./index.ts";

type Any = Record<string, unknown>;
const h1 = ["h1", "Plan"];
const drawing = (...nodes: unknown[]) => [
  "svg",
  { viewBox: [0, 0, 10, 10], "aria-label": "A board" },
  ...nodes,
];
const tree = (body: unknown[], patch: Any = {}) => ({ lang: "en", body, ...patch });
/** `ok`, or the code and the place of the first problem. */
const found = (input: unknown, drawings?: Parameters<typeof checkPersonalDocument>[1]) => {
  const checked = checkPersonalDocument(input, drawings);
  return checked.ok ? "ok" : `${checked.problem.code} ${checked.problem.path}`;
};
const inBody = (...nodes: unknown[]) => found(tree([h1, ...nodes]));
const style = (source: string) => {
  const checked = checkDocumentStyle(source);
  return checked.ok ? checked.text : `${checked.problem.code} ${checked.problem.path}`;
};
const rule = (declaration: string) => style(`p{${declaration}}`);

describe("the tree of a document", () => {
  it("accepts text, tables, links and drawings, and keeps exactly what it checked", () => {
    const input = tree(
      [
        ["article", { class: "sheet isWide", vars: { n: 6, tint: "#a0b1c2", w: "12.5%" } }, h1],
        ["nav", { "aria-label": "Contents" }, ["a", { href: "#sizes" }, "Sizes"]],
        ["h2", { id: "sizes" }, "Sizes è ’ — €"],
        ["p", "Call ", ["a", { href: "tel:+390000000" }, "us"], ["br"], "now"],
        ["dl", ["div", ["dt", "Width"], ["dd", "60 cm"]], ["dt", "Depth"], ["dd", "4 mm"]],
        [
          "table",
          ["caption", "Sizes"],
          ["thead", ["tr", ["th", { scope: "col", colspan: 2 }, "Board"]]],
          ["tbody", ["tr", ["th", { scope: "row" }, "1"], ["td", "60"]]],
        ],
        drawing(
          ["g", { transform: "translate(4 0) scale(.5)", clip: "edge" }, ["shape", { name: "b" }]],
          ["path", { d: "M0 0L10 10.5Z" }],
          ["text", { x: 1, y: 2, "text-anchor": "middle" }, "1", ["tspan", { dy: 3 }, "a"]],
        ),
        ["svg", { viewBox: [0, 0, 1, 1], "aria-hidden": "true" }, ["circle", { r: 1 }]],
      ],
      {
        shapes: { b: [["rect", { width: 4, height: 2 }]] },
        clips: { edge: [["circle", { r: 4 }]] },
      },
    );
    const checked = checkPersonalDocument(input);
    expect(checked).toEqual({ ok: true, value: input, text: JSON.stringify(input) });
  });

  it("refuses every element that is not in its list or not in its place", () => {
    const names =
      "script style link meta base iframe object embed img picture video audio source canvas form " +
      "input button textarea select label template slot dialog details summary html head body main " +
      "title marquee math use image foreignObject animate animateTransform set filter mask pattern " +
      "marker linearGradient symbol defs clipPath a:b SVG P constructor __proto__ toString";
    for (const name of names.split(" ")) {
      expect(inBody([name]), name).toBe("tag body[1]");
      expect(inBody(drawing([name])), `${name} in svg`).toBe("tag body[1][2]");
    }
    // Known elements in a place where the browser would move them or draw nothing.
    for (const node of [
      ["li", "x"],
      ["tr"],
      ["ul", ["p", "x"]],
      ["ul", "x"],
      ["table", ["tr"]],
      ["tbody"],
      ["rect"],
      ["br", "x"],
    ])
      expect(inBody(node), JSON.stringify(node)).toMatch(/^tag /);
    for (const node of [["p", "x"], ["tspan", "x"], "x", ["rect", "x"], ["svg"]])
      expect(inBody(drawing(node)), JSON.stringify(node)).toMatch(/^tag /);
    expect(found(tree(["x"]))).toBe("tag body[0]");
  });

  it("refuses every attribute that is not in the list of its element", () => {
    const names =
      "style onclick onload onerror src srcset srcdoc xlink:href xmlns is slot part nonce title " +
      "tabindex role lang dir hidden contenteditable data-x aria-labelledby ping target rel download " +
      "popover autofocus formaction background constructor toString HREF";
    for (const name of names.split(" "))
      expect(inBody(["p", { [name]: "x" }, "x"]), name).toBe("attribute body[1]");
    const own = JSON.parse('["p",{"__proto__":{"x":1}},"x"]');
    expect(inBody(own)).toBe("attribute body[1]");
    for (const name of ["fill", "stroke", "filter", "href", "mask", "id", "style"])
      expect(inBody(drawing(["rect", { [name]: "url(#a)" }])), name).toBe("attribute body[1][2]");
  });

  it("refuses a value that could load, run or point outside", () => {
    for (const href of [
      "https://example.test/",
      "//example.test",
      "/settings",
      "?a",
      "#",
      "#A",
      "#missing ",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:x",
      "data:text/html,x",
      "mailto:a@example.test",
      "tel:1,2",
      "tel:+39 000",
      "tel:123\n",
      "",
      1,
      null,
      ["#a"],
    ])
      expect(inBody(["a", { href }, "x"]), String(href)).toBe("value body[1].href");
    for (const value of [
      "url(https://example.test)",
      "var(--a)",
      "red;}",
      "expression(1)",
      "calc(1px)",
      "1px 2px",
      "100000",
      "",
      "#12",
      10_001,
      true,
      [1],
    ])
      expect(inBody(["p", { vars: { a: value } }, "x"]), String(value)).toBe("value body[1].vars");
    for (const key of ["weft-a", "A", "-a", "a b", "__proto__", "a".repeat(41)])
      expect(inBody(["p", { vars: JSON.parse(`{"${key}":1}`) }, "x"]), key).toBe(
        "value body[1].vars",
      );
    for (const [key, value] of [
      ["class", "a  b"],
      ["class", "9a"],
      ["class", "a\u00a0b"],
      ["class", Array.from({ length: 9 }, () => "a").join(" ")],
      ["class", "weft-close"],
      ["class", "a weft"],
      ["id", "weft-close"],
      ["id", "weft"],
      ["id", "a\n"],
    ])
      expect(inBody(["p", { [key as string]: value }, "x"]), value).toBe(`value body[1].${key}`);
    for (const d of ["", "L1 1", "M1e9 0", "M12345678 0", "M0 0url(x)", "M0 0\n", 5])
      expect(inBody(drawing(["path", { d }])), String(d)).toBe("value body[1][2].d");
    for (const transform of ["rotate(1", "skewX(1)", "url(#a)", "scale(1e9)", "translate(1,2,x)"])
      expect(inBody(drawing(["g", { transform }])), transform).toBe("value body[1][2].transform");
    for (const viewBox of ["0 0 1 1", [0, 0, 0, 1], [0, 0, 1], [0, 0, 1, 1, 1], [0, 0, 20_000, 1]])
      expect(inBody(["svg", { viewBox, "aria-label": "x" }])).toBe("value body[1].viewBox");
    expect(inBody(["table", ["tbody", ["tr", ["td", { colspan: 51 }]]]])).toMatch(/^value /);
  });

  it("refuses text that hides, turns or imitates, and keeps markup as text", () => {
    expect(inBody(["p", "<script>alert(1)</script> &amp; <b>"])).toBe("ok");
    for (const text of [
      "",
      "a\u202eb",
      "a\u200bb",
      "a\u0000",
      "a\u2066",
      "\ufeff",
      "\ud800",
      "\ue000",
    ])
      expect(inBody(["p", text]), JSON.stringify(text)).toBe("text body[1][1]");
    expect(inBody(["p", `e${"\u0301".repeat(4)}`])).toBe("text body[1][1]");
    expect(inBody(["p", "a".repeat(DOCUMENT_LIMITS.text)])).toBe("ok");
    expect(inBody(["p", "a".repeat(DOCUMENT_LIMITS.text + 1)])).toBe("text body[1][1]");
  });

  it("asks for a language, headings in order and a description of each drawing", () => {
    expect(found({ body: [h1] })).toBe("language lang");
    expect(found(tree([h1], { lang: "fr" }))).toBe("language lang");
    expect(found(tree([["p", "x"]]))).toBe("heading body");
    expect(found(tree([["h2", "x"]]))).toBe("heading body[0]");
    expect(inBody(["h3", "x"])).toBe("heading body[1]");
    expect(inBody(["h2", " "])).toBe("heading body[1]");
    expect(inBody(["h2", "x"], ["h3", "x"], ["h2", "x"], h1)).toBe("ok");
    expect(inBody(["svg", { viewBox: [0, 0, 1, 1] }])).toBe("label body[1]");
    expect(
      inBody(["svg", { viewBox: [0, 0, 1, 1], "aria-label": "x", "aria-hidden": "true" }]),
    ).toBe("label body[1]");
    expect(inBody(["svg", { viewBox: [0, 0, 1, 1], "aria-label": " " }])).toMatch(/^value /);
    expect(inBody(["a", { href: "tel:123" }])).toBe("text body[1]");
    expect(inBody(["a", "x"])).toBe("required body[1].href");
  });

  it("resolves every name, and gives no name twice", () => {
    expect(inBody(["a", { href: "#gone" }, "x"])).toBe("reference body[1].href");
    expect(inBody(["p", { id: "a" }, "x"], ["p", { id: "a" }, "x"])).toBe("duplicate body[2].id");
    expect(inBody(drawing(["shape", { name: "gone" }]))).toBe("reference body[1][2].name");
    expect(inBody(drawing(["g", { clip: "gone" }]))).toBe("reference body[1][2].clip");
    const rect = [["rect"]];
    const fixed = checkDocumentDrawings({ shapes: { board: rect } });
    expect(fixed.ok).toBe(true);
    const drawings = fixed.ok ? fixed.value : undefined;
    const body = [h1, drawing(["shape", { name: "board" }])];
    expect(found(tree(body), drawings)).toBe("ok");
    expect(found(tree(body, { shapes: { board: rect } }), drawings)).toBe("duplicate shapes[0]");
    // A shape inside a shape could draw itself again without end.
    expect(found(tree([h1], { shapes: { a: [["shape", { name: "a" }]] } }))).toBe(
      "tag shapes[0][0]",
    );
    expect(found(tree([h1], { clips: { a: [["g"]] } }))).toBe("tag clips[0][0]");
    expect(found(tree([h1], { shapes: JSON.parse('{"__proto__":[["rect"]]}') }))).toBe(
      "value shapes[0]",
    );
  });

  it("refuses trees that are too deep, too wide or too large, however they are built", () => {
    const deep = (levels: number) => {
      let node: unknown = ["p", "x"];
      for (let level = 1; level < levels; level++) node = ["div", node];
      return node;
    };
    expect(inBody(deep(DOCUMENT_LIMITS.depth))).toBe("ok");
    expect(inBody(deep(DOCUMENT_LIMITS.depth + 1))).toMatch(/^too_deep /);
    // JSON itself gives up on this one, and the answer is the same kind of refusal.
    expect(inBody(deep(200_000))).toMatch(/^(?:too_deep|too_large|shape) /);
    const wide = (count: number) => ["div", ...Array.from({ length: count }, () => ["br"])];
    expect(inBody(wide(DOCUMENT_LIMITS.children))).toBe("ok");
    expect(inBody(wide(DOCUMENT_LIMITS.children + 1))).toBe("too_many body[1]");
    expect(inBody(wide(1500), wide(1500), wide(1500))).toMatch(/^too_many /);
    // A few elements that draw a large shape many times.
    const shapes = { a: Array.from({ length: 1000 }, () => ["rect"]) };
    const draws = (times: number) =>
      found(
        tree([h1, drawing(...Array.from({ length: times }, () => ["shape", { name: "a" }]))], {
          shapes,
        }),
      );
    expect(draws(11)).toBe("ok");
    expect(draws(12)).toMatch(/^too_many /);
    // One element with a long path costs as much as many small ones when it is drawn often.
    const path = [["path", { d: `M${"1 ".repeat(15_000)}` }]];
    const size = JSON.stringify(path).length;
    const repeats = (times: number) =>
      found(
        tree([h1, drawing(...Array.from({ length: times }, () => ["shape", { name: "a" }]))], {
          shapes: { a: path },
        }),
      );
    expect(repeats(Math.floor(DOCUMENT_LIMITS.repeated / size))).toBe("ok");
    expect(repeats(Math.floor(DOCUMENT_LIMITS.repeated / size) + 1)).toMatch(/^too_many /);
    // A clip costs its geometry each time it is applied, in its elements and in its characters.
    const clipped = (times: number, clips: Any, patch: Any = {}) =>
      found(
        tree([h1, drawing(...Array.from({ length: times }, () => ["g", { clip: "c" }]))], {
          clips,
          ...patch,
        }),
      );
    expect(clipped(11, { c: shapes.a })).toBe("ok");
    expect(clipped(12, { c: shapes.a })).toBe("too_many body[1][13]");
    const most = Math.floor(DOCUMENT_LIMITS.repeated / size);
    expect(clipped(most, { c: path })).toBe("ok");
    expect(clipped(most + 1, { c: path })).toMatch(/^too_many /);
    // The same when the clip is of the package, and when a shape that is drawn often applies it.
    const inside = { c: path };
    expect(
      found(
        tree([h1, drawing(...Array.from({ length: most + 1 }, () => ["g", { clip: "c" }]))]),
        checkDocumentDrawings({ clips: inside }).ok ? ({ clips: inside } as never) : undefined,
      ),
    ).toMatch(/^too_many /);
    const twice = {
      s: [
        ["rect", { clip: "c" }],
        ["rect", { clip: "c" }],
      ],
    };
    const shaped = (times: number) =>
      found(
        tree([h1, drawing(...Array.from({ length: times }, () => ["shape", { name: "s" }]))], {
          clips: inside,
          shapes: twice,
        }),
      );
    expect(shaped(Math.floor(most / 2))).toBe("ok");
    expect(shaped(Math.floor(most / 2) + 1)).toMatch(/^too_many /);
    // What is only defined is not on the page: it does not count for the body.
    expect(clipped(most, { c: path, d: path }, { shapes: { s: [["rect", { clip: "d" }]] } })).toBe(
      "ok",
    );
    const many = Object.fromEntries(
      Array.from({ length: DOCUMENT_LIMITS.shapes + 1 }, (_, index) => [`s${index}`, [["rect"]]]),
    );
    expect(found(tree([h1], { shapes: many }))).toBe("too_many shapes");
    const long = Array.from({ length: 70 }, () => ["p", "é".repeat(2000)]);
    expect(inBody(...long)).toBe("too_large document");
    const drawings = { shapes: { a: [["path", { d: `M${"1 ".repeat(9000)}` }]] } };
    expect(checkDocumentDrawings(drawings).ok).toBe(true);
    const heavy = Object.fromEntries("abcdefgh".split("").map((k) => [k, drawings.shapes.a]));
    expect(checkDocumentDrawings({ shapes: heavy })).toMatchObject({
      problem: { code: "too_large" },
    });
  });

  it("reads one snapshot and never throws at an input that is not plain JSON", () => {
    let reads = 0;
    const shifting = {
      lang: "en",
      get body() {
        return reads++ ? [["script", "x"]] : [h1];
      },
    };
    expect(checkPersonalDocument(shifting)).toMatchObject({
      ok: true,
      text: '{"lang":"en","body":[["h1","Plan"]]}',
    });
    const loop: Any = { lang: "en" };
    loop.body = loop;
    const nothing = [
      undefined,
      null,
      1,
      "x",
      [],
      loop,
      { lang: 1n },
      () => 0,
      { ...tree([h1]), x: 1 },
    ];
    for (const input of nothing) expect(found(input)).toBe("shape document");
    for (const body of [undefined, null, {}, [], "x"])
      expect(found({ lang: "en", body })).toBe("shape body");
    for (const node of [[], [1], {}, null, 1, [["p"]], ["p", null], ["p", 1], ["p", {}, {}]])
      expect(inBody(node), JSON.stringify(node)).toMatch(/^shape /);
  });

  it("tells the author where the problem is, and repeats nothing of the document", () => {
    const secret = "Anna-Bianchi-secret";
    const inputs = [
      tree([h1, [secret, "x"]]),
      tree([h1, ["p", { [secret]: "x" }]]),
      tree([h1, ["p", { class: ` ${secret}` }]]),
      tree([h1, ["p", `${secret}\u202e`]]),
      tree([h1, ["a", { href: secret }, "x"]]),
      tree([h1], { shapes: { [secret]: [] } }),
      tree([h1], { [secret]: 1 }),
      tree([h1, ["p", { vars: { [secret]: 1 } }]]),
    ];
    for (const input of inputs) {
      const checked = checkPersonalDocument(input);
      expect(checked.ok).toBe(false);
      expect(JSON.stringify(checked)).not.toMatch(/secret/i);
      expect(!checked.ok && DOCUMENT_PROBLEMS[checked.problem.code]).toBeTruthy();
    }
  });
});

describe("the style of a document", () => {
  it("writes the sheet again from what it read", () => {
    expect(
      style(`
        /* One */ article > .sheet, h1::before , tr:nth-child( 2n + 1 ) td:not(.wide) {
          --ink: #123456 ; color: var(--ink); margin: calc((100% - 2 * 4px) / 2) auto 0 -.5em;
          content: none; font-family: "My Font", serif; grid-template-columns: repeat(3, minmax(0, 1fr))
        }
        @media print and (min-width: 40em) { p { display: none } }`),
    ).toBe(
      "article > .sheet,h1::before,tr:nth-child(2n+1) td:not(.wide){--ink:#123456;color:var(--ink);" +
        "margin:calc((100% - 2 * 4px) / 2) auto 0 -.5em;" +
        'content:none;font-family:"My Font", serif;grid-template-columns:repeat(3, minmax(0, 1fr))}' +
        "@media print and (min-width: 40em){p{display:none}}",
    );
    // What it wrote reads the same a second time.
    const once = style("a:last-child{border:1px solid rgb(0 0 0 / 50%)}");
    expect(style(once)).toBe(once);
  });

  it("refuses everything that loads, counts, reads an attribute or moves", () => {
    for (const declaration of [
      "background:url(https://example.test/a.png)",
      "background:URL(x)",
      "background:u\\72l(x)",
      "background:image-set('x' 1x)",
      "background:src(x)",
      "background:element(#a)",
      "background:cross-fade(red,blue)",
      "background:linear-gradient(red,blue)",
      "background:image(red)",
      "color:env(a)",
      "width:attr(data-x px)",
      "width:if(style(--a:1):1px)",
      "width:counter(a)",
      "width:random(1px,2px)",
      "width:sibling-index()",
      "color:red!important",
      "color:red\\",
      'color:"red"',
      "color:red}",
      "--a:url(x)",
      "--a:var(--b)",
      "--a:{b}",
      '--a:"x"',
      "color:var(--weft-a)",
      "color:var(a)",
      "color:--a",
      "width:calc(1px",
      "width:1px)",
      "width:(1px)",
      "width:1e9px",
      "width:100000px",
      "width:10001px",
      "width:1vmax",
      "content:attr(class)",
      "content:counter(a)",
      'content:"text"',
      'content:""',
      "content:url(x)",
      "display:var(--a)",
      "position:fixed",
      "position:var(--p)",
      "z-index:101",
      "z-index:var(--z)",
      "order:1000",
      "grid-row:1 / 9999",
      "grid-template-columns:repeat(9999,1px)",
      "grid-template-columns:repeat(auto-fill,1px)",
      "grid-template-columns:repeat(var(--n),1px)",
      "grid-template-columns:repeat(calc(9*999),1px)",
    ])
      expect(rule(declaration), declaration).toMatch(/^(?:style|selector) style\.rules\[\d]/);
    for (const property of [
      ..."all animation animation-name appearance backdrop-filter background-image behavior".split(
        " ",
      ),
      ..."-moz-binding border-image clip-path color-scheme columns container content-visibility".split(
        " ",
      ),
      ..."counter-increment counter-reset cursor filter font font-feature-settings grid-area".split(
        " ",
      ),
      ..."interactivity mask mask-image mix-blend-mode offset-path page perspective pointer-events".split(
        " ",
      ),
      ..."quotes resize scale shape-outside src transition user-select view-transition-name".split(
        " ",
      ),
      ..."will-change zoom -webkit-user-modify anchor-name position-anchor overlay COLOR".split(
        " ",
      ),
      "",
      "constructor",
      "--weft-a",
    ])
      expect(rule(`${property}:none`), property).toBe("property style.rules[0].declarations[0]");
  });

  it("reads the look of the company by its exact names, and never sets it", () => {
    expect(THEME_VARIABLES).toHaveLength(26);
    for (const name of THEME_VARIABLES) {
      expect(rule(`color:var(${name})`)).toBe(`p{color:var(${name})}`);
      expect(rule(`${name}:red`), name).toBe("property style.rules[0].declarations[0]");
      // One letter more, one less, or another case is another name.
      for (const other of [`${name}a`, `${name}-a`, name.slice(0, -1), name.toUpperCase()])
        expect(rule(`color:var(${other})`), other).toBe("style style.rules[0].declarations[0]");
    }
    expect(rule("font-size:calc(1rem * var(--weft-text-scale))")).toBe(
      "p{font-size:calc(1rem * var(--weft-text-scale))}",
    );
    expect(rule("font-family:var(--weft-font,serif)")).toBe(
      "p{font-family:var(--weft-font,serif)}",
    );
    for (const declaration of [
      "color:--weft-text-primary",
      "color:max(--weft-text-primary)",
      "--ink:var(--weft-text-primary)",
      "display:var(--weft-font)",
      'font-family:"weft\u00b7document"',
      "font-family:weft\u00b7document",
      "color:var(--weft-inner)",
    ])
      expect(rule(declaration), declaration).toMatch(/^style style\.rules/);
  });

  it("refuses selectors and rules outside its grammar", () => {
    for (const selector of [
      "",
      "html",
      "body",
      "script",
      ":root",
      ":host",
      "#weft",
      ".weft",
      "p:not(.weft-a)",
      "[href]",
      "a[href^=t]",
      "p:has(a)",
      "a:visited",
      "a:hover",
      ":target",
      "p:is(a)",
      "p:where(a)",
      "p::part(x)",
      "p::selection",
      "p::before a",
      "a >",
      "> a",
      "a > > b",
      "a || b",
      "a|b",
      "&",
      "p,",
      ".é",
      ".a\\3a",
      "p:not(:not(.a))",
      "p p p p p p p",
    ])
      expect(style(`${selector}{color:red}`), selector).toMatch(/^selector style\.rules\[0]/);
    for (const head of [
      '@import "https://example.test/a.css";p',
      "@font-face",
      "@namespace svg",
      "@supports (color:red)",
      "@layer a",
      "@container (width>1px)",
      "@property --a",
      "@keyframes a",
      "@page",
      "@counter-style a",
      "@charset 'x'; p",
      "@media (prefers-color-scheme: dark)",
      "@media screen, print",
      "@media not print",
      "@media (width > 100px)",
      "@Media print",
    ])
      expect(style(`${head}{p{color:red}}`), head).toMatch(/^at_rule /);
    expect(style("@media print{@media print{p{color:red}}}")).toMatch(/^at_rule /);
    for (const [broken, problem] of [
      ["p{color:red", "style"],
      ["p", "selector"],
      ["}", "selector"],
      ["@media print{p{color:red}", "at_rule"],
      ["p{color:red}<!--", "selector"],
      ["p{color:red}</style>", "selector"],
      ["p{color:red;/*}", "property"],
      ["p{a{color:red}}", "property"],
    ] as const)
      expect(style(broken), broken).toMatch(new RegExp(`^${problem} `));
  });

  it("holds its limits", () => {
    expect(style("p{color:red}".repeat(STYLE_LIMITS.rules))).toMatch(/^p\{/);
    expect(style("p{color:red}".repeat(STYLE_LIMITS.rules + 1))).toBe("too_many style");
    const selectors = (count: number) => `${Array(count).fill("p").join(",")}{color:red}`;
    expect(style(selectors(STYLE_LIMITS.selectors))).toMatch(/^p,/);
    expect(style(selectors(STYLE_LIMITS.selectors + 1))).toBe("too_many style");
    expect(style(`/*${"é".repeat(MAX_STYLE_BYTES / 2)}*/`)).toBe("too_large style");
    expect(rule(`width:${"calc(".repeat(9)}1px${")".repeat(9)}`)).toMatch(/^style /);
    expect(rule(`margin:${"1px ".repeat(200)}`)).toMatch(/^style /);
  });

  it("reads hostile input in a time that grows with its length alone", () => {
    const size = MAX_STYLE_BYTES - 100;
    const hostile = [
      "/*".repeat(size / 2),
      " ".repeat(size),
      `${"p ".repeat(size / 2)}{color:red}`,
      `p{${"a:".repeat(size / 2)}}`,
      `p{width:${"(".repeat(size)}}`,
      `p:nth-child(${" ".repeat(size)}{color:red}`,
      `@media ${"(".repeat(size)}{}`,
      ">".repeat(size),
    ];
    for (const source of hostile) {
      const started = performance.now();
      style(source);
      expect(performance.now() - started, source.slice(0, 20)).toBeLessThan(1500);
    }
  });
});

it("knows a WOFF2 file by its first bytes", () => {
  const font = new Uint8Array(100);
  font.set([0x77, 0x4f, 0x46, 0x32]);
  expect(isWoff2(font)).toBe(true);
  expect(isWoff2(font.subarray(0, 20))).toBe(false);
  expect(isWoff2(new Uint8Array(100))).toBe(false);
});

const validate = new Ajv2020({ strict: true }).compile(MANIFEST_SCHEMA as AnySchema);
const plan = {
  id: "plan",
  title: { en: "Plan", it: "Schema" },
  style: "./documents/plan.css",
  drawings: "./documents/plan.json",
  fonts: [{ family: "Sample", weight: 400, style: "normal", file: "./documents/sample.woff2" }],
};
const closed = { type: "object", properties: {}, additionalProperties: false };
const question = {
  question: "May we keep the notes?",
  explanation: "We use them for the plan.",
  decline: "You can go on without them.",
  detail: "You can change the choice.",
  yes: "You said yes.",
  no: "You said no.",
};
const making = { inputSchema: closed, document: "plan", purpose: "health" };
function card(personalDocuments: unknown, interactive: Any = making, action: Any = {}): Any {
  return {
    format: 2,
    id: "com.example.panels",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: {
      adds: {
        recordTypes: ["panels.answer"],
        companyRecordTypes: ["panels.proof", "panels.state"],
      },
      companySchemas: {
        "panels.proof": { immutable: true },
        "panels.state": {
          visibility: "all",
          publicFields: { use: "text", ref: "text", off: "boolean", at: "timestamp" },
        },
      },
      consentEvidence: {
        proof: "panels.proof",
        state: "panels.state",
        purposes: ["health"],
        fields: { purpose: "use", proofRef: "ref", revoked: "off", revokedAt: "at" },
      },
      consentRequests: {
        health: {
          version: "1",
          self: question,
          parent: question,
          soleParent: question,
          internalDeclaration: true,
        },
      },
      grants: ["panels.answer", "panels.proof", "panels.state"].flatMap((resource) => [
        { resource, op: "read", fields: ["record_key", "label", "value", "version"] },
        { resource, op: "create", fields: ["record_key", "label", "value"] },
        ...(resource === "panels.answer" ? [] : [{ resource, op: "link", fields: ["subject"] }]),
      ]),
      export: false,
      search: [],
    },
    actions: [
      {
        id: "panels.plan",
        version: 1,
        risk: "internal_write",
        effects: [],
        interactive,
        ...action,
      },
    ],
    personalDocuments,
  };
}
const issue = (input: Any) => {
  const checked = checkManifest(input);
  return checked.ok ? "ok" : `${checked.issues[0]?.code} ${checked.issues[0]?.path}`;
};

describe("the card of a document", () => {
  it("accepts one, and tells the owner what it can hold and when it goes", () => {
    const input = card([plan]);
    const checked = checkManifest(input);
    expect(issue(input)).toBe("ok");
    expect(validate(input)).toBe(true);
    expect(checked.ok && checked.summary.en).toContain(
      'Prepares a document about one contact, "Plan". The publisher composes it. Weft checks its ' +
        "form and style, saves it as it is and shows it without code of the plugin. The content can " +
        "be about health. It is deleted when the person withdraws the consent or when you remove " +
        "the plugin.",
    );
    expect(checked.ok && checked.summary.it).toContain(
      'Prepara un documento su un contatto, "Schema".',
    );
  });

  it("asks for a purpose and a document of the same card, and gives no other answer", () => {
    const at = "manifest.actions[0].interactive";
    const { purpose: _, ...free } = making;
    for (const [interactive, action, expected] of [
      [free, {}, `required ${at}.purpose`],
      [{ ...making, document: "other" }, {}, `reference ${at}.document`],
      [{ ...making, outputSchema: closed }, {}, `unknown_property ${at}.outputSchema`],
      [{ inputSchema: closed }, { risk: "read" }, `required ${at}.outputSchema`],
      [making, { risk: "read" }, `risk ${at}`],
    ] as const)
      expect(issue(card([plan], interactive, action))).toBe(expected);
    const values = { inputSchema: closed, outputSchema: closed };
    expect(issue(card([plan], values, { risk: "read" }))).toBe(
      "reference manifest.personalDocuments[0]",
    );
  });

  it("asks for the three names only beside a document, without records, and tells the owner", () => {
    const at = "manifest.actions[0].interactive";
    const input = card([plan], { ...making, names: true });
    expect(validate(input)).toBe(true);
    const checked = checkManifest(input);
    expect(checked.ok && checked.summary.en).toContain(
      'For the document, "panels.plan@1" gets the names of the contact, of the branch and of the ' +
        "person who makes it. They stay in the document.",
    );
    expect(checked.ok && checked.summary.it).toContain(
      'Per il documento, "panels.plan@1" riceve il nome del contatto, della sede e della persona',
    );
    const without = checkManifest(card([plan]));
    expect(without.ok && without.summary.en).not.toContain("gets the names");

    const values = { inputSchema: closed, outputSchema: closed, purpose: "health", names: true };
    for (const [interactive, action, expected] of [
      [values, { risk: "read" }, `risk ${at}.names`],
      [{ ...making, names: true }, { effects: ["records.write"] }, `risk ${at}.names`],
    ] as const)
      expect(issue(card([plan], interactive, action))).toBe(expected);
    for (const names of [false, "contact", ["contact"], null])
      expect(validate(card([plan], { ...making, names })), String(names)).toBe(false);
  });

  it("refuses wrong names, files and fonts", () => {
    const font = plan.fonts[0];
    for (const [patch, path] of [
      [{ id: "Plan" }, ".id"],
      [{ style: "./plan.css" }, ".style"],
      [{ style: "./documents/../plan.css" }, ".style"],
      [{ style: "./documents/plan.js" }, ".style"],
      [{ drawings: "https://example.test/a.json" }, ".drawings"],
      [{ title: { en: "Plan" } }, ".title.it"],
      [{ title: { en: "a".repeat(61), it: "a" } }, ".title.en"],
      [{ script: "./documents/plan.js" }, ""],
      [{ fonts: [] }, ".fonts"],
      [{ fonts: [{ ...font, family: 'a";}' }] }, ".fonts[0].family"],
      [{ fonts: [{ ...font, file: "./documents/a.ttf" }] }, ".fonts[0].file"],
      [{ fonts: [{ ...font, weight: 1 }] }, ".fonts[0].weight"],
      [{ fonts: [font, { ...font, family: "SAMPLE" }] }, ".fonts[1]"],
    ] as const) {
      const input = card([{ ...plan, ...patch }]);
      expect(issue(input), JSON.stringify(patch)).toContain(`manifest.personalDocuments[0]${path}`);
    }
    expect(issue(card([plan, plan]))).toMatch(/^duplicate /);
    expect(issue(card([]))).toMatch(/^length /);
    expect(issue(card(Array.from({ length: 5 }, (_, n) => ({ ...plan, id: `p${n}` }))))).toMatch(
      /^length /,
    );
  });
});
