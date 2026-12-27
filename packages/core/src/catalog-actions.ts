// SPDX-License-Identifier: AGPL-3.0-only
// Catalog actions (S33). Each one is audited. None of them can be undone from
// the record history: removing a row, and correcting a recorded check, are
// later slices. Choosing the regime again is how a selection is replaced.

import type { ActionCall, ActionData, ActionDef, ActionFollow } from "./actions.ts";
import { examinePrices, type PriceFile, SALES_PRICES, type SalesAnswer } from "./price-exam.ts";
import { requireSalesBarrier } from "./quote-gate.ts";

export const PRODUCT_CREATED = "core.catalog.product_created";
export const VARIANT_CREATED = "core.catalog.variant_created";
export const PRICE_LIST_CREATED = "core.catalog.price_list_created";
export const PRICE_SET = "core.catalog.price_set";
export const PRICE_LINKED = "core.catalog.price_linked";
export const PRICE_WITHDRAWN = "core.catalog.price_withdrawn";
export const REGIME_SELECTED = "core.catalog.regime_selected";
export const REGIME_CHECKED = "core.catalog.regime_checked";

export const PRODUCT_CREATED_REF = `${PRODUCT_CREATED}@1`;
export const VARIANT_CREATED_REF = `${VARIANT_CREATED}@1`;
export const PRICE_LIST_CREATED_REF = `${PRICE_LIST_CREATED}@1`;
export const PRICE_SET_REF = `${PRICE_SET}@1`;
export const PRICE_LINKED_REF = `${PRICE_LINKED}@1`;
export const PRICE_WITHDRAWN_REF = `${PRICE_WITHDRAWN}@1`;
export const REGIME_SELECTED_REF = `${REGIME_SELECTED}@1`;
export const REGIME_CHECKED_REF = `${REGIME_CHECKED}@1`;

const KEEP = { keepDays: 365 } as const;
const REMOVE_LATER = "removing a catalog row is a later slice";

/** Sales is no longer as the person saw it in the exam of their file. Nothing is saved. */
export class PriceImportChangedError extends Error {}

/**
 * The place of a follow-up in its chain. The first action has checked the barrier for all of them, and
 * the last one of an import checks it again. Nothing outside this file can say so.
 */
const PLACE = Symbol("place in the chain");

/** What the first action of an import of prices carries: the exam to repeat and the other actions. */
export interface ImportInput {
  readonly [PLACE]?: "next" | "last";
  readonly exam?: { readonly file: PriceFile; readonly digest: string };
  readonly then?: readonly ActionFollow[];
}

/**
 * An import of prices is a chain of the ordinary actions in one transaction. The first one takes the
 * lock that every change of the catalogue takes and repeats the exam there: names of lists and
 * products are not unique in the database, so nothing else stops two imports of one file. The same
 * statement proves the session and the rights again, because the wait for the lock can be long.
 *
 * A check of the barrier reads the runner from the disk while the others wait, so a row never asks. An
 * import asks before the lock, after the wait for it, and when all the rows are written.
 */
function importable<Input>(action: ActionDef<Input>): ActionDef<Input & ImportInput> {
  return {
    ...action,
    statements: {
      ...action.statements,
      import_seen: "select weft.price_seen($1, $2, null, null, null, null, null, $3, $4)",
      import_sales: SALES_PRICES,
    },
    async run(data, call) {
      const { exam, then = [], [PLACE]: place } = call.input;
      if (!place) await requireSalesBarrier();
      if (exam) {
        // Without a price to compare it only takes the lock.
        await data.run("import_seen", [null, null, null, null]);
        await requireSalesBarrier();
        const now = examinePrices(exam.file, (await data.run<SalesAnswer>("import_sales")).rows[0]);
        if (now.imported) {
          const { id, amountMinor, withdrawn } = now.imported;
          await data.run("import_seen", [call.callId, id, amountMinor, withdrawn]);
          return UNCHANGED;
        }
        if (now.digest !== exam.digest) throw new PriceImportChangedError("the exam is old");
      }
      const done = await action.run(data, call);
      const follow = [...(done.follow ?? []), ...then];
      const last = place === "last" || exam !== undefined;
      if (last && follow.length === 0) await requireSalesBarrier();
      return {
        ...done,
        follow: follow.map((one, index) => ({
          ...one,
          input: {
            ...(one.input as object),
            [PLACE]: last && index === follow.length - 1 ? "last" : "next",
          },
        })),
      };
    },
  };
}

const PRODUCT_CREATED_ACTION: ActionDef<{ id: string; name: string }> = {
  id: PRODUCT_CREATED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "create", fields: ["name"] } },
  undo: { kind: "none", reason: REMOVE_LATER },
  content: KEEP,
  statements: {
    create_product: "select weft.catalog_product_create($1, $2, $3) as previous",
  },
  async run(data, call) {
    const written = await data.run<{ previous: string[] | null }>("create_product", [
      call.callId,
      call.input.id,
      call.input.name,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const VARIANT_CREATED_ACTION: ActionDef<{ id: string; productId: string; name: string }> = {
  id: VARIANT_CREATED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "create", fields: ["name"] } },
  undo: { kind: "none", reason: REMOVE_LATER },
  content: KEEP,
  statements: {
    create_variant: "select weft.catalog_variant_create($1, $2, $3, $4) as previous",
  },
  async run(data, call) {
    const written = await data.run<{ previous: string[] | null }>("create_variant", [
      call.callId,
      call.input.id,
      call.input.productId,
      call.input.name,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const PRICE_LIST_CREATED_ACTION: ActionDef<{
  id: string;
  name: string;
  currency: string;
  vatIncluded: boolean;
}> = {
  id: PRICE_LIST_CREATED,
  version: 1,
  target: "catalog",
  allow: {
    system: [],
    grant: {
      resource: "catalog",
      operation: "create",
      fields: ["name", "currency", "vat_included"],
    },
  },
  undo: { kind: "none", reason: REMOVE_LATER },
  content: KEEP,
  statements: {
    create_list: "select weft.catalog_price_list_create($1, $2, $3, $4, $5) as previous",
  },
  async run(data, call) {
    const written = await data.run<{ previous: string[] | null }>("create_list", [
      call.callId,
      call.input.id,
      call.input.name,
      call.input.currency,
      call.input.vatIncluded,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

/** The price that the person saw, or null when they saw none. */
export type SeenInput = {
  amountMinor: string;
  withdrawn: boolean;
  kind: string | null;
} | null;
const PRICE_SEEN = "select weft.price_seen($1, $2, $3, $4, $5, $6, $7, $8, $9) as unchanged";

/** The answer of a change that found the price as it asks. The call leaves no fact. */
const UNCHANGED = { unchanged: true, output: "unchanged" } as const;

/**
 * Refuses the change when the price is not the one that the person saw, and says true when it already
 * has the amount and the state that the change wants (`next`). It runs in the transaction
 * of the change and keeps the lock until its end. The database compares a confirmed request of an
 * assistant with the price on the confirmation by itself.
 */
async function requireSeen(
  data: ActionData,
  call: ActionCall<{ listId?: string; variantId?: string; seen?: SeenInput }>,
  next?: { amountMinor: string | undefined; withdrawn: boolean },
): Promise<boolean> {
  const { listId = null, variantId = null, seen } = call.input;
  if (call.actor.kind === "user" && call.actor.credential.kind === "confirmed") return false;
  if (seen === undefined) throw new Error("a change of a price says which price was seen");
  const { rows } = await data.run<{ unchanged: boolean }>("price_seen", [
    call.callId,
    listId === null ? call.target.id : null,
    listId,
    variantId,
    seen?.amountMinor ?? null,
    seen?.withdrawn ?? null,
    seen?.kind ?? null,
    next?.amountMinor ?? null,
    next?.withdrawn ?? null,
  ]);
  return rows[0]?.unchanged === true;
}

const PRICE_SET_ACTION: ActionDef<{
  listId: string;
  variantId: string;
  amountMinor: string;
  seen?: SeenInput;
  /** An import only: the article of a first price, whose id the database gives. */
  link?: { kind: string; item: string };
}> = {
  id: PRICE_SET,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["amount"] } },
  undo: { kind: "none", reason: REMOVE_LATER },
  content: KEEP,
  statements: {
    price_seen: PRICE_SEEN,
    set_price: "select weft.catalog_price_set($1, $2, $3, $4) as previous",
    price_id: "select id from weft.catalog_prices() where price_list_id = $1 and variant_id = $2",
  },
  async run(data, call) {
    const next = { amountMinor: call.input.amountMinor, withdrawn: false };
    if (await requireSeen(data, call, next)) return UNCHANGED;
    const written = await data.run<{ previous: string[] | null }>("set_price", [
      call.callId,
      call.input.listId,
      call.input.variantId,
      call.input.amountMinor,
    ]);
    const content = { previous: written.rows[0]?.previous ?? [] };
    const { listId, variantId, amountMinor, link } = call.input;
    if (!link) return { content };
    const [price] = (await data.run<{ id: string }>("price_id", [listId, variantId])).rows;
    if (!price) throw new Error("the new price is not there");
    const seen: SeenInput = { amountMinor, withdrawn: false, kind: null };
    const target = { kind: "catalog", id: price.id };
    return { content, follow: [{ action: PRICE_LINKED_REF, target, input: { ...link, seen } }] };
  },
};

// Both take the right to delete, which only the owner holds in the ready roles.
const OWNED_PRICE = {
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "delete", fields: ["amount"] } },
  content: KEEP,
} as const;

const PRICE_LINKED_ACTION: ActionDef<{ kind: string; item: string; seen: SeenInput }> = {
  ...OWNED_PRICE,
  id: PRICE_LINKED,
  undo: { kind: "none", reason: "Lines already name this price. Withdraw it and add another." },
  statements: {
    price_seen: PRICE_SEEN,
    link_price: "select weft.price_link($1, $2, $3, $4::jsonb) as previous",
  },
  async run(data, call) {
    await requireSeen(data, call);
    const written = await data.run<{ previous: string[] | null }>("link_price", [
      call.callId,
      call.target.id,
      call.input.kind,
      call.input.item,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const PRICE_WITHDRAWN_ACTION: ActionDef<{ seen: SeenInput }> = {
  ...OWNED_PRICE,
  id: PRICE_WITHDRAWN,
  undo: { kind: "none", reason: "Set the amount again to put the price back on sale." },
  statements: {
    price_seen: PRICE_SEEN,
    withdraw_price: "select weft.price_withdraw($1, $2) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const next = { amountMinor: call.input.seen?.amountMinor, withdrawn: true };
    if (await requireSeen(data, call, next)) return UNCHANGED;
    const written = await data.run<{ previous: string[] | null }>("withdraw_price", [
      call.callId,
      call.target.id,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const REGIME_SELECTED_ACTION: ActionDef<{ regimeId: string }> = {
  id: REGIME_SELECTED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: { kind: "none", reason: "Choose the regime again in settings" },
  content: KEEP,
  statements: {
    select_regime: "select weft.catalog_regime_select($1, $2) as previous",
  },
  async run(data, call) {
    if (call.actor.kind === "user" && call.actor.credential.kind === "confirmed")
      await requireSalesBarrier();
    const selected = await data.run<{ previous: string[] | null }>("select_regime", [
      call.callId,
      call.input.regimeId,
    ]);
    return { content: { previous: selected.rows[0]?.previous ?? [] } };
  },
};

const REGIME_CHECKED_ACTION: ActionDef<{ pluginId: string }> = {
  id: REGIME_CHECKED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: { kind: "none", reason: "The recorded check stays until a later correction" },
  content: KEEP,
  statements: {
    check_regime: "select weft.catalog_regime_check($1, $2) as previous",
  },
  async run(data, call) {
    const checked = await data.run<{ previous: string[] | null }>("check_regime", [
      call.callId,
      call.input.pluginId,
    ]);
    return { content: { previous: checked.rows[0]?.previous ?? [] } };
  },
};

export const SURCHARGE_SET = "core.catalog.surcharge_set";
const SURCHARGE_ACTION: ActionDef<{ group: string; name: string; bps: number }> = {
  id: SURCHARGE_SET,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: { kind: "none", reason: "Change the surcharge on the price list." },
  content: KEEP,
  statements: { set_surcharge: "select weft.catalog_surcharge_set($1,$2,$3,$4,$5) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const { group, name, bps } = call.input;
    const result = await data.run<{ previous: string[] }>("set_surcharge", [
      call.callId,
      call.target.id,
      group,
      name,
      bps,
    ]);
    return { content: { previous: result.rows[0]?.previous ?? [] } };
  },
};

export const CATALOG_ACTIONS = Object.freeze([
  SURCHARGE_ACTION,
  importable(PRICE_LIST_CREATED_ACTION),
  importable(PRICE_SET_ACTION),
  importable(PRICE_LINKED_ACTION),
  PRICE_WITHDRAWN_ACTION,
  importable(PRODUCT_CREATED_ACTION),
  REGIME_CHECKED_ACTION,
  REGIME_SELECTED_ACTION,
  importable(VARIANT_CREATED_ACTION),
]);
