// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  CatalogDeniedError,
  CatalogInputError,
  createProduct,
  createVariant,
  QuoteSalesOffError,
  UnseenTextError,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

/** Creates a product. The answer is a fixed code, never the typed name. */
export async function createProductAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "created";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await createProduct(pool, companyId, person, text(form, "name"));
    } catch (error) {
      if (error instanceof QuoteSalesOffError) code = "catalog_off";
      else if (error instanceof UnseenTextError) code = `invisible_${error.field}`;
      else if (error instanceof CatalogInputError) code = "invalid";
      else if (error instanceof CatalogDeniedError) code = "denied";
      else {
        logEvent("catalog.failed", error);
        code = "unavailable";
      }
    }
  }
  redirect(`/vendite/products?code=${code}`);
}

/** Creates a variant of a product in this company. */
export async function createVariantAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "created";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await createVariant(pool, companyId, person, text(form, "product"), text(form, "name"));
    } catch (error) {
      if (error instanceof QuoteSalesOffError) code = "catalog_off";
      else if (error instanceof UnseenTextError) code = `invisible_${error.field}`;
      else if (error instanceof CatalogInputError) code = "invalid";
      else if (error instanceof CatalogDeniedError) code = "denied";
      else {
        logEvent("catalog.failed", error);
        code = "unavailable";
      }
    }
  }
  redirect(`/vendite/products?code=${code}`);
}
