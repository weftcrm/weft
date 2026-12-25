// SPDX-License-Identifier: AGPL-3.0-only
/** The texts of the form of the opening hours: "settings.hours." and one of these names. */
export const SITE_HOURS_TEXTS = [
  "week",
  "closed",
  "opens",
  "closes",
  "add",
  "remove",
  "same",
  "days",
  "days.hint",
  "days.add",
  "day",
  "day.closed",
  "minutes",
  "gap",
  "notice",
  "ahead",
  "receivers",
  "receivers.hint",
  "receivers.none",
  "video",
  "video.hint",
  "hidden",
  "save",
  "reload",
  "error.changed",
  "error.number",
  "error.time",
  "error.order",
  "error.overlap",
  "error.date",
  "error.denied",
  "error.failed",
] as const;
export type SiteHoursText = (typeof SITE_HOURS_TEXTS)[number];
export type SiteHoursTexts = Readonly<Record<SiteHoursText, string>>;
export type SiteHoursAnswer = Extract<SiteHoursText, `error.${string}`> | null;
