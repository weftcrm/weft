// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { applyTimeline, type TimelineSource } from "./agenda.ts";
import type { ImportSessionCredentials } from "./session.ts";
export type StatusImport = TimelineSource & {
  kind: "status_change";
  fromStatus: string;
  toStatus: string;
  deadline?: string;
};
export function importStatusChange(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: StatusImport,
) {
  return applyTimeline(pool, company, person, session, input);
}
