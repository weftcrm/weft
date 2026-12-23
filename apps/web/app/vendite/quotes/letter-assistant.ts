// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// Letter draft uses the record assistant with possible health data. Destination
// and payer are chosen on the page. Nothing is sent until the sealed preview.
import {
  askLetterDraft,
  disclosedPrompt,
  letterAssistant,
  previewLetterDraft,
  type RecordOutcome,
  staffKnowledge,
} from "@weft/core";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { viewer } from "../../contacts/read";

type Outcome = RecordOutcome | "reconnect";

export async function consultLetter(quote: string, data: FormData) {
  const business = businessPool(),
    companyId = instanceCompanyId(),
    actor = await viewer();
  if (!actor || !business || !companyId || typeof quote !== "string") return null;
  const field = (key: string) => String(data.get(key) ?? "");
  const stamp = field("stamp"),
    op = field("op");
  let preview: Awaited<ReturnType<typeof previewLetterDraft>> | null = null;
  let outcome: Outcome | null = null;
  const question = () => ({
    stamp,
    revision: field("revision"),
    question: field("question"),
    source: field("source") || null,
    selected: data.getAll("selected").map(String),
  });
  try {
    switch (op) {
      case "open":
        break;
      case "preview":
        try {
          preview = await previewLetterDraft(business, companyId, actor, quote, question());
        } catch (error) {
          if ((error as Error).message !== "ai_reconnect") throw error;
          outcome = "reconnect";
        }
        break;
      case "ask":
        try {
          outcome = await askLetterDraft(
            business,
            companyId,
            actor,
            quote,
            { ...question(), request: field("request"), token: field("token") },
            AbortSignal.timeout(150000),
          );
        } catch (error) {
          const reason = (error as Error).message;
          if (reason === "ai_reconnect") outcome = "reconnect";
          else if (reason === "ai_busy") outcome = "busy";
          else throw error;
        }
        break;
      default:
        return null;
    }
    const view = await letterAssistant(business, companyId, actor, quote);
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
      preview,
      outcome,
    };
  } catch {
    return null;
  }
}
