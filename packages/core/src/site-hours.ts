// SPDX-License-Identifier: AGPL-3.0-only
// The opening hours of each site and who receives its bookings. The free hours
// themselves are read in the database only, by weft.site_free_visits (site-booking.ts).
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction, SITE_HOURS_SET_REF } from "./core-actions.ts";
import { requireUuid } from "./team.ts";

/** One interval: of a weekday (1 is Monday), or of one date. A date without times is closed. */
export interface SiteInterval {
  readonly weekday: number | null;
  /** YYYY-MM-DD. */
  readonly day: string | null;
  /** HH:MM, in the time zone of the site. */
  readonly opens: string | null;
  readonly closes: string | null;
}

export interface SiteHours {
  /** The length of a visit and the pause after it, in minutes. */
  readonly minutes: number;
  readonly gap: number;
  /** How long before a visit it can still be booked, in minutes. */
  readonly notice: number;
  readonly daysAhead: number;
  /** The people who receive the bookings: an hour is free when one of them is. */
  readonly receivers: readonly string[];
  /** Whether the website also offers a visit by video. Absent is no. */
  readonly video?: boolean;
  readonly hours: readonly SiteInterval[];
}

export interface SiteHoursView {
  readonly id: string;
  readonly zone: string;
  /** What `setSiteHours` needs to notice that somebody changed the hours in the meantime. */
  readonly mark: string;
  readonly saved: SiteHours | null;
  /** The day it is now at the site. */
  readonly today: string;
  readonly people: readonly { readonly id: string; readonly name: string | null }[];
  /** Why nothing is free: no opening hours, or nobody who receives the bookings. */
  readonly problem: "hours" | "people" | null;
  /** The Google Calendar of somebody who receives the bookings is not up to date. */
  readonly late: boolean;
  /** The first free hour, as YYYY-MM-DDTHH:MM. */
  readonly next: string | null;
}

export const SITE_HOURS_BOUNDS = {
  minutes: { min: 5, max: 480 },
  gap: { min: 0, max: 240 },
  notice: { min: 0, max: 43_200 },
  daysAhead: { min: 1, max: 60 },
} as const;

/** What is wrong with the hours a person sent. */
export type SiteHoursProblem = "number" | "time" | "order" | "overlap" | "date";
export class SiteHoursInputError extends Error {
  readonly problem: SiteHoursProblem;
  constructor(problem: SiteHoursProblem) {
    super(`invalid opening hours: ${problem}`);
    this.name = "SiteHoursInputError";
    this.problem = problem;
  }
}

/** Somebody changed the hours, or who works at the site, after the person read them. */
export class SiteHoursStaleError extends Error {
  constructor() {
    super("the opening hours changed after this change was made from them");
    this.name = "SiteHoursStaleError";
  }
}

/** The sites whose hours `viewer` may change; empty for everybody else. */
export async function readSiteHours(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<readonly SiteHoursView[]> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const { rows } = await client.query<{ sites: SiteHoursView[] }>(
      "select weft.site_hours_for() as sites",
    );
    return rows[0]?.sites ?? [];
  });
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const isDay = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().startsWith(value);

/** The hours to save, or a SiteHoursInputError. The database checks the same rules again. */
export function siteHours(input: SiteHours): SiteHours {
  for (const [name, { min, max }] of Object.entries(SITE_HOURS_BOUNDS)) {
    const value = input[name as keyof typeof SITE_HOURS_BOUNDS];
    if (!Number.isInteger(value) || value < min || value > max)
      throw new SiteHoursInputError("number");
  }
  const days = new Map<string, SiteInterval[]>();
  for (const { weekday, day, opens, closes } of input.hours) {
    if (day === null ? !(weekday && weekday >= 1 && weekday <= 7) : weekday !== null || !isDay(day))
      throw new SiteHoursInputError("date");
    if (opens !== null || closes !== null || day === null) {
      if (!TIME.test(opens ?? "") || !TIME.test(closes ?? ""))
        throw new SiteHoursInputError("time");
      if ((opens ?? "") >= (closes ?? "")) throw new SiteHoursInputError("order");
    }
    const key = day ?? String(weekday);
    days.set(key, [...(days.get(key) ?? []), { weekday, day, opens, closes }]);
  }
  for (const list of days.values()) {
    list.sort((a, b) => (a.opens ?? "").localeCompare(b.opens ?? ""));
    if (list.some((next, i) => i > 0 && (next.opens ?? "") < (list[i - 1]?.closes ?? "24:00")))
      throw new SiteHoursInputError("overlap");
  }
  return {
    minutes: input.minutes,
    gap: input.gap,
    notice: input.notice,
    daysAhead: input.daysAhead,
    receivers: [...new Set(input.receivers.map((id) => requireUuid(id, "a person")))].sort(),
    video: input.video === true,
    hours: [...days.values()].flat(),
  };
}

/** `actor` replaces the hours of `site`, starting from the ones that `mark` names. */
export async function setSiteHours(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  site: string,
  mark: string,
  input: SiteHours,
): Promise<void> {
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: SITE_HOURS_SET_REF,
      target: { kind: "site", id: requireUuid(site, "the site") },
      input: { mark, data: siteHours(input) },
    });
  } catch (error) {
    if (error instanceof ActionFailedError && (error.cause as { code?: unknown })?.code === "WFH01")
      throw new SiteHoursStaleError();
    throw error;
  }
}
