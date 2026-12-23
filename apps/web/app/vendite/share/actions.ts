// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  changeShareSettings,
  defaultShareFields,
  QuoteDeniedError,
  QuoteInputError,
  QuoteSalesOffError,
  SHARE_FIELDS_OFF,
  SHARE_FIELDS_ON,
  SHARE_LIMITS,
  type ShareFields,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

export type ShareSettingsProblemCode =
  "sales_off" | "denied" | "unavailable" | "invalid" | "warning";

export interface ShareSettingsState {
  readonly saved?: boolean;
  readonly problem?: ShareSettingsProblemCode;
  readonly minutes?: string;
  readonly opens?: string;
  readonly fields?: ShareFields;
  readonly warning?: boolean;
  readonly attempt: number;
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

function fieldsOf(form: FormData): ShareFields {
  const fields = defaultShareFields();
  for (const key of [...SHARE_FIELDS_ON, ...SHARE_FIELDS_OFF]) {
    fields[key] = form.get(key) === "yes";
  }
  return fields;
}

export async function changeShareSettingsAction(
  previous: ShareSettingsState,
  form: FormData,
): Promise<ShareSettingsState> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const minutes = text(form, "minutes");
  const opens = text(form, "opens");
  const fields = fieldsOf(form);
  const warning = form.get("warning") === "yes";
  const refuse = (problem: ShareSettingsProblemCode): ShareSettingsState => ({
    problem,
    minutes,
    opens,
    fields,
    warning,
    attempt: previous.attempt + 1,
  });
  if (pool === undefined || companyId === undefined) return refuse("unavailable");
  const minuteValue = Number(minutes);
  const openValue = Number(opens);
  if (
    !Number.isInteger(minuteValue) ||
    minuteValue < 1 ||
    minuteValue * 60 > SHARE_LIMITS.maxSeconds ||
    !Number.isInteger(openValue)
  ) {
    return refuse("invalid");
  }
  try {
    await changeShareSettings(pool, companyId, person, {
      seconds: minuteValue * 60,
      opens: openValue,
      fields,
      warning,
    });
  } catch (error) {
    if (error instanceof QuoteInputError) {
      return refuse(error.message.includes("warning") ? "warning" : "invalid");
    }
    if (error instanceof QuoteSalesOffError) return refuse("sales_off");
    if (error instanceof QuoteDeniedError) return refuse("denied");
    logEvent("quote.failed", error);
    return refuse("unavailable");
  }
  revalidatePath("/vendite/share");
  return { saved: true, attempt: previous.attempt + 1 };
}
