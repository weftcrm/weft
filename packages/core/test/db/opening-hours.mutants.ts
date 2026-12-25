// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the opening hours and of the free hours: one for each guard.
// MUTANT_SUITE=opening-hours scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const free = "weft.site_free_visits(uuid,date,integer,timestamptz)";
const view = "weft.site_hours_for()";
const people = "weft.site_people(uuid)";
const set = "weft.team_set_site_hours(uuid,uuid,text,jsonb)";

const WEEK =
  "offers the hours of the week, and none on a day closed or on a special day without hours";
const PAUSE =
  "counts the length of a visit and the pause after it, and never passes the closing hour";
const WHEN = "keeps the notice, the days ahead and the limit of days";
const VISIT =
  "takes away an appointment of who receives, and gives its hour back when it is cancelled";
const DONE = "frees the hour of an appointment that has its outcome already";
const LENGTH =
  "gives a meeting the length of a visit, and a call the length in the Google settings";
const CASE = "takes away an after-sales appointment while it is scheduled";
const GOOGLE = "takes away the events of Google, whole days included, but not the ones marked free";
const LINK = "uses the length that an appointment has in Google, until its link ends";
const UNREAD = "does not offer a person whose connected calendar was never read";
const ONE = "offers an hour while one of the people who receive is free for the whole visit";
const LEFT = "stops counting a person who leaves the site or is deactivated";
const CLOCK =
  "does not offer an hour that the clock skips, and offers once an hour that comes twice";
const ZONE = "reads the hours in the zone of the site";
const WHY = "tells who configures the site why nothing is free";
const RIGHT = "lets only a person who may change a site read and set its hours";
const TWO = "lets one of two changes win, and tells the other that the data changed";
const GONE = "refuses a person who no longer works at the site as a change of the data";
const FACT = "writes who changed the hours, with the ones before and after";
const BAD =
  "refuses in the database hours that overlap, end before they start or are out of bounds";

export const HOURS_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  closedDay: mutant(
    WEEK,
    "day closed",
    free,
    `and not exists (
           select from weft.site_hours x
            where x.company_id = company and x.site_id = p_site and x.day = d.day)`,
    "",
  ),
  pause: mutant(PAUSE, "pause", free, "b.minutes + b.gap)", "b.minutes)"),
  notice: mutant(
    WHEN,
    "notice",
    free,
    "v.since >= p_now + make_interval(mins => b.notice)",
    "v.since >= p_now",
  ),
  ahead: mutant(
    WHEN,
    "days ahead",
    free,
    "least(p_from + p_days - 1, today + b.days_ahead)",
    "p_from + p_days - 1",
  ),
  limit: mutant(WHEN, "limit of days", free, "p_days between 1 and 31", "p_days > 0"),
  live: mutant(VISIT, "given back", free, "and weft.activity_live(a)", ""),
  receivers: mutant(VISIT, "taken", free, "p.id = any (b.receivers)\n         and", ""),
  each: mutant(ONE, "whole visit", free, "x.person = p.id\n         and", ""),
  outcome: mutant(DONE, "outcome", free, "and a.outcome_code is null", ""),
  visitLength: mutant(
    LENGTH,
    "length of a visit",
    free,
    "case when a.kind = 'meeting' then v.minutes end",
    "null",
  ),
  callLength: mutant(LENGTH, "length of a call", free, "and h.operation = 'settings'", "and false"),
  scheduled: mutant(CASE, "resolved", free, "and a.state = 'scheduled'", ""),
  marked: mutant(GOOGLE, "marked free", free, "e.value ->> 'free' is distinct from 'true'", "true"),
  several: mutant(GOOGLE, "several days", free, "(e.value ->> 'until')::timestamp", "null"),
  actual: mutant(LINK, "length of Weft", free, "l.value ->> 'actual' = 'true'", "true"),
  ended: mutant(LINK, "link ended", free, "and l.value ->> 'state' is distinct from 'retired'", ""),
  unread: mutant(UNREAD, "never read", free, "and a.window_day is null)", "and false)"),
  saysUnread: mutant(UNREAD, "says never read", view, "a.window_day is null or", ""),
  saysFailed: mutant(UNREAD, "says failed", view, "or a.error_since is not null", ""),
  whole: mutant(
    ONE,
    "whole visit",
    free,
    "x.since < v.since + make_interval(mins => b.minutes)",
    "x.since <= v.since",
  ),
  here: mutant(LEFT, "left", people, "and us.site_id = p_site", ""),
  active: mutant(LEFT, "deactivated", people, "and u.deactivated_at is null", ""),
  skipped: mutant(
    CLOCK,
    "skipped",
    free,
    "weft.activity_instant(t.wall, zone)",
    "(t.wall at time zone zone)",
  ),
  closing: mutant(
    CLOCK,
    "after closing",
    free,
    "and v.since + make_interval(mins => b.minutes) <= v.closes",
    "",
  ),
  zone: mutant(ZONE, "zone", free, "coalesce(s.time_zone, c.time_zone) into", "c.time_zone into"),
  later: mutant(WHY, "later", view, "z.today + 31", "z.today"),
  right: mutant(
    RIGHT,
    "hidden settings",
    view,
    "and weft.grant_covers(viewer, 'site', 'update', '{name}', s.id, array[s.id], null)",
    "",
  ),
  stale: mutant(
    TWO,
    "one lost",
    set,
    "p_mark is distinct from weft.site_hours_mark(before)",
    "false",
  ),
  gone: mutant(
    GONE,
    "not here",
    set,
    "exists (select from unnest(chosen) as p(id) where p.id not in (select weft.site_people(p_site)))",
    "false",
  ),
  before: mutant(
    FACT,
    "before and after",
    set,
    "before::text",
    "weft.site_hours_saved(p_site)::text",
  ),
  overlap: mutant(BAD, "overlap", set, "x.opens < y.closes and y.opens < x.closes", "false"),
  closedOpen: mutant(BAD, "closed and open", set, "x.opens is null or y.opens is null or", ""),
};
