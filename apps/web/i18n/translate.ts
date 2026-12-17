// SPDX-License-Identifier: AGPL-3.0-only
// Translation catalogs of the core. Every interface text is a key: en.json is
// the source and defines the keys, it.json translates every one of them. A text
// may hold placeholders such as {total}, which the caller fills in; every
// translation keeps the placeholders of its English source (a unit test checks).
import type { Locale } from "./locale";
import en from "./messages/en.json" with { type: "json" };
import it from "./messages/it.json" with { type: "json" };

export type MessageKey = keyof typeof en;

export type Catalog = Readonly<Record<MessageKey, string>>;

/** A catalog that lacks a key of en.json does not compile; extra keys fail a unit test. */
export const CATALOGS: Readonly<Record<Locale, Catalog>> = { en, it };

/** Values for the placeholders of a text, by name. */
export type MessageValues = Readonly<Record<string, string | number>>;

export type Translate = (key: MessageKey, values?: MessageValues) => string;

/** A placeholder: a name in braces, such as {total}. */
export const PLACEHOLDER = /\{([a-z][A-Za-z0-9]*)\}/g;

export function translator(locale: Locale): Translate {
  const catalog = CATALOGS[locale];
  return (key, values) => {
    const text = catalog[key];
    if (values === undefined) return text;
    // A placeholder without a value stays as it is, so a missing value shows.
    return text.replace(PLACEHOLDER, (whole, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : whole,
    );
  };
}
