// SPDX-License-Identifier: AGPL-3.0-only
// During an in-place upgrade this web process can serve the previous schema.
// Fall back only when these deal functions are absent. Permission failures
// and errors inside the functions still follow the normal read handling.
import {
  type Deal,
  type DealStage,
  listDealStages,
  listDeals,
  managesDealStages,
  type PersonActor,
} from "@weft/core";
import type pg from "pg";

function dealFunctionMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "42883" &&
    (error.message.includes("weft.deals_for(") ||
      error.message.includes("weft.deal_stages_for(") ||
      error.message.includes("weft.manages_deal_stages("))
  );
}

/** Deals of one contact, or null when migration 0042 is not applied yet. */
export async function contactDealsWhenReady(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  contactId: string,
): Promise<readonly [readonly Deal[], readonly DealStage[]] | null> {
  try {
    return await Promise.all([
      listDeals(pool, companyId, person, contactId),
      listDealStages(pool, companyId, person),
    ]);
  } catch (error) {
    if (dealFunctionMissing(error)) return null;
    throw error;
  }
}

/** The board, or null when migration 0042 is not applied yet. */
export async function dealBoardWhenReady(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  contactId: string | null,
): Promise<{
  deals: readonly Deal[];
  stages: readonly DealStage[];
  canManage: boolean;
} | null> {
  try {
    const [deals, stages, canManage] = await Promise.all([
      listDeals(pool, companyId, person, contactId),
      listDealStages(pool, companyId, person),
      managesDealStages(pool, companyId, person),
    ]);
    return { deals, stages, canManage };
  } catch (error) {
    if (dealFunctionMissing(error)) return null;
    throw error;
  }
}
