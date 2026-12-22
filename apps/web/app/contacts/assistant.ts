// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import {
  askRecord,
  assistantCall,
  disclosedPrompt,
  recordAssistant,
  searchRecordKnowledge,
  staffKnowledge,
  undoHistory,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { requestLocale } from "../../i18n/request";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { viewer } from "./read";

export async function consult(contact: string, data: FormData) {
  const business = businessPool(),
    companyId = instanceCompanyId(),
    actor = await viewer();
  if (!actor || !business || !companyId || typeof contact !== "string") return null;
  const scope = { business, companyId, actor };
  const field = (key: string) => String(data.get(key) ?? "");
  const stamp = field("stamp"),
    op = field("op");
  const locale = await requestLocale();
  let fact: string | null = null;
  let sources: Awaited<ReturnType<typeof searchRecordKnowledge>> | null = null;
  try {
    switch (op) {
      case "open":
        break;
      case "search":
        sources = await searchRecordKnowledge(scope, contact, stamp, field("query"));
        break;
      case "ask":
        await askRecord(
          scope,
          contact,
          {
            stamp,
            revision: field("revision"),
            question: field("question"),
            source: field("source") || null,
            selected: data.getAll("selected").map(String),
          },
          AbortSignal.timeout(120000),
        );
        break;
      case "suggest":
        await assistantCall(scope, contact, stamp, { op, locale });
        break;
      case "request":
        fact = await assistantCall(scope, contact, stamp, { op, locale, time: field("time") });
        break;
      case "confirm":
        fact = await assistantCall(scope, contact, stamp, { op, id: field("id") });
        break;
      case "undo":
        await undoHistory(business, companyId, actor, "contact", contact, field("fact"));
        break;
      default:
        return null;
    }
    if (fact || op === "undo") revalidatePath("/contacts/" + contact);
    const view = await recordAssistant(scope, contact);
    const turns = await Promise.all(
      view.turns.map(async (turn) => {
        if (turn.operation !== "answer") return turn;
        const source = turn.content.source
          ? (await staffKnowledge(business, companyId, actor, { revision: turn.content.source }))[0]
          : null;
        if (turn.content.source && !source) return null;
        return {
          ...turn,
          title: source?.title,
          prompt: disclosedPrompt(view, turn.content, source?.body),
        };
      }),
    );
    return {
      ...view,
      turns: turns.filter((t) => t !== null),
      sources,
      fact,
      undone: op === "undo",
    };
  } catch {
    return null;
  }
}
