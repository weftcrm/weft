// SPDX-License-Identifier: MIT

import { VIEW_CONTENT_SCHEMA } from "@weft/plugin-ui";

/**
 * A personal document: one finished page about one contact, that an interactive operation hands
 * over once. The operation gives the content (`document-tree.ts`). The package gives the style,
 * the fonts and the drawings that never change. No script of the publisher takes part.
 */
export const MAX_PERSONAL_DOCUMENTS = 4;
export const MAX_DOCUMENT_FONTS = 4;
/** All the fonts of one document together. */
export const MAX_FONT_BYTES = 128 * 1024;

const title = { ...VIEW_CONTENT_SCHEMA.properties.title.properties.en, maxLength: 60 } as const;
const file = (extension: "css" | "json" | "woff2") =>
  ({
    type: "string",
    minLength: 6,
    maxLength: 120,
    pattern: `^\\./(?:[a-z0-9][a-z0-9_-]*/)+[a-z0-9][a-z0-9_-]*\\.${extension}(?![\\s\\S])`,
  }) as const;
export const documentName = {
  type: "string",
  minLength: 1,
  maxLength: 40,
  pattern: "^[a-z][a-z0-9-]*(?![\\s\\S])",
} as const;

export const personalDocumentsSchema = {
  type: "array",
  minItems: 1,
  maxItems: MAX_PERSONAL_DOCUMENTS,
  uniqueItems: true,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["id", "title", "style"],
    properties: {
      id: documentName,
      title: {
        type: "object",
        additionalProperties: false,
        required: ["en", "it"],
        properties: { en: title, it: title },
      },
      style: file("css"),
      drawings: file("json"),
      fonts: {
        type: "array",
        minItems: 1,
        maxItems: MAX_DOCUMENT_FONTS,
        uniqueItems: true,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["family", "weight", "style", "file"],
          properties: {
            family: {
              type: "string",
              minLength: 1,
              maxLength: 40,
              pattern: "^[A-Za-z][A-Za-z0-9 -]*(?![\\s\\S])",
            },
            weight: { type: "integer", minimum: 100, maximum: 900 },
            style: { enum: ["normal", "italic"] },
            file: file("woff2"),
          },
        },
      },
    },
  },
} as const;

export interface DocumentFont {
  readonly family: string;
  readonly weight: number;
  readonly style: "normal" | "italic";
  readonly file: string;
}
export interface ManifestPersonalDocument {
  readonly id: string;
  /** What the people of the company read in the list of a contact. The page has a neutral title. */
  readonly title: { readonly en: string; readonly it: string };
  readonly style: string;
  readonly drawings?: string;
  readonly fonts?: readonly DocumentFont[];
}
