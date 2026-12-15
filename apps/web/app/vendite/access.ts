// SPDX-License-Identifier: AGPL-3.0-only
// tax_readiness raises 42501 when this person cannot read the catalog.
// Callers show that denial. They do not let it fail the request.
import { type PersonActor, readNumbering, readTaxReadiness } from "@weft/core";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";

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
