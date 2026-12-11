// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  contactRelationCursor,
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
