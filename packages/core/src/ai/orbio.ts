// SPDX-License-Identifier: AGPL-3.0-only
import {
  catalog,
  infer,
  ORBIO,
  origin,
  type Pair,
  settings,
  verifiedForHealth,
} from "@weft/plugin-orbio";
import { useConnector, type VaultScope } from "../connectors/vault.ts";
import { asViewer } from "../contacts.ts";
import { providerChoice, providerConnection } from "./own-key.ts";
import { routeAi } from "./router.ts";

export { ORBIO, settings as orbioSettings };

function choice(
  scope: VaultScope,
  ref: string,
  change?: { revision: string | null; pair: Pair | null },
) {
  return providerChoice(scope, ref, change && { ...change, terms: settings.terms });
}
function connection(scope: VaultScope) {
  return providerConnection(scope, ORBIO, "orbio", origin);
}
type Decision = NonNullable<Awaited<ReturnType<typeof choice>>>;
async function available(scope: VaultScope, ref: string, decision: Decision) {
  const pairs = await useConnector(scope, ref, (_, __, key) => catalog(key));
  if (!pairs) throw new Error("ai_policy");
  if (
    decision.provider &&
    (decision.terms !== settings.terms ||
      !pairs.some((p) => p.provider === decision.provider && p.id === decision.id))
  ) {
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
  selection: { provider: string; id: string; accepted: boolean } | null,
) {
  if (terms !== settings.terms || (await connection(scope))?.ref !== ref) return false;
  if (!selection) return !!(await choice(scope, ref, { revision, pair: null }));
  if (selection.accepted !== true) return false;
  const options = await orbioOptions(scope, true);
  const pair = options?.pairs?.find(
    (p) => p.provider === selection.provider && p.id === selection.id,
  );
  if (!pair || options?.ref !== ref) return false;
  return !!(await choice(scope, ref, { revision, pair }));
}

export async function requestOrbio(
  scope: VaultScope,
  request: {
    prompt: string;
    health: boolean;
    authorizeHealth?: () => Promise<boolean>;
    revision: string;
  },
) {
  const link = await connection(scope);
  const ref = link?.ref;
  if (!ref || (request.health && !verifiedForHealth())) throw new Error("ai_policy");
  const decision = await choice(scope, ref);
  if (
    !decision?.provider ||
    decision.revision !== request.revision ||
    decision.terms !== settings.terms
  )
    throw new Error("ai_policy");
  const pair = (await available(scope, ref, decision)).find(
    (p) => p.provider === decision.provider && p.id === decision.id,
  );
  if (!pair) throw new Error("ai_policy");
  const current = async () => (await choice(scope, ref))?.revision === decision.revision;
  const health = async () => verifiedForHealth() && (await request.authorizeHealth?.()) === true;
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
            request.prompt,
            async () => (await current()) && (!request.health || (await health())),
          ),
        );
        if (!value) throw new Error("ai_policy");
        // A statistics failure cannot undo an already delivered request.
        const { promptTokens, completionTokens } = value.usage;
        await asViewer(scope.business, scope.companyId, scope.actor, (client) =>
          client.query("select weft.ai_provider_tokens($1,$2,$3)", [
            decision.revision,
            promptTokens,
            completionTokens,
          ]),
        ).catch(() => undefined);
        return { value, cost: 0 };
      },
    },
  });
}
