// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// The forms of appearance (slice S24b). The person's own preferences, mode and
// single-key switch, which only that person changes: the database writes them
// for the proved session and names no one else. The company theme, which only a
// person whose roles update it changes: read here with the same validator as
// the editor, the core and the database, and applied in the person's name
// through the audited action core.company_theme.changed@1. Each form answers
// by going back with a fixed reason, never with a value typed. A person
// without the right gets the same answer whatever the target, and every error
// the person can cause maps to a reason the page knows.
import {
  AppearanceInputError,
  appearanceAvailable,
  CompanyThemeDeniedError,
  CompanyThemeStaleError,
  readAppearance,
  setCompanyTheme,
  setPersonAppearance,
} from "@weft/core";
import { ThemeInputError } from "@weft/theme";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  type PreferenceAnswer,
  preferencesAnswer,
  readPreferencesForm,
  readThemeForm,
  type ThemeAnswer,
  themeAnswer,
} from "../../../lib/appearance";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

/** The person saves their own mode and single-key switch. */
export async function savePreferencesAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let answer: PreferenceAnswer = "saved";
  const values = readPreferencesForm(form);
  if (!values.ok) {
    answer = values.error;
  } else if (
    pool === undefined ||
    companyId === undefined ||
    !(await appearanceAvailable(pool, companyId))
  ) {
    answer = "unavailable";
  } else {
    try {
      await setPersonAppearance(pool, companyId, person, values.value);
    } catch (error) {
      if (error instanceof AppearanceInputError) answer = error.field;
      else {
        logEvent("appearance.failed", error);
        answer = "unavailable";
      }
    }
  }
  if (answer === "saved") revalidatePath("/", "layout");
  redirect(preferencesAnswer(answer));
}

/** A person whose roles update the company theme applies a new one. */
export async function applyThemeAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let answer: ThemeAnswer = "applied";
  const theme = readThemeForm(form);
  if (
    pool === undefined ||
    companyId === undefined ||
    !(await appearanceAvailable(pool, companyId))
  ) {
    answer = "unavailable";
  } else {
    try {
      if (theme.ok) await setCompanyTheme(pool, companyId, person, theme.value);
      else {
        // The right first, as the core does: a person without it gets the
        // same answer whatever the form holds.
        if (!(await readAppearance(pool, companyId, person)).canChangeTheme) {
          throw new CompanyThemeDeniedError();
        }
        answer = theme.error;
      }
    } catch (error) {
      if (error instanceof CompanyThemeDeniedError) answer = "denied";
      else if (error instanceof CompanyThemeStaleError) answer = "stale";
      else if (error instanceof ThemeInputError) answer = error.problem;
      else {
        logEvent("appearance.failed", error);
        answer = "unavailable";
      }
    }
  }
  // Every page draws the theme: the layout is rendered again.
  // A stale answer means another person changed the theme: the layout is
  // drawn again too, so the root element shows the theme now in use.
  if (answer === "applied" || answer === "stale") revalidatePath("/", "layout");
  redirect(themeAnswer(answer));
}
