// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { parseMail } from "@weft/plugin-email/inbound";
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
  const mac = signatureMac(key, b, timestamp, event, signature);
  return !!mac && timingSafeEqual(mac.update(body).digest(), Buffer.from(signature, "hex"));
}

function signatureMac(
  key: Buffer,
  b: Pick<Binding, "reference" | "action">,
  timestamp: string,
  event: string,
  signature: string,
) {
  if (
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !/^[-a-zA-Z0-9_.:]{1,128}$/.test(event) ||
    !/^[a-f0-9]{64}$/.test(signature)
  )
    return false;
  return createHmac("sha256", key).update([b.reference, b.action, timestamp, event, ""].join("\n"));
}

// Keep authenticating oversized deliveries without retaining excess bytes.
// Only a valid signature may increase the owner's failure count.
export async function signedMailBody(
  request: Request,
  limit: number,
  mac: ReturnType<typeof createHmac>,
  signature: string,
) {
  const reader = request.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    mac.update(value);
    size += value.length;
    if (size <= limit) parts.push(value);
    else parts.length = 0;
  }
  if (!timingSafeEqual(mac.digest(), Buffer.from(signature, "hex"))) return false;
  return size > limit ? 413 : Buffer.concat(parts, size);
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
  const gateway =
    row.connector === "conversation_mail" &&
    (await withCompany(
      business,
      companyId,
      async (client) =>
        (
          await client.query("select weft.mail_gateway($1) as ok", [row.plugin])
        ).rows[0].ok,
    ));
  const mailLimit = 128 * 1024 * 1024;
  const keys = vaultKeys();
  if (keys.id !== row.key_id) return false;
  const binding = { ...row, reference, action };
  const key = open(keys.key, row.sealed, context(companyId, binding, keys.id));
  if (!key) return false;
  try {
    if (key.length !== 64) return false;
    const signature = header("signature");
    const mac = signatureMac(key.subarray(0, 32), binding, header("timestamp"), event, signature);
    if (!mac) return false;
    const body = gateway
      ? await signedMailBody(request, mailLimit, mac, signature)
      : await boundedBody(request, row.max_kb * 1024);
    if (
      !body ||
      (!gateway &&
        (body === 413 ||
          !timingSafeEqual(mac.update(body).digest(), Buffer.from(signature, "hex"))))
    )
      return false;
    let payload: Buffer = body === 413 ? Buffer.alloc(0) : body;
    let failure: 413 | 422 | undefined;
    if (gateway) {
      try {
        if (body === 413) failure = 413;
        else
          payload = Buffer.from(
            JSON.stringify(
              parseMail(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(body))),
            ),
          );
        if (payload.length > mailLimit) failure = 413;
      } catch {
        failure = 422;
      }
      if (failure) payload = Buffer.from(JSON.stringify({ failure }));
    }
    const accepted = await withCompany(
      business,
      companyId,
      async (client) =>
        (
          await client.query("select weft.inbound_accept($1,$2,$3,$4,$5) as ok", [
            reference,
            action,
            event,
            payload,
            key.subarray(32),
          ])
        ).rows[0].ok === true,
    );
    return accepted ? (failure ?? true) : false;
  } finally {
    key.fill(0);
  }
}
