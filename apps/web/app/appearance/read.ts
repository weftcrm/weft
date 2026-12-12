// SPDX-License-Identifier: AGPL-3.0-only
// What every page reads of the appearance (slice S24b): the company theme and
// the person's own mode and shortcut switch. Without a full session, or before
// migration 0030 grants the appearance functions (an upgrade in progress), the
// page draws Weft's default: Indigo, the system's mode, shortcuts on. A read
// that fails is logged and draws the default too, rather than break every page.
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

/** The appearance of the request's person, read once per request. */
export const readRequestAppearance = cache(async (): Promise<Appearance> => {
  try {
    const person = await viewer();
    const pool = businessPool();
    const companyId = instanceCompanyId();
    if (person === undefined || pool === undefined || companyId === undefined) {
      return DEFAULT_APPEARANCE;
    }
    if (!(await appearanceAvailable(pool, companyId))) return DEFAULT_APPEARANCE;
    return await readAppearance(pool, companyId, person);
  } catch (error) {
    logEvent("appearance.unavailable", error);
    return DEFAULT_APPEARANCE;
  }
});
