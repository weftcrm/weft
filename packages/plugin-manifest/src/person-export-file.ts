// SPDX-License-Identifier: MIT
import { parseBoundedJson } from "./json.ts";
import {
  type ExportText,
  MAX_PERSON_EXPORT_BYTES,
  MAX_PERSON_EXPORT_TEXT_BYTES,
  type PersonExport,
} from "./person-export.ts";
import { readPersonExportShape } from "./plain.ts";
import { type CheckResult, checkManifest, type PluginManifest, refused } from "./validate.ts";

type Refusal = Extract<CheckResult, { ok: false }>;

/** The card as if it held the description, to read or compare it. Nobody installs this one. */
function describedManifest(manifest: PluginManifest, personExport: PersonExport): PluginManifest {
  const { personExportFile: _file, ...data } = manifest.data;
  return { ...manifest, data: { ...data, personExport } };
}

/** Puts each shared word in its place. Gives the path of the first key that is not a word. */
function inPlace(file: PersonExport & { readonly words?: Readonly<Record<string, ExportText>> }) {
  const { words = {}, ...rest } = file;
  let missing: string | undefined;
  let bytes = 0;
  const said = <T extends ExportText | undefined>(text: T | string, at: string): T => {
    const found = typeof text !== "string" ? text : Object.hasOwn(words, text) ? words[text] : null;
    if (found === null) missing ??= at;
    else if (found) bytes += Buffer.byteLength(found.en) + Buffer.byteLength(found.it);
    return (found ?? undefined) as T;
  };
  const records = rest.records.map((record, index) => {
    const at = `personExport.records[${index}]`;
    return {
      ...record,
      title: said(record.title, `${at}.title`),
      ...(record.kept && { kept: said(record.kept, `${at}.kept`) }),
      fields: record.fields.map((field, i) => ({
        ...field,
        name: said(field.name, `${at}.fields[${i}].name`),
        ...(field.values && {
          values: Object.fromEntries(
            Object.entries(field.values).map(([code, text]) => [
              code,
              said(text, `${at}.fields[${i}].values`),
            ]),
          ),
        }),
      })),
      ...(record.withheld && {
        withheld: record.withheld.map((item, i) => ({
          ...item,
          ...(item.name && { name: said(item.name, `${at}.withheld[${i}].name`) }),
          ...(item.why && { why: said(item.why, `${at}.withheld[${i}].why`) }),
        })),
      }),
    };
  });
  return { missing, bytes, personExport: { ...rest, records } };
}

/**
 * Reads the file of the description for this card, with the rules of a description in the card.
 * The caller has compared its digest.
 */
export function checkPersonExportFile(
  manifest: PluginManifest,
  bytes: Uint8Array,
): { readonly ok: true; readonly text: string; readonly manifest: PluginManifest } | Refusal {
  const broken = refused({ code: "export_file", path: "personExport" });
  if (bytes.length > MAX_PERSON_EXPORT_BYTES) return broken;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return broken;
  }
  const parsed = parseBoundedJson(text);
  if (!("value" in parsed)) return broken;
  const shape = readPersonExportShape(parsed.value);
  if ("code" in shape) return refused(shape);
  const {
    missing,
    bytes: said,
    personExport,
  } = inPlace(shape.value as unknown as Parameters<typeof inPlace>[0]);
  if (missing) return refused({ code: "export_word", path: missing });
  if (said > MAX_PERSON_EXPORT_TEXT_BYTES) return broken;
  // The card with the words in place follows every rule of a card, also the length of each text.
  const checked = checkManifest(describedManifest(manifest, personExport));
  if (checked.ok) return { ok: true, text, manifest: checked.manifest };
  const [issue] = checked.issues;
  return issue ? refused({ ...issue, path: issue.path.replace("manifest.data.", "") }) : broken;
}
