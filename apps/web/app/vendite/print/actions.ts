// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  changePrintSettings,
  type PrintSettings,
  PrintSettingsDeniedError,
  PrintSettingsInputError,
  type PrintSettingsProblem,
  QuoteSalesOffError,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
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

/**
 * The outcome of the last save: saved, or why it was refused with the draft
 * to correct. Never in the address.
 */
export interface PrintSettingsState {
  readonly saved?: boolean;
  readonly problem?: PrintSettingsProblemCode;
  /** The characters the PDF font cannot print, space-separated, at most 20. */
  readonly characters?: string;
  readonly draft?: PrintSettings;
  /** Counts the refusals, so the form shows each draft afresh. */
  readonly attempt: number;
}

export type PrintSettingsProblemCode =
  "sales_off" | "denied" | "unavailable" | PrintSettingsProblem;

/**
 * Saves the company details, texts, labels and printing rule.
 * A refusal comes back as form state with the draft, so the person corrects
 * it; the refused text never enters the address, the history or a log line.
 */
export async function changePrintSettingsAction(
  previous: PrintSettingsState,
  form: FormData,
): Promise<PrintSettingsState> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const pair = (prefix: string) => ({
    terms: text(form, prefix + "terms"),
    termsVersion: text(form, prefix + "termsVersion"),
    privacy: text(form, prefix + "privacy"),
    privacyVersion: text(form, prefix + "privacyVersion"),
  });
  const draft: PrintSettings = {
    ...pair(""),
    companyDetails: text(form, "companyDetails"),
    requireTexts: form.has("requireTexts"),
    ...(form.has("english") ? { english: pair("en-") } : {}),
  };
  const refuse = (problem: PrintSettingsProblemCode, characters = ""): PrintSettingsState => ({
    problem,
    characters,
    draft,
    attempt: previous.attempt + 1,
  });
  if (pool === undefined || companyId === undefined) return refuse("unavailable");
  try {
    await changePrintSettings(pool, companyId, person, draft);
  } catch (error) {
    if (error instanceof PrintSettingsInputError) {
      return refuse(error.problem, error.characters.slice(0, 20).join(" "));
    }
    if (error instanceof QuoteSalesOffError) return refuse("sales_off");
    if (error instanceof PrintSettingsDeniedError) return refuse("denied");
    logEvent("print.failed", error);
    return refuse("unavailable");
  }
  // The page reads the saved boxes again; the form shows this save's notice.
  revalidatePath("/vendite/print");
  return { saved: true, attempt: previous.attempt + 1 };
}
