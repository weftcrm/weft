// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  CatalogDeniedError,
  CatalogInputError,
  createPriceList,
  type LineItem,
  linkPrice,
  listTaxRegimes,
  QuoteLineRefusedError,
  QuoteSalesOffError,
  type SeenPrice,
  setPrice,
  setSurcharge,
  UnseenTextError,
  withdrawPrice,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { parseEuros } from "../../../lib/money";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

/** Why a change was refused. An unknown error goes to the log. */
function failure(error: unknown) {
  if (error instanceof QuoteSalesOffError) return "catalog_off";
  if (error instanceof QuoteLineRefusedError && error.problem === "size_outside")
    return "size_outside";
  // An article has one price on sale. Other refusals come from the plugin of the kind.
  if (error instanceof QuoteLineRefusedError)
    return error.problem === "price_taken" || error.problem === "price_changed"
      ? error.problem
      : "plugin_off";
  if (error instanceof UnseenTextError) return "invisible_list";
  if (error instanceof CatalogInputError) return "invalid";
  if (error instanceof CatalogDeniedError) return "denied";
  logEvent("catalog.failed", error);
  return "unavailable";
}

/** Creates a price list. Currency other than EUR is refused. VAT included is the default. */
export async function createPriceListAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "created";
  const vatIncluded = form.get("vatIncluded") === "yes";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      if (
        !vatIncluded &&
        (await listTaxRegimes(pool, companyId, person)).some(
          (r) => r.selected && r.mode === "included_only",
        )
      )
        code = "tax_included";
      else
        await createPriceList(
          pool,
          companyId,
          person,
          text(form, "name"),
          text(form, "currency"),
          vatIncluded,
        );
    } catch (error) {
      code = failure(error);
    }
  }
  redirect(`/vendite/price-lists?code=${code}`);
}

/** Sets the first price of a variant in a list, in integer cents. The typed amount is not copied into the address. */
export async function setPriceAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const amount = parseEuros(text(form, "amount"));
  let code = "created";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else if (amount === null) code = "invalid";
  else {
    try {
      const list = text(form, "list");
      if (!(await setPrice(pool, companyId, person, list, text(form, "variant"), amount)))
        code = "price_same";
    } catch (error) {
      code = failure(error);
      // The form shows no present amount, so it changes none.
      if (code === "price_changed") code = "price_exists";
    }
  }
  redirect(`/vendite/price-lists?code=${code}`);
}

/** One change of a price in the table. `seen` is the price that the page showed. */
export type PriceChange = { readonly id: string; readonly seen: SeenPrice } & (
  | {
      readonly do: "amount";
      readonly list: string;
      readonly variant: string;
      readonly amount: string;
    }
  | { readonly do: "restore"; readonly list: string; readonly variant: string }
  | { readonly do: "withdraw" }
  | { readonly do: "link"; readonly kind: string; readonly item: LineItem }
);
const DONE = {
  amount: "price_set",
  restore: "price_restored",
  withdraw: "price_withdrawn",
  link: "price_linked",
} as const;

/**
 * Changes one price and draws the page again. The database checks the right of the person, and saves
 * nothing when the price is no longer the one that the page showed.
 */
export async function changePriceAction(asked: PriceChange) {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const company = instanceCompanyId();
  if (!pool || !company) return { code: "unavailable", done: false } as const;
  if (!Object.hasOwn(DONE, asked.do)) return { code: "invalid", done: false } as const;
  // Only a price that is off sale can go back on sale, and only a price on sale can change.
  const seen = { ...asked.seen, withdrawn: asked.do === "restore" };
  let saved = true;
  try {
    if (asked.do === "withdraw") saved = await withdrawPrice(pool, company, person, asked.id, seen);
    else if (asked.do === "link")
      await linkPrice(pool, company, person, asked.id, asked.kind, asked.item, seen);
    else {
      const amount = asked.do === "amount" ? parseEuros(asked.amount) : seen.amountMinor;
      if (amount === null) return { code: "invalid", done: false } as const;
      saved = await setPrice(pool, company, person, asked.list, asked.variant, amount, seen);
    }
  } catch (error) {
    const code = failure(error);
    if (code === "price_changed") revalidatePath("/vendite/price-lists");
    return { code, done: false } as const;
  }
  revalidatePath("/vendite/price-lists");
  return { code: saved ? DONE[asked.do] : "price_same", done: true } as const;
}

/** A percentage with two decimal places has the same scale as a price in cents. */
export async function setSurchargeAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const rate = parseEuros(text(form, "percent"));
  let code = "created";
  if (!pool || !companyId) code = "unavailable";
  else if (rate === null) code = "invalid";
  else {
    try {
      await setSurcharge(pool, companyId, person, {
        priceListId: text(form, "surchargeList"),
        group: text(form, "group").trim(),
        name: text(form, "name").trim(),
        bps: Number(rate),
      });
    } catch (error) {
      code = failure(error);
    }
  }
  redirect(`/vendite/price-lists?code=${code}`);
}
