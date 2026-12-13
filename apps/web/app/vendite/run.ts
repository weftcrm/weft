// SPDX-License-Identifier: AGPL-3.0-only
import "server-only";
import { venditeAction } from "@weft/core";
import { instanceCompanyId } from "../../lib/company";
import { businessPool, pluginHostPool } from "../../lib/database";
import { viewer } from "../contacts/read";

/** One Sales action, the same code at the page and at the route. */
export async function runVendite(operation: unknown): Promise<string> {
  const actor = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!actor || !pool || companyId === undefined) return "denied";
  return venditeAction(pool, pluginHostPool(), companyId, actor, operation);
}
