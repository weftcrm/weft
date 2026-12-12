// SPDX-License-Identifier: AGPL-3.0-only
// What every page reads of the appearance (slice S24b): the company theme and
// the person's own mode and shortcut switch. Without a full session the page
// draws Weft's default: Indigo, the system's mode, shortcuts on. Before
// migration 0030 grants the appearance functions (an upgrade in progress), or
// when the read fails (logged), the appearance is unavailable: a new page
// draws the default too, rather than break, but a page already open keeps the
// last appearance it drew (RootAppearance), so a person who turned single-key
// shortcuts off never gets them back from a read that failed.
import {
  type Appearance,
  appearanceAvailable,
  DEFAULT_APPEARANCE,
  readAppearance,
} from "@weft/core";
import { cache } from "react";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { viewer } from "../contacts/read";

/** What a request reads of the appearance: a person's, none, or a read that did not answer. */
export type AppearanceRead =
  | { state: "person"; appearance: Appearance }
  | { state: "visitor" }
  | { state: "unavailable" };

/** The appearance read of the request's person, once per request. */
export const readAppearanceState = cache(async (): Promise<AppearanceRead> => {
  try {
    const person = await viewer();
    if (person === undefined) return { state: "visitor" };
    const pool = businessPool();
    const companyId = instanceCompanyId();
    if (pool === undefined || companyId === undefined) return { state: "unavailable" };
    if (!(await appearanceAvailable(pool, companyId))) return { state: "unavailable" };
    return { state: "person", appearance: await readAppearance(pool, companyId, person) };
  } catch (error) {
    logEvent("appearance.unavailable", error);
    return { state: "unavailable" };
  }
});

/** The appearance a page draws: the person's, or Weft's default. */
export const readRequestAppearance = cache(async (): Promise<Appearance> => {
  const read = await readAppearanceState();
  return read.state === "person" ? read.appearance : DEFAULT_APPEARANCE;
});
