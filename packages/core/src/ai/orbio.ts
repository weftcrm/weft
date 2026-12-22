// SPDX-License-Identifier: AGPL-3.0-only
import { catalog, infer, ORBIO, origin, type Pair, probe, settings } from "@weft/plugin-orbio";
import { useConnector, type VaultScope } from "../connectors/vault.ts";
import { asViewer } from "../contacts.ts";
import { type HealthInput, healthPrompt } from "./health.ts";
import { providerChoice, providerConnection } from "./own-key.ts";
import { routeAi } from "./router.ts";

export { ORBIO, settings as orbioSettings };

const healthTerms = () => JSON.stringify({ version: settings.terms, health: true });

async function choice(
  scope: VaultScope,
  ref: string,
  change?: { revision: string | null; pair: Pair | null; health?: boolean },
) {
  const row = await providerChoice(
    scope,
    ref,
    change && {
      ...change,
      terms: change.health ? healthTerms() : settings.terms,
    },
  );
  if (!row) return null;
  const health = row.terms === healthTerms();
  const pending =
    !row.provider && row.terms?.startsWith("{") && JSON.parse(row.terms).status === "testing";
  return { ...row, pending, health, terms: health ? settings.terms : row.terms };
}
function connection(scope: VaultScope) {
  return providerConnection(scope, ORBIO, "orbio", origin);
}
type Decision = NonNullable<Awaited<ReturnType<typeof choice>>>;
async function available(scope: VaultScope, ref: string, decision: Decision, signal?: AbortSignal) {
  const pairs = await useConnector(scope, ref, (_, __, key) => catalog(key, fetch, signal));
  if (!pairs) throw new Error("ai_policy");
  if (
    decision.provider &&
    (decision.terms !== settings.terms ||
      !pairs.some((p) => p.provider === decision.provider && p.id === decision.id))
  ) {
    if (scope.recordAi) throw Error("ai_unavailable");
    await choice(scope, ref, { revision: decision.revision, pair: null });
    throw new Error("ai_policy");
  }
  return pairs;
}

export async function orbioOptions(scope: VaultScope, load = false) {
  const link = await connection(scope);
  if (!link) return null;
  const decision = link.ref ? await choice(scope, link.ref) : null;
  let pairs: Pair[] | null = null;
  if (load && link.ref && decision) {
    try {
      pairs = await available(scope, link.ref, decision);
    } catch {
      return { ...link, decision: await choice(scope, link.ref), pairs: [] };
    }
  }
  return { ...link, decision, pairs };
}

export async function configureOrbio(
  scope: VaultScope,
  ref: string,
  revision: string | null,
  terms: string,
  selection: { provider: string; id: string; accepted: boolean; health?: boolean } | null,
) {
  if (terms !== settings.terms || (await connection(scope))?.ref !== ref) return false;
  if (!selection) return !!(await choice(scope, ref, { revision, pair: null }));
  if (selection.accepted !== true) return false;
  const options = await orbioOptions(scope, true);
  const pair = options?.pairs?.find(
    (p) => p.provider === selection.provider && p.id === selection.id,
  );
  if (!pair || options?.ref !== ref) return false;
  if (selection.health !== true) return !!(await choice(scope, ref, { revision, pair }));
  // Invalidate any previous approval before probing. A concurrent withdrawal wins.
  const testing = await providerChoice(scope, ref, {
    revision,
    pair: null,
    terms: JSON.stringify({ version: terms, status: "testing", pair }),
  });
  if (!testing?.revision) return false;
  try {
    const result = await useConnector(scope, ref, (_, __, key) =>
      infer(
        key,
        pair,
        probe,
        async () => (await choice(scope, ref))?.revision === testing.revision,
      ),
    );
    if (!result) throw Error("ai_policy");
  } catch {
    await providerChoice(scope, ref, {
      revision: testing.revision,
      pair: null,
      terms: JSON.stringify({ version: terms, status: "unavailable" }),
    });
    return false;
  }
  return !!(await choice(scope, ref, { revision: testing.revision, pair, health: true }));
}

export async function requestOrbio(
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
  const link = await connection(scope);
  const ref = link?.ref;
  if (!ref) throw new Error("ai_policy");
  const decision = await choice(scope, ref);
  if (
    !decision?.provider ||
    decision.revision !== request.revision ||
    (request.health && (!decision.health || request.prompt !== undefined)) ||
    decision.terms !== settings.terms
  )
    throw new Error("ai_policy");
  const input = request.input;
  const prompt = request.health
    ? await healthPrompt(scope, "orbio", request.input)
    : request.prompt;
  const pair = (await available(scope, ref, decision, signal)).find(
    (p) => p.provider === decision.provider && p.id === decision.id,
  );
  if (!pair) throw new Error("ai_policy");
  const current = async () => (await choice(scope, ref))?.revision === decision.revision;
  const health = async () => !!input && (await healthPrompt(scope, "orbio", input)) === prompt;
  return routeAi({
    payment: { kind: "own-key" },
    health: request.health,
    authorizeHealth: health,
    selected: "US",
    selectedProvider: ORBIO,
    acknowledged: true,
    authorizePrivateTransfer: current,
    provider: {
      id: ORBIO,
      region: "US",
      send: async () => {
        const value = await useConnector(scope, ref, (_, __, key) =>
          infer(
            key,
            pair,
            prompt,
            async () =>
              (await current()) && (!request.health || (await health())) && (await beforeSend()),
            fetch,
            signal,
          ),
        );
        if (!value) throw new Error("ai_policy");
        // A statistics failure cannot undo an already delivered request.
        const { promptTokens, completionTokens } = value.usage;
        await asViewer(scope.business, scope.companyId, scope.actor, (client) =>
          client.query(
            scope.recordAi
              ? "select weft.record_ai_tokens($1,$2,$3)"
              : "select weft.ai_provider_tokens($1,$2,$3)",
            [decision.revision, promptTokens, completionTokens],
          ),
        ).catch(() => undefined);
        return { value, cost: 0 };
      },
    },
  });
}
