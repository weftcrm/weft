// SPDX-License-Identifier: MIT

import { VIEW_CONTENT_SCHEMA } from "@weft/plugin-ui";

/** The work of a shop that a plugin helps with. Settings groups the plugins by it, in this order. */
export const PLUGIN_WORKS = [
  "reply",
  "sell",
  "after_sales",
  "organise",
  "assistant",
  "other",
] as const;
export type PluginWork = (typeof PLUGIN_WORKS)[number];

const text = { ...VIEW_CONTENT_SCHEMA.properties.title.properties.en, maxLength: 60 } as const;
const sentence = { ...text, maxLength: 200 } as const;
const both = <T>(words: T) =>
  ({
    type: "object",
    additionalProperties: false,
    required: ["en", "it"],
    properties: { en: words, it: words },
  }) as const;

export const ABOUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "description"],
  properties: { name: both(text), description: both(sentence), work: { enum: PLUGIN_WORKS } },
} as const;

type Both = { readonly en: string; readonly it: string };

/** What the author says of the plugin, for the person who manages it. Weft shows it as plain text. */
export interface ManifestAbout {
  readonly name: Both;
  /** One sentence that says what the plugin does. */
  readonly description: Both;
  readonly work?: PluginWork;
}
