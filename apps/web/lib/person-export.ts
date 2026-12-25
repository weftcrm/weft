// SPDX-License-Identifier: AGPL-3.0-only
// The records of the plugins in the export of a person, in the words of the card and the language
// of the page. The database has already cut what belongs to other people.
import type { ExportedHolder, ExportedPluginType } from "@weft/core";
import type { Locale } from "../i18n/locale";
import type { Translate } from "../i18n/translate";

type Shown = ExportedPluginType["records"][number]["groups"][number][number];
type Field = NonNullable<ExportedPluginType["entry"]>["fields"][number];

export interface ReadableType {
  title: string;
  /** Each record is a list of groups, one for each element of a list. */
  records: { name: string; value: string }[][][];
  /** What is not here, and why. */
  notes: string[];
}

/** A time is written in the time zone of the company, which the text names. */
function dated(value: string, locale: Locale, timeZone: string): string {
  const day = new Date(value);
  if (Number.isNaN(day.getTime())) return value;
  // A day without an hour is the same day everywhere.
  return new Intl.DateTimeFormat(
    locale,
    value.length === 10
      ? { dateStyle: "long", timeZone: "UTC" }
      : {
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          timeZone,
          timeZoneName: "short",
        },
  ).format(day);
}

function written(
  field: Field,
  value: Shown["v"],
  locale: Locale,
  timeZone: string,
  t: Translate,
): string {
  const code = field.values?.[String(value)];
  if (code) return code[locale];
  if (typeof value === "boolean") return t(value ? "rights.copy.yes" : "rights.copy.no");
  if (field.kind === "date") return dated(String(value), locale, timeZone);
  const text =
    typeof value === "number"
      ? new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 20 }).format(
          value,
        )
      : value;
  return field.unit ? `${text} ${field.unit}` : text;
}

export function readableTypes(
  types: readonly ExportedPluginType[],
  locale: Locale,
  timeZone: string,
  t: Translate,
): ReadableType[] {
  return types.map(({ plugin, type, entry, check, damaged, records }) => {
    const title = entry?.title[locale] ?? t("rights.copy.unnamed", { type, plugin });
    const notes = check
      ? [t(damaged ? "rights.copy.damaged" : "rights.copy.check", { title })]
      : [];
    if (!entry) return { title, records: [], notes };
    const withheld = entry.withheld ?? [];
    const has = (as: string) => withheld.some((item) => item.as === as);
    if (records.length > 0) {
      for (const at of [...new Set(records.flatMap(({ company }) => company))].sort(
        (a, b) => a - b,
      )) {
        const item = withheld[at];
        if (item?.name && item.why)
          notes.push(t("rights.copy.company", { name: item.name[locale], why: item.why[locale] }));
      }
      if (has("technical")) notes.push(t("rights.copy.technical"));
      if (has("staff")) notes.push(t("rights.copy.staff"));
      // For every record of the type, so that it says nothing of this one.
      if (has("other") || entry.owner || entry.fields.some(({ owner, when }) => owner || when))
        notes.push(t("rights.copy.others"));
      if (entry.kept) notes.push(t("rights.copy.kept", { why: entry.kept[locale] }));
    }
    return {
      title,
      notes,
      records: records.map(({ groups }) =>
        groups.map((group) =>
          group.flatMap(({ f, v }) => {
            const field = entry.fields[f];
            return field
              ? [{ name: field.name[locale], value: written(field, v, locale, timeZone, t) }]
              : [];
          }),
        ),
      ),
    };
  });
}

const BREAKS = /[\r\n\u0085\u2028\u2029]+/g;
/** Characters that nobody sees and that can change how a text reads: controls and directions. */
const HIDDEN = /(?![\t\n])[\p{Cc}\p{Bidi_Control}\u206a-\u206f]/gu;
/** A name or a title stays on its line, so it cannot look like another part of the file. */
const oneLine = (text: string) => text.replace(BREAKS, " ");

/** A personal document of the export, or the word that it is being checked. */
export interface HeldDocument {
  title?: string;
  history?: { event: string; at: string }[];
  linkExpires?: string;
}

function documentLines(
  documents: readonly HeldDocument[],
  locale: Locale,
  timeZone: string,
  t: Translate,
) {
  if (documents.length === 0) return [];
  const lines = ["", t("rights.copy.documents")];
  for (const { title, history, linkExpires } of documents) {
    if (title === undefined || !history) {
      lines.push(`  ${t("rights.copy.document.checked")}`);
      continue;
    }
    lines.push(`  ${oneLine(title)}`);
    for (const { event, at } of history)
      if (isEvent(event))
        lines.push(
          `    ${t(`rights.copy.document.${event}`, { date: dated(at, locale, timeZone) })}`,
        );
    if (linkExpires)
      lines.push(
        `    ${t("rights.copy.document.open", { date: dated(linkExpires, locale, timeZone) })}`,
      );
  }
  return lines;
}
const EVENTS = ["created", "print_asked", "link_made", "link_renewed", "link_closed"] as const;
const isEvent = (event: string): event is (typeof EVENTS)[number] =>
  (EVENTS as readonly string[]).includes(event);

function holderLines(
  holders: readonly ExportedHolder[] | null,
  locale: Locale,
  timeZone: string,
  t: Translate,
) {
  if (!holders) return [];
  const hidden = t("rights.copy.hidden");
  return [
    "",
    t("rights.copy.holders"),
    ...holders.map(
      ({ at, taken, from, to }) =>
        `  ${t(taken ? "rights.copy.taken" : "rights.copy.given", {
          date: dated(at, locale, timeZone),
          from: oneLine(from ?? hidden),
          to: oneLine(to ?? hidden),
        })}`,
    ),
    ...(holders.length === 0 ? [`  ${t("rights.copy.holdersNone")}`] : []),
    `  ${t("rights.copy.holdersKept")}`,
  ];
}

/** The same content as a text file that a person can read. */
export function readableText(
  name: string,
  held: {
    types: readonly ReadableType[] | null;
    documents: readonly HeldDocument[];
    /** Null when the database is one version older. */
    holders: readonly ExportedHolder[] | null;
  },
  notice: string,
  locale: Locale,
  timeZone: string,
  t: Translate,
): string {
  const { types, documents, holders } = held;
  const lines = [t("rights.copy.title"), oneLine(name), "", t("rights.copy.scope")];
  if (notice) lines.push("", notice);
  lines.push("", t("rights.copy.records"));
  if (types === null) lines.push(`  ${t("rights.copy.older")}`);
  else if (types.length === 0) lines.push(`  ${t("rights.copy.none")}`);
  for (const { title, records, notes } of types ?? []) {
    lines.push("", title);
    for (const [at, groups] of records.entries()) {
      if (at > 0) lines.push("");
      if (groups.length === 0) lines.push(`  ${t("rights.copy.empty")}`);
      // A value of several lines stays under its name, so it cannot look like another one.
      for (const [index, group] of groups.entries())
        for (const [line, item] of group.entries())
          lines.push(
            `  ${groups.length > 1 ? (line === 0 ? `${index + 1}. ` : "   ") : ""}${item.name}: ${item.value.replace(BREAKS, "\n        ")}`,
          );
    }
    for (const note of notes) lines.push(`  ${note}`);
  }
  lines.push(
    ...documentLines(documents, locale, timeZone, t),
    ...holderLines(holders, locale, timeZone, t),
  );
  const shown = lines.map((line) => line.replaceAll("\t", " ").replace(HIDDEN, ""));
  // After the sentence that says what the file holds.
  if (lines.some((line) => line.search(HIDDEN) >= 0))
    shown.splice(4, 0, "", t("rights.copy.cleaned"));
  return `${shown.join("\n")}\n`;
}
