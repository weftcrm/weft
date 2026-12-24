// SPDX-License-Identifier: MIT

import { MARK, SPACE, VISIBLE } from "@weft/plugin-ui";

/**
 * The content of a personal document: a closed tree of text, tables and drawings that a plugin
 * hands over once. The host checks it, freezes it and builds the page node by node. A node is
 * a text or `[tag, attributes, ...children]`; the attributes may be left out. Nothing here is
 * ever HTML, and one thing outside these lists refuses the whole document.
 */
export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MAX_DRAWINGS_BYTES = 128 * 1024;
export const DOCUMENT_LIMITS = Object.freeze({
  /** Elements written in the tree, and in the drawings of the package. */
  elements: 4000,
  /** Elements on the page, where a shape or a clip counts every time it is used. */
  drawn: 12_000,
  depth: 16,
  children: 1500,
  shapes: 200,
  /** Characters of the shapes and clips, where each counts every time it is used. */
  repeated: 1_000_000,
  text: 4000,
  path: 32_768,
});

const HTML = [
  ..."a article b br caption dd div dl dt em figcaption figure footer h1 h2 h3 h4 header li".split(
    " ",
  ),
  ..."nav ol p section small span strong sub sup svg table tbody td th thead tr ul".split(" "),
];
const SVG = "circle ellipse g line path polygon polyline rect shape text tspan".split(" ");
/** `shape` draws one of the named shapes in its place. Every other name is the element itself. */
export const DOCUMENT_TAGS = Object.freeze({ html: HTML, svg: SVG });

const ONLY: Readonly<Record<string, readonly string[]>> = {
  ul: ["li"],
  ol: ["li"],
  dl: ["dt", "dd", "div"],
  table: ["caption", "thead", "tbody"],
  thead: ["tr"],
  tbody: ["tr"],
  tr: ["th", "td"],
  br: [],
};
const PLACED = new Set(Object.values(ONLY).flat());
PLACED.delete("div");
/** A `div` may group a term with its description. */
const grouped = (tag: string, parent: string) => parent === "div" && (tag === "dt" || tag === "dd");
const EMPTY = new Set("circle ellipse line path polygon polyline rect shape".split(" "));

const name = /^(?!weft)[a-z][a-z0-9-]{0,39}$/;
const oneClass = "(?!weft)[a-z][a-zA-Z0-9-]{0,39}";
const classes = new RegExp(`^${oneClass}(?: ${oneClass}){0,7}$`);
const plain = "-?(?:\\d{1,5}(?:\\.\\d{1,6})?|\\.\\d{1,6})";
const cssValue = new RegExp(
  `^(?:${plain}(?:%|px|mm|cm|pt|em|rem|deg|fr)?|#(?:[0-9a-f]{3}|[0-9a-f]{6}))$`,
);
const path = /^[Mm](?!.*\d{7})[MmLlHhVvCcSsQqTtAaZz0-9 ,.-]*$/;
const points = /^(?!.*\d{7})[0-9 ,.-]+$/;
const step = `(?:translate|scale|rotate|matrix)\\(${plain}(?:[ ,]${plain}){0,5}\\)`;
const transform = new RegExp(`^${step}(?: ${step}){0,3}$`);
const allowed = new RegExp(`^(?:${VISIBLE}|${MARK}|${SPACE})*$`, "u");
const visible = new RegExp(VISIBLE, "u");
const stacked = new RegExp(`${MARK}{4}`, "u");

type Check = (value: unknown) => boolean;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const matches =
  (pattern: RegExp, most = 400): Check =>
  (value) =>
    typeof value === "string" && value.length <= most && pattern.test(value);
const between =
  (least: number, most: number): Check =>
  (value) =>
    typeof value === "number" && value >= least && value <= most;
const whole =
  (most: number): Check =>
  (value) =>
    Number.isInteger(value) && between(1, most)(value);
const one =
  (...values: string[]): Check =>
  (value) =>
    values.includes(value as string);
const plainText = (value: unknown, most: number) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= most &&
  allowed.test(value) &&
  !stacked.test(value);
const label: Check = (value) => plainText(value, 300) && visible.test(value as string);
const vars: Check = (value) =>
  record(value) &&
  Object.keys(value).length <= 8 &&
  Object.entries(value).every(
    ([key, entry]) =>
      name.test(key) && (between(-10_000, 10_000)(entry) || matches(cssValue, 30)(entry)),
  );
const box: Check = (value) =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every(between(-10_000, 10_000)) &&
  value[2] > 0 &&
  value[3] > 0;

const at = between(-10_000, 10_000);
const size = between(0, 10_000);
const common = { class: matches(classes), vars };
const html = { ...common, id: matches(name) };
const drawn = { ...common, transform: matches(transform), clip: matches(name) };
const cell = { colspan: whole(50), rowspan: whole(50) };
const own: Readonly<Record<string, Readonly<Record<string, Check>>>> = {
  a: { href: matches(/^(?:#[a-z][a-z0-9-]{0,39}|tel:\+?[0-9]{3,15})$/) },
  nav: { "aria-label": label },
  svg: { "aria-hidden": one("true"), "aria-label": label, viewBox: box },
  td: cell,
  th: { ...cell, scope: one("col", "row") },
  circle: { cx: at, cy: at, r: size },
  ellipse: { cx: at, cy: at, rx: size, ry: size },
  line: { x1: at, x2: at, y1: at, y2: at },
  path: { d: matches(path, DOCUMENT_LIMITS.path) },
  polygon: { points: matches(points, DOCUMENT_LIMITS.path) },
  polyline: { points: matches(points, DOCUMENT_LIMITS.path) },
  rect: { height: size, rx: size, ry: size, width: size, x: at, y: at },
  shape: { name: matches(name) },
  text: { "text-anchor": one("start", "middle", "end"), x: at, y: at },
  tspan: { dx: at, dy: at, x: at, y: at },
};
const required: Readonly<Record<string, readonly string[]>> = {
  a: ["href"],
  path: ["d"],
  shape: ["name"],
  svg: ["viewBox"],
};
const rules = new Map<string, Readonly<Record<string, Check>>>([
  ...HTML.map((tag) => [tag, { ...html, ...own[tag] }] as const),
  ...SVG.map((tag) => [tag, { ...drawn, ...own[tag] }] as const),
]);
/** The attributes of each element, for the guide and for the page that builds it. */
export const DOCUMENT_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries([...rules].map(([tag, checks]) => [tag, Object.keys(checks).sort()])),
);

export const DOCUMENT_PROBLEMS = Object.freeze({
  too_large: "The document, its drawings or its style are larger than the limit.",
  too_many:
    "There are too many elements, shapes, rules or children, or large shapes or clips are used too often.",
  too_deep: "The elements are nested too deeply.",
  shape: "This is not the JSON shape of a document. Check the member names and types.",
  language: "`lang` must be `en` or `it`.",
  tag: "This element is not allowed here.",
  attribute: "The element has an attribute that is not in its list.",
  required: "The element lacks an attribute that it needs.",
  value: "The value of this attribute is not allowed.",
  text: "The text has a character that is not allowed, is empty or is too long.",
  heading: "Start with an `h1` and do not skip a heading level. No heading is empty.",
  label: "Describe the drawing with `aria-label`, or set `aria-hidden` when it only decorates.",
  reference: "This names an `id`, a shape or a clip that does not exist.",
  duplicate: "This name is already used.",
  selector: "The selector uses a part that is not in the list.",
  at_rule: "Only `@media` with screen, print, min-width and max-width is allowed.",
  property: "This property is not in the list.",
  style: "The value of this property is not allowed.",
});
export type DocumentProblem = {
  readonly code: keyof typeof DOCUMENT_PROBLEMS;
  /** Positions and names from these lists only: never a part of the content. */
  readonly path: string;
};
export type DocumentNode =
  string | readonly [string, ...(DocumentNode | Readonly<Record<string, unknown>>)[]];
export interface DocumentDrawings {
  readonly shapes?: Readonly<Record<string, readonly DocumentNode[]>>;
  readonly clips?: Readonly<Record<string, readonly DocumentNode[]>>;
}
export interface PersonalDocument extends DocumentDrawings {
  readonly lang: "en" | "it";
  readonly body: readonly DocumentNode[];
}
type Checked<T> =
  | { readonly ok: true; readonly value: T; readonly text: string }
  | { readonly ok: false; readonly problem: DocumentProblem };

class Refused extends Error {
  readonly problem: DocumentProblem;
  constructor(code: DocumentProblem["code"], where: string) {
    super(code);
    this.problem = { code, path: where };
  }
}
const refuse = (code: DocumentProblem["code"], where: string): never => {
  throw new Refused(code, where);
};

type Cost = { readonly drawn: number; readonly size: number };
/** What one check collects. A shape or a clip is measured once and then counted at every use. */
type Walk = {
  elements: number;
  drawn: number;
  repeated: number;
  heading: number;
  readonly ids: Set<string>;
  readonly links: [string, string][];
  readonly shapes: ReadonlyMap<string, Cost>;
  readonly clips: ReadonlyMap<string, Cost>;
};
/** Counts one use of a shape or of a clip: the browser does its work again each time. */
function spend(walk: Walk, cost: Cost, where: string): void {
  walk.drawn += cost.drawn;
  walk.repeated += cost.size;
  if (walk.drawn > DOCUMENT_LIMITS.drawn || walk.repeated > DOCUMENT_LIMITS.repeated)
    refuse("too_many", where);
}
type Place = "html" | "svg" | "shape" | "clip";

const hasText = (node: unknown): boolean =>
  typeof node === "string"
    ? visible.test(node)
    : Array.isArray(node) &&
      (node[0] === "svg"
        ? record(node[1]) && node[1]["aria-label"] !== undefined
        : node.slice(1).some(hasText));

function checkNode(
  node: unknown,
  where: string,
  place: Place,
  parent: string,
  depth: number,
  walk: Walk,
): void {
  const only = ONLY[parent];
  if (typeof node === "string") {
    if (only || (place !== "html" && parent !== "text" && parent !== "tspan")) refuse("tag", where);
    if (!plainText(node, DOCUMENT_LIMITS.text)) refuse("text", where);
    return;
  }
  if (!Array.isArray(node) || typeof node[0] !== "string") throw new Refused("shape", where);
  const tag = node[0];
  if (depth > DOCUMENT_LIMITS.depth) refuse("too_deep", where);
  if (++walk.elements > DOCUMENT_LIMITS.elements || ++walk.drawn > DOCUMENT_LIMITS.drawn)
    refuse("too_many", where);
  if (
    !(place === "html" ? HTML : SVG).includes(tag) ||
    (only ? !only.includes(tag) : PLACED.has(tag) && !grouped(tag, parent)) ||
    // A shape draws no other shape, and a clip is made of outlines: nothing repeats itself.
    ((place === "shape" || place === "clip") && tag === "shape") ||
    (place === "clip" && !EMPTY.has(tag)) ||
    (tag === "tspan") !== (parent === "text" || parent === "tspan")
  )
    refuse("tag", where);
  const given = record(node[1]) ? node[1] : undefined;
  const checks = rules.get(tag) as Readonly<Record<string, Check>>;
  for (const [key, value] of Object.entries(given ?? {})) {
    if (!Object.hasOwn(checks, key)) refuse("attribute", where);
    if (!checks[key]?.(value)) refuse("value", `${where}.${key}`);
  }
  for (const key of required[tag] ?? [])
    if (given?.[key] === undefined) refuse("required", `${where}.${key}`);
  const { id, href, clip } = given ?? {};
  if (typeof id === "string") {
    if (walk.ids.has(id)) refuse("duplicate", `${where}.id`);
    walk.ids.add(id);
  }
  if (typeof href === "string" && href.startsWith("#"))
    walk.links.push([href.slice(1), `${where}.href`]);
  if (typeof clip === "string") {
    const cost = place === "clip" ? undefined : walk.clips.get(clip);
    if (cost === undefined) throw new Refused("reference", `${where}.clip`);
    spend(walk, cost, where);
  }
  if (tag === "shape") {
    const cost = walk.shapes.get(given?.name as string);
    if (cost === undefined) throw new Refused("reference", `${where}.name`);
    spend(walk, cost, where);
  }
  const first = given ? 2 : 1;
  const children = node.length - first;
  if (children > DOCUMENT_LIMITS.children) refuse("too_many", where);
  if (children && (EMPTY.has(tag) || tag === "br")) refuse("tag", `${where}[${first}]`);
  if (/^h[1-4]$/.test(tag)) {
    const level = Number(tag[1]);
    // The first is an `h1`, and a deeper level only follows the one above it.
    if (level > walk.heading + 1) refuse("heading", where);
    walk.heading = level;
  }
  if (
    tag === "svg" &&
    (given?.["aria-label"] === undefined) === (given?.["aria-hidden"] === undefined)
  )
    refuse("label", where);
  const inside = tag === "svg" ? "svg" : place;
  for (let index = first; index < node.length; index++)
    checkNode(node[index], `${where}[${index}]`, inside, tag, depth + 1, walk);
  // After the children, so what is searched here has a known depth.
  if (/^(?:a|h[1-4])$/.test(tag) && !node.slice(first).some(hasText))
    refuse(tag === "a" ? "text" : "heading", where);
}

type Known = { readonly shapes: Map<string, Cost>; readonly clips: Map<string, Cost> };

/** Reads the named shapes and clips. The names belong to the author, so a path gives a position. */
function readDrawings(value: Record<string, unknown>, known: Known, start: Walk): void {
  for (const kind of ["clips", "shapes"] as const) {
    const group = value[kind];
    if (group === undefined) continue;
    if (!record(group)) throw new Refused("shape", kind);
    for (const [index, [key, nodes]] of Object.entries(group).entries()) {
      const where = `${kind}[${index}]`;
      if (index >= DOCUMENT_LIMITS.shapes) refuse("too_many", kind);
      if (!name.test(key)) refuse("value", where);
      if (known[kind].has(key)) refuse("duplicate", where);
      if (!Array.isArray(nodes) || nodes.length === 0) throw new Refused("shape", where);
      if (nodes.length > DOCUMENT_LIMITS.children) refuse("too_many", where);
      // What it costs each time it is used, with the clips that a shape applies inside.
      start.drawn = start.repeated = 0;
      const place = kind === "clips" ? "clip" : "shape";
      for (const [at, node] of nodes.entries())
        checkNode(node, `${where}[${at}]`, place, "", 2, start);
      known[kind].set(key, {
        drawn: start.drawn,
        size: start.repeated + JSON.stringify(nodes).length,
      });
    }
  }
}
const walker = (known: Known): Walk => ({
  elements: 0,
  drawn: 0,
  repeated: 0,
  heading: 0,
  ids: new Set(),
  links: [],
  ...known,
});

function read<T>(
  input: unknown,
  limit: number,
  members: readonly string[],
  check: (value: Record<string, unknown>) => void,
): Checked<T> {
  try {
    // One snapshot is measured, checked and kept, so an input that changes gains nothing.
    let text: string | undefined;
    try {
      text = JSON.stringify(input);
    } catch {
      throw new Refused("shape", "document");
    }
    if (text === undefined) throw new Refused("shape", "document");
    if (new TextEncoder().encode(text).length > limit) refuse("too_large", "document");
    const value: unknown = JSON.parse(text);
    if (!record(value) || Object.keys(value).some((key) => !members.includes(key)))
      throw new Refused("shape", "document");
    check(value);
    return { ok: true, value: value as T, text };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, problem: error.problem };
    throw error;
  }
}

/** The fixed drawings that a package carries for all its documents. */
export function checkDocumentDrawings(input: unknown): Checked<DocumentDrawings> {
  return read(input, MAX_DRAWINGS_BYTES, ["shapes", "clips"], (value) => {
    const known: Known = { shapes: new Map(), clips: new Map() };
    readDrawings(value, known, walker(known));
  });
}

/** Checks one whole document against the lists. `drawings` are those of its own package. */
export function checkPersonalDocument(
  input: unknown,
  drawings?: DocumentDrawings,
): Checked<PersonalDocument> {
  return read(input, MAX_DOCUMENT_BYTES, ["lang", "shapes", "clips", "body"], (value) => {
    const known: Known = { shapes: new Map(), clips: new Map() };
    if (drawings) readDrawings({ ...drawings }, known, walker(known));
    if (value.lang !== "en" && value.lang !== "it") refuse("language", "lang");
    const walk = walker(known);
    readDrawings(value, known, walk);
    // A definition is not on the page until something draws it.
    walk.drawn = walk.repeated = 0;
    const { body } = value;
    if (!Array.isArray(body) || body.length === 0) throw new Refused("shape", "body");
    if (body.length > DOCUMENT_LIMITS.children) refuse("too_many", "body");
    for (const [index, node] of body.entries()) {
      if (typeof node === "string") refuse("tag", `body[${index}]`);
      checkNode(node, `body[${index}]`, "html", "", 1, walk);
    }
    if (walk.heading === 0) refuse("heading", "body");
    for (const [id, where] of walk.links) if (!walk.ids.has(id)) refuse("reference", where);
  });
}
