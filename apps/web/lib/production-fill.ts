// SPDX-License-Identifier: AGPL-3.0-only
// The choices of a plugin screen for parts that are open for production, in the address of the page
// that completes them. They only fill in a form. Anybody can write such an address, so the page shows
// what the card offers and nothing else, and the save checks the choice like any other.
import type { PartChoice } from "@weft/core";

/** Eight lines with eight parts, as a proposal can have. */
const MAX_CHOICES = 64;
const MAX_CHARS = 8_000;
const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The choices in this text. Anything that is not one is left out. */
export function parseFill(text: unknown): readonly PartChoice[] {
  if (typeof text !== "string" || text.length > MAX_CHARS) return [];
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(list) || list.length > MAX_CHOICES) return [];
  return list.flatMap((item) => {
    if (!plain(item) || typeof item.line !== "string" || typeof item.part !== "string") return [];
    if (!plain(item.values)) return [];
    const values = Object.entries(item.values).filter(
      (entry): entry is [string, string | number] =>
        typeof entry[1] === "string" || typeof entry[1] === "number",
    );
    return [{ line: item.line, part: item.part, values: Object.fromEntries(values) }];
  });
}

/** The page that completes the parts, with these choices filled in: the order, or the draft. */
export function productionHref(
  quote: string,
  order: string | null,
  fill: readonly PartChoice[],
  code?: string,
): string {
  const query = new URLSearchParams();
  if (order) query.set("order", order);
  if (fill.length > 0) query.set("fill", JSON.stringify(fill));
  // Last and unescaped: a notice brings the number of its line along.
  const more = [query.toString(), code && `code=${code}`].filter(Boolean).join("&");
  return `/vendite/quotes/${quote}?${more}#production`;
}
