// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  CatalogDeniedError,
  CatalogInputError,
  createPriceList,
  QuoteLineRefusedError,
  QuoteSalesOffError,
  setPrice,
} from "@weft/core";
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
      if (error instanceof QuoteSalesOffError) code = "catalog_off";
      else if (error instanceof CatalogInputError) code = "invalid";
      else if (error instanceof CatalogDeniedError) code = "denied";
      else {
        logEvent("catalog.failed", error);
        code = "unavailable";
      }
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
      if (error instanceof QuoteSalesOffError) code = "catalog_off";
      else if (error instanceof QuoteLineRefusedError) code = "price_taken";
      else if (error instanceof CatalogInputError) code = "invalid";
      else if (error instanceof CatalogDeniedError) code = "denied";
      else {
        logEvent("catalog.failed", error);
        code = "unavailable";
      }
    }
  }
  redirect(`/vendite/price-lists?code=${code}`);
}
