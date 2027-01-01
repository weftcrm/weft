// SPDX-License-Identifier: AGPL-3.0-only
// tax_readiness raises 42501 when this person cannot read the catalog.
// Callers show that denial. They do not let it fail the request.
import { type PersonActor, readNumbering, readQuoteEditions, readTaxReadiness } from "@weft/core";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";

/** Undefined hides the feature. Null is an owner with no edition rule yet. */
export async function editionProfile(person: PersonActor) {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) return undefined;
  try {
    return await readQuoteEditions(pool, companyId, person);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    // Permission refused, or a database before migration 0201.
    if (code === "42501" || code === "42883") return undefined;
    throw error;
  }
}

export async function catalogTaxReadiness(person: PersonActor): Promise<string> {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return "missing";
  try {
    return await readTaxReadiness(pool, companyId, person);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "42501") return "denied";
    throw error;
  }
}

/** Whether this person holds the Sales settings grant that reads the numbering. */
export async function numberingReadable(person: PersonActor): Promise<boolean> {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return false;
  try {
    return (await readNumbering(pool, companyId, person)) !== null;
  } catch (error) {
    // Before migration 0045 the function does not exist yet.
    if ((error as { code?: string } | null)?.code === "42883") return false;
    throw error;
  }
}
