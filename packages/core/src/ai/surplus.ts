// SPDX-License-Identifier: AGPL-3.0-only
import {
  type Approval,
  budgets,
  catalog,
  estimate,
  fresh,
  infer,
  match,
  origin,
  prepare,
  probe,
  SURPLUS,
  settings,
  terms,
  valid,
} from "@weft/plugin-surplus";
import { useConnector, type VaultScope } from "../connectors/vault.ts";
import { type HealthInput, healthPrompt } from "./health.ts";
import { providerChoice, providerConnection } from "./own-key.ts";
import { routeAi } from "./router.ts";

export { budgets as surplusBudgets, SURPLUS, settings as surplusSettings, terms as surplusTerms };

const connection = (scope: VaultScope) => providerConnection(scope, SURPLUS, "surplus", origin);
type State = {
  version: string;
  status: "testing" | "active" | "withdrawn" | "prices" | "suspended" | "unavailable";
  approval?: Approval | undefined;
  received?: string | null | undefined;
};
function record(
  scope: VaultScope,
  ref: string,
  revision: string | null,
  status: State["status"],
  approval?: Approval,
  received?: string | null,
) {
  const state: State = { version: terms, status, approval, received };
  return providerChoice(scope, ref, {
    revision,
    terms: JSON.stringify(state),
    pair: approval ?? null,
  });
}
export async function surplusOptions(scope: VaultScope) {
  const link = await connection(scope);
  if (!link) return null;
  const decision = link.ref ? await providerChoice(scope, link.ref) : null;
  const state: State | null = decision?.terms ? JSON.parse(decision.terms) : null;
  return {
    ...link,
    revision: decision?.revision ?? null,
    state: state?.version === terms ? state : null,
  };
}
export async function surplusPrices(scope: VaultScope) {
  if (!(await connection(scope))?.ref) throw Error("ai_policy");
  const { pairs, at } = await catalog();
  return { at, pairs: pairs.map((pair) => ({ ...pair, probeMicro: estimate(pair, probe) })) };
}
async function dispatch(
  scope: VaultScope,
  ref: string,
  revision: string,
  a: Approval,
  prompt: string,
  at: number,
  authorize: () => Promise<boolean> = async () => true,
  signal?: AbortSignal,
) {
  const current = async () =>
    (await providerChoice(scope, ref))?.revision === revision && (await authorize());
  const result = await useConnector(scope, ref, (_, __, key) =>
    infer(key, a, prompt, at, current, signal),
  );
  signal?.throwIfAborted();
  if (!result) throw Error("ai_policy");
  if (!result.ok) {
    await record(scope, ref, revision, "suspended", a, result.received);
    throw Error("ai_suspended");
  }
  if (!(await current())) throw Error("ai_policy");
  return { text: result.text, estimatedMicroUsd: result.micro };
}
export async function configureSurplus(
  scope: VaultScope,
  ref: string,
  revision: string | null,
  version: string,
  selection: Approval | null,
) {
  if (version !== terms || (await connection(scope))?.ref !== ref) return false;
  if (!selection) return !!(await record(scope, ref, revision, "withdrawn"));
  if (!valid(selection)) return false;
  const { pairs, at } = await catalog();
  const pair = match(pairs, selection);
  if (!pair) return false;
  const approval = {
    ...pair,
    limit: selection.limit,
    budget: true,
    pin: true,
    fallback: true,
    accept: true,
    health: selection.health === true,
  };
  prepare(approval, probe);
  const testing = await record(scope, ref, revision, "testing", approval);
  if (!testing?.revision) return false;
  try {
    await dispatch(scope, ref, testing.revision, approval, probe, at);
  } catch {
    await record(scope, ref, testing.revision, "unavailable", approval);
    return false;
  }
  return !!(await record(scope, ref, testing.revision, "active", approval));
}

export async function requestSurplus(
  scope: VaultScope,
  request: { revision: string } & (
    | { health: false; prompt: string; input?: never }
    | { health: true; input: HealthInput; prompt?: never }
  ),
  beforeSend: () => Promise<boolean> = async () => true,
  signal?: AbortSignal,
) {
  request = structuredClone(request);
  if (typeof request.health !== "boolean" || (!request.health && request.input !== undefined))
    throw Error("ai_policy");
  const link = await surplusOptions(scope);
  const ref = link?.ref,
    a = link?.state?.approval;
  if (
    !ref ||
    !a ||
    !valid(a) ||
    link.state?.status !== "active" ||
    !link.revision ||
    link.revision !== request.revision
  )
    throw Error("ai_policy");
  const revision = link.revision;
  const health = request.health;
  if (health && (a.health !== true || request.prompt !== undefined)) throw Error("ai_policy");
  const input = request.input;
  const prompt = health ? await healthPrompt(scope, "surplus", request.input) : request.prompt;
  const authorize = async () =>
    (!health || (!!input && (await healthPrompt(scope, "surplus", input)) === prompt)) &&
    (await beforeSend());
  const current = async () => (await providerChoice(scope, ref))?.revision === revision;
  const prices = await catalog(signal);
  signal?.throwIfAborted();
  if (!fresh(prices.at)) throw Error("ai_unavailable");
  if (!match(prices.pairs, a)) {
    await record(scope, ref, revision, "prices", a);
    throw Error("ai_policy");
  }
  prepare(a, prompt);
  return routeAi({
    payment: { kind: "own-key" },
    health,
    authorizeHealth: authorize,
    authorizePrivateTransfer: current,
    selected: "US",
    selectedProvider: SURPLUS,
    acknowledged: true,
    provider: {
      id: SURPLUS,
      region: "US",
      send: async () => ({
        value: await dispatch(scope, ref, revision, a, prompt, prices.at, authorize, signal),
        cost: 0,
      }),
    },
  });
}
