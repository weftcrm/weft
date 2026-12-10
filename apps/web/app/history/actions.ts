// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  changeContactPhone,
  contactRelationCursor,
  HistoryInputError,
  historyKind,
  undoHistory,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { historyContext } from "../../lib/history";
import { requirePerson } from "../../lib/visitor";

export async function undoHistoryAction(form: FormData): Promise<void> {
  const person = await requirePerson(await headers());
  const kind = historyKind(form.get("kind"));
  const id = contactRelationCursor(form.get("record"));
  const fact = contactRelationCursor(form.get("fact"));
  if (kind === null || id === null) return redirect("/contacts");
  const base = kind === "contact" ? `/contacts/${id}?` : `/settings?historyStatus=${id}&`;
  const context = historyContext();
  let answer = "denied";
  if (context !== undefined && fact !== null) {
    try {
      await undoHistory(context.pool, context.companyId, person, kind, id, fact);
      answer = "undone";
    } catch (error) {
      if (!(error instanceof ActionDeniedError)) throw error;
    }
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
