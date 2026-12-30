// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  contactRelationCursor,
  decidePurposeErasure,
  decidePurposeItem,
  personRights,
  RecordInputError,
  type RecordProblem,
  readRecordTypes,
  readRetainedSale,
  recordCommand,
  writeRecordContract,
} from "@weft/core";
import { readRecordSchema } from "@weft/core/record-schema";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { requestLocale, requestTranslator } from "../../i18n/request";
import { historyContext } from "../../lib/history";
import { requirePerson } from "../../lib/visitor";
import type { DraftAnswer } from "./draft-state";
import { confirmationPath } from "./erasure-confirmation";
import { reviewTypeJson } from "./field-draft";
import { saleLines } from "./sale-lines";

async function save(form: FormData): Promise<RecordProblem | "denied"> {
  const person = await requirePerson(await headers());
  const context = historyContext();
  if (!context) return "denied";
  let destination: string;
  try {
    const command = recordCommand((name) => form.get(name));
    // Types go through publishRecordTypeAction, which also compares the version of the draft.
    if (command.operation === "define" || command.operation === "publish") return "denied";
    const id = await writeRecordContract(context.pool, context.companyId, person, command);
    destination = `record=${id}`;
  } catch (error) {
    if (error instanceof RecordInputError) return error.problem;
    if (error instanceof ActionDeniedError) return "denied";
    throw error;
  }
  redirect(`/records?${destination}&answer=saved`);
}

/**
 * Publishes the draft of a new type, or of the next version of the type in `target`. The answer
 * names the field or says that the name is the reason, so the page shows it there and keeps the
 * draft. For who cannot compose types every answer is the same.
 */
export async function publishRecordTypeAction(
  form: FormData,
): Promise<DraftAnswer & { readonly created?: string }> {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const target = contactRelationCursor(form.get("target"));
  const schema = form.get("schema");
  if (!context || (form.has("target") && target === null)) return { answer: "denied" };
  const { pool, companyId } = context;
  try {
    const view = await readRecordTypes(pool, companyId, person, target).catch((error: unknown) => {
      if ((error as { code?: string } | null)?.code === "42501") return null;
      throw error;
    });
    const latest = view?.selected?.versions[0];
    if (!view?.manage || (target !== null && !latest)) return { answer: "denied" };
    if (typeof schema !== "string") return { answer: "schema" };
    if (latest && form.get("version") !== latest.id) throw new RecordInputError("conflict");
    const base = latest ? readRecordSchema(latest.schema, view.limits) : null;
    const problem = reviewTypeJson(base, schema, view.limits);
    if (problem)
      return { answer: problem.issue, ...("field" in problem && { field: problem.field }) };
    const command = recordCommand((name) =>
      name === "operation"
        ? target === null
          ? "define"
          : "publish"
        : name === "expectedVersion"
          ? latest?.id
          : form.get(name),
    );
    const id = await writeRecordContract(pool, companyId, person, command);
    revalidatePath("/records");
    return { answer: "saved", ...(target === null && { created: id }) };
  } catch (error) {
    if (error instanceof ActionDeniedError) return { answer: "denied" };
    if (!(error instanceof RecordInputError)) throw error;
    const { problem } = error;
    // The page then lists the version or the name that this draft met.
    if (problem === "conflict" || problem === "name_taken") revalidatePath("/records");
    return { answer: problem, ...(problem.startsWith("name") && { name: true }) };
  }
}

export async function createRecordAction(_previous: string | null, form: FormData) {
  const problem = await save(form);
  const t = await requestTranslator();
  return t(`records.answer.${problem === "duplicate" ? "json" : problem}`);
}

export async function saveRecordAction(form: FormData): Promise<void> {
  const answer = await save(form);
  const backType = contactRelationCursor(form.get("type"));
  const backRecord = contactRelationCursor(form.get("record"));
  const base = backRecord
    ? `/records?record=${backRecord}&`
    : backType
      ? `/records?type=${backType}&`
      : "/records?";
  redirect(`${base}answer=${answer}`);
}

export async function erasePersonAction(form: FormData) {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const subject = contactRelationCursor(form.get("subject"));
  if (!context || !subject || form.get("confirm") !== "yes") redirect("/contacts");
  const contacts = form.get("contacts");
  let confirmation: string | undefined;
  const result = await personRights(
    context.pool,
    context.companyId,
    person,
    subject,
    form.get("resolve") === "yes" ? "resolve" : "erase",
    typeof contacts === "string" && /^[1-9]\d{0,5}$/.test(contacts) ? Number(contacts) : 1,
    (copies) => {
      confirmation = confirmationPath(context.companyId, person, copies);
    },
  );
  if (!result) redirect("/contacts");
  if (confirmation) redirect(confirmation);
  if (!result.review) redirect("/records#privacy");
  redirect(`/contacts/${subject}?rights=${"progress" in result ? "progress" : "review"}`);
}

// The owner closes a review: "erase" needs the confirmation, "keep" needs a
// written reason. The database checks both again.
function purposeDecision(form: FormData) {
  const decision = form.get("decision");
  const note = form.get("note");
  const text = typeof note === "string" && note.trim() !== "" ? note.trim().slice(0, 500) : null;
  if (decision === "erase" && form.get("confirm") === "yes")
    return { decision: "erase" as const, note: null };
  if (decision === "keep" && text !== null) return { decision: "keep" as const, note: text };
  return null;
}

export async function decidePurposeItemAction(form: FormData) {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const item = contactRelationCursor(form.get("item"));
  const remind = form.get("remind");
  const chosen = purposeDecision(form);
  let confirmation: string | undefined;
  let saved: Awaited<ReturnType<typeof decidePurposeItem>> = false;
  if (context && item && chosen)
    saved = await decidePurposeItem(
      context.pool,
      context.companyId,
      person,
      item,
      chosen.decision,
      chosen.note,
      chosen.decision === "keep" && typeof remind === "string" && /^\d{4}-\d{2}-\d{2}$/.test(remind)
        ? remind
        : null,
      (copies) => {
        confirmation = confirmationPath(context.companyId, person, copies);
      },
    );
  if (saved && confirmation) redirect(confirmation);
  redirect(
    saved === "undated"
      ? "/records?privacy=undated#privacy"
      : saved === false
        ? form.get("sale") === "yes"
          ? "/records?privacy=saleRefused#privacy"
          : "/records?privacy=refused#privacy"
        : "/records#privacy",
  );
}

export async function decidePurposeErasureAction(form: FormData) {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const erasure = contactRelationCursor(form.get("erasure"));
  const chosen = purposeDecision(form);
  if (context && erasure && chosen)
    await decidePurposeErasure(
      context.pool,
      context.companyId,
      person,
      erasure,
      chosen.decision,
      chosen.note,
    );
  redirect("/records#privacy");
}

export async function viewRetainedSaleAction(form: FormData) {
  const person = await requirePerson(await headers());
  const context = historyContext();
  const item = contactRelationCursor(form.get("item"));
  const reason = form.get("reason");
  if (!context || !item || typeof reason !== "string" || !reason.trim() || reason.length > 500)
    return null;
  const sale = await readRetainedSale(context.pool, context.companyId, person, item, reason.trim());
  return sale ? saleLines(sale, await requestLocale()) : null;
}
