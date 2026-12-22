// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  contactRelationCursor,
  personRights,
  RecordInputError,
  recordCommand,
  writeRecordContract,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { historyContext } from "../../lib/history";
import { requirePerson } from "../../lib/visitor";

export async function saveRecordAction(form: FormData): Promise<void> {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const backType = contactRelationCursor(form.get("type"));
  const backRecord = contactRelationCursor(form.get("record"));
  let base = backRecord
    ? `/records?record=${backRecord}&`
    : backType
      ? `/records?type=${backType}&`
      : "/records?";
  let answer = "denied";
  if (context !== undefined) {
    try {
      const command = recordCommand((name) => form.get(name));
      const id = await writeRecordContract(context.pool, context.companyId, person, command);
      base = ["define", "publish"].includes(command.operation)
        ? `/records?type=${id}&`
        : `/records?record=${id}&`;
      answer = "saved";
    } catch (error) {
      if (error instanceof RecordInputError) answer = error.problem;
      else if (!(error instanceof ActionDeniedError)) throw error;
    }
  }
  redirect(`${base}answer=${answer}`);
}

export async function erasePersonAction(form: FormData) {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const subject = contactRelationCursor(form.get("subject"));
  if (!context || !subject || form.get("confirm") !== "yes") redirect("/contacts");
  const result = await personRights(
    context.pool,
    context.companyId,
    person,
    subject,
    form.get("resolve") === "yes" ? "resolve" : "erase",
  );
  if (!result) redirect("/contacts");
  const copies =
    "calendarCopies" in result && result.calendarCopies ? `&copies=${result.calendarCopies}` : "";
  redirect(`/contacts/${subject}?rights=${result.review ? "review" : "erased"}${copies}`);
}
