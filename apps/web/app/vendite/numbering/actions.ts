// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  changeNumbering,
  NumberingDeniedError,
  NumberingInputError,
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
  return typeof value === "string" ? value.slice(0, 120) : "";
}

/** Saves the quote and order series. A refusal brings the typed values back. */
export async function changeNumberingAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const typed = {
    quotePrefix: text(form, "quotePrefix"),
    quoteTemplate: text(form, "quoteTemplate"),
    orderPrefix: text(form, "orderPrefix"),
    orderTemplate: text(form, "orderTemplate"),
  };
  const params = new URLSearchParams({ code: "saved" });
  if (pool === undefined || companyId === undefined) params.set("code", "unavailable");
  else {
    try {
      await changeNumbering(pool, companyId, person, typed);
    } catch (error) {
      if (error instanceof NumberingInputError) {
        params.set("code", error.problem);
        if (error.kind) params.set("series", error.kind);
        for (const [name, value] of Object.entries(typed)) params.set(name, value);
      } else if (error instanceof QuoteSalesOffError) params.set("code", "sales_off");
      else if (error instanceof NumberingDeniedError) params.set("code", "denied");
      else {
        logEvent("numbering.failed", error);
        params.set("code", "unavailable");
      }
    }
  }
  redirect(`/vendite/numbering?${params.toString()}`);
}
