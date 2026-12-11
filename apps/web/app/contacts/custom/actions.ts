// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  contactRelationCursor,
  publishContactFields,
  RecordInputError,
  setContactCustomValue,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { historyContext } from "../../../lib/history";
import { requirePerson } from "../../../lib/visitor";

function errorAnswer(error: unknown): string {
  if (error instanceof RecordInputError) return error.problem;
  if (error instanceof ActionDeniedError) return "denied";
  throw error;
}

export async function publishContactFieldsAction(form: FormData): Promise<void> {
  const person = await requirePerson(await headers());
  const context = historyContext();
  let answer = "denied";
  if (context !== undefined) {
    try {
      await publishContactFields(
        context.pool,
        context.companyId,
        person,
        form.get("schema"),
        form.get("access"),
      );
      answer = "saved";
    } catch (error) {
      answer = errorAnswer(error);
    }
  }
  redirect(`/settings?customDefinition=${answer}#contact-custom-settings`);
}

export async function setCustomValueAction(form: FormData): Promise<void> {
  const person = await requirePerson(await headers());
  const id = contactRelationCursor(form.get("contact"));
  if (id === null) return redirect("/contacts");
  const context = historyContext();
  const value = form.get("clear") === "yes" ? null : (form.get("data") ?? undefined);
  let answer = "denied";
  if (context !== undefined) {
    try {
      await setContactCustomValue(
        context.pool,
        context.companyId,
        person,
        id,
        form.get("field"),
        form.get("access"),
        value,
      );
      answer = "saved";
    } catch (error) {
      answer = errorAnswer(error);
    }
  }
  redirect(`/contacts/${id}?customValue=${answer}#contact-custom-fields`);
}
