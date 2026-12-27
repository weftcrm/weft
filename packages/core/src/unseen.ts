// SPDX-License-Identifier: AGPL-3.0-only
// The one check of the characters that nobody sees, for the import of prices and the forms of Sales.

// A no-break space, or another space that a web page has: the person sees a space, and saves one.
const SPACES = /\p{Zs}/gu;
// The marks inside an emoji: the selector after it, the joiner between two, the selector of a keycap
// and the letters of the three flags that are not of a country. Skin tones and the other flags can
// be seen, so they need no exception.
const EMOJI_MARKS =
  /(?<=\p{ExtPict})[\uFE0E\uFE0F]|(?<=\p{ExtPict}[\uFE0E\uFE0F\p{EMod}]?)\u200D(?=\p{ExtPict})|(?<=[0-9#*])\uFE0F(?=\u20E3)|(?<=\u{1F3F4})\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;
// With one of these, two names look the same and are not. Accents and combined letters are not here.
// Half of a pair of UTF-16 is not a character at all.
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** The text with ordinary spaces, or nothing when it has a character that nobody sees. */
export function seenText(text: string): string | undefined {
  return UNSEEN.test(text.replace(EMOJI_MARKS, "")) ? undefined : text.replace(SPACES, " ");
}

/** Where the text was typed, so the person is told which one to type again. */
export type UnseenField =
  | "product"
  | "variant"
  | "list"
  | "title"
  | "line"
  | "confirmed"
  | "price"
  | "discount"
  | "pay"
  | "note"
  | "reason";

/** The text typed in a form has a character that nobody sees. It is never quoted here. */
export class UnseenTextError extends Error {
  readonly code = "invisible" as const;
  readonly field: UnseenField;

  constructor(field: UnseenField) {
    super(`a typed text has a character that cannot be seen: ${field}`);
    this.name = "UnseenTextError";
    this.field = field;
  }
}

/**
 * For a text that a person types now. A text that is already saved is never asked. Save the text
 * that this gives, and not the one that was typed: its spaces are ordinary ones.
 */
export function requireSeen(text: string, field: UnseenField): string {
  const seen = seenText(text);
  if (seen === undefined) throw new UnseenTextError(field);
  return seen;
}

/**
 * The same, without the spaces at the two ends. Give it the text as it was typed, and never after a
 * trim: the trim of JavaScript also takes away characters that nobody can see. A tab and an ordinary
 * line break count as spaces.
 */
export function requireSeenTrimmed(text: string, field: UnseenField): string {
  return requireSeen(text.replace(/[\t\n\v\f\r]/g, " "), field).trim();
}
