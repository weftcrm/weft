// SPDX-License-Identifier: AGPL-3.0-only
import { hkdfSync, randomUUID } from "node:crypto";
import {
  checkStoredManifest,
  MANIFEST_SCHEMA,
  type ManifestConnector,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { open, seal } from "../two-factor.ts";

export interface VaultScope {
  /** Restricted server-side lookup for approved inference only. */
  recordAi?: boolean;
  business: pg.Pool;
  companyId: string;
  actor: PersonActor;
}

export function vaultKeys() {
  const raw = process.env.WEFT_VAULT_KEY;
  if (!raw || !/^[0-9a-f]{64}$/i.test(raw)) throw new Error("WEFT_VAULT_KEY");
  const derive = (purpose: string, size: number) =>
    Buffer.from(
      hkdfSync("sha256", Buffer.from(raw, "hex"), "weft", "connectors v1 " + purpose, size),
    );
  return {
    authorizationKey: derive("connector authorization", 32),
    directoryKey: derive("personal directory", 32),
    smsCodeKey: derive("sms verification code", 32),
    smsPhoneKey: derive("sms phone key", 32),
    key: derive("seal", 32),
    id: derive("identifier", 16).toString("hex"),
  };
}

const originPattern = new RegExp(
  MANIFEST_SCHEMA.properties.connectors.items.properties.baseUrl.pattern,
);
export function allowedOrigin(spec: ManifestConnector, origin: string) {
  return (
    origin.length <= 300 &&
    origin.startsWith("https://") &&
    originPattern.test(origin) &&
    (spec.baseUrl === "configured-at-install" || spec.baseUrl === origin)
  );
}

interface Row {
  installation: string;
  card: unknown;
  connector: string;
  reference: string | null;
  origin: string | null;
  key_id: string | null;
  sealed: Buffer | null;
  enabled: boolean;
}
export async function cards(
  client: pg.PoolClient,
  installation: string | null,
  reference: string | null,
  recordAi = false,
) {
  const result = recordAi
    ? await client.query<Row>("select * from weft.record_ai_cards($1)", [reference])
    : await client.query<Row>("select * from weft.connector_cards($1,$2)", [
        installation,
        reference,
      ]);
  return result.rows.flatMap((row) => {
    const checked = checkStoredManifest(row.card);
    if (!checked.ok) return [];
    const spec = checked.manifest.connectors.find((item) => item.id === row.connector);
    return spec ? [{ row, spec, plugin: checked.manifest.id }] : [];
  });
}

export async function listConnectors({ business, companyId, actor }: VaultScope) {
  return asViewer(business, companyId, actor, async (client) => {
    const entries = await cards(client, null, null);
    if (entries.length) vaultKeys();
    const delegated = new Map<string, Record<string, string>>();
    for (const { row, spec } of entries)
      if (row.reference && spec.responses) {
        delegated.set(
          row.reference,
          (
            await client.query("select weft.connector_delegation($1,null,null) as grants", [
              row.reference,
            ])
          ).rows[0].grants ?? {},
        );
      }
    return entries.map(({ row, spec, plugin }) => ({
      ...(spec.responses
        ? {
            responses: spec.responses.map(({ action }) => ({
              action,
              enabled: Object.hasOwn(delegated.get(row.reference ?? "") ?? {}, action),
            })),
          }
        : {}),
      plugin,
      installation: row.installation,
      connector: spec.id,
      enabled: row.enabled,
      reference: row.reference,
      origin: row.origin ?? (spec.baseUrl === "configured-at-install" ? "" : spec.baseUrl),
    }));
  });
}

export function binding(
  company: string,
  installation: string,
  spec: Pick<ManifestConnector, "id" | "secretRef">,
  origin: string,
  reference: string,
  key: string,
) {
  return JSON.stringify([company, installation, spec.id, spec.secretRef, origin, reference, key]);
}

export async function changeConnector(
  { business, companyId, actor }: VaultScope,
  input: {
    installation: string;
    connector: string;
    reference: string | null;
    origin: string;
    token: string | null;
  },
) {
  const keys = vaultKeys();
  return asViewer(business, companyId, actor, async (client) => {
    const entry = (await cards(client, input.installation, null)).find(
      ({ spec }) => spec.id === input.connector,
    );
    if (!entry || entry.row.reference !== input.reference) return false;
    const { row, spec } = entry;
    const origin = row.origin ?? input.origin;
    const token = input.token;
    if (
      token !== null &&
      (!row.enabled ||
        input.origin !== origin ||
        !allowedOrigin(spec, origin) ||
        token.length > 4096 ||
        !/^[a-zA-Z0-9._~+/-]+=*$/.test(token))
    )
      return false;
    const reference = token === null ? null : randomUUID();
    const sealed =
      reference && token
        ? seal(
            keys.key,
            Buffer.from(token),
            binding(companyId, row.installation, spec, origin, reference, keys.id),
          )
        : null;
    const result = await client.query(
      "select weft.connector_change($1,$2,$3,$4,$5,$6,$7) as changed",
      [row.installation, spec.id, row.reference, reference, origin, keys.id, sealed],
    );
    return result.rows[0]?.changed === true;
  });
}

// Return from asViewer before any DNS lookup or request. This releases both
// the transaction-scoped team lock and the pool client.
async function loadConnector(
  { business, companyId, actor, recordAi }: VaultScope,
  reference: string,
) {
  const keys = vaultKeys();
  const [entry] = await asViewer(business, companyId, actor, (client) =>
    cards(client, null, reference, recordAi),
  );
  if (!entry) return null;
  const { row, spec } = entry;
  if (
    !row.enabled ||
    !row.sealed ||
    !row.origin ||
    !allowedOrigin(spec, row.origin) ||
    keys.id !== row.key_id
  )
    return null;
  return { spec, origin: row.origin, sealed: row.sealed, installation: row.installation, keys };
}

export async function connectorTarget(scope: VaultScope, reference: string) {
  const entry = await loadConnector(scope, reference);
  return entry ? { spec: entry.spec, origin: entry.origin } : null;
}

// Recheck the live reference after DNS. Revocation prevents new deliveries,
// but cannot recall a request already authorized and handed to the transport.
export async function useConnector<T>(
  scope: VaultScope,
  reference: string,
  send: (spec: ManifestConnector, origin: string, token: string) => Promise<T>,
) {
  const entry = await loadConnector(scope, reference);
  if (!entry) return null;
  const { keys, spec, origin, sealed, installation } = entry;
  const token = open(
    keys.key,
    sealed,
    binding(scope.companyId, installation, spec, origin, reference, keys.id),
  );
  if (!token) return null;
  try {
    return await send(spec, origin, token.toString());
  } finally {
    token.fill(0);
  }
}
