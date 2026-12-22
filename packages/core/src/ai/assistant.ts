// SPDX-License-Identifier: AGPL-3.0-only
import type { VaultScope } from "../connectors/vault.ts";
import { asViewer } from "../contacts.ts";
import { CONTACT_ACTIVITY_ADDED_REF, performAction } from "../core-actions.ts";
import { staffKnowledge } from "../knowledge/index.ts";
import { orbioOptions, requestOrbio } from "./orbio.ts";
import { decision, followUp, type Selection, selectedContext } from "./policy.ts";
import { askQuestion, type QuestionAdapter, questionPrompt } from "./question.ts";
import { requestSurplus, surplusOptions } from "./surplus.ts";

type Settings = { revision: string | null; roles: string[]; hours: number };
type Call = { time: string; title: string };
type Answer = {
  question: string;
  answer: string;
  provider: string;
  selected: string[];
  source: string | null;
};
type Turn = { id: string; expires: string } & (
  | { operation: "stale"; content: null }
  | { operation: "suggest"; content: Call }
  | { operation: "answer"; content: Answer }
);
type View = {
  stamp: string;
  kind: string;
  canCall: boolean;
  suggested: string;
  texts: Selection[];
  hours: number;
  enabled: boolean;
  turns: Turn[];
};
type Source = { revision: string; title: string; body: string };

export function assistantSettings({ business, companyId, actor }: VaultScope, change?: Settings) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (
        await client.query<{ value: Settings | null }>(
          "select weft.record_ai_settings($1) as value",
          [change],
        )
      ).rows[0]?.value ?? null,
  );
}

async function event<T>(scope: VaultScope, contact: string, op: string, data: object = {}) {
  const value = await asViewer(
    scope.business,
    scope.companyId,
    scope.actor,
    async (client) =>
      (
        await client.query<{ value: T | null }>("select weft.record_ai($1,$2,$3) as value", [
          contact,
          op,
          data,
        ])
      ).rows[0]?.value,
  );
  if (!value) throw Error("assistant_changed");
  return value;
}

async function destinations(scope: VaultScope) {
  const limited = { ...scope, recordAi: true };
  const orbio = (await orbioOptions(limited))?.decision;
  const surplus = await surplusOptions(limited);
  const items: { label: string; revision: string; ask: QuestionAdapter }[] = [];
  if (orbio?.provider && orbio.revision) {
    const revision = orbio.revision;
    items.push({
      label: "Orbio · " + orbio.provider + " / " + orbio.id,
      revision,
      ask: async (request) =>
        (
          await requestOrbio(
            limited,
            { revision, health: false, prompt: questionPrompt(request) },
            request.authorize,
            request.signal,
          )
        ).text,
    });
  }
  if (surplus?.state?.status === "active" && surplus.revision && surplus.state.approval) {
    const revision = surplus.revision;
    items.push({
      label: "Surplus · " + surplus.state.approval.provider + " / " + surplus.state.approval.id,
      revision,
      ask: async (request) =>
        (
          await requestSurplus(
            limited,
            { revision, health: false, prompt: questionPrompt(request) },
            request.authorize,
            request.signal,
          )
        ).text,
    });
  }
  return items;
}

export async function recordAssistant(scope: VaultScope, contact: string) {
  const view = await event<View>(scope, contact, "view");
  const providers = view.enabled
    ? (await destinations(scope)).map(({ label, revision }) => ({ label, revision }))
    : [];
  return { ...view, providers };
}

export async function assistantCall(
  scope: VaultScope,
  contact: string,
  stamp: string,
  change:
    | { op: "request"; time: string; locale: string }
    | { op: "suggest"; locale: string }
    | { op: "confirm"; id: string },
) {
  const view = await event<View>(scope, contact, "view");
  if (!view.canCall || view.stamp !== stamp) throw Error("assistant_changed");
  const { op } = change;
  const proposal =
    op === "confirm"
      ? view.turns.find((t) => t.id === change.id && t.operation === "suggest")
      : null;
  if (op === "confirm" && proposal?.operation !== "suggest") throw Error("assistant_changed");
  const input =
    proposal?.operation === "suggest"
      ? followUp(proposal.content.time, proposal.content.title === "Follow-up call" ? "en" : "it")
      : followUp(
          change.op === "request" ? change.time : view.suggested,
          change.op === "confirm" ? "" : change.locale,
        );
  if (
    decision("call", op === "request" ? "person" : "suggestion") === "review" &&
    op === "suggest"
  ) {
    await event(scope, contact, "suggest", {
      stamp,
      values: { title: input.title, time: input.localTime },
    });
    return null;
  }
  if (op !== "request" && op !== "confirm") throw Error("ai_policy");
  return performAction<string>(scope.business, {
    companyId: scope.companyId,
    actor: scope.actor,
    via: "web",
    action: CONTACT_ACTIVITY_ADDED_REF,
    target: { kind: "contact", id: contact },
    input: { ...input, assistant: { op, stamp, id: proposal?.id } },
  });
}

export async function searchRecordKnowledge(
  scope: VaultScope,
  contact: string,
  stamp: string,
  query: string,
): Promise<Source[]> {
  if (!query.trim()) return [];
  await event(scope, contact, "search", { stamp });
  const rows = await staffKnowledge(scope.business, scope.companyId, scope.actor, { query });
  return rows.map(({ revision, title, body }) => ({ revision, title, body }));
}

export type RecordQuestion = {
  question: string;
  revision: string;
  selected: string[];
  source: string | null;
  stamp: string;
};

export async function askRecord(
  scope: VaultScope,
  contact: string,
  input: RecordQuestion,
  signal: AbortSignal,
) {
  const { question, revision, selected, source, stamp } = input;
  const view = await event<View>(scope, contact, "view");
  if (!view.enabled || stamp !== view.stamp || !question.trim() || question.length > 4000)
    throw Error("assistant_changed");
  const destination = (await destinations(scope)).find((item) => item.revision === revision);
  if (!destination) throw Error("ai_policy");
  const lookup = async () =>
    source
      ? (
          await staffKnowledge(scope.business, scope.companyId, scope.actor, { revision: source })
        )[0]
      : null;
  const quote = await lookup();
  if (source && !quote) throw Error("assistant_changed");
  const context = selectedContext(view.texts, selected, view.kind, quote?.body);
  const authorize = async () => {
    try {
      return (
        !signal.aborted &&
        (await event<View>(scope, contact, "view")).stamp === stamp &&
        (!source || !!(await lookup())) &&
        !signal.aborted
      );
    } catch {
      return false;
    }
  };
  signal.throwIfAborted();
  const send = await event<{ id: string }>(scope, contact, "send", {
    stamp,
    revision,
    values: { source },
  });
  try {
    const answer = await askQuestion(destination.ask, {
      question,
      context,
      maxOutputBytes: 16384,
      signal,
      authorize,
    });
    await event(scope, contact, "answer", {
      stamp,
      revision,
      values: { question, selected, source, answer, provider: destination.label },
    });
  } catch {
    await event(scope, contact, "failed", { id: send.id }).catch(() => undefined);
    throw Error("ai_unavailable");
  }
}

export function disclosedPrompt(view: View, turn: Answer, source?: string) {
  return questionPrompt({
    question: turn.question,
    context: selectedContext(view.texts, turn.selected, view.kind, source),
  });
}
