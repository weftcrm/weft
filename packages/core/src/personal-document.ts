// SPDX-License-Identifier: AGPL-3.0-only
// A frozen personal document, for the page of Weft and for the export of a person. The content
// was checked when it was made. Here each shape takes its place and each attribute its final
// form, so the page only builds nodes one by one and the export only writes them.
import {
  DOCUMENT_ATTRIBUTES,
  type DocumentNode,
  type PersonalDocument,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import type { DocumentTemplate } from "./plugin-integrity/document.ts";
import { UUID } from "./plugin-runner/protocol.ts";
import { themeVars } from "./plugin-theme.ts";

/** A text, or the element, its attributes, its custom properties and its children. */
export type DrawnNode =
  | string
  | readonly [
      tag: string,
      attributes: Readonly<Record<string, string>>,
      vars: Readonly<Record<string, string>>,
      children: readonly DrawnNode[],
    ];
export interface DrawnDocument {
  readonly lang: "en" | "it";
  readonly body: readonly DrawnNode[];
  /** One hidden drawing with the outlines that cut the others, when there are any. */
  readonly clips?: DrawnNode;
  readonly style: string;
  /** The look of the company as it was, for the element around the body. */
  readonly vars: Readonly<Record<string, string>>;
  readonly fonts: readonly {
    readonly family: string;
    /** One weight, or the two ends of a font that has them all. */
    readonly weight: number | string;
    readonly style: "normal" | "italic";
    readonly data: string;
  }[];
}

/** No name of an author starts with `weft`, so this one is never theirs. */
const CLIP = "weft-clip-";
/** The font of the company in a document. No style of an author can write the dot in the middle. */
const COMPANY_FONT = "weft\u00b7document";

/** Puts the frozen content and its template together. Throws for what the lists do not hold. */
export function drawDocument(content: string, template: string): DrawnDocument {
  const document = JSON.parse(content) as PersonalDocument;
  const frozen = JSON.parse(template) as DocumentTemplate;
  const { style, drawings, theme, themeFont } = frozen;
  const shapes = { ...drawings?.shapes, ...document.shapes };
  const clips = { ...drawings?.clips, ...document.clips };
  const draw = (node: DocumentNode): DrawnNode => {
    if (typeof node === "string") return node;
    const [tag, second, ...others] = node;
    const allowed = Object.hasOwn(DOCUMENT_ATTRIBUTES, tag) ? DOCUMENT_ATTRIBUTES[tag] : undefined;
    if (!allowed) throw new Error("A personal document has an unknown element");
    const plain = typeof second === "object" && !Array.isArray(second);
    const { vars, clip, name, viewBox, ...given } = (plain ? second : {}) as Record<
      string,
      unknown
    >;
    const attributes: Record<string, string> = {};
    for (const [key, value] of Object.entries(given)) {
      if (!allowed.includes(key)) throw new Error("A personal document has an unknown attribute");
      attributes[key] = String(value);
    }
    if (Array.isArray(viewBox)) attributes.viewBox = viewBox.join(" ");
    if (clip !== undefined) attributes["clip-path"] = `url(#${CLIP}${clip})`;
    // A drawing with a description is one picture for a screen reader.
    if (tag === "svg" && given["aria-label"] !== undefined) attributes.role = "img";
    const children = (
      tag === "shape"
        ? (shapes[name as string] ?? [])
        : ((plain || second === undefined ? others : [second, ...others]) as DocumentNode[])
    ).map(draw);
    const own = Object.entries((vars ?? {}) as Record<string, unknown>);
    return [
      tag === "shape" ? "g" : tag,
      attributes,
      Object.fromEntries(own.map(([key, value]) => [`--${key}`, String(value)])),
      children,
    ];
  };
  const outlines = Object.entries(clips).map(
    ([key, nodes]): DrawnNode => ["clipPath", { id: CLIP + key }, {}, nodes.map(draw)],
  );
  return {
    lang: document.lang,
    body: document.body.map(draw),
    ...(outlines.length > 0 && {
      clips: ["svg", { "aria-hidden": "true", width: "0", height: "0" }, {}, outlines],
    }),
    style,
    vars: theme ? themeVars(theme, COMPANY_FONT) : {},
    fonts: themeFont
      ? [
          ...frozen.fonts,
          { family: COMPANY_FONT, weight: "100 900", style: "normal", data: themeFont },
        ]
      : frozen.fonts,
  };
}

/** How a document looks where its own style says nothing, on the page and in the exported file. */
export const DOCUMENT_BASE =
  "color:#111;background:#fff;font:1rem/1.5 system-ui,sans-serif;overflow-wrap:anywhere;" +
  "-webkit-print-color-adjust:exact;print-color-adjust:exact;";
/** The sheet of paper. Margins are here because the style of a document cannot set them. */
export const DOCUMENT_SHEET = "@page{size:A4;margin:14mm 12mm}";

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * One file that opens without Weft and without a network, for the person who receives an export.
 * Its title is neutral, because it becomes the name of a tab and of a printed file.
 */
export function documentFile(document: DrawnDocument, title: string): string {
  const write = (node: DrawnNode): string => {
    if (typeof node === "string") return escapeHtml(node);
    const [tag, attributes, vars, children] = node;
    const style = Object.entries(vars).map(([key, value]) => `${key}:${value}`);
    const all = { ...attributes, ...(style.length > 0 && { style: style.join(";") }) };
    const open = Object.entries(all).map(([key, value]) => ` ${key}="${escapeHtml(value)}"`);
    const start = `<${tag}${open.join("")}>`;
    return tag === "br" ? start : `${start}${children.map(write).join("")}</${tag}>`;
  };
  const faces = document.fonts.map(
    ({ family, weight, style, data }) =>
      `@font-face{font-family:"${family}";font-weight:${weight};font-style:${style};src:url(data:font/woff2;base64,${data})}`,
  );
  const hidden = document.clips
    ? `<div style="position:absolute;width:0;height:0;overflow:hidden">${write(document.clips)}</div>`
    : "";
  const look = Object.entries(document.vars).map(([key, value]) => `${key}:${value};`);
  return `<!doctype html><html lang="${document.lang}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${faces.join("")}body{margin:0;padding:1.25rem;${DOCUMENT_BASE}${look.join("")}}${DOCUMENT_SHEET}@media print{body{padding:0}}${document.style}</style></head><body>${document.body.map(write).join("")}${hidden}</body></html>`;
}

export const DOCUMENT_TITLE = Object.freeze({ en: "Your document", it: "Il tuo documento" });

/** One document as `weft.personal_document_export` gives it. While it waits it has only its id. */
export type ExportedDocument = { readonly id: string } & (
  | { readonly content?: undefined }
  | ({
      readonly title: { en: string; it: string };
      readonly lang: "en" | "it";
      readonly created: string;
      readonly content: string;
      readonly template: string;
    } & (
      | { readonly events: readonly { event: string; at: string }[]; readonly link?: string | null }
      // A database without the links of the documents gives the times of the prints alone.
      | { readonly events?: undefined; readonly printed: readonly string[] }
    ))
);
/** The words of an export for what happened to a document. A print is only known to be asked. */
const EVENTS: Readonly<Record<string, string>> = {
  printed: "print_asked",
  link_make: "link_made",
  link_renew: "link_renewed",
  link_close: "link_closed",
};
/** In the place of a document that waits for a review. It says nothing else about it. */
const BEING_CHECKED = Object.freeze({ status: "being_checked" });

/** What an export gives for each document: the file to read, and what happened to it. */
export function exportedDocuments(rows: readonly ExportedDocument[]) {
  return rows.map((row, index) => {
    if (row.content === undefined) return { id: row.id, given: BEING_CHECKED };
    const { id, title, lang, created, content, template } = row;
    const events = row.events ?? row.printed.map((at) => ({ event: "printed", at }));
    const given = {
      name: `${lang === "it" ? "documento" : "document"}-${index + 1}.html`,
      mediaType: "text/html",
      bytes: Buffer.from(
        documentFile(drawDocument(content, template), DOCUMENT_TITLE[lang]),
      ).toString("base64"),
      title: title[lang],
      created,
      // Until when the link that is open now works.
      ...(row.events && row.link && { linkExpires: row.link }),
      history: [
        { event: "created", at: created },
        ...events.map(({ event, at }) => ({ event: EVENTS[event] ?? event, at })),
      ],
    };
    return { id, given };
  });
}

/**
 * Proves the documents of an export again, when everything else of it is ready to leave. What
 * began to wait meanwhile loses its content, and what is gone or out of reach is left out.
 * Undefined when the person may not export this contact any more.
 */
export async function provedDocuments(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  contact: string,
  made: ReturnType<typeof exportedDocuments>,
) {
  if (made.length === 0) return { documents: [], checking: false, changed: false };
  const live = await asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<{ live: Record<string, boolean> | null }>(
      "select weft.personal_document_export_live($1,$2) as live",
      [contact, made.map(({ id }) => id)],
    );
    return rows[0]?.live;
  });
  if (!live) return undefined;
  const left = made.filter(({ id }) => Object.hasOwn(live, id));
  const documents = left.map(({ id, given }) => (live[id] === true ? given : BEING_CHECKED));
  return {
    documents,
    checking: documents.includes(BEING_CHECKED),
    changed: left.length < made.length || left.some(({ given }, at) => given !== documents[at]),
  };
}

export interface PersonalDocumentEntry {
  readonly id: string;
  readonly plugin_id: string;
  readonly title: { readonly en: string; readonly it: string };
  readonly lang: "en" | "it";
  readonly created_at: Date;
}

/** The documents of one contact that this person may open now, newest first. */
export const personalDocuments = (
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  contact: string,
): Promise<readonly PersonalDocumentEntry[]> =>
  asViewer(
    pool,
    company,
    person,
    async (client) =>
      (
        await client.query<PersonalDocumentEntry>(
          "select id, plugin_id, title, lang, created_at from weft.personal_documents_of($1)",
          [contact],
        )
      ).rows,
  );

/** The document to show, or nothing: gone, of another contact or out of reach read the same. */
export async function openPersonalDocument(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  contact: string,
  id: string,
): Promise<DrawnDocument | undefined> {
  if (!UUID.test(id) || !UUID.test(contact)) return undefined;
  const row = await asViewer(
    pool,
    company,
    person,
    async (client) =>
      (
        await client.query<{ contact: string; content: string; template: string }>(
          "select contact, content, template from weft.personal_document_read($1)",
          [id],
        )
      ).rows[0],
  );
  return row?.contact === contact ? drawDocument(row.content, row.template) : undefined;
}

/** Whether the page may stay open. `print` also writes in the history that it went to print. */
export async function personalDocumentLive(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  contact: string,
  id: string,
  print = false,
): Promise<boolean> {
  if (!UUID.test(id) || !UUID.test(contact)) return false;
  return asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<{ open: boolean }>(
      "select weft.personal_document_use($1,$2,$3) as open",
      [id, contact, print],
    );
    return rows[0]?.open === true;
  });
}

/** How many personal documents each plugin holds, for a person who manages plugins. */
export const personalDocumentCounts = (
  pool: pg.Pool,
  company: string,
  person: PersonActor,
): Promise<ReadonlyMap<string, number>> =>
  asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<{ plugin_id: string; documents: number }>(
      "select plugin_id, documents from weft.personal_document_counts()",
    );
    return new Map(rows.map((row) => [row.plugin_id, row.documents]));
  }).catch((error: unknown) => {
    // Somebody else learns nothing here, and is refused by the removal itself.
    if ((error as { code?: string } | null)?.code === "42501") return new Map();
    throw error;
  });
