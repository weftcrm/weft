// SPDX-License-Identifier: MIT

import { VIEW_CONTENT_SCHEMA } from "@weft/plugin-ui";

/**
 * A kind of settings file that the owner imports from the browser. The file is JSON with a whole
 * number `version` at the top. Weft keeps it as one company record of this plugin, after a check
 * that the plugin runs without access to anything.
 */
export const MAX_IMPORTS = 8;
export const MAX_IMPORT_BYTES = 16_384;

const text = { ...VIEW_CONTENT_SCHEMA.properties.title.properties.en, maxLength: 60 } as const;
const sentence = { ...text, maxLength: 200 } as const;
const both = <T>(words: T) =>
  ({
    type: "object",
    additionalProperties: false,
    required: ["en", "it"],
    properties: { en: words, it: words },
  }) as const;
const code = {
  type: "string",
  minLength: 1,
  maxLength: 40,
  pattern: "^[a-z][a-z0-9_]*(?![\\s\\S])",
} as const;

export function importsSchema<R, A>(resource: R, action: A) {
  return {
    type: "array",
    minItems: 1,
    maxItems: MAX_IMPORTS,
    uniqueItems: true,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["id", "title", "resource", "key", "maxBytes", "check", "fields", "refusals"],
      properties: {
        id: code,
        title: both(text),
        resource,
        key: {
          type: "string",
          minLength: 1,
          maxLength: 63,
          pattern: "^[a-z0-9][a-z0-9_-]*(?![\\s\\S])",
        },
        versions: {
          type: "object",
          additionalProperties: false,
          required: ["digits"],
          properties: {
            digits: { type: "integer", minimum: 1, maximum: 10 },
            downFrom: { type: "integer", minimum: 1, maximum: 10_000_000_000 },
          },
        },
        maxBytes: { type: "integer", minimum: 1, maximum: MAX_IMPORT_BYTES },
        check: action,
        fields: {
          type: "object",
          maxProperties: 64,
          propertyNames: code,
          additionalProperties: both(text),
        },
        refusals: {
          type: "object",
          maxProperties: 32,
          propertyNames: code,
          additionalProperties: both(sentence),
        },
      },
    },
  } as const;
}

type Both = { readonly en: string; readonly it: string };

export interface ManifestImport {
  readonly id: string;
  readonly title: Both;
  /** The company record that the file fills: its type and its key. */
  readonly resource: string;
  readonly key: string;
  /**
   * Keep every version, each in a fixed record of its own: `key` is the start of the key, and then
   * comes the version in this many digits, or `downFrom` less the version, so the newest is first.
   */
  readonly versions?: { readonly digits: number; readonly downFrom?: number };
  readonly maxBytes: number;
  /** The read action of the bundle that checks the file, as `id@version`. */
  readonly check: string;
  /** Every field that the check may name, and every reason it may give, with the words to show. */
  readonly fields: Readonly<Record<string, Both>>;
  readonly refusals: Readonly<Record<string, Both>>;
}
