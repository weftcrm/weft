// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  CatalogDeniedError,
  CatalogInputError,
  createPriceList,
  type LineItem,
  linkPrice,
  listPrices,
  QuoteLineRefusedError,
  QuoteSalesOffError,
  setPrice,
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
  // A linked article has one price on sale. Any other refusal comes from the plugin of the kind.
  if (error instanceof QuoteLineRefusedError)
    return error.problem === "price_taken" ? "price_taken" : "plugin_off";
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

/** Sets one price in integer cents. The typed amount is not copied into the address. */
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
      await setPrice(pool, companyId, person, text(form, "list"), text(form, "variant"), amount);
    } catch (error) {
      code = failure(error);
    }
  }
  redirect(`/vendite/price-lists?code=${code}`);
}

/** One change of a price in the table. `seen` is the amount that the page showed. */
export type PriceChange = { readonly id: string } & (
  | { readonly do: "amount"; readonly amount: string; readonly seen: string }
  | { readonly do: "restore" | "withdraw" }
  | { readonly do: "link"; readonly kind: string; readonly item: LineItem }
);
const DONE = {
  amount: "price_set",
  restore: "price_restored",
  withdraw: "price_withdrawn",
  link: "price_linked",
} as const;

/** Changes one price and draws the page again. The database checks the right of the person. */
export async function changePriceAction(asked: PriceChange) {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const company = instanceCompanyId();
  if (!pool || !company) return { code: "unavailable", done: false } as const;
  if (!Object.hasOwn(DONE, asked.do)) return { code: "invalid", done: false } as const;
  try {
    const price = (await listPrices(pool, company, person)).find(({ id }) => id === asked.id);
    if (!price) return { code: "denied", done: false } as const;
    // Someone else was here first: saving the amount would undo their change without a word.
    const stale =
      price.withdrawn !== (asked.do === "restore") ||
      (asked.do === "amount" && price.amountMinor.toString() !== asked.seen);
    if (stale) {
      revalidatePath("/vendite/price-lists");
      return { code: "price_changed", done: false } as const;
    }
    if (asked.do === "withdraw") await withdrawPrice(pool, company, person, price.id);
    else if (asked.do === "link")
      await linkPrice(pool, company, person, price.id, asked.kind, asked.item);
    else {
      const amount = asked.do === "amount" ? parseEuros(asked.amount) : price.amountMinor;
      if (amount === null) return { code: "invalid", done: false } as const;
      await setPrice(pool, company, person, price.priceListId, price.variantId, amount);
    }
  } catch (error) {
    return { code: failure(error), done: false } as const;
  }
  revalidatePath("/vendite/price-lists");
  return { code: DONE[asked.do], done: true } as const;
}
