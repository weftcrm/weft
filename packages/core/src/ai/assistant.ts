// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { type VaultScope, vaultKeys } from "../connectors/vault.ts";
import { asViewer } from "../contacts.ts";
import { CONTACT_ACTIVITY_ADDED_REF, performAction } from "../core-actions.ts";
import { staffKnowledge } from "../knowledge/index.ts";
import { availableDirect, directAdapter, directHealthQuestionAdapter } from "./direct.ts";
import { orbioOptions, requestOrbio } from "./orbio.ts";
import {
  type PersonalInstallation,
  personalAccount,
  personalInstallation,
  personalQuestion,
} from "./personal.ts";
import { decision, followUp, type Selection, selectedContext } from "./policy.ts";
import { type PersonalProvider, personalPrograms, personalProviders } from "./programs.ts";
import { type AiQuestion, askQuestion, type QuestionAdapter, questionPrompt } from "./question.ts";
import { requestSurplus, surplusOptions } from "./surplus.ts";

type Settings = { revision: string | null; roles: string[]; hours: number };
type Call = { time: string; title: string };
export type Route = "orbio" | "surplus" | "direct" | "personal";
/** Who pays: the company's own provider key, the person's own subscription, or metered use. */
export type Payer = "key" | "subscription" | "consumption";
type Answer = {
  question: string;
  answer: string;
  provider: string;
  payer?: Payer;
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
  choice: string | null;
  personal: { id: string; provider: string }[];
  pending: { state: string; at: string } | null;
  turns: Turn[];
};
type Source = { revision: string; title: string; body: string };
type Options = { personal?: PersonalInstallation; health?: boolean };
type Destination = {
  label: string;
  revision: string;
  route: Route;
  payer: Payer;
  provider?: PersonalProvider;
  ask: (send: string) => QuestionAdapter;
};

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

/** Every destination the existing policies allow this person. The browser
 * only picks one by revision. Identity, route and price are never read from it. */
async function destinations(scope: VaultScope, view: View, options: Options) {
  if (!view.enabled) return [];
  const limited = { ...scope, recordAi: true };
  const health = options.health === true;
  const orbio = health ? undefined : (await orbioOptions(limited))?.decision;
  const surplus = health ? undefined : await surplusOptions(limited);
  const items: Destination[] = [];
  if (orbio?.provider && orbio.revision) {
    const revision = orbio.revision;
    items.push({
      label: "Orbio · " + orbio.provider + " / " + orbio.id,
      revision,
      route: "orbio",
      payer: "key",
      ask: () => async (request) =>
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
      route: "surplus",
      payer: "consumption",
      ask: () => async (request) =>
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
  // The direct key has its own role list. The database repeats this check.
  const direct = await availableDirect(scope).catch(() => null);
  if (direct?.revision && (!health || direct.health === true)) {
    const revision = direct.revision;
    items.push({
      label: direct.id + " / " + direct.model,
      revision,
      route: "direct",
      payer: "key",
      // The send event ID is the paid call's ID, so a replay cannot claim twice.
      ask: (send) =>
        health
          ? directHealthQuestionAdapter(scope, { revision, requestId: send })
          : directAdapter(scope, { revision, requestId: send }),
    });
  }
  // Only this person's own connection, and only on a full web session.
  // Ordinary personal text is not a health path, so a health request skips it.
  const installation = options.personal ?? personalInstallation();
  if (!health && installation.official && scope.actor.credential.kind === "web")
    for (const account of view.personal) {
      const provider = account.provider as PersonalProvider;
      if (!personalProviders.includes(provider) || !personalPrograms[provider].questions) continue;
      items.push({
        label: personalPrograms[provider].label,
        revision: account.id,
        route: "personal",
        payer: "subscription",
        provider,
        ask: () => personalQuestion(scope, provider, installation),
      });
    }
  return items;
}

const describe = ({ label, revision, route, payer }: Destination) => ({
  label,
  revision,
  route,
  payer,
});

/** First live company destination, or null when none is ready. */
export async function assistantQuestionAdapter(scope: VaultScope): Promise<QuestionAdapter | null> {
  const first = (
    await destinations(
      scope,
      {
        stamp: "",
        kind: "",
        canCall: false,
        suggested: "",
        texts: [],
        hours: 0,
        enabled: true,
        choice: null,
        personal: [],
        pending: null,
        turns: [],
      },
      {},
    )
  )[0];
  return first ? first.ask(randomUUID()) : null;
}

export async function recordAssistant(scope: VaultScope, contact: string, options: Options = {}) {
  const view = await event<View>(scope, contact, "view");
  const providers = (await destinations(scope, view, options)).map(describe);
  const { personal: _, ...rest } = view;
  return {
    ...rest,
    providers,
    choice: providers.some((p) => p.revision === view.choice) ? view.choice : null,
  };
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
/** What the preview showed. Sending requires the exact token the server issued. */
export type RecordSend = RecordQuestion & { request: string; token: string };

async function prepared(scope: VaultScope, contact: string, input: RecordQuestion, o: Options) {
  const { question, revision, selected, source, stamp } = input;
  const view = await event<View>(scope, contact, "view");
  if (
    !view.enabled ||
    stamp !== view.stamp ||
    typeof question !== "string" ||
    !question.trim() ||
    question.length > 4000
  )
    throw Error("assistant_changed");
  const destination = (await destinations(scope, view, o)).find((d) => d.revision === revision);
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
  return { destination, context, lookup, prompt: questionPrompt({ question, context }) };
}

function seal(scope: VaultScope, contact: string, revision: string, request: string, text: string) {
  return createHmac("sha256", vaultKeys().authorizationKey)
    .update(
      JSON.stringify([
        "record-ai-preview-v1",
        scope.companyId,
        scope.actor.id,
        contact,
        revision,
        request,
        text,
      ]),
    )
    .digest("hex");
}

/** A personal account can expire at the provider. Ask the executor before
 * any record text is prepared for sending, so the person knows to reconnect. */
async function reachable(scope: VaultScope, destination: Destination, options: Options) {
  if (destination.route !== "personal" || !destination.provider) return;
  const state = await personalAccount(
    scope,
    destination.provider,
    "status",
    options.personal ?? personalInstallation(),
  );
  if (state.state !== "connected" || state.questions !== true) throw Error("ai_reconnect");
}

/** The exact text, destination and payer, before anything leaves Weft. */
export async function previewRecord(
  scope: VaultScope,
  contact: string,
  input: RecordQuestion,
  options: Options = {},
) {
  const { destination, prompt } = await prepared(scope, contact, input, options);
  await reachable(scope, destination, options);
  const request = randomUUID();
  return {
    ...describe(destination),
    prompt,
    request,
    token: seal(scope, contact, destination.revision, request, prompt),
  };
}

export type Outcome = "answered" | "repeat" | "busy" | "uncertain" | "unanswered";

/** Sends once per request ID. A failure after the adapter may have reached
 * the provider is reported as uncertain or unanswered and is never retried. */
export async function askRecord(
  scope: VaultScope,
  contact: string,
  input: RecordSend,
  signal: AbortSignal,
  options: Options = {},
): Promise<Outcome> {
  const { question, revision, selected, source, stamp, request, token } = input;
  const { destination, context, lookup, prompt } = await prepared(scope, contact, input, options);
  const expected = Buffer.from(seal(scope, contact, revision, String(request), prompt));
  const given = Buffer.from(String(token));
  if (
    !/^[0-9a-f-]{36}$/.test(String(request)) ||
    expected.length !== given.length ||
    !timingSafeEqual(expected, given)
  )
    throw Error("assistant_changed");
  await reachable(scope, destination, options);
  const authorize = async () => {
    try {
      return (
        !signal.aborted &&
        (
          await event<{ route: string }>(scope, contact, "check", {
            stamp,
            revision,
            values: { source },
          })
        ).route === destination.route &&
        (!source || !!(await lookup())) &&
        !signal.aborted
      );
    } catch {
      return false;
    }
  };
  signal.throwIfAborted();
  const send = await event<{ id?: string; repeat?: true; busy?: true }>(scope, contact, "send", {
    stamp,
    revision,
    request,
    values: { source },
  });
  if (send.repeat) return "repeat";
  if (send.busy) return "busy";
  if (!send.id) throw Error("assistant_changed");
  const sent = send.id;
  // Only the adapter's own authorization opens transport. Before it, nothing left Weft.
  let armed = false;
  const adapter = destination.ask(sent);
  const guarded: QuestionAdapter = (q: AiQuestion) =>
    adapter({
      ...q,
      authorize: async () => {
        const allowed = await q.authorize();
        if (allowed === true) armed = true;
        return allowed;
      },
    });
  let answer: string;
  try {
    answer = await askQuestion(guarded, {
      question,
      context,
      maxOutputBytes: 16384,
      signal,
      authorize,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    const outcome =
      destination.route === "personal"
        ? reason === "ai_uncertain"
          ? "uncertain"
          : reason === "ai_unanswered"
            ? "unanswered"
            : "failed"
        : armed && reason !== "ai_busy"
          ? "uncertain"
          : "failed";
    await event(scope, contact, "failed", { id: sent, outcome }).catch(() => undefined);
    if (outcome === "failed") throw Error(reason === "ai_busy" ? "ai_busy" : "ai_unavailable");
    return outcome;
  }
  try {
    await event(scope, contact, "answer", {
      stamp,
      revision,
      send: sent,
      values: {
        question,
        selected,
        source,
        answer,
        provider: destination.label,
        payer: destination.payer,
      },
    });
  } catch {
    // The provider answered, but access or data changed. The answer is withheld.
    await event(scope, contact, "failed", { id: sent, outcome: "unanswered" }).catch(
      () => undefined,
    );
    return "unanswered";
  }
  return "answered";
}

export function disclosedPrompt(view: Pick<View, "texts" | "kind">, turn: Answer, source?: string) {
  return questionPrompt({
    question: turn.question,
    context: selectedContext(view.texts, turn.selected, view.kind, source),
  });
}
