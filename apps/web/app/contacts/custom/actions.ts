// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  type ContactIndexMatch,
  contactRelationCursor,
  publishContactFields,
  RecordInputError,
  requestContactIndex,
  searchContactIndex,
  setContactCustomValue,
} from "@weft/core";
import { readRecordSchema } from "@weft/core/record-schema";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { historyContext } from "../../../lib/history";
import { requirePerson } from "../../../lib/visitor";
import { checkAdditions } from "../../records/field-draft";
import { reserved } from "./names";
import { contactCustomSettingsFor } from "./read";

function errorAnswer(error: unknown): string {
  if (error instanceof RecordInputError) return error.problem;
  if (error instanceof ActionDeniedError) return "denied";
  throw error;
}

export async function publishContactFieldsAction(
  previewAccess: unknown,
  form: FormData,
): Promise<string> {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const view = await contactCustomSettingsFor(person);
  if (!context || !view) return "denied";
  // Compare the radio submitted by the browser with the access used to render the preview.
  const access = form.getAll("access");
  if (
    access.length !== 1 ||
    (previewAccess !== "team" && previewAccess !== "owner") ||
    access[0] !== previewAccess
  )
    return "access";
  if (form.get("version") !== String(view.version)) {
    revalidatePath("/settings");
    return "conflict";
  }
  const schema = form.get("schema");
  if (typeof schema !== "string") return "schema";
  try {
    const base = readRecordSchema(view.schema, view.limits);
    const issue = checkAdditions(base, schema, view.limits, reserved);
    if (issue) return issue;
    await publishContactFields(
      context.pool,
      context.companyId,
      person,
      schema,
      previewAccess,
      view.version,
    );
  } catch (error) {
    const answer = errorAnswer(error);
    if (answer === "conflict") revalidatePath("/settings");
    return answer;
  }
  revalidatePath("/settings");
  return "saved";
}

/**
 * Saves the fields a person changed, each as its own change with its own undo. The answers come
 * back by field, so the page keeps what was typed in the ones that were refused.
 */
export async function setCustomValueAction(
  contact: unknown,
  changes: unknown,
): Promise<Readonly<Record<string, string>>> {
  const person = await requirePerson(await headers());
  const id = contactRelationCursor(contact);
  const context = historyContext();
  const answers: Record<string, string> = {};
  if (id === null || context === undefined || !Array.isArray(changes)) return answers;
  // One contact has at most this many fields (weft.record_contract_limits).
  for (const change of changes.slice(0, 32)) {
    const { field, access, value, revision } = Object(change) as Record<string, unknown>;
    if (typeof field !== "string") continue;
    try {
      await setContactCustomValue(
        context.pool,
        context.companyId,
        person,
        id,
        field,
        access,
        value,
        // The page always says what it showed. Without it the save counts as out of date.
        typeof revision === "string" ? revision : "",
      );
      answers[field] = "saved";
    } catch (error) {
      answers[field] = errorAnswer(error);
    }
  }
  revalidatePath(`/contacts/${id}`);
  return answers;
}

export async function requestContactIndexAction(form: FormData): Promise<void> {
  const person = await requirePerson(await headers());
  const context = historyContext();
  let answer = "denied";
  if (context !== undefined) {
    try {
      await requestContactIndex(
        context.pool,
        context.companyId,
        person,
        form.get("field"),
        form.get("mode"),
      );
      answer = "requested";
    } catch (error) {
      answer = errorAnswer(error);
    }
  }
  redirect(`/settings?customIndex=${answer}#contact-index-settings`);
}

export async function searchContactIndexAction(
  _previous: { answer: string; matches: readonly ContactIndexMatch[] } | null,
  form: FormData,
): Promise<{ answer: string; matches: readonly ContactIndexMatch[] }> {
  const person = await requirePerson(await headers());
  const context = historyContext();
  if (context === undefined) return { answer: "denied", matches: [] };
  try {
    const matches = await searchContactIndex(
      context.pool,
      context.companyId,
      person,
      form.get("field"),
      form.get("data"),
    );
    return { answer: matches.length === 0 ? "empty" : "matches", matches };
  } catch (error) {
    return { answer: errorAnswer(error), matches: [] };
  }
}
