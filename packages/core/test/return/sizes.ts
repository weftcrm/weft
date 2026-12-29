// SPDX-License-Identifier: AGPL-3.0-only
// Whether an ordinary index can refuse what the previous program writes. A B-tree refuses an entry
// that does not fit a third of a page, so the columns need a limit that the database itself
// enforces: the type, a check, or a reference to a column with a limit. What is not understood here
// counts as without a limit.

/** A column, and what limits a value in it. */
export interface Column {
  /** For example "weft.contacts.source". */
  name: string;
  /** format_type(): "text", "character varying(40)", "uuid". */
  type: string;
  /** The bytes of a fixed length, or -1. */
  length: number;
  /** pg_get_expr() of each check that names it, validated and enforced. */
  checks: readonly string[];
  /** The columns it refers to, validated and enforced. */
  references: readonly string[];
}

/** BTMaxItemSize of an 8 kB page, less the header of the entry and its null bitmap. */
const ROOM = 2704 - 16;
/** UTF-8. */
const PER_CHARACTER = 4;

/** Whether these columns together always fit one entry of a B-tree. */
export function fits(names: readonly string[], columns: ReadonlyMap<string, Column>): boolean {
  // The length word of a value, and its alignment.
  const all = names.reduce((sum, name) => sum + Math.ceil((bytesOf(name, columns) + 4) / 8) * 8, 0);
  return all <= ROOM;
}

/** The most bytes a value can take. Infinity when nothing known limits it. */
export function bytesOf(
  name: string,
  columns: ReadonlyMap<string, Column>,
  seen: readonly string[] = [],
): number {
  const column = columns.get(name);
  if (!column || seen.includes(name)) return Number.POSITIVE_INFINITY;
  if (column.length > 0) return column.length;
  const sized = /^(?:character varying|character)\((\d+)\)$/.exec(column.type)?.[1];
  const own = name.slice(name.lastIndexOf(".") + 1);
  return Math.min(
    ...(sized ? [Number(sized) * PER_CHARACTER] : []),
    ...(["text", "bytea"].includes(column.type)
      ? column.checks.map((check) => limitOf(check, own))
      : []),
    ...column.references.map((other) => bytesOf(other, columns, [...seen, name])),
  );
}

/** Splits an expression at `word` where no parenthesis or string is open. */
function split(text: string, word: string): string[] {
  const parts: string[] = [];
  let [from, depth, quoted] = [0, 0, false];
  for (let at = 0; at < text.length; at++) {
    const letter = text[at];
    if (letter === "'") quoted = !quoted;
    else if (quoted) continue;
    else if ("([".includes(letter ?? "")) depth++;
    else if (")]".includes(letter ?? "")) depth--;
    else if (!depth && text.startsWith(word, at)) {
      parts.push(text.slice(from, at));
      from = at + word.length;
      at = from - 1;
    }
  }
  return [...parts, text.slice(from)];
}
/** "(a) AND (b)" stays, "((a) AND (b))" loses the outer pair. */
function open(text: string): string {
  const inner = text.trim();
  if (!inner.startsWith("(") || !inner.endsWith(")")) return inner;
  let [depth, quoted] = [0, false];
  for (let at = 0; at < inner.length - 1; at++) {
    if (inner[at] === "'") quoted = !quoted;
    else if (!quoted && inner[at] === "(") depth++;
    else if (!quoted && inner[at] === ")") depth--;
    if (!depth) return inner;
  }
  return open(inner.slice(1, -1));
}

/** The most bytes that a check leaves to a column that is not null. */
function limitOf(check: string, column: string): number {
  const text = open(check);
  if (text === `${column} IS NULL`) return 0;
  if (/^(CASE|NOT)\s/.test(text)) return Number.POSITIVE_INFINITY;
  const either = split(text, " OR ");
  if (either.length > 1) return Math.max(...either.map((part) => limitOf(part, column)));
  const every = split(text, " AND ");
  if (every.length > 1) return Math.min(...every.map((part) => limitOf(part, column)));

  const [left = "", most = "", ...more] = split(text, " <= ");
  const [subject = "", list = "", ...others] = split(text, " = ");
  for (const [measure, right, rest] of [
    [left, most, more],
    [subject, list, others],
  ] as const) {
    const length = /^(char_length|length|octet_length)\((.*)\)$/.exec(open(measure));
    if (length && !rest.length && /^\d+$/.test(right.trim()) && named(length[2] ?? "") === column)
      return Number(right) * (length[1] === "octet_length" ? 1 : PER_CHARACTER);
  }
  const words =
    /^(?:ANY \(ARRAY\[((?:'(?:[^']|'')*'::text(?:, )?)+)\]\)|('(?:[^']|'')*'::text))$/.exec(
      list.trim(),
    );
  if (words && !others.length && named(subject) === column)
    return Math.max(
      ...[...(words[1] ?? words[2] ?? "").matchAll(/'((?:[^']|'')*)'::text/g)].map(
        ([, word = ""]) => Buffer.byteLength(word.replaceAll("''", "'")),
      ),
    );
  const [value = "", pattern = "", ...rest] = split(text, " ~ ");
  const regular = /^'\^((?:[^']|'')*)\$'::text$/.exec(pattern.trim())?.[1];
  if (regular !== undefined && !rest.length && named(value) === column)
    return patternLength(regular.replaceAll("''", "'")) * PER_CHARACTER;
  return Number.POSITIVE_INFINITY;
}
/** The column, also behind a collation. */
const named = (text: string) => open(open(text).replace(/ COLLATE "[^"]+"$/, ""));

/** The most characters of a pattern made of plain pieces, such as "[a-z][a-z0-9_]{0,63}". */
function patternLength(pattern: string): number {
  let [rest, length] = [pattern, 0];
  while (rest) {
    // One set of characters, one escaped sign or one plain character, and how often.
    const piece =
      /^(?:\[\^?\]?(?:\[:\w+:\]|[^\]\\[])*\]|\\[.*+?^$|(){}[\]\\/-]|[^\\[\](){}*+?|^$])(?:\{(\d+)(?:,(\d+))?\}|(\?))?/.exec(
        rest,
      );
    if (!piece || /^[*+?{]/.test(rest.slice(piece[0].length))) return Number.POSITIVE_INFINITY;
    length += Number(piece[2] ?? piece[1] ?? 1);
    rest = rest.slice(piece[0].length);
  }
  return length;
}
