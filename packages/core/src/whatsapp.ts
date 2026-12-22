// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from "node:crypto";
import {
  compose,
  type Definition,
  definitions,
  type Event,
  events,
  graph,
  type TemplateInput,
  templatePath,
} from "@weft/plugin-whatsapp-business/channel";
import { metaChallenge, receiveMetaWebhook } from "./connectors/meta-webhook.ts";
import { type VaultScope, vaultKeys } from "./connectors/vault.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { cleanFileName, FILE_LIMITS, mediaTypeOf, originalMediaType } from "./file-limits.ts";
import { fileRoot, openStoredObject } from "./files.ts";
import { open, seal } from "./two-factor.ts";

type Scope = Pick<VaultScope, "companyId" | "business">;
interface Keys {
  app: string;
  token: string;
  verify: string;
}
export interface Line {
  days: number;
  account: string;
  line: string;
  site: string;
  operators: string[];
  delegated: boolean;
  purpose: string;
}
export interface WhatsAppSettings {
  lines: Line[];
  pending: number;
  ignored: number;
  oversize: number;
  unprocessed: number;
}
function binding(company: string, account: string, version: string) {
  return JSON.stringify(["whatsapp", company, account, version]);
}
async function keys({ business, companyId }: Scope, account: string) {
  const row = await withCompany(
    business,
    companyId,
    async (client) =>
      (await client.query("select * from weft.wa_credentials($1)", [account])).rows[0],
  );
  if (!row) throw Error("Account unavailable");
  return decode(companyId, account, row);
}
function decode(companyId: string, account: string, row: { version: string; sealed: Buffer }) {
  const clear = open(vaultKeys().key, row.sealed, binding(companyId, account, row.version));
  if (!clear) throw Error("Account unavailable");
  try {
    return { version: row.version as string, ...(JSON.parse(clear.toString()) as Keys) };
  } finally {
    clear.fill(0);
  }
}
export async function whatsappManage(
  { business, companyId, actor }: VaultScope,
  op: string,
  data: Record<string, unknown> = {},
  credentials?: Keys,
) {
  const version = randomUUID();
  let sealed: Buffer | null = null;
  if (credentials) {
    if (!credentials.app || !credentials.token || !credentials.verify)
      throw Error("Missing credentials");
    const raw = Buffer.from(JSON.stringify(credentials));
    try {
      sealed = seal(vaultKeys().key, raw, binding(companyId, String(data.account), version));
    } finally {
      raw.fill(0);
    }
  }
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (
        await client.query("select weft.wa_manage($1,$2,$3) as result", [
          op,
          { ...data, version },
          sealed,
        ])
      ).rows[0].result as WhatsAppSettings | string | null,
  );
}

export async function whatsappWebhook(
  scope: Scope,
  request: Request,
  onReply?: (event: ConsentReply) => Promise<void>,
) {
  const url = new URL(request.url);
  const account = url.searchParams.get("account") ?? "";
  if (!/^[1-9]\d{0,19}$/.test(account)) return 403;
  const credentials = await keys(scope, account);
  if (request.method === "GET") return metaChallenge(url, Buffer.from(credentials.verify)) ?? 403;
  const secret = Buffer.from(credentials.app);
  try {
    return await receiveMetaWebhook(
      request,
      secret,
      async (body) => {
        let input: unknown;
        try {
          input = JSON.parse(body.toString());
        } catch {
          input = { raw: body.toString("base64") };
        }
        const batch = events(input);
        const normalized = batch.map((e) =>
          e.kind === "unprocessed"
            ? { ...e, payload: Buffer.from(JSON.stringify(e.payload)).toString("base64") }
            : e,
        );
        await withCompany(scope.business, scope.companyId, async (client) => {
          await client.query("select weft.wa_ingest($1,$2,$3)", [
            account,
            credentials.version,
            JSON.stringify(normalized),
          ]);
        });
        // A failing downstream hook must not prevent durable intake. Consumers deduplicate by account, line and message ID.
        if (onReply)
          for (const e of batch)
            if (e.kind === "message" && e.parent && e.account === account) await onReply(e);
      },
      async () => {
        await withCompany(scope.business, scope.companyId, async (client) => {
          await client.query("select weft.wa_ingest($1,$2,$3)", [
            account,
            credentials.version,
            JSON.stringify([{ kind: "oversize", account }]),
          ]);
        });
      },
    );
  } catch (error) {
    if ((error as { code?: string }).code === "42501") return 403;
    throw error;
  } finally {
    secret.fill(0);
  }
}
// Consent handlers may inspect the original reply context after signature verification.
// Never infer consent from uncorrelated free text.
export type ConsentReply = Pick<
  Extract<Event, { kind: "message" }>,
  "account" | "line" | "id" | "user" | "phone" | "parent" | "body"
>;

async function dispatch(
  { business, companyId, actor }: VaultScope,
  op: string,
  mid: string,
  params: unknown = {},
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (await client.query("select weft.wa_dispatch($1,$2,$3) as result", [op, mid, params])).rows[0]
        .result,
  );
}
async function bounded(response: Response, max = 1048576) {
  if (!response.ok || !response.body) throw Error("Provider unavailable");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts, size);
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw RangeError("Media too large");
    }
    parts.push(value);
  }
}
export type WhatsAppTransport = (url: string, options: RequestInit) => Promise<Response>;
export type { Definition as WhatsAppTemplate, TemplateInput };
export async function listApproved(
  account: string,
  scope: Scope,
  transport: WhatsAppTransport = fetch,
) {
  const credential = await keys(scope, account);
  const templates: Definition[] = [];
  const seen = new Set<string>();
  let cursor = "";
  do {
    if (seen.size >= 100) throw Error("WhatsApp template list exceeds 100 pages");
    // Rebuild every URL locally. Graph may include credentials in paging.next.
    const response = await transport(
      graph +
        "/" +
        account +
        "/" +
        templatePath +
        "&status=APPROVED&limit=100" +
        (cursor ? "&after=" + encodeURIComponent(cursor) : ""),
      {
        headers: { Authorization: "Bearer " + credential.token },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    const page = JSON.parse((await bounded(response)).toString());
    templates.push(...definitions(page));
    if (!page.paging?.next) break;
    cursor = page.paging.cursors?.after;
    if (typeof cursor !== "string" || !cursor || seen.has(cursor))
      throw Error("Invalid template cursor");
    seen.add(cursor);
  } while (cursor);
  return templates;
}
export function documentOf(bytes: Buffer, filename: string) {
  const type = mediaTypeOf(bytes);
  if (
    type === "unknown" ||
    type === "short" ||
    bytes.length > Math.min(FILE_LIMITS.maxBytes, type === "application/pdf" ? 100000000 : 5000000)
  )
    throw Error("Unsupported attachment");
  return {
    type,
    name: cleanFileName(filename),
    kind: type === "application/pdf" ? "document" : "image",
    blob: new Blob([Uint8Array.from(bytes)], { type }),
  };
}
async function stored(company: string, file: { name: string; sha: string; size: number }) {
  const source = await openStoredObject(
    fileRoot(),
    company,
    Buffer.from(file.sha, "hex"),
    Number(file.size),
  );
  if (!source) throw Error("File unavailable");
  const bytes = await bounded(new Response(source), FILE_LIMITS.maxBytes);
  if (createHash("sha256").update(bytes).digest("hex") !== file.sha) throw Error("File changed");
  return documentOf(bytes, file.name);
}
let uploads = 0;
export async function sendWhatsApp(
  scope: VaultScope,
  mid: string,
  template?: TemplateInput,
  attachment?: { name: string; bytes: Buffer },
  transport: WhatsAppTransport = fetch,
) {
  let claimed = false,
    slot = false;
  try {
    const preview = await dispatch(scope, "preview", mid, { template });
    if (!preview) return null;
    const credential = await keys(scope, preview.account);
    const request = async (path: string, body?: FormData | string) => {
      const live = await dispatch(scope, claimed ? "live" : "preview", mid, { template });
      if (!live || (await keys(scope, preview.account)).version !== credential.version)
        throw Error("Delegation unavailable");
      const result = await transport(graph + "/" + path, {
        redirect: "error",
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: "Bearer " + credential.token,
          ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { method: "POST", body } : {}),
      });
      return JSON.parse((await bounded(result)).toString());
    };
    if (preview.file || attachment) {
      if (uploads >= 2) throw Error("Busy");
      uploads++;
      slot = true;
    }
    const file = preview.file
      ? await stored(scope.companyId, preview.file)
      : attachment
        ? documentOf(attachment.bytes, attachment.name)
        : undefined;
    if (attachment && file) {
      if (preview.file || template) throw Error("Invalid upload");
      await asViewer(scope.business, scope.companyId, scope.actor, (c) =>
        c.query("select weft.wa_attach($1,$2,$3,$4)", [
          mid,
          attachment.bytes,
          file.name,
          file.type,
        ]),
      );
    }
    let definition: Definition | undefined;
    if (template) {
      if (!/^\w{1,128}$/.test(template.name)) throw RangeError();
      definition = definitions(
        await request(preview.account + "/" + templatePath + "&name=" + template.name),
      ).find((t) => t.name === template.name && t.language === template.language);
      if (!definition) throw Error("Unavailable template");
      compose(definition, template, file ? { type: file.kind, id: "preview" } : undefined);
    }
    const claim = await dispatch(scope, "claim", mid, { template });
    if (!claim) return null;
    claimed = true;
    const message = {
      messaging_product: "whatsapp",
      ...(claim.opaque ? { recipient: claim.to } : { to: claim.to }),
      biz_opaque_callback_data: mid,
    };
    let media: { type: string; id: string } | undefined;
    let content: Record<string, unknown> = { type: "text", text: { body: claim.body } };
    if (file) {
      const form = new FormData();
      form.set("messaging_product", "whatsapp");
      form.set("file", file.blob, file.name);
      const { id } = await request(claim.line + "/media", form);
      if (typeof id !== "string" || !/^\d+$/.test(id)) throw Error("Missing media");
      media = { type: file.kind, id };
      content = {
        type: file.kind,
        [file.kind]: {
          id,
          ...(file.kind === "document" ? { filename: file.name } : {}),
          caption: claim.body,
        },
      };
    }
    if (template && definition)
      content = { type: "template", template: compose(definition, template, media) };
    const sent = await request(
      claim.line + "/messages",
      JSON.stringify({ ...message, ...content }),
    );
    const id = sent.messages?.[0]?.id;
    if (typeof id !== "string" || !id || id.length > 256) throw Error("Missing id");
    await dispatch(scope, "finish", mid, { id, user: sent.contacts?.[0]?.user_id });
    return "sent" as const;
  } catch (error) {
    if (claimed) return "uncertain" as const;
    await dispatch(scope, "reject", mid).catch(() => null);
    throw error;
  } finally {
    if (slot) uploads--;
  }
}
let mediaSlots = 0;
export async function whatsappMedia(
  scope: VaultScope,
  mid: string,
  transport: WhatsAppTransport = fetch,
) {
  if (mediaSlots >= 2) throw Error("Busy");
  mediaSlots++;
  try {
    return await saveMedia(scope, mid, transport);
  } finally {
    mediaSlots--;
  }
}
async function saveMedia(scope: VaultScope, mid: string, transport: WhatsAppTransport = fetch) {
  const claim = await dispatch(scope, "download", mid);
  if (!claim) throw Error("Unavailable");
  const { token } = await keys(scope, claim.account);
  const { bytes, name, mime } = await download(claim, token, transport);
  return asViewer(
    scope.business,
    scope.companyId,
    scope.actor,
    async (client) =>
      (await client.query("select weft.wa_attach($1,$2,$3,$4) as asset", [mid, bytes, name, mime]))
        .rows[0].asset as string,
  );
}
async function download(
  claim: { media: string; line: string; name: string; mime: string; cap?: number },
  token: string,
  transport: WhatsAppTransport,
) {
  const options: RequestInit = {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bearer " + token },
  };
  const meta = JSON.parse(
    (
      await bounded(
        await transport(graph + "/" + claim.media + "?phone_number_id=" + claim.line, options),
      )
    ).toString(),
  );
  const url = new URL(meta.url);
  if (url.origin !== "https://lookaside.fbsbx.com" || url.username || url.password)
    throw Error("Invalid media");
  const bytes = await bounded(await transport(url.href, options), claim.cap ?? 64 * 1024 * 1024);
  const mime = originalMediaType(bytes);
  const ext: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "application/pdf": "pdf",
    "audio/ogg": "ogg",
    "audio/mpeg": "mp3",
    "video/mp4": "mp4",
    "image/webp": "webp",
  };
  const hint =
    mime === "application/octet-stream"
      ? String(meta.mime_type ?? claim.mime).split(";")[0]!
      : mime;
  let name =
    "WhatsApp-" +
    (hint
      .split("/")[0]
      ?.replace(/[^a-z]/g, "")
      .slice(0, 16) || "media") +
    "." +
    (ext[hint] ?? "bin");
  try {
    if (claim.name) {
      const cleaned = cleanFileName(claim.name).replace(/^\.+/, "");
      const suffix = ext[hint];
      if (cleaned && suffix) {
        const stem = cleaned.replace(/\.[^.]*$/, "");
        name = cleanFileName(stem + "." + suffix);
      }
    }
  } catch {
    /* use safe generated name */
  }
  return { bytes, mime, name };
}

export async function collectWhatsAppMedia(
  pool: Scope["business"],
  company: string,
  transport: WhatsAppTransport = fetch,
) {
  const work = (
    ticket: string | null,
    bytes: Buffer | null = null,
    name: string | null = null,
    mime: string | null = null,
  ) =>
    withCompany(
      pool,
      company,
      async (c) =>
        (await c.query("select weft.wa_worker($1,$2,$3,$4) as job", [ticket, bytes, name, mime]))
          .rows[0].job,
    );
  async function collect() {
    if (mediaSlots >= 2) return;
    mediaSlots++;
    try {
      for (let i = 0; i < 8; i++) {
        const job = await work(null);
        if (!job) return;
        try {
          const credential = decode(company, job.account, {
            version: job.version,
            sealed: Buffer.from(job.sealed, "base64"),
          });
          const { bytes, mime, name } = await download(job, credential.token, transport);
          await work(job.ticket, bytes, name, mime);
        } catch (error) {
          await work(job.ticket, null, error instanceof RangeError ? "oversize" : "retry");
        }
      }
    } finally {
      mediaSlots--;
    }
  }
  await Promise.all([collect(), collect()]);
}
