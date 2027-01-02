// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import {
  type ComposerAnswer,
  type ComposerCommand,
  type ComposerPick,
  composeAutomation,
  readAutomationComposer,
} from "@weft/core";
import { headers } from "next/headers";
import { historyContext } from "../../../../lib/history";
import { requirePerson } from "../../../../lib/visitor";

export async function choices(pick: ComposerPick) {
  const person = await requirePerson(await headers());
  const ctx = historyContext();
  if (!ctx) return null;
  try {
    return await readAutomationComposer(ctx.pool, ctx.companyId, person, pick);
  } catch (error) {
    if ((error as { code?: string }).code === "42501") return null;
    throw error;
  }
}

export async function submitRule(input: ComposerCommand): Promise<ComposerAnswer> {
  const person = await requirePerson(await headers());
  const ctx = historyContext();
  if (!ctx) return { error: "access" };
  return composeAutomation(ctx.pool, ctx.companyId, person, input);
}
