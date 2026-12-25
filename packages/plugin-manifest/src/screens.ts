// SPDX-License-Identifier: MIT

import { VIEW_CONTENT_SCHEMA } from "@weft/plugin-ui";
import {
  type InteractiveObject,
  type InteractiveValue,
  interactiveObject,
  validInteractiveValue,
} from "./interactive.ts";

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
        scene: interactiveObject,
        consents: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          uniqueItems: true,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: "^[a-z][a-z0-9_.-]*(?![\\s\\S])",
          },
        },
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
  /** What the screen can show in a second window, which other people may see. */
  readonly scene?: InteractiveObject;
  /** Purposes of `data.consentRequests` whose question the screen can ask the host to open. */
  readonly consents?: readonly string[];
}

/** As in an operation, and every text comes from a list: a name has no field to enter. */
export function validScene(rule: InteractiveValue): boolean {
  const closed = (value: InteractiveValue): boolean => {
    if (value.type === "object") return Object.values(value.properties).every(closed);
    if (value.type === "array") return closed(value.items);
    return value.type !== "string" || value.enum !== undefined;
  };
  return validInteractiveValue(rule) && closed(rule) && sceneFields(rule).length > 0;
}

/** The fields of a scene, as `panels[].width`, for the person who approves the card. */
export function sceneFields(rule: InteractiveValue, path = ""): readonly string[] {
  if (rule.type === "array") return sceneFields(rule.items, `${path}[]`);
  const members = rule.type === "object" ? Object.entries(rule.properties) : [];
  if (members.length === 0) return path ? [path] : [];
  return members.flatMap(([name, value]) => sceneFields(value, path ? `${path}.${name}` : name));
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
