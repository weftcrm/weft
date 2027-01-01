// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import type { PrintSettings, QuoteEditionProfile } from "@weft/core";

export const languages = ["it", "en"] as const;
export type Language = (typeof languages)[number];

export function editionFor(
  profile: QuoteEditionProfile | null,
  settings: PrintSettings,
  locale: Language,
) {
  // Unlike ordinary prints, English approval never inherits the default pair.
  const pair = locale === "it" ? settings : settings.english;
  const reviewed = {
    terms: pair?.terms ?? "",
    termsVersion: pair?.termsVersion ?? "",
    privacy: pair?.privacy ?? "",
    privacyVersion: pair?.privacyVersion ?? "",
  };
  const expected = profile?.[locale] ?? null;
  const counter = profile?.counter ?? 0;
  const complete = Object.values(reviewed).every((value) => value.trim().length > 0);
  // A change to unapproved texts need not advance the profile counter.
  // Post a small comparison value rather than the two potentially long texts.
  const revision = createHash("sha256")
    .update(JSON.stringify([profile?.id, counter, locale, expected, reviewed]))
    .digest("hex");
  return { locale, expected, counter, reviewed, complete, revision };
}
