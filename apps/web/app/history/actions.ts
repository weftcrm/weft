// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  changeContactPhone,
  contactRelationCursor,
  GiverLeftError,
  HistoryInputError,
  historyKind,
  QuoteSalesOffError,
  undoHistory,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { historyContext } from "../../lib/history";
import { requirePerson } from "../../lib/visitor";
import { canReadContactFor } from "../contacts/read";
import { historyPath } from "./path";

export async function undoHistoryAction(form: FormData): Promise<void> {
  const person = await requirePerson(await headers());
  const kind = historyKind(form.get("kind"));
  const id = contactRelationCursor(form.get("record"));
  const fact = contactRelationCursor(form.get("fact"));
  if (kind === null || id === null) return redirect("/contacts");
  const base = historyPath(kind, id);
  const context = historyContext();
  let answer = "denied";
  if (context !== undefined && fact !== null) {
    try {
      await undoHistory(context.pool, context.companyId, person, kind, id, fact);
      answer = "undone";
    } catch (error) {
      if (error instanceof QuoteSalesOffError) answer = "sales_off";
      else if (error instanceof GiverLeftError) answer = "left";
      else if (!(error instanceof ActionDeniedError)) throw error;
    }
  }
  // The company theme is drawn by every page: undoing it renders the layout again.
  if (kind === "company_theme" && answer === "undone") revalidatePath("/", "layout");
  // Who gives a contact back may not read it any more.
  if (kind === "contact" && answer === "undone" && !(await canReadContactFor(person, id))) {
    return redirect("/contacts?done=handed_over");
  }
  redirect(`${base}historyAnswer=${answer}#record-history`);
}

export async function changePhoneAction(form: FormData): Promise<void> {
  const person = await requirePerson(await headers());
  const id = contactRelationCursor(form.get("record"));
  const channel = contactRelationCursor(form.get("channel"));
  if (id === null) return redirect("/contacts");
  const context = historyContext();
  let answer = "denied";
  if (context !== undefined && channel !== null) {
    try {
      await changeContactPhone(
        context.pool,
        context.companyId,
        person,
        id,
        channel,
        form.get("phone"),
      );
      answer = "saved";
    } catch (error) {
      if (error instanceof HistoryInputError) answer = "phone";
      else if (!(error instanceof ActionDeniedError)) throw error;
    }
  }
  redirect(`/contacts/${id}?phoneAnswer=${answer}#contact-channels`);
}
