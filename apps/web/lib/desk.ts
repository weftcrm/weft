// SPDX-License-Identifier: AGPL-3.0-only
import { agendaDay } from "@weft/core";

/** The id of the section with the late tasks, on Home and in Agenda. */
export const LATE_TASKS = "late-tasks";

/** The page of a form of the late tasks: Home, or Agenda on one day. */
export type Desk = "/" | `/agenda?day=${string}`;

/** Where a change of a late task goes back to. Null for a form of the contact page. */
export function deskReturn(value: unknown): Desk | null {
  if (value === "/") return "/";
  const day = typeof value === "string" ? /^\/agenda\?day=([0-9-]{10})$/.exec(value)?.[1] : null;
  return day && agendaDay(day) ? `/agenda?day=${day}` : null;
}
