// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, randomUUID } from "node:crypto";
import { asViewer } from "../contacts.ts";
import { type VaultScope, vaultKeys } from "./vault.ts";

/** Each connection gets a fresh directory. A delayed cleanup can never
 * disconnect a later login, even after reactivation or key rotation. */
export function newDirectory(company: string, person: string, provider: string, key: Buffer) {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "personal-v1",
        company.toLowerCase(),
        person.toLowerCase(),
        provider,
        randomUUID(),
      ]),
    )
    .digest("hex");
}

export async function accountDirectory(
  { business, companyId, actor }: VaultScope,
  provider: string,
  operation: "connect" | "disconnect" | "read" = "read",
) {
  if (actor.credential.kind !== "web") throw new Error("personal_session");
  const keys = vaultKeys();
  return asViewer(business, companyId, actor, async (client) => {
    const row = await client.query<{ directory: string | null }>(
      "select weft.ai_account($1,$2,$3,$4) directory",
      [
        provider,
        keys.id,
        operation === "connect"
          ? newDirectory(companyId, actor.id, provider, keys.directoryKey)
          : null,
        operation === "disconnect",
      ],
    );
    return row.rows[0]?.directory ?? null;
  });
}
