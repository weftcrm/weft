// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";
import { asViewer } from "../contacts.ts";
import { type VaultScope, vaultKeys } from "./vault.ts";

/** Only a live web session can select its own executor directory. No browser-supplied ID. */
export async function accountDirectory(
  { business, companyId, actor }: VaultScope,
  provider: string,
) {
  if (actor.credential.kind !== "web") throw new Error("personal_session");
  return asViewer(business, companyId, actor, async () =>
    createHmac("sha256", vaultKeys().key)
      .update(
        JSON.stringify(["personal-v1", companyId.toLowerCase(), actor.id.toLowerCase(), provider]),
      )
      .digest("hex"),
  );
}
