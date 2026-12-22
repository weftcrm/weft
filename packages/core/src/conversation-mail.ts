// SPDX-License-Identifier: AGPL-3.0-only
import { resolve4 } from "node:dns/promises";
import { address, parseAttachment, parseMail } from "@weft/plugin-email/inbound";
import { type Envelope, reply, type Transport } from "@weft/plugin-email/send";
import type { ManifestConnector } from "@weft/plugin-manifest";
import { pinnedRequest, publicAddress } from "./connectors/dispatch.ts";
import { allowedOrigin, binding, type VaultScope, vaultKeys } from "./connectors/vault.ts";
import { asViewer } from "./contacts.ts";
import { open } from "./two-factor.ts";

async function query(
  { business, companyId, actor }: VaultScope,
  sql: string,
  params: unknown[] = [],
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) => (await client.query(sql, params)).rows[0],
  );
}
export async function configureMailbox(
  scope: VaultScope,
  input: {
    address: string;
    operator: string;
    site: string;
    delegated: boolean;
    consentPurpose?: string;
    days?: number;
  },
) {
  await query(scope, "select weft.mail_configure($1,$2,$3,$4,$5,$6)", [
    address(input.address),
    input.operator,
    input.site,
    input.delegated,
    input.consentPurpose || null,
    input.days ?? 30,
  ]);
}
export interface MailSettingsView {
  pending: number;
  failed: number;
  boxes: {
    id: string;
    address: string;
    operator: string;
    site: string;
    delegated: boolean;
    consentPurpose: string | null;
    days: number;
  }[];
}
export async function mailboxSettings(scope: VaultScope): Promise<MailSettingsView | null> {
  return (await query(scope, "select weft.mail_settings() as settings")).settings;
}
export async function revokeMailbox(scope: VaultScope, id: string) {
  await query(scope, "select weft.mail_revoke($1)", [id]);
}
export async function opposeMail(scope: VaultScope, sender: string) {
  await query(scope, "select weft.mail_oppose($1)", [address(sender)]);
}
export async function verifyMail(scope: VaultScope, thread: string) {
  await query(scope, "select weft.mail_verify($1)", [thread]);
}
export async function mailStatus(scope: VaultScope): Promise<number | null> {
  return (await query(scope, "select weft.mail_status() as pending")).pending;
}
export async function linkMail(scope: VaultScope, thread: string, contact: string) {
  await query(scope, "select weft.mail_link($1,$2)", [thread, contact]);
}
export async function simulateMail(scope: VaultScope, input: unknown) {
  return (
    (await query(scope, "select weft.mail_simulate($1) as ok", [parseMail(input)])).ok === true
  );
}

interface Claim {
  envelope: Envelope;
  installation: string;
  reference: string;
  origin: string;
  key_id: string;
  sealed: Buffer;
}
async function deliver(scope: VaultScope, claim: Claim, mid: string, transport?: Transport) {
  const message = reply(claim.envelope);
  if (message.from.endsWith(".test")) return transport ? transport(message) : true;
  const spec: ManifestConnector = {
    id: "conversation_mail",
    baseUrl: "configured-at-install",
    paths: ["/messages"],
    methods: ["POST"],
    secretRef: "mail_token",
    inbound: ["receive"],
    maxBodyKb: 64,
  };
  const body = JSON.stringify(message);
  if (!claim.origin || !allowedOrigin(spec, claim.origin) || Buffer.byteLength(body) > 65536)
    return false;
  const url = new URL(claim.origin);
  const signal = AbortSignal.timeout(5000);
  const addresses = await resolve4(url.hostname);
  const ip = addresses[0];
  if (!ip || !addresses.every(publicAddress) || signal.aborted) return false;
  const keys = vaultKeys();
  if (keys.id !== claim.key_id) return false;
  const token = open(
    keys.key,
    claim.sealed,
    binding(scope.companyId, claim.installation, spec, claim.origin, claim.reference, keys.id),
  );
  if (!token) return false;
  try {
    if (!(await query(scope, "select weft.mail_live($1,$2) as ok", [mid, claim.reference])).ok)
      return false;
    return await pinnedRequest(url, ip, signal, token.toString(), {
      effect: mid,
      path: "/messages",
      method: "POST",
      body,
    });
  } finally {
    token.fill(0);
  }
}
export async function dispatchReply(
  scope: VaultScope,
  mid: string,
  attachment?: unknown,
  transport?: Transport,
) {
  const claim: Claim | undefined = await query(scope, "select * from weft.mail_claim($1,$2)", [
    mid,
    attachment ? parseAttachment(attachment) : null,
  ]);
  if (!claim) return null;
  try {
    if (await deliver(scope, claim, mid, transport)) {
      await query(scope, "select weft.mail_finish($1)", [mid]);
      return "sent" as const;
    }
  } catch {
    /* Ambiguous replies retain the durable fence. Never expose provider errors. */
  }
  return "uncertain" as const;
}
