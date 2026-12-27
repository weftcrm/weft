// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  CatalogDeniedError,
  CatalogInputError,
  changeDeliveryDays,
  changeQuoteRule,
  changeSignerRule,
  checkRegime,
  installOfficialPlugin,
  officialTaxProviders,
  QuoteDeniedError,
  QuoteInputError,
  QuoteSalesOffError,
  selectRegime,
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

function codeOf(error: unknown): string {
  if (error instanceof CatalogInputError || error instanceof QuoteInputError) return "invalid";
  if (error instanceof QuoteSalesOffError) return "sales_off";
  if (error instanceof CatalogDeniedError || error instanceof QuoteDeniedError) return "denied";
  logEvent("catalog.failed", error);
  return "unavailable";
}

/** Installs one official pack that provides tax.regime@1. Nothing is selected. */
export async function installRegimeAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "unavailable";
  if (pool !== undefined && companyId !== undefined) {
    const plugin = text(form, "plugin");
    const providers = await officialTaxProviders();
    if (!providers.some((item) => item.id === plugin)) code = "missing";
    else {
      const result = await installOfficialPlugin(pool, companyId, person, plugin);
      code =
        result.answer === "installed" ||
        result.answer === "enabled" ||
        result.answer === "unchanged" ||
        result.answer === "restored"
          ? "installed"
          : result.answer;
    }
  }
  redirect(`/vendite/tax?code=${encodeURIComponent(code)}`);
}

/** The owner selects exactly one regime. There is no default. */
export async function selectRegimeAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "selected";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await selectRegime(pool, companyId, person, text(form, "regime"));
    } catch (error) {
      code = codeOf(error);
    }
  }
  redirect(`/vendite/tax?code=${code}`);
}

/** Records the owner's note that an accountant checked an unverified pack. */
export async function checkRegimeAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "checked";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await checkRegime(pool, companyId, person, text(form, "plugin"));
    } catch (error) {
      code = codeOf(error);
    }
  }
  redirect(`/vendite/tax?code=${code}`);
}

export async function changeQuoteRuleAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "rule_saved";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await changeQuoteRule(pool, companyId, person, text(form, "rule"));
    } catch (error) {
      code = codeOf(error);
    }
  }
  redirect(`/vendite/tax?code=${code}`);
}

export async function changeDeliveryDaysAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const [value, extra] = form.getAll("days");
  let code = "delivery_saved";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else if (extra !== undefined || typeof value !== "string" || !/^\d{0,3}$/.test(value))
    code = "delivery_invalid";
  else {
    try {
      await changeDeliveryDays(pool, companyId, person, value === "" ? null : Number(value));
    } catch (error) {
      code = error instanceof QuoteInputError ? "delivery_invalid" : codeOf(error);
    }
  }
  redirect(`/vendite/tax?code=${code}`);
}

export async function changeSignerRuleAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "signer_saved";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await changeSignerRule(pool, companyId, person, form.get("only") === "yes");
    } catch (error) {
      code = codeOf(error);
    }
  }
  redirect(`/vendite/tax?code=${code}`);
}
