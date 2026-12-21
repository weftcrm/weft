// SPDX-License-Identifier: AGPL-3.0-only
import { asViewer } from "../contacts.ts";
import type { VaultScope } from "./vault.ts";

export function pendingEffects({ business, companyId, actor }: VaultScope) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (
        await client.query<{ effect: string; plugin: string; connector: string; started_at: Date }>(
          "select * from weft.effect_pending()",
        )
      ).rows,
  );
}
function finish({ business, companyId, actor }: VaultScope, effect: string, verified: boolean) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (await client.query("select weft.effect_finish($1,$2) as ok", [effect, verified])).rows[0]
        .ok === true,
  );
}
export function verifyEffect(scope: VaultScope, effect: string) {
  return finish(scope, effect, true);
}

// Commit before touching the transport. A crash or lost response leaves a permanent fence.
export async function sendOnce(
  scope: VaultScope,
  reference: string,
  effect: string,
  send: () => Promise<boolean>,
) {
  const claimed = await asViewer(
    scope.business,
    scope.companyId,
    scope.actor,
    async (client) =>
      (await client.query("select weft.effect_start($1,$2) as ok", [reference, effect])).rows[0]
        .ok === true,
  );
  if (!claimed || !(await send())) return false;
  return finish(scope, effect, false);
}
