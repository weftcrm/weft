// SPDX-License-Identifier: AGPL-3.0-only
import { agendaDay, contactRelationCursor } from "@weft/core";

/** The id of the section with the late tasks, on Home and in Agenda. */
export const LATE_TASKS = "late-tasks";

/** The id of the list of the day in Agenda. */
export const DAY_LIST = "day-list";

/** The page of a form of the late tasks: Home, or Agenda on one day, also of a whole shop. */
export type Desk = "/" | `/agenda?day=${string}`;

/** Where a change of a late task goes back to. Null for a form of the contact page. */
export function deskReturn(value: unknown): Desk | null {
  if (value === "/") return "/";
  const [, day, shop] =
    (typeof value === "string" &&
      /^\/agenda\?day=([0-9-]{10})(?:&shop=([0-9a-f-]{36}))?$/.exec(value)) ||
    [];
  if (!day || !agendaDay(day) || (shop && !contactRelationCursor(shop))) return null;
  return agendaPath(day, shop);
}

/** Agenda on one day: of the reader, or of everybody in `shop`. */
export function agendaPath(day: string, shop?: string | null): `/agenda?day=${string}` {
  return `/agenda?day=${day}${shop ? `&shop=${shop}` : ""}`;
}

/** The shop of an address of Agenda. */
export function deskShop(desk: Desk | undefined): string | null {
  return desk?.split("&shop=")[1] ?? null;
}
