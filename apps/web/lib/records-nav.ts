// SPDX-License-Identifier: AGPL-3.0-only
// Whether the command bar may offer Record types. The page already answers
// 42501 and a missing catalogue with nothing to show; the command follows that.
import { readRecordTypes } from "@weft/core";
import { viewer } from "../app/contacts/read";
import { instanceCompanyId } from "./company";
import { businessPool } from "./database";

/** True when this person can read the record-type catalogue. */
export async function recordCatalogVisible(): Promise<boolean> {
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!person || !pool || companyId === undefined) return false;
  try {
    return (await readRecordTypes(pool, companyId, person)) !== null;
  } catch (error) {
    console.error("records.catalog", error instanceof Error ? error.name : "error");
    return false;
  }
}
