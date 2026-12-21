// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { asViewer } from "../contacts.ts";
import { withCompany } from "../context.ts";
import { open, seal } from "../two-factor.ts";
import { cards, type VaultScope, vaultKeys } from "./vault.ts";

interface Binding {
  plugin: string;
  connector: string;
  action: string;
  reference: string;
}
function context(company: string, b: Binding, key: string) {
  return JSON.stringify(["inbound", company, b.plugin, b.connector, b.action, b.reference, key]);
}

export async function listInbound({ business, companyId, actor }: VaultScope) {
  return asViewer(business, companyId, actor, async (client) => {
    const live = (await client.query<Binding>("select * from weft.inbound_list()")).rows;
    return (await cards(client, null, null)).flatMap(({ row, spec, plugin }) =>
      (spec.inbound ?? []).map((action) => ({
        installation: row.installation,
        plugin,
        connector: spec.id,
        action,
        enabled: row.enabled,
        reference:
          live.find(
            (k) => k.plugin === row.installation && k.connector === spec.id && k.action === action,
          )?.reference ?? null,
      })),
    );
  });
}
export async function changeInbound(
  { business, companyId, actor }: VaultScope,
  input: {
    installation: string;
    connector: string;
    action: string;
    reference: string | null;
    disconnect: boolean;
  },
) {
  const { installation, connector, action, reference, disconnect } = input;
  const keys = vaultKeys();
  return asViewer(business, companyId, actor, async (client) => {
    const entry = (await cards(client, installation, null)).find(
      (e) => e.spec.id === connector && e.spec.inbound?.includes(action),
    );
    if (!entry || (!entry.row.enabled && !disconnect)) return false;
    const next = randomUUID();
    // Knowing a public reference and holding a business connection cannot authorize an insert.
    const proof = randomBytes(32);
    const secret = randomBytes(32);
    const encrypted = disconnect
      ? null
      : seal(
          keys.key,
          Buffer.concat([secret, proof]),
          context(
            companyId,
            { plugin: entry.row.installation, connector, action, reference: next },
            keys.id,
          ),
        );
    const changed =
      (
        await client.query("select weft.inbound_change($1,$2,$3,$4,$5,$6,$7,$8) as ok", [
          installation,
          connector,
          action,
          reference,
          encrypted ? next : null,
          keys.id,
          encrypted,
          createHash("sha256").update(proof).digest(),
        ])
      ).rows[0].ok === true;
    if (!changed) return false;
    return disconnect ? true : { secret: secret.toString("hex"), reference: next };
  });
}

export function authentic(
  key: Buffer,
  b: Pick<Binding, "reference" | "action">,
  timestamp: string,
  event: string,
  body: Buffer,
  signature: string,
) {
  if (
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !/^[-a-zA-Z0-9_.:]{1,128}$/.test(event) ||
    !/^[a-f0-9]{64}$/.test(signature)
  )
    return false;
  const expected = createHmac("sha256", key)
    .update([b.reference, b.action, timestamp, event, ""].join("\n"))
    .update(body)
    .digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

export async function boundedBody(request: Request, limit: number) {
  if (!request.body || Number(request.headers.get("content-length")) > limit) return null;
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return size ? Buffer.concat(parts, size) : null;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
}

export async function receiveInbound(
  { business, companyId }: Pick<VaultScope, "business" | "companyId">,
  request: Request,
) {
  const header = (name: string) => request.headers.get("x-weft-" + name) ?? "";
  const reference = header("reference"),
    action = header("action"),
    event = header("event");
  if (
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(reference) ||
    !/^[a-z][a-z0-9_]{0,62}$/.test(action)
  )
    return false;
  const row = await withCompany(
    business,
    companyId,
    async (client) =>
      (
        await client.query<{
          plugin: string;
          connector: string;
          sealed: Buffer;
          key_id: string;
          max_kb: number;
        }>("select * from weft.inbound_attempt($1,$2)", [reference, action])
      ).rows[0],
  );
  if (!row || !(row.max_kb >= 1 && row.max_kb <= 1024)) return false;
  const body = await boundedBody(request, row.max_kb * 1024);
  if (!body) return false;
  const keys = vaultKeys();
  if (keys.id !== row.key_id) return false;
  const binding = { ...row, reference, action };
  const key = open(keys.key, row.sealed, context(companyId, binding, keys.id));
  if (!key) return false;
  try {
    if (
      key.length !== 64 ||
      !authentic(
        key.subarray(0, 32),
        binding,
        header("timestamp"),
        event,
        body,
        header("signature"),
      )
    )
      return false;
    return await withCompany(
      business,
      companyId,
      async (client) =>
        (
          await client.query("select weft.inbound_accept($1,$2,$3,$4,$5) as ok", [
            reference,
            action,
            event,
            body,
            key.subarray(32),
          ])
        ).rows[0].ok === true,
    );
  } finally {
    key.fill(0);
  }
}
