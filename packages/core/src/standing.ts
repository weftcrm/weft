// SPDX-License-Identifier: AGPL-3.0-only
// What a session is now (slice S11): full, restricted to the second factor, or
// no session at all.
//
// The rule, kept here as a pure function with its unit test and in the
// database as weft.second_factor_needed() (migration 0013), which decides:
// a session needs the second factor to be a full one when the person enrolled
// one, when a role of the person requires it, or when the session was not
// opened by a password. A sign-in provider never stands for the second factor
// (decision of 2026-12-07): `firstFactor` "provider" is the hook for when
// providers arrive, and nothing opens such a session yet.
//
// The app asks the database on every request that carries a session
// (sessionStanding()), so a change of roles, of a role's requirement, a reset
// of the second factor or a deactivation applies at the next request.
import type pg from "pg";
import { withCompany } from "./context.ts";

/** How a session was opened. */
export type FirstFactor = "password" | "provider";

/** A session that is one: full, or restricted to the second factor. */
export type Standing = "full" | "restricted";

/** What decides whether a session needs the second factor. */
export interface SecondFactorFacts {
  /** The person enrolled the code of an authenticator app. */
  readonly enrolled: boolean;
  /** A role of the person requires the second factor. */
  readonly roleRequires: boolean;
  readonly firstFactor: FirstFactor;
}

/** Whether a session needs the second factor to be a full one. */
export function secondFactorNeeded(facts: SecondFactorFacts): boolean {
  return facts.enrolled || facts.roleRequires || facts.firstFactor !== "password";
}

/**
 * What a session that is open, of an active person, is: full when it passed
 * the second factor of an enrolled person, or needs none; restricted otherwise.
 */
export function standingOf(facts: SecondFactorFacts & { passedSecondFactor: boolean }): Standing {
  if (facts.passedSecondFactor && facts.enrolled) return "full";
  return secondFactorNeeded(facts) ? "restricted" : "full";
}

/**
 * What the session whose token is `token` is now, in company `companyId`, as
 * the database decides it (weft.session_standing()): null when it is no
 * session (unknown, expired, issued under an older credential version, or of a
 * deactivated person). `pool` is the runtime pool.
 */
export async function sessionStanding(
  pool: pg.Pool,
  companyId: string,
  token: string,
): Promise<Standing | null> {
  const result = await withCompany(pool, companyId, (client) =>
    client.query<{ standing: Standing | null }>("select weft.session_standing($1) as standing", [
      token,
    ]),
  );
  const standing = result.rows[0]?.standing ?? null;
  if (standing !== null && standing !== "full" && standing !== "restricted") {
    throw new Error("the database answered an unknown standing");
  }
  return standing;
}
