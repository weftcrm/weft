// SPDX-License-Identifier: AGPL-3.0-only
// The languages of the interface and how a request picks one. English is the
// source language; Italian is the first translation.

export const LOCALES = ["en", "it"] as const;

export type Locale = (typeof LOCALES)[number];

/** The language every text is written in first, and the fallback for everything else. */
export const SOURCE_LOCALE: Locale = "en";

/** Remembers the language a person picked in Settings, in that browser. */
export const LOCALE_COOKIE = "weft_locale";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/** A language range with a valid weight (RFC 9110 §12.5.4), such as `it-IT;q=0.8`. */
const RANGE = /^([a-z]{1,8}(?:-[a-z0-9]{1,8})*|\*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/;

/**
 * The language tags of an Accept-Language header, best first. Malformed
 * entries and entries with weight 0 are dropped; equal weights keep their order.
 */
export function preferredLanguages(header: string): string[] {
  const ranges: { tag: string; weight: number }[] = [];
  for (const part of header.toLowerCase().split(",")) {
    const match = RANGE.exec(part.trim());
    if (!match?.[1]) continue;
    const weight = match[2] === undefined ? 1 : Number(match[2]);
    if (weight > 0) ranges.push({ tag: match[1], weight });
  }
  return ranges.sort((a, b) => b.weight - a.weight).map((range) => range.tag);
}

/**
 * The language of a request: the one picked in Settings (the cookie), else
 * the browser's best supported language, else the source language.
 */
export function resolveLocale(request: {
  cookie?: string | undefined;
  acceptLanguage?: string | null | undefined;
}): Locale {
  if (isLocale(request.cookie)) return request.cookie;
  for (const tag of preferredLanguages(request.acceptLanguage ?? "")) {
    const language = tag.split("-")[0];
    if (isLocale(language)) return language;
  }
  return SOURCE_LOCALE;
}
