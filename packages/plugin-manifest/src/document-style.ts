// SPDX-License-Identifier: MIT

import { DOCUMENT_TAGS, type DocumentProblem } from "./document-tree.ts";
import { THEME_VARIABLES } from "./plugin-theme.ts";

/**
 * The style of a personal document. It is read with a small grammar of its own and written out
 * again from what was read, so the browser never sees a character that this file did not
 * understand. Nothing in the lists loads, counts, reads an attribute or moves by itself.
 */
export const MAX_STYLE_BYTES = 64 * 1024;
export const STYLE_LIMITS = Object.freeze({
  rules: 800,
  selectors: 1600,
  parts: 6,
  number: 10_000,
});

const list = (text: string) => Object.freeze(text.split(" "));

/** Properties with a closed set of words. A custom property cannot stand in for them. */
export const STYLE_WORDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "align-content": list("start end center stretch space-between space-around"),
  "align-items": list("start end center stretch baseline"),
  "align-self": list("start end center stretch baseline"),
  "border-collapse": list("collapse separate"),
  "box-sizing": list("border-box content-box"),
  "break-after": list("auto avoid page"),
  "break-before": list("auto avoid page"),
  "break-inside": list("auto avoid"),
  content: list("none"),
  display: list(
    "none block inline inline-block flex inline-flex grid inline-grid contents list-item table",
  ),
  "flex-direction": list("row column row-reverse column-reverse"),
  "flex-wrap": list("nowrap wrap"),
  "font-style": list("normal italic"),
  "font-variant-numeric": list("normal tabular-nums lining-nums"),
  "grid-auto-flow": list("row column"),
  "justify-content": list("start end center space-between space-around space-evenly"),
  "justify-items": list("start end center stretch"),
  "justify-self": list("start end center stretch"),
  "list-style": list("none disc decimal"),
  overflow: list("visible hidden auto"),
  "overflow-wrap": list("normal anywhere break-word"),
  "paint-order": list("normal stroke fill"),
  position: list("static relative absolute sticky"),
  "stroke-linecap": list("butt round square"),
  "stroke-linejoin": list("miter round bevel"),
  "table-layout": list("auto fixed"),
  "text-align": list("start end center left right justify"),
  "text-transform": list("none uppercase capitalize"),
  "text-wrap": list("wrap nowrap balance pretty"),
  "vertical-align": list("baseline top middle bottom sub super"),
  visibility: list("visible hidden"),
  "white-space": list("normal nowrap pre-line"),
});
/** Properties with whole numbers up to 100: a large one would build thousands of tracks. */
export const STYLE_COUNTS = list("grid-column grid-row order z-index");
/** Properties with measures, colours and words, written with the functions below. */
export const STYLE_VALUES = list(
  "background background-color border border-block border-bottom border-color border-inline " +
    "border-left border-radius border-right border-spacing border-style border-top border-width " +
    "bottom box-shadow color column-gap fill fill-opacity flex flex-basis flex-grow flex-shrink " +
    "font-family font-size font-weight gap grid-auto-columns grid-auto-rows grid-template-columns " +
    "grid-template-rows height inset inset-block inset-inline left letter-spacing line-height " +
    "margin margin-block margin-bottom margin-inline margin-left margin-right margin-top " +
    "max-height max-width min-height min-width opacity outline outline-offset padding " +
    "padding-block padding-bottom padding-inline padding-left padding-right padding-top right " +
    "row-gap scroll-margin-top stroke stroke-dasharray stroke-opacity stroke-width " +
    "text-decoration text-indent top transform transform-origin width",
);
export const STYLE_FUNCTIONS = list(
  "calc clamp fit-content hsl hsla max min minmax repeat rgb rgba rotate scale translate " +
    "translatex translatey var",
);
export const STYLE_UNITS = list("% ch cm deg em fr mm pt px rem svh vh vw");
/** Pseudo classes and elements. `:not()` takes one simple part. */
export const STYLE_PSEUDO = list(
  ":first-child :focus-visible :last-child :not() :nth-child() :only-child ::after ::before",
);

type Result =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly problem: DocumentProblem };

const words = new Map(Object.entries(STYLE_WORDS));
const counts = new Set(STYLE_COUNTS);
const values = new Set(STYLE_VALUES);
const functions = new Set(STYLE_FUNCTIONS);
const units = new Set(STYLE_UNITS);
const tags = new Set(
  [...DOCUMENT_TAGS.html, ...DOCUMENT_TAGS.svg].filter((tag) => tag !== "shape"),
);

/** A property of the author. The ones of Weft can be read, by their exact names, and never set. */
const customName = /^--(?!weft)[a-z][a-z0-9-]{0,39}$/;
const ofWeft = new Set(THEME_VARIABLES);
const token =
  /^(?:"[A-Za-z0-9 _-]{1,60}"|#[0-9a-f]{3,8}(?![0-9a-z-])|[+-]?(?:\d{1,5}(?:\.\d{1,6})?|\.\d{1,6})(?:%|[a-z]{1,4})?(?![0-9a-z.%-])|-?-?[a-z][a-z0-9-]*\(?|[(),/*+]|-(?= ))/i;

/** Reads one value and returns it with single spaces, or nothing when a part is not allowed. */
function readValue(property: string, source: string): string | undefined {
  const custom = property.startsWith("--");
  let rest = source.trim();
  const open: string[] = [];
  let out = "";
  if (!rest || rest.length > (custom ? 120 : 600)) return undefined;
  // Only a small number repeats: a large one, or `auto-fill`, builds tracks without end.
  if (/repeat\((?!\s*(?:\d|1\d|2[0-4])\s*,)/i.test(rest)) return undefined;
  while (rest) {
    const found = token.exec(rest)?.[0];
    if (!found) return undefined;
    const spaced = /^\s/.test(rest.slice(found.length));
    const lower = found.toLowerCase();
    if (out.endsWith("var(") && !found.startsWith("--")) return undefined;
    if (found.startsWith('"')) {
      if (property !== "font-family") return undefined;
    } else if (/^[+-]?[.\d]/.test(found)) {
      const unit = lower.replace(/^[+-]?[.\d]+/, "");
      if ((unit && !units.has(unit)) || Math.abs(Number.parseFloat(found)) > STYLE_LIMITS.number)
        return undefined;
    } else if (found.startsWith("--")) {
      if (open.at(-1) !== "var" || !out.endsWith("var(")) return undefined;
      if (!customName.test(found) && !ofWeft.has(found)) return undefined;
    } else if (found.endsWith("(")) {
      const called = found === "(" ? "" : lower.slice(0, -1);
      // A bare bracket groups a sum, so it only stands inside a function.
      if (called ? !functions.has(called) : open.length === 0) return undefined;
      // A custom property built from others could double its size at every step.
      if (called === "var" && custom) return undefined;
      if (open.push(called) > 8) return undefined;
    } else if (found === ")") {
      if (open.pop() === undefined || /[(,]\s?$/.test(out)) return undefined;
    } else if (/^[*+-]$/.test(found) && open.length === 0) return undefined;
    out += found + (spaced && !found.endsWith("(") ? " " : "");
    rest = rest.slice(found.length).trimStart();
  }
  return open.length ? undefined : out.trim();
}

/** One declaration as it is written in the page, or the code of its problem. */
function readDeclaration(source: string): { text: string } | { code: "property" | "style" } {
  const colon = source.indexOf(":");
  const property = source.slice(0, Math.max(colon, 0)).trim();
  const value = source.slice(colon + 1).trim();
  const known = words.get(property);
  const custom = customName.test(property);
  if (!known && !counts.has(property) && !values.has(property) && !custom)
    return { code: "property" };
  if (known) {
    const given = value.split(/\s+/);
    if (!given.every((word) => known.includes(word))) return { code: "style" };
    return { text: `${property}:${given.join(" ")}` };
  }
  if (counts.has(property)) {
    const line = "(?:auto|(?:span )?-?(?:100|\\d{1,2}))";
    if (!new RegExp(`^${line}(?: ?/ ?${line})?$`).test(value)) return { code: "style" };
    return { text: `${property}:${value}` };
  }
  const read = readValue(property, value);
  return read === undefined ? { code: "style" } : { text: `${property}:${read}` };
}

const simple = "(?:\\.(?!weft)[a-z][a-zA-Z0-9-]{0,39})";
const nth = "(?:odd|even|\\d{1,2}|[+-]?\\d{0,2}n(?: ?[+-] ?\\d{1,2})?)";
const part = new RegExp(
  `^(\\*|[a-z][a-z0-9]*)?((?:${simple}|:first-child|:last-child|:only-child|:focus-visible|` +
    `:nth-child\\(${nth}\\)|:not\\((?:${simple}|:first-child|:last-child|:only-child)\\))*)` +
    `(::before|::after)?$`,
);

/** One selector with its combinators. A path of more than six parts is refused. */
function readSelector(source: string): string | undefined {
  // Spaces inside brackets belong to `:nth-child()`, so they go before the parts are split.
  const compact = source
    .trim()
    .replace(/\([^()]*\)/g, (inside) => inside.replace(/\s+/g, ""))
    .replace(/\s*([>+~])\s*(?![^()]*\))/g, " $1 ")
    .replace(/\s+/g, " ");
  const pieces = compact.split(" ");
  let expected = true;
  let parts = 0;
  for (const [index, piece] of pieces.entries()) {
    if (/^[>+~]$/.test(piece)) {
      if (expected) return undefined;
      expected = true;
      continue;
    }
    const match = part.exec(piece);
    if (!piece || !match || (match[1] && match[1] !== "*" && !tags.has(match[1]))) return undefined;
    // A pseudo element ends its selector.
    if (match[3] && index !== pieces.length - 1) return undefined;
    expected = false;
    if (++parts > STYLE_LIMITS.parts) return undefined;
  }
  return expected ? undefined : compact;
}

const width = "\\((?:min|max)-width: ?\\d{1,4}(?:\\.\\d{1,2})?(?:px|em)\\)";
const media = new RegExp(`^(?:(?:screen|print)(?: and ${width}){0,2}|${width}(?: and ${width})?)$`);

/** Checks a style sheet and returns the text that the host writes in the page. */
export function checkDocumentStyle(source: string): Result {
  const refuse = (code: DocumentProblem["code"], path: string): Result => ({
    ok: false,
    problem: { code, path },
  });
  if (new TextEncoder().encode(source).length > MAX_STYLE_BYTES)
    return refuse("too_large", "style");
  // A comment separates two words, as it does in the browser.
  const css = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  let out = "";
  let at = 0;
  let rules = 0;
  let selectors = 0;
  let inside = false;
  const space = () => {
    while (/\s/.test(css[at] ?? "")) at++;
  };
  for (space(); at < css.length; space()) {
    // Positions count rules from the top, because a line number changes with the packaging.
    const where = `style.rules[${rules}]`;
    if (css[at] === "}") {
      if (!inside) return refuse("selector", where);
      inside = false;
      out += "}";
      at++;
      continue;
    }
    const brace = css.indexOf("{", at);
    if (brace < 0) return refuse("selector", where);
    const head = css.slice(at, brace).trim();
    at = brace + 1;
    if (head.startsWith("@")) {
      const query = head.startsWith("@media")
        ? head.slice(6).trim().replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")")
        : "";
      if (inside || !media.test(query)) return refuse("at_rule", where);
      inside = true;
      out += `@media ${query}{`;
      continue;
    }
    const read = head.split(",").map(readSelector);
    if (read.some((one) => one === undefined)) return refuse("selector", where);
    selectors += read.length;
    if (++rules > STYLE_LIMITS.rules || selectors > STYLE_LIMITS.selectors)
      return refuse("too_many", "style");
    const end = css.indexOf("}", at);
    if (end < 0) return refuse("style", where);
    const declarations: string[] = [];
    for (const declaration of css.slice(at, end).split(";")) {
      if (!declaration.trim()) continue;
      const result = readDeclaration(declaration);
      if ("code" in result)
        return refuse(result.code, `${where}.declarations[${declarations.length}]`);
      declarations.push(result.text);
    }
    out += `${read.join(",")}{${declarations.join(";")}}`;
    at = end + 1;
  }
  return inside ? refuse("at_rule", `style.rules[${rules}]`) : { ok: true, text: out };
}

/** WOFF2 starts with these four bytes. The browser refuses a file whose inside is broken. */
export const isWoff2 = (bytes: Uint8Array) =>
  bytes.length > 48 && String.fromCharCode(...bytes.subarray(0, 4)) === "wOF2";
