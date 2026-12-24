// SPDX-License-Identifier: MIT

import { VIEW_CONTENT_SCHEMA } from "@weft/plugin-ui";

/**
 * A screen: a full page that the publisher draws with its own script and style. The host
 * shows it in an isolated frame, for one contact or two, next to its own bar. The screen reaches
 * nothing but the interactive operations it names here.
 */
export const MAX_SCREENS = 4;

const title = { ...VIEW_CONTENT_SCHEMA.properties.title.properties.en, maxLength: 60 } as const;
/** `extension` keeps the program of the plugin (`plugin.mjs`) and its data off the page. */
const file = (extension: "js" | "css") =>
  ({
    type: "string",
    minLength: 5,
    maxLength: 120,
    pattern: `^\\./(?:[a-z0-9][a-z0-9_-]*/)*[a-z0-9][a-z0-9_-]*\\.${extension}(?![\\s\\S])`,
  }) as const;

export function screensSchema<T>(operation: T) {
  return {
    type: "array",
    minItems: 1,
    maxItems: MAX_SCREENS,
    uniqueItems: true,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["id", "title", "script", "style", "operations"],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 40,
          pattern: "^[a-z][a-z0-9-]*(?![\\s\\S])",
        },
        title: {
          type: "object",
          additionalProperties: false,
          required: ["en", "it"],
          properties: { en: title, it: title },
        },
        script: file("js"),
        style: file("css"),
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          uniqueItems: true,
          items: operation,
        },
        people: { type: "integer", minimum: 2, maximum: 2 },
      },
    },
  } as const;
}

export interface ManifestScreen {
  readonly id: string;
  readonly title: { readonly en: string; readonly it: string };
  /** One classic script and one style sheet, inside the signed package. */
  readonly script: string;
  readonly style: string;
  /** Interactive operations of this plugin, as `id@version`. The screen can ask for no other. */
  readonly operations: readonly string[];
  /** The screen can work on a second contact, which a person chooses in Weft's own window. */
  readonly people?: 2;
}

/** The path of a screen file inside the package inventory, which has no leading `./`. */
export const screenFile = (path: string) => path.slice(2);

/**
 * The host puts both files inside one HTML document. Text that could end or change the
 * element around it is refused, so what runs is exactly what was signed.
 */
export function screenFileProblem(kind: "script" | "style", text: string): boolean {
  return kind === "script" ? /<\/script|<!--/i.test(text) : /<\/style/i.test(text);
}
