// SPDX-License-Identifier: AGPL-3.0-only
// tax_readiness raises 42501 when this person cannot read the catalog.
// Callers show that denial. They do not let it fail the request.
import { type PersonActor, readTaxReadiness } from "@weft/core";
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
