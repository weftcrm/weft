// SPDX-License-Identifier: AGPL-3.0-only
import { cards, type VaultScope } from "../connectors/vault.ts";
import { asViewer } from "../contacts.ts";

type Decision = {
  usage: { input: number | null; output: number | null } | null;
  revision: string | null;
  terms: string | null;
  provider: string | null;
  id: string | null;
};
export function providerChoice(
  scope: VaultScope,
  ref: string,
  change?: {
    revision: string | null;
    terms: string;
    pair: { provider: string; id: string } | null;
  },
) {
  return asViewer(scope.business, scope.companyId, scope.actor, async (client) => {
    const result = await client.query<{ decision: Decision | null }>(
      "select weft.ai_provider_choice($1,$2,$3,$4,$5) decision",
      [ref, change?.revision, change?.terms, change?.pair?.provider, change?.pair?.id],
    );
    return result.rows[0]?.decision ?? null;
  });
}

export async function providerConnection(
  scope: VaultScope,
  plugin: string,
  id: string,
  origin: string,
) {
  return asViewer(scope.business, scope.companyId, scope.actor, async (client) => {
    const item = (await cards(client, null, null)).find(
      (c) => c.plugin === plugin && c.row.enabled && c.spec.id === id && c.spec.baseUrl === origin,
    );
    return item ? { ref: item.row.reference } : null;
  });
}
