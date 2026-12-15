// SPDX-License-Identifier: AGPL-3.0-only
// During an in-place upgrade this web process can serve the previous schema.
// Fall back only when these deal functions are absent. Permission failures
// and errors inside the functions still follow the normal read handling.
import {
  type Deal,
  type DealStage,
  dealWritesOpen,
  listDealStages,
  listDeals,
  managesDealStages,
  mayCreateDeal,
  mayReadDeals,
  type PersonActor,
} from "@weft/core";
import type pg from "pg";

function dealFunctionMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "42883" &&
    (error.message.includes("weft.sales_available(") ||
      error.message.includes("weft.deals_for(") ||
      error.message.includes("weft.deal_stages_for(") ||
      error.message.includes("weft.manages_deal_stages(") ||
      error.message.includes("weft.may_read_deals(") ||
      error.message.includes("weft.may_create_deal("))
  );
}

/** Deals of one contact, plus whether this person may read or add them. */
export interface ContactDealBundle {
  readonly deals: readonly Deal[];
  readonly stages: readonly DealStage[];
  readonly canCreate: boolean;
  readonly canRead: boolean;
}

const CLOSED: ContactDealBundle = {
  deals: [],
  stages: [],
  canCreate: false,
  canRead: false,
};

/** Deals of one contact, or null when migration 0042 is not applied yet. */
export async function contactDealsWhenReady(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  contactId: string,
): Promise<ContactDealBundle | null> {
  try {
    const canRead = await mayReadDeals(pool, companyId, person);
    if (!canRead) return CLOSED;
    const writable = await dealWritesOpen(pool, companyId, person);
    const [deals, stages, canCreate] = await Promise.all([
      listDeals(pool, companyId, person, contactId, writable),
      listDealStages(pool, companyId, person),
      mayCreateDeal(pool, companyId, person, contactId, writable),
    ]);
    return { deals, stages, canCreate, canRead: true };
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
  writable: boolean;
  canCreate: boolean;
  canRead: boolean;
} | null> {
  try {
    const canRead = await mayReadDeals(pool, companyId, person);
    if (!canRead) return { ...CLOSED, writable: false, canManage: false };
    const writable = await dealWritesOpen(pool, companyId, person);
    const [deals, stages, canManage, canCreate] = await Promise.all([
      listDeals(pool, companyId, person, contactId, writable),
      listDealStages(pool, companyId, person),
      managesDealStages(pool, companyId, person, writable),
      contactId === null
        ? Promise.resolve(false)
        : mayCreateDeal(pool, companyId, person, contactId, writable),
    ]);
    return { deals, stages, writable, canManage, canCreate, canRead: true };
  } catch (error) {
    if (dealFunctionMissing(error)) return null;
    throw error;
  }
}
