// SPDX-License-Identifier: MIT
import { VIEW_CONTENT_SCHEMA } from "@weft/plugin-ui";
import type { PluginManifest } from "./validate.ts";

/** The only name that the file of the description can have, at the root of the package. */
export const PERSON_EXPORT_FILE = "person-export.json";
export const MAX_PERSON_EXPORT_BYTES = 256 * 1024;
/** The same description with each shared word in its place. */
export const MAX_PERSON_EXPORT_TEXT_BYTES = 1024 * 1024;

/** A name or a reason, in both languages, as the person reads it. */
export interface ExportText {
  readonly en: string;
  readonly it: string;
}

/** One value that the export of a person shows. Paths are those of `purposeErasure`. */
export interface PersonExportField {
  readonly path: string;
  readonly name: ExportText;
  /** Path to the contact id whose value this is, in place of the owner of the record. */
  readonly owner?: string;
  /** The value is the person's only when the text at this path is this one. */
  readonly when?: { readonly path: string; readonly is: string };
  readonly kind?: "date";
  readonly unit?: string;
  /** The words for each code. A code that is not here sends the record to a review. */
  readonly values?: Readonly<Record<string, ExportText>>;
}

/** One value that the export leaves out. "company" says to the person what it is, and why. */
export interface PersonExportWithheld {
  readonly path: string;
  readonly as: "technical" | "staff" | "other" | "company";
  readonly owner?: string;
  readonly name?: ExportText;
  readonly why?: ExportText;
}

export interface PersonExportRecord {
  readonly resource: string;
  readonly title: ExportText;
  readonly owner?: string;
  readonly fields: readonly PersonExportField[];
  readonly withheld?: readonly PersonExportWithheld[];
  /** Why shown values stay after a withdrawal. Required when `purposeErasure` leaves one. */
  readonly kept?: ExportText;
}

export interface PersonExport {
  readonly version: 1;
  readonly records: readonly PersonExportRecord[];
}

const words = (maxLength: number) => {
  const text = { ...VIEW_CONTENT_SCHEMA.properties.title.properties.en, maxLength };
  return {
    type: "object",
    additionalProperties: false,
    required: ["en", "it"],
    properties: { en: text, it: text },
  } as const;
};
const wordKey = {
  type: "string",
  minLength: 1,
  maxLength: 32,
  pattern: "^[a-z0-9][a-z0-9_-]*(?![\\s\\S])",
} as const;
type Words = ReturnType<typeof words>;

/** The description in its own file: a key of `words` can stand wherever a text goes. */
export const personExportFileSchema = <R, P>(resource: R, path: P) => {
  const { properties, required, ...rest } = personExportSchema(resource, path, (maxLength) => ({
    anyOf: [words(maxLength), wordKey],
  }));
  return {
    ...rest,
    required,
    properties: {
      ...properties,
      words: {
        type: "object",
        maxProperties: 4096,
        propertyNames: wordKey,
        additionalProperties: words(400),
      },
    },
  } as const;
};

export const personExportSchema = <R, P, W = Words>(
  resource: R,
  path: P,
  said: (maxLength: number) => W = words as (maxLength: number) => W,
) =>
  ({
    type: "object",
    additionalProperties: false,
    required: ["version", "records"],
    properties: {
      version: { const: 1 },
      records: {
        type: "array",
        maxItems: 256,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["resource", "title", "fields"],
          properties: {
            resource,
            title: said(80),
            owner: path,
            kept: said(400),
            fields: {
              type: "array",
              maxItems: 128,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["path", "name"],
                properties: {
                  path,
                  name: said(80),
                  owner: path,
                  when: {
                    type: "object",
                    additionalProperties: false,
                    required: ["path", "is"],
                    properties: { path, is: { type: "string", minLength: 1, maxLength: 64 } },
                  },
                  kind: { const: "date" },
                  unit: {
                    type: "string",
                    minLength: 1,
                    maxLength: 16,
                    pattern: "^[^\\s<>\\x00-\\x1f]+(?![\\s\\S])",
                  },
                  values: {
                    type: "object",
                    maxProperties: 128,
                    propertyNames: { type: "string", minLength: 1, maxLength: 64 },
                    additionalProperties: said(160),
                  },
                },
              },
            },
            withheld: {
              type: "array",
              maxItems: 128,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["path", "as"],
                properties: {
                  path,
                  as: { enum: ["technical", "staff", "other", "company"] },
                  owner: path,
                  name: said(80),
                  why: said(400),
                },
              },
            },
          },
        },
      },
    },
  }) as const;

const inside = (path: string, parent: string) =>
  path === parent || path.startsWith(`${parent}.`) || path.startsWith(`${parent}[]`);

/** Whether some purpose erases this value of this owner. */
function erased(manifest: PluginManifest, record: PersonExportRecord, field: PersonExportField) {
  const owner = field.owner ?? record.owner;
  const same = (item: { owner?: string; person?: string }) => (item.owner ?? item.person) === owner;
  return !!manifest.data.purposeErasure?.records.some(
    (entry) =>
      entry.resource === record.resource &&
      (entry.erase === "record"
        ? same(entry)
        : entry.parts?.some((part) => same(part) && inside(field.path, part.path))),
  );
}

/** The path of the first entry that contradicts the rest of the card. */
export function personExportProblem(
  manifest: PluginManifest,
  types: ReadonlySet<string>,
): string | undefined {
  const seen = new Set<string>();
  for (const [index, record] of (manifest.data.personExport?.records ?? []).entries()) {
    const at = `manifest.data.personExport.records[${index}]`;
    // A record of the company belongs to nobody, so no export of a person can hold it.
    if (
      seen.has(record.resource) ||
      !types.has(record.resource) ||
      manifest.data.companySchemas?.[record.resource]?.scope === "company"
    )
      return at;
    seen.add(record.resource);
    const withheld = record.withheld ?? [];
    const paths = [...record.fields, ...withheld].map(({ path }) => path);
    if (paths.some((path, i) => paths.some((other, j) => i !== j && inside(path, other))))
      return at;
    if (record.fields.some((field) => field.values && (field.kind || field.unit))) return at;
    for (const item of withheld) {
      const said = item.as === "company";
      if (!!item.name !== said || !!item.why !== said || (item.owner && !said)) return at;
    }
    if (!record.kept && record.fields.some((field) => !erased(manifest, record, field)))
      return `${at}.kept`;
  }
  return undefined;
}
