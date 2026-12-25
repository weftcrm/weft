// SPDX-License-Identifier: AGPL-3.0-only
// The free hours that the website of a site shows, and the booking of one. The database decides
// both in one place (weft.site_free_visits). The contact and the appointment are made later by
// the worker, so no answer here depends on who is in the contacts.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import { withCompany } from "./context.ts";
import { CONTACT_BOOKING_SETTLED_REF, performAction } from "./core-actions.ts";
import { bodyOf, type Fields, isObject, keyOf, matching, say, siteRequest } from "./site-key.ts";
import { requireUuid } from "./team.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (value: string) =>
  DAY.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().startsWith(value);
/** The most days that one question about the free hours can cover. */
export const SITE_SLOT_DAYS = 31;

/** An hour with its distance from UTC, so that the hour that comes twice in autumn is certain. */
const moment = (value: unknown) =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d(:00(\.0{1,9})?)?(Z|[+-]\d\d:\d\d)$/.test(value) &&
  isDay(value.slice(0, 10)) &&
  !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
const BOOKING: Fields = { start: moment, place: matching(/^(shop|video)$/) };

const limit = (seconds: number, error = "limit") =>
  say(429, { error }, { "retry-after": String(seconds) });

/** Counts the question. Null when the key does not open; a Response when there are too many. */
async function ask(pool: pg.Pool, companyId: string, key: Buffer): Promise<Response | null | true> {
  try {
    const answer = await withCompany(pool, companyId, async (client) => {
      const { rows } = await client.query<{ answer: string | null }>(
        "select weft.web_ask($1) as answer",
        [key],
      );
      return rows[0]?.answer ?? null;
    });
    return answer === null ? null : answer === "open" || limit(60);
  } catch (error) {
    // A database one version older has no bookings.
    if ((error as { code?: unknown } | null)?.code === "42883") return null;
    throw error;
  }
}

/** The free hours, for a website whose key opens; null for every other request. */
export async function readSiteSlots(
  pool: pg.Pool,
  companyId: string,
  request: Request,
): Promise<Response | null> {
  const key = keyOf(request);
  const open = key && (await ask(pool, companyId, key));
  if (!key || !open) return null;
  if (open !== true) return open;
  const query = new URL(request.url).searchParams;
  const from = query.get("from");
  const days = query.get("days") ?? "7";
  const wrong = [...new Set(query.keys())].filter((name) => name !== "from" && name !== "days");
  if (query.getAll("from").length > 1 || (from !== null && !isDay(from))) wrong.push("from");
  if (query.getAll("days").length > 1 || !/^[1-9]\d?$/.test(days) || Number(days) > SITE_SLOT_DAYS)
    wrong.push("days");
  if (wrong.length)
    return say(400, {
      error: "invalid",
      fields: wrong.slice(0, 20).map((name) => name.slice(0, 60)),
    });
  const answer = await withCompany(pool, companyId, async (client) => {
    const { rows } = await client.query<{ answer: object | null }>(
      "select weft.web_slots($1, $2, $3) as answer",
      [key, from, Number(days)],
    );
    return rows[0]?.answer ?? null;
  });
  return answer && say(200, answer);
}

/** Books an hour for a visitor of a website whose key opens; null for every other request. */
export async function bookSiteVisit(
  pool: pg.Pool,
  companyId: string,
  request: Request,
): Promise<Response | null> {
  const key = keyOf(request);
  const open = key && (await ask(pool, companyId, key));
  if (!key || !open) return null;
  if (open !== true) return open;
  const body = await bodyOf(request);
  if (body === null) return say(413, { error: "too_big" });
  const read = siteRequest(body, BOOKING);
  if ("wrong" in read) return say(400, { error: "invalid", fields: read.wrong });
  const result = await withCompany(pool, companyId, async (client) => {
    const { rows } = await client.query<{ answer: unknown }>(
      "select weft.web_book($1, $2, $3, $4, $5, $6) as answer",
      [key, read.number, read.content, read.details, read.more.start, read.more.place === "video"],
    );
    return rows[0]?.answer;
  });
  if (!isObject(result)) return null;
  const { answer, ...booked } = result;
  switch (answer) {
    case "booked":
      return say(200, booked);
    case "taken":
    case "different":
      return say(409, { error: answer });
    case "place":
      return say(400, { error: "invalid", fields: ["place"] });
    case "person":
      return limit(86_400, "bookings");
    case "minute":
      return limit(60);
    case "day":
      return limit(3600);
    default:
      return null;
  }
}

/** Somebody decided about the booking, or the colleague cannot receive it. */
export class SiteBookingError extends Error {
  readonly problem: "stale" | "person";
  constructor(problem: "stale" | "person") {
    super(`the booking was not settled: ${problem}`);
    this.name = "SiteBookingError";
    this.problem = problem;
  }
}

/** Decides about a booking without an appointment: `assignee` receives it, or null frees its hour. */
export async function settleSiteBooking(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contact: string,
  booking: string,
  assignee: string | null,
): Promise<void> {
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_BOOKING_SETTLED_REF,
      target: { kind: "contact", id: requireUuid(contact, "the contact") },
      input: {
        booking: requireUuid(booking, "the booking"),
        assignee: assignee === null ? null : requireUuid(assignee, "a person"),
      },
    });
  } catch (error) {
    const code =
      error instanceof ActionFailedError ? (error.cause as { code?: unknown })?.code : undefined;
    if (code === "55000") throw new SiteBookingError("stale");
    if (code === "55006") throw new SiteBookingError("person");
    throw error;
  }
}
