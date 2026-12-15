// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  changePrintSettings,
  PrintSettingsDeniedError,
  PrintSettingsInputError,
  QuoteSalesOffError,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

function text(form: FormData, name: string): string {
  const value = form.get(name);
  // Passed whole: the core normalizes the line breaks first, then counts and
  // refuses a box that is too long. Cutting here could drop a valid ending.
  return typeof value === "string" ? value : "";
}

/** Saves the terms of sale and company details boxes of the Sales settings. */
export async function changePrintSettingsAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "saved";
  let characters = "";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await changePrintSettings(pool, companyId, person, {
        terms: text(form, "terms"),
        companyDetails: text(form, "companyDetails"),
      });
    } catch (error) {
      if (error instanceof PrintSettingsInputError) {
        code = error.problem;
        // The page shows only those of them the PDF font cannot print.
        if (error.characters.length > 0) {
          characters = `&chars=${encodeURIComponent(error.characters.slice(0, 20).join(""))}`;
        }
      } else if (error instanceof QuoteSalesOffError) code = "sales_off";
      else if (error instanceof PrintSettingsDeniedError) code = "denied";
      else {
        logEvent("print.failed", error);
        code = "unavailable";
      }
    }
  }
  redirect(`/vendite/print?code=${code}${characters}`);
}
