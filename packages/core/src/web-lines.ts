// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { bridge, incoming, limits, tooFarAhead, verify } from "@weft/plugin-whatsapp-web/bridge";
import { type VaultScope, vaultKeys } from "./connectors/vault.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { open, seal } from "./two-factor.ts";
import { documentOf, type WhatsAppTransport } from "./whatsapp.ts";

export interface WebLine {
  session: string;
  phone: string;
  label: string;
  site: string;
  operators: string[];
  delegated: boolean;
  purpose: string;
  minute: number;
  daily: number | null;
  ignored?: number;
  conflict?: boolean;
}
type Scope = Pick<VaultScope, "business" | "companyId">;
type Secret = { apiKey: string; secret: string };
function binding(company: string, account: string, version: string) {
  return JSON.stringify(["openwa", company, account, version]);
}
async function credentials({ business, companyId }: Scope, account: string) {
  if (!/^web:[a-zA-Z0-9-]{1,128}$/.test(account)) throw Error("Line unavailable");
  const row = await withCompany(
    business,
    companyId,
    async (client) =>
      (await client.query("select * from weft.wa_credentials($1)", [account])).rows[0],
  );
  if (!row) throw Error("Line unavailable");
  const raw = open(vaultKeys().key, row.sealed, binding(companyId, account, row.version));
  if (!raw) throw Error("Line unavailable");
  try {
    return { ...(JSON.parse(raw.toString()) as Secret), version: row.version as string };
  } finally {
    raw.fill(0);
  }
}
function manage(
  { business, companyId, actor }: VaultScope,
  op: string,
  data: object = {},
  cipher: Buffer | null = null,
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (await client.query("select weft.web_line($1,$2,$3) as result", [op, data, cipher])).rows[0]
        .result,
  );
}
export async function webLines(scope: VaultScope): Promise<WebLine[] | null> {
  return manage(scope, "settings");
}
export async function webReviews(
  scope: VaultScope,
): Promise<
  { thread: string; line: string; phone: string; contacts: { id: string; name: string }[] }[]
> {
  return (await manage(scope, "reviews")) ?? [];
}
export async function saveWebLine(
  scope: VaultScope,
  line: WebLine & { ack: boolean; risk: boolean },
  keys?: Secret,
) {
  const version = randomUUID();
  let cipher: Buffer | null = null;
  if (keys) {
    if (!keys.apiKey || !keys.secret || keys.apiKey === keys.secret)
      throw Error("Missing credentials");
    const raw = Buffer.from(JSON.stringify(keys));
    try {
      cipher = seal(vaultKeys().key, raw, binding(scope.companyId, "web:" + line.session, version));
    } finally {
      raw.fill(0);
    }
  }
  return manage(scope, "save", { ...line, minute: line.minute ?? limits.minute, version }, cipher);
}
function connect(session: string, phone: string, apiKey: string, transport?: WhatsAppTransport) {
  return bridge(process.env.WEFT_OPENWA_ORIGIN ?? "", { session, phone, apiKey }, transport);
}
export async function controlWebLine(
  scope: VaultScope,
  session: string,
  action: "status" | "start" | "logout" | "qr",
  transport?: WhatsAppTransport,
) {
  if (!["status", "start", "logout", "qr"].includes(action)) throw Error("Invalid operation");
  const phone = await manage(scope, "control", { session, action });
  if (!phone) throw Error("Line unavailable");
  const { apiKey, version } = await credentials(scope, "web:" + session);
  const result = await connect(session, phone, apiKey, transport).manage(action);
  if (result.status === "ready")
    await manage(scope, "control", { session, action: "ready", version });
  return result;
}

export async function webLineWebhook(
  scope: Scope,
  request: Request,
  transport?: WhatsAppTransport,
) {
  const session = new URL(request.url).searchParams.get("session") ?? "";
  const account = "web:" + session;
  const signature = request.headers.get("x-openwa-signature") ?? "";
  if (!request.body || !/^sha256=[a-f0-9]{64}$/.test(signature)) return 403;
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4 * 1024 * 1024) {
      await reader.cancel();
      return 413;
    }
    chunks.push(Buffer.from(value));
  }
  const keys = await credentials(scope, account);
  const signed = verify(Buffer.concat(chunks), signature, keys.secret, session);
  if (!signed) return 403;
  const { event, data, key } = signed;
  let item: Record<string, unknown>;
  let bytes: Buffer | null = null;
  if (event === "message.ack") {
    if (data.status === "pending") return 204;
    if (
      typeof data.messageId !== "string" ||
      !/^[!-~]{1,256}$/.test(data.messageId) ||
      !["sent", "delivered", "read", "failed"].includes(String(data.status))
    )
      return 400;
    item = { kind: "receipt", id: data.messageId, state: data.status, correlation: "" };
  } else if (event === "message.received" && tooFarAhead(data.timestamp)) {
    item = { kind: "ignored" };
  } else if (event === "message.received" || event === "message.revoked") {
    const revoked = event === "message.revoked";
    const msg = incoming(revoked ? { ...data, fromMe: false, isGroup: false, body: "" } : data);
    if (!msg) return 204;
    if (msg.stop && msg.user && !msg.phone) {
      try {
        msg.phone = await bridge(
          process.env.WEFT_OPENWA_ORIGIN ?? "",
          { session, apiKey: keys.apiKey },
          transport,
        ).resolve(msg.user);
      } catch {
        /* Keep the objection on the privacy ID even when the bridge is offline. */
      }
    }
    item = {
      ...msg,
      kind: "message",
      operation: revoked ? "revoke" : "",
      original: revoked ? (data.revokedId ?? msg.id) : "",
      body: revoked ? "—" : msg.body,
    };
    if (!revoked && data.media) {
      const media = data.media as { data?: string; filename?: string };
      try {
        if (typeof media.data !== "string") throw Error();
        const raw = Buffer.from(media.data, "base64");
        const file = documentOf(raw, media.filename ?? "attachment");
        bytes = raw;
        item.name = file.name;
        item.mime = file.type;
      } catch {
        item.skipped = true;
      }
    }
  } else return 204;
  await withCompany(scope.business, scope.companyId, async (client) => {
    await client.query("select weft.web_receive($1,$2,$3,$4,$5)", [
      account,
      keys.version,
      key,
      item,
      bytes,
    ]);
  });
  return 204;
}
async function command(
  { business, companyId, actor }: VaultScope,
  op: string,
  id: string,
  args: object = {},
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (await client.query("select weft.web_send($1,$2,$3) as result", [op, id, args])).rows[0]
        .result,
  );
}
export async function sendWebReply(
  scope: VaultScope,
  id: string,
  transport?: WhatsAppTransport,
  unsupported = false,
) {
  const preview = await command(scope, "preview", id);
  if (!preview) return null;
  if (!preview.account) return "failed";
  let claimed = false;
  try {
    if (unsupported) throw Error();
    const keys = await credentials(scope, preview.account);
    const client = connect(preview.account.slice(4), preview.phone, keys.apiKey, transport);
    const result = await client.send(id, preview.chat, preview.body, async () => {
      claimed = (await command(scope, "claim", id, { version: keys.version }))?.claimed === true;
      return claimed;
    });
    if (result.status === "blocked") throw Error();
    if (result.status !== "uncertain") await command(scope, "finish", id, result);
    return result.status === "limited" ? "failed" : result.status;
  } catch {
    if (claimed) return "uncertain";
    await command(scope, "reject", id);
    return "failed";
  }
}

export interface AppointmentReminder {
  kind: "activity" | "after_sales";
  id: string;
  site: string;
  at: string;
  locale: "it" | "en";
}
export async function sendAppointmentReminder(
  scope: VaultScope,
  thread: string,
  { kind, id, site, at, locale }: AppointmentReminder,
  transport?: WhatsAppTransport,
) {
  const mid = await command(scope, "reminder", thread, { kind, id, site, at, locale });
  return mid ? sendWebReply(scope, mid, transport) : null;
}

export interface ReminderSite {
  site: string;
  line: string | null;
  offset: number;
  from: string;
  until: string;
  locale: "it" | "en";
  purpose: string | null;
}
function reminders({ business, companyId, actor }: VaultScope, op: string, data: object = {}) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (await client.query("select weft.web_reminder_settings($1,$2) as result", [op, data])).rows[0]
        .result,
  );
}
/** Owner only: which lines send reminders and how each site plans them. */
export async function webReminders(
  scope: VaultScope,
): Promise<{ lines: Record<string, boolean>; sites: ReminderSite[] } | null> {
  return reminders(scope, "read");
}
export async function saveWebReminderLine(scope: VaultScope, session: string, on: boolean) {
  return reminders(scope, "line", { session, on });
}
export async function saveWebReminderSite(
  scope: VaultScope,
  settings: Omit<ReminderSite, "line" | "purpose"> & {
    line?: string | null;
    purpose?: string | null;
  },
) {
  return reminders(scope, "site", settings);
}

export type ReminderState = {
  state: "planned" | "sent" | "uncertain" | "not_sent";
  reason: string | null;
  at: string | null;
  appointment?: string;
  /** Time zone of the appointment's site, for the times shown. */
  zone?: string | null;
};
/** The reminders of several appointments, for a person who can open each one. */
export async function webReminderStatuses(
  { business, companyId, actor }: VaultScope,
  kind: "activity" | "after_sales",
  ids: readonly string[],
): Promise<Record<string, ReminderState>> {
  if (ids.length === 0) return {};
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (await client.query("select weft.web_reminder_status($1,$2::uuid[]) as result", [kind, ids]))
        .rows[0].result ?? {},
  );
}
/** The reminder of one appointment, for a person who can open it. */
export async function webReminderStatus(
  scope: VaultScope,
  kind: "activity" | "after_sales",
  id: string,
): Promise<ReminderState | null> {
  return (await webReminderStatuses(scope, kind, [id]))[id] ?? null;
}

/**
 * Plans the appointments of the sites whose reminder settings or lines
 * changed (weft_jobs), one short transaction per batch, until none is left.
 */
export async function planWebReminders(pool: VaultScope["business"], company: string, batch = 200) {
  let batches = 0;
  while (
    await withCompany(
      pool,
      company,
      async (client) =>
        (await client.query("select weft.web_reminder_plan_batch($1) as more", [batch])).rows[0]
          .more === true,
    )
  )
    batches++;
  return batches;
}

/** Stops one queued reminder whose send failed before the claim, with reason error. */
export async function failWebReminder(pool: VaultScope["business"], company: string, id: string) {
  await withCompany(pool, company, (client) =>
    client.query("select weft.web_reminder_send('error',$1,'{}'::jsonb)", [id]),
  );
}

/**
 * Sends one queued reminder from the worker (weft_jobs). The claim commits
 * before the gateway call. An uncertain result is never sent again.
 */
export async function sendWebReminder(
  pool: VaultScope["business"],
  company: string,
  id: string,
  transport?: WhatsAppTransport,
) {
  const call = (op: string, args: object = {}) =>
    withCompany(
      pool,
      company,
      async (client) =>
        (await client.query("select weft.web_reminder_send($1,$2,$3) as result", [op, id, args]))
          .rows[0].result,
    );
  const preview = await call("preview");
  if (!preview) return null;
  // A claim that the database refused already planned the next attempt.
  let asked = false;
  let answered = false;
  let claimed = false;
  try {
    const raw = open(
      vaultKeys().key,
      Buffer.from(preview.sealed, "base64"),
      binding(company, preview.account, preview.version),
    );
    if (!raw) throw Error("Line unavailable");
    let apiKey: string;
    try {
      apiKey = (JSON.parse(raw.toString()) as Secret).apiKey;
    } finally {
      raw.fill(0);
    }
    const client = connect(preview.account.slice(4), preview.phone, apiKey, transport);
    const result = await client.send(id, preview.chat, preview.body, async () => {
      asked = true;
      claimed = (await call("claim", { version: preview.version }))?.claimed === true;
      answered = true;
      return claimed;
    });
    if (result.status === "blocked") throw Error();
    if (result.status !== "uncertain") await call("finish", result);
    return result.status;
  } catch {
    if (claimed) return "uncertain";
    if (!asked) await call("reject");
    // A claim that failed unexpectedly stops this reminder alone, with a reason.
    else if (!answered) await call("error");
    return "failed";
  }
}
