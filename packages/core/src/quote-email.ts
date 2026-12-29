// SPDX-License-Identifier: AGPL-3.0-only
// Send a published quote by email (G3c). Attaches the stored print of that
// revision byte for byte (never regenerating it), with a measured 512 KiB cap
// for this message only. When the stored print exceeds that cap, issues a
// protected /files/s link for the stored print and includes it in the email.
import { createHash, randomUUID } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { address, parseAttachment } from "@weft/plugin-email/inbound";
import { type FirstEnvelope, type FirstTransport, firstMessage } from "@weft/plugin-email/send";
import type { ManifestConnector } from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { pinnedRequest, publicAddress } from "./connectors/dispatch.ts";
import { allowedOrigin, binding, type VaultScope, vaultKeys } from "./connectors/vault.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { fileRoot, newCapabilityToken, openStoredObject } from "./files.ts";
import { QUOTE_EMAILED_REF } from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier } from "./quote-gate.ts";
import { QuoteDeniedError, QuoteInputError } from "./quotes.ts";
import { open } from "./two-factor.ts";

/** Measured cap for quote email attachments: 512 KiB raw PDF (699,052 base64 chars). */
export const QUOTE_EMAIL_MAX_ATTACHMENT_BYTES = 524_288;
export const QUOTE_EMAIL_MAX_ATTACHMENT_BASE64 =
  Math.ceil(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES / 3) * 4;
/** Envelope JSON cap for quote email gateway requests: 768 KiB. */
export const QUOTE_EMAIL_MAX_BODY_BYTES = 786_432;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type QuoteEmailReason =
  | "sales_off"
  | "mail_off"
  | "erased"
  | "superseded"
  | "cancelled"
  | "denied"
  | "missing_texts"
  | "not_published"
  | "no_mailbox"
  | "no_email"
  | "refused";

export type QuoteEmailMode = "attachment" | "link";

export interface QuoteEmailSendRecord {
  readonly id: string;
  readonly messageId: string | null;
  readonly threadId: string | null;
  readonly printId: string | null;
  readonly printSha256: string | null;
  readonly deliveryMode: QuoteEmailMode | null;
  readonly deliveryStatus: string;
  readonly failureReason: string | null;
  readonly recipient: string | null;
  readonly mailbox: string | null;
  readonly subject: string | null;
  readonly createdAt: string;
  readonly canOpenThread: boolean;
}

export interface QuoteEmailView {
  readonly canSend: boolean;
  readonly reason: QuoteEmailReason | null;
  readonly canConfigureMailbox: boolean;
  readonly latestSendId: string | null;
  readonly latestSendStatus: string | null;
  readonly mailbox: { readonly id: string; readonly address: string } | null;
  readonly recipients: readonly string[];
  readonly print: {
    readonly id: string;
    readonly sha256: string;
    readonly byteSize: number;
    readonly language: "en" | "it";
    readonly fileName: string;
    readonly mode: QuoteEmailMode;
  } | null;
  readonly quote: {
    readonly number: string | null;
    readonly revision: number;
    readonly title: string;
    readonly companyName: string;
    readonly contactName: string;
  };
  readonly sends: readonly QuoteEmailSendRecord[];
}

export interface QuoteEmailInput {
  readonly printId: unknown;
  readonly revision: unknown;
  readonly recipient: unknown;
  readonly subject: unknown;
  readonly body: unknown;
  readonly clientKey: unknown;
  readonly seenSendId?: unknown;
  readonly seenSendStatus?: unknown;
  readonly mode?: unknown;
  /** Public base URL used to format the /files/s protected link when mode is 'link'. */
  readonly baseUrl?: string;
}

export interface QuoteEmailResult {
  readonly deduplicated: boolean;
  readonly sendId: string;
  readonly messageId: string;
  readonly threadId: string;
  readonly deliveryMode: QuoteEmailMode;
  readonly deliveryStatus: "sent" | "uncertain" | "queued" | "failed" | "delivered" | "read";
  readonly failureReason?: string;
  readonly shareUrl?: string;
}

const TRAILING_SHARE_URL_RE =
  /(?:^|\n\n)((?:https?:\/\/[^\s]+)?\/files\/s\?file=[0-9a-f-]+#[A-Za-z0-9_-]+)\s*$/i;

function extractShareUrl(body: string): string | undefined {
  return TRAILING_SHARE_URL_RE.exec(body)?.[1];
}

/** Attachment filename accepted by the email plugin's header allowlist. */
export function quoteEmailAttachmentName(number: string | null, revision: number): string {
  const raw = (number ?? "quote")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${raw || "quote"}-r${revision}.pdf`;
}

function sqlCode(error: unknown): string | undefined {
  if (error instanceof ActionFailedError && error.cause instanceof Error) {
    return (error.cause as { code?: string }).code;
  }
  return error instanceof Error ? (error as { code?: string }).code : undefined;
}

function sqlMessage(error: unknown): string {
  if (error instanceof ActionFailedError && error.cause instanceof Error) {
    return error.cause.message;
  }
  return error instanceof Error ? error.message : "";
}

function isDenied(error: unknown): boolean {
  return error instanceof ActionDeniedError || sqlCode(error) === "42501";
}

function isSalesOff(error: unknown): boolean {
  return error instanceof QuoteSalesOffError || sqlCode(error) === "55000";
}

function refuse(error: unknown): never {
  if (isSalesOff(error)) throw new QuoteSalesOffError();
  if (isDenied(error) || sqlCode(error) === "P0002") throw new QuoteDeniedError();
  if (sqlCode(error) === "22023") {
    throw new QuoteInputError(sqlMessage(error) || "quote email refused");
  }
  throw error;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** What the quote page needs to show "Send by email", or why it is unavailable. */
export async function readQuoteEmailView(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuoteEmailView | null> {
  if (typeof quoteId !== "string" || !UUID.test(quoteId)) return null;
  let raw:
    | (Omit<QuoteEmailView, "print"> & {
        print: {
          id: string;
          sha256: string;
          byteSize: number;
          language: "en" | "it";
        } | null;
      })
    | null;
  try {
    raw = await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{
        view:
          | (Omit<QuoteEmailView, "print"> & {
              print: {
                id: string;
                sha256: string;
                byteSize: number;
                language: "en" | "it";
              } | null;
            })
          | null;
      }>("select weft.quote_email_view($1) as view", [quoteId.toLowerCase()]);
      return result.rows[0]?.view ?? null;
    });
  } catch (error) {
    // New host on a database at the previous migration (before 0182): render the
    // quote page without this section instead of crashing.
    const code = sqlCode(error);
    if (code === "42883" || code === "42501") return null;
    throw error;
  }
  if (!raw) return null;
  const print = raw.print
    ? {
        ...raw.print,
        byteSize: Number(raw.print.byteSize),
        fileName: quoteEmailAttachmentName(raw.quote.number, raw.quote.revision),
        mode: (Number(raw.print.byteSize) > QUOTE_EMAIL_MAX_ATTACHMENT_BYTES
          ? "link"
          : "attachment") as QuoteEmailMode,
      }
    : null;
  return { ...raw, print };
}

interface QuoteEmailClaim {
  readonly status: string;
  readonly reason: string | null;
  readonly envelope: FirstEnvelope | null;
  readonly installation: string | null;
  readonly reference: string | null;
  readonly origin: string | null;
  readonly key_id: string | null;
  readonly sealed: Buffer | null;
}

async function deliverQuoteEmail(
  scope: VaultScope,
  claim: QuoteEmailClaim,
  sendId: string,
  transport?: FirstTransport,
): Promise<"sent" | "failed" | "uncertain"> {
  if (!claim.envelope) return "failed";
  const message = firstMessage(claim.envelope, QUOTE_EMAIL_MAX_ATTACHMENT_BASE64);
  if (message.from.endsWith(".test")) {
    if (!transport) return "sent";
    return (await transport(message)) ? "sent" : "uncertain";
  }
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
  if (
    !claim.origin ||
    !claim.installation ||
    !claim.reference ||
    !claim.key_id ||
    !claim.sealed ||
    !allowedOrigin(spec, claim.origin) ||
    Buffer.byteLength(body) > QUOTE_EMAIL_MAX_BODY_BYTES
  ) {
    return "failed";
  }
  let url: URL;
  let signal: AbortSignal;
  let ip: string | undefined;
  let token: Buffer | undefined;
  try {
    url = new URL(claim.origin);
    signal = AbortSignal.timeout(5000);
    const addresses = await resolve4(url.hostname);
    ip = addresses[0];
    if (!ip || !addresses.every(publicAddress) || signal.aborted) return "failed";
    const keys = vaultKeys();
    if (keys.id !== claim.key_id) return "failed";
    token = open(
      keys.key,
      claim.sealed,
      binding(scope.companyId, claim.installation, spec, claim.origin, claim.reference, keys.id),
    );
    if (!token) return "failed";
  } catch {
    // Any failure before the outbound transport is called (e.g. DNS lookup or
    // vault error) means nothing could have left: mark failed, not uncertain.
    return "failed";
  }
  try {
    let live = false;
    try {
      live = await asViewer(scope.business, scope.companyId, scope.actor, async (client) => {
        const result = await client.query<{ ok: boolean }>(
          "select weft.quote_email_live($1, $2, $3, $4, $5, $6) as ok",
          [sendId, claim.reference, message.from, message.to, message.subject, message.body],
        );
        return result.rows[0]?.ok === true;
      });
    } catch {
      return "failed";
    }
    if (!live) return "failed";
    const ok = await pinnedRequest(url, ip, signal, token.toString(), {
      effect: sendId,
      path: "/messages",
      method: "POST",
      body,
    });
    return ok ? "sent" : "uncertain";
  } finally {
    token.fill(0);
  }
}

async function dispatchQuoteEmail(
  scope: VaultScope,
  sendId: string,
  attachment: { name: string; data: string } | null,
  transport?: FirstTransport,
): Promise<{
  readonly status: QuoteEmailResult["deliveryStatus"];
  readonly failureReason?: string;
  readonly sentBody?: string;
}> {
  const validAttachment = attachment
    ? parseAttachment(attachment, QUOTE_EMAIL_MAX_ATTACHMENT_BASE64)
    : null;
  const claim = await asViewer(scope.business, scope.companyId, scope.actor, async (client) => {
    const result = await client.query<QuoteEmailClaim>(
      "select * from weft.quote_email_claim($1, $2)",
      [sendId, validAttachment],
    );
    return result.rows[0];
  });
  if (!claim) return { status: "failed", failureReason: "denied" };
  if (claim.status === "busy") return { status: "uncertain" };
  if (claim.status === "sent" || claim.status === "delivered" || claim.status === "read") {
    return { status: claim.status };
  }
  if (claim.status !== "claimed" || !claim.envelope) {
    return {
      status: "failed",
      ...(claim.reason ? { failureReason: claim.reason } : {}),
    };
  }
  const sentBody = claim.envelope.body;
  try {
    const outcome = await deliverQuoteEmail(scope, claim, sendId, transport);
    if (outcome === "sent") {
      await asViewer(scope.business, scope.companyId, scope.actor, (client) =>
        client.query("select weft.quote_email_finish($1)", [sendId]),
      );
      return { status: "sent", sentBody };
    }
    if (outcome === "failed") {
      await asViewer(scope.business, scope.companyId, scope.actor, (client) =>
        client.query("select weft.quote_email_fail($1)", [sendId]),
      );
      return { status: "failed" };
    }
  } catch {
    /* Ambiguous sends retain the durable 'uncertain' fence. Never re-send automatically. */
  }
  return { status: "uncertain", sentBody };
}

async function abandonQueuedSend(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  clientKey: string,
  reason: string,
): Promise<QuoteEmailResult | null> {
  const closed = await asViewer(pool, companyId, actor, async (client) => {
    const r = await client.query<{
      send_id: string;
      message_id: string;
      thread_id: string;
      delivery_mode: QuoteEmailMode;
      delivery_status: QuoteEmailResult["deliveryStatus"];
      failure_reason: string | null;
    }>("select * from weft.quote_email_abandon($1, $2, $3)", [quote, clientKey, reason]);
    return r.rows[0];
  }).catch(() => undefined);
  if (closed?.delivery_status === "failed") {
    return {
      deduplicated: true,
      sendId: closed.send_id,
      messageId: closed.message_id,
      threadId: closed.thread_id,
      deliveryMode: closed.delivery_mode,
      deliveryStatus: "failed",
      ...(closed.failure_reason ? { failureReason: closed.failure_reason } : {}),
    };
  }
  return null;
}

/**
 * Send a published quote revision by email from the shop's connected mailbox.
 * Attaches the stored PDF byte for byte when it fits the 512 KiB limit, or
 * sends a protected /files/s link when the stored PDF is larger.
 */
export async function sendQuoteEmail(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  input: QuoteEmailInput,
  options: { readonly root?: string; readonly transport?: FirstTransport } = {},
): Promise<QuoteEmailResult> {
  if (typeof quoteId !== "string" || !UUID.test(quoteId)) {
    throw new QuoteInputError("quote email refused: invalid");
  }
  const quote = quoteId.toLowerCase();
  if (typeof input.printId !== "string" || !UUID.test(input.printId)) {
    throw new QuoteInputError("quote email refused: not_published");
  }
  const printId = input.printId.toLowerCase();
  const revision = Number(input.revision);
  if (!Number.isInteger(revision) || revision < 1) {
    throw new QuoteInputError("quote email refused: superseded");
  }
  let recipient: string;
  try {
    recipient = address(typeof input.recipient === "string" ? input.recipient.trim() : "");
  } catch {
    throw new QuoteInputError("quote email refused: recipient");
  }
  const subject = typeof input.subject === "string" ? input.subject.trim() : "";
  if (subject.length < 1 || subject.length > 200 || /[\p{Cc}]/u.test(subject)) {
    throw new QuoteInputError("quote email refused: subject");
  }
  const rawBody = typeof input.body === "string" ? input.body.trim() : "";
  if (rawBody.length < 1 || rawBody.length > 10_000) {
    throw new QuoteInputError("quote email refused: body");
  }
  const clientKey = typeof input.clientKey === "string" ? input.clientKey.trim() : "";
  if (clientKey.length < 1 || clientKey.length > 120 || /[\p{Cc}]/u.test(clientKey)) {
    throw new QuoteInputError("quote email refused: invalid");
  }
  let seenSendId: string | null = null;
  if (input.seenSendId !== undefined && input.seenSendId !== null && input.seenSendId !== "") {
    if (typeof input.seenSendId !== "string" || !UUID.test(input.seenSendId)) {
      throw new QuoteInputError("quote email refused: invalid");
    }
    seenSendId = input.seenSendId.toLowerCase();
  }
  let seenSendStatus: string | null = null;
  if (
    input.seenSendStatus !== undefined &&
    input.seenSendStatus !== null &&
    input.seenSendStatus !== ""
  ) {
    if (typeof input.seenSendStatus !== "string" || input.seenSendStatus.trim().length > 32) {
      throw new QuoteInputError("quote email refused: invalid");
    }
    seenSendStatus = input.seenSendStatus.trim();
  }

  // Read the stored print metadata and verify bytes on disk before recording anything.
  const printRow = await asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      sha256: Buffer;
      byte_size: string;
      number: string | null;
      revision: number;
    }>("select * from weft.quote_print_download($1, $2)", [quote, printId]);
    return result.rows[0];
  });
  if (!printRow) {
    // Let the database tell us the exact reason (denied, superseded, not_published, etc.)
    // if the quote exists; otherwise close any queued send owned by this caller
    // and refuse cleanly.
    const view = await readQuoteEmailView(pool, companyId, actor, quote);
    if (!view) {
      const abandoned = await abandonQueuedSend(pool, companyId, actor, quote, clientKey, "denied");
      if (abandoned) return abandoned;
      throw new QuoteDeniedError();
    }
    if (view.reason === "sales_off") {
      const abandoned = await abandonQueuedSend(
        pool,
        companyId,
        actor,
        quote,
        clientKey,
        "sales_off",
      );
      if (abandoned) return abandoned;
      throw new QuoteSalesOffError();
    }
    if (view.reason === "denied") {
      const abandoned = await abandonQueuedSend(pool, companyId, actor, quote, clientKey, "denied");
      if (abandoned) return abandoned;
      throw new QuoteDeniedError();
    }
    throw new QuoteInputError(`quote email refused: ${view.reason ?? "not_published"}`);
  }
  const byteSize = Number(printRow.byte_size);
  const sha256Hex = printRow.sha256.toString("hex");
  const mode: QuoteEmailMode = byteSize > QUOTE_EMAIL_MAX_ATTACHMENT_BYTES ? "link" : "attachment";
  if (input.mode !== undefined && input.mode !== mode) {
    throw new QuoteInputError(
      mode === "link" ? "quote email refused: too_large" : "quote email refused: mode",
    );
  }
  const root = options.root ?? fileRoot();
  const stream = await openStoredObject(root, companyId, printRow.sha256, byteSize);
  if (!stream) {
    throw new QuoteInputError("quote email refused: print_missing");
  }
  const pdfBytes = await readStreamBytes(stream);
  if (
    pdfBytes.byteLength !== byteSize ||
    createHash("sha256").update(pdfBytes).digest("hex") !== sha256Hex
  ) {
    throw new QuoteInputError("quote email refused: print_mismatch");
  }
  const fileName = quoteEmailAttachmentName(printRow.number, printRow.revision);

  let body = rawBody;
  let asset: string | null = null;
  let tokenHash: Buffer | null = null;
  let shareUrl: string | undefined;
  let attachment: { name: string; data: string } | null = null;

  if (mode === "attachment") {
    attachment = parseAttachment(
      { name: fileName, data: pdfBytes.toString("base64") },
      QUOTE_EMAIL_MAX_ATTACHMENT_BASE64,
    );
  } else {
    asset = randomUUID();
    const issued = newCapabilityToken();
    tokenHash = issued.hash;
    const prefix = input.baseUrl ? input.baseUrl.replace(/\/+$/, "") : "";
    shareUrl = `${prefix}/files/s?file=${asset}#${issued.token}`;
    body = `${rawBody}\n\n${shareUrl}`;
    if (body.length > 10_000) {
      throw new QuoteInputError("quote email refused: body");
    }
  }

  let started: {
    deduplicated: boolean;
    sendId: string;
    messageId: string;
    threadId: string;
    deliveryMode: QuoteEmailMode;
    deliveryStatus: QuoteEmailResult["deliveryStatus"];
    failureReason?: string;
  };
  try {
    await requireSalesBarrier();
    started = await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_EMAILED_REF,
      target: { kind: "quote", id: quote },
      input: {
        printId,
        revision,
        recipient,
        subject,
        body,
        clientKey,
        mode,
        asset,
        pdfBytes: mode === "link" ? pdfBytes : null,
        tokenHash,
        fileName,
        seenSendId,
        seenSendStatus,
      },
    });
  } catch (error) {
    // If a repeated attempt meets a permission or sales-off block before
    // quote_email_begin runs, close any queued send owned by this caller via
    // quote_email_abandon (never moving it to uncertain).
    if (isDenied(error) || isSalesOff(error)) {
      const abandoned = await abandonQueuedSend(
        pool,
        companyId,
        actor,
        quote,
        clientKey,
        isSalesOff(error) ? "sales_off" : "denied",
      );
      if (abandoned) return abandoned;
    }
    refuse(error);
  }

  // Only skip transport when the attempt has already left the queue (sent,
  // uncertain, failed). A queued attempt left before claim can be retried with
  // the same clientKey and actually dispatched.
  if (started.deliveryStatus !== "queued") {
    return {
      deduplicated: started.deduplicated,
      sendId: started.sendId,
      messageId: started.messageId,
      threadId: started.threadId,
      deliveryMode: started.deliveryMode,
      deliveryStatus: started.deliveryStatus,
      ...(started.failureReason ? { failureReason: started.failureReason } : {}),
    };
  }

  const dispatched = await dispatchQuoteEmail(
    { business: pool, companyId, actor },
    started.sendId,
    attachment,
    options.transport,
  );
  // On a retry of a queued link send, return the link that was really committed
  // and sent (from the claimed body), never the freshly generated unused one.
  const effectiveShareUrl =
    started.deliveryMode === "link"
      ? started.deduplicated
        ? dispatched.sentBody
          ? extractShareUrl(dispatched.sentBody)
          : undefined
        : shareUrl
      : undefined;
  return {
    deduplicated: started.deduplicated,
    sendId: started.sendId,
    messageId: started.messageId,
    threadId: started.threadId,
    deliveryMode: started.deliveryMode,
    deliveryStatus: dispatched.status,
    ...(dispatched.failureReason ? { failureReason: dispatched.failureReason } : {}),
    ...(effectiveShareUrl ? { shareUrl: effectiveShareUrl } : {}),
  };
}
