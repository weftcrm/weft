// SPDX-License-Identifier: AGPL-3.0-only
import { activityInput } from "../activities.ts";
import type { AiQuestion } from "./question.ts";

export type Intent =
  | "read"
  | "search"
  | "draft"
  | "summary"
  | "call"
  | "send"
  | "delete"
  | "price"
  | "discount"
  | "payment";

/** Only a dedicated person-operated control can request an immediate change.
 * A provider never supplies an intent, a title, an address or a tool argument.
 * No risky executors are installed on the record surface. */
export function decision(intent: Intent, origin: "person" | "suggestion") {
  switch (intent) {
    case "read":
    case "search":
    case "draft":
    case "summary":
      return "read";
    case "call":
      return origin === "person" ? "apply" : "review";
    case "send":
    case "delete":
    case "price":
    case "discount":
    case "payment":
      return "review";
    default:
      throw Error("ai_policy");
  }
}

export function followUp(time: string, locale: string) {
  const title = locale === "it" ? "Chiamata di verifica" : "Follow-up call";
  return activityInput({ kind: "call", title, localTime: time, assignee: null });
}

export type Selection = { id: string; kind: "note" | "message" | "transcript"; text: string };

export function selectedContext(
  available: Selection[],
  ids: string[],
  kind: string,
  source?: string,
) {
  if (new Set(ids).size !== ids.length || ids.length > 40 || !["person", "company"].includes(kind))
    throw Error("ai_policy");
  const context: AiQuestion["context"][number][] = [{ kind: "record", text: kind }];
  for (const id of ids) {
    const item = available.find((row) => row.id === id);
    if (!item) throw Error("stale_text");
    context.push({ kind: item.kind, text: item.text });
  }
  if (source) context.push({ kind: "knowledge", text: source });
  return context;
}
