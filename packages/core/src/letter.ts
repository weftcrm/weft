// SPDX-License-Identifier: AGPL-3.0-only
// Cover letter and supplier share (slice S103). Duration, open counts and the
// closed field list are owner settings. A free-text decision is bound to that
// text and that quote revision. Unknown keys are refused. A supplier opens
// one generated file without a Weft account. Visit does not consume an open.
import { createHash, randomUUID } from "node:crypto";
import PDFDocument from "pdfkit";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { assistantQuestionAdapter } from "./ai/assistant.ts";
import { askQuestion } from "./ai/question.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import type { VaultScope } from "./connectors/vault.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { listConversationThreads, sendConversationReply } from "./conversations.ts";
import { performAction } from "./core-actions.ts";
import { originalMediaType } from "./file-limits.ts";
import { capabilityTokenHash, newCapabilityToken } from "./files.ts";
import { loadPrintFonts, printCoverage } from "./print.ts";
import {
  LETTER_APPROVED_REF,
  LETTER_SAVED_REF,
  LETTER_SENT_REF,
  SHARE_ISSUED_REF,
  SHARE_REVOKED_REF,
  SHARE_SETTINGS_CHANGED_REF,
  SHARE_TEXT_DECIDED_REF,
} from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier } from "./quote-gate.ts";
import { printInputOf } from "./quote-print.ts";
import { listQuotes, QuoteDeniedError, QuoteInputError } from "./quotes.ts";

export const SHARE_LIMITS = Object.freeze({
  defaultSeconds: 1800,
  maxSeconds: 604800,
  defaultOpens: 3,
  maxOpens: 10,
});

export const SHARE_FIELDS_ON = Object.freeze([
  "reference",
  "product",
  "description",
  "measurements",
  "variant",
  "options",
  "quantity",
  "delivery_date",
] as const);

export const SHARE_FIELDS_OFF = Object.freeze([
  "customer_name",
  "delivery_address",
  "delivery_phone",
  "delivery_notes",
] as const);

export const SHARE_FIELDS_NEVER = Object.freeze([
  "prices",
  "discounts",
  "margins",
  "tax_code",
  "customer_email",
  "internal_notes",
  "health",
] as const);

export const SHARE_FILE_NAME = "document.pdf";

export type ShareFieldOn = (typeof SHARE_FIELDS_ON)[number];
export type ShareFieldOff = (typeof SHARE_FIELDS_OFF)[number];
export type ShareFieldNever = (typeof SHARE_FIELDS_NEVER)[number];
export type ShareField = ShareFieldOn | ShareFieldOff;
export type ShareFields = Record<ShareField, boolean>;
export type ShareTextChoice = "include" | "correct" | "exclude";

const ALLOWED = new Set<string>([...SHARE_FIELDS_ON, ...SHARE_FIELDS_OFF]);
const NEVER = new Set<string>(SHARE_FIELDS_NEVER);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LETTER_MAX = 8000;
const CHUNK = 65536;

export function defaultShareFields(): ShareFields {
  return {
    reference: true,
    product: true,
    description: true,
    measurements: true,
    variant: true,
    options: true,
    quantity: true,
    delivery_date: true,
    customer_name: false,
    delivery_address: false,
    delivery_phone: false,
    delivery_notes: false,
  };
}

export function parseShareFields(input: unknown): ShareFields {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("share fields refused");
  }
  const fields = defaultShareFields();
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (NEVER.has(key) || !ALLOWED.has(key) || typeof value !== "boolean") {
      throw new Error("share fields refused");
    }
    fields[key as ShareField] = value;
  }
  return fields;
}

export function shareTextHash(original: string, revision: number): string {
  return createHash("sha256").update(`${revision}\n${original}`, "utf8").digest("hex");
}

export function applyShareTextDecision(input: {
  original: string;
  revision: number;
  hash: string;
  choice: ShareTextChoice;
  corrected?: string;
}): string | undefined {
  if (shareTextHash(input.original, input.revision) !== input.hash) {
    throw new Error("share text refused");
  }
  if (input.choice === "include") return input.original;
  if (input.choice === "exclude") return undefined;
  if (input.choice === "correct") {
    if (typeof input.corrected !== "string" || input.corrected.length === 0) {
      throw new Error("share text refused");
    }
    return input.corrected;
  }
  throw new Error("share text refused");
}

export function clampShareSeconds(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > SHARE_LIMITS.maxSeconds) {
    throw new Error("share duration refused");
  }
  return seconds;
}

export function clampShareOpens(opens: number): number {
  if (!Number.isInteger(opens) || opens < 1 || opens > SHARE_LIMITS.maxOpens) {
    throw new Error("share opens refused");
  }
  return opens;
}

export interface ShareSettings {
  readonly seconds: number;
  readonly maxOpens: number;
  readonly fields: ShareFields;
  readonly warningAck: boolean;
}

export interface QuoteLetter {
  readonly revision: number;
  readonly body: string;
  readonly state: "draft" | "approved" | "sending" | "sent" | "uncertain";
  readonly approved: boolean;
  readonly sent: boolean;
}

export interface ShareFreeText {
  readonly original: string;
  readonly hash: string;
  readonly choice: ShareTextChoice | null;
  readonly corrected: string | null;
}

export interface QuoteShareView {
  readonly seconds: number;
  readonly maxOpens: number;
  readonly fields: ShareFields;
  readonly live: boolean;
  readonly asset: string | null;
  readonly expiresAt: Date | null;
  readonly opensUsed: number;
  readonly fileName: string;
}

export interface SharePreview {
  readonly company: string;
  readonly fileName: string;
  readonly expiresAt: Date;
}

export interface ShareIssue {
  readonly url: string;
  readonly asset: string;
  readonly seconds: number;
}

export interface ShareDownload {
  readonly body: ReadableStream<Uint8Array>;
  readonly byteSize: number;
  readonly displayName: string;
  readonly mediaType: string;
}

function sqlCode(error: unknown): unknown {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  return typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
}

function isSalesOff(error: unknown): boolean {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  return (
    error instanceof QuoteSalesOffError ||
    cause instanceof QuoteSalesOffError ||
    sqlCode(error) === "55000"
  );
}

function isDenied(error: unknown): boolean {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  return (
    sqlCode(error) === "42501" ||
    sqlCode(error) === "P0002" ||
    error instanceof ActionDeniedError ||
    cause instanceof ActionDeniedError
  );
}

function quoteIdOf(value: unknown): string {
  if (typeof value === "string" && UUID.test(value)) return value.toLowerCase();
  throw new QuoteDeniedError();
}

function letterBody(value: unknown): string {
  if (typeof value !== "string") throw new QuoteInputError("letter refused");
  const body = value.replace(/\r\n?/g, "\n");
  if (body.length < 1 || body.length > LETTER_MAX) throw new QuoteInputError("letter refused");
  return body;
}

function letterHash(body: string): Buffer {
  return createHash("sha256").update(body, "utf8").digest();
}

function refuse(error: unknown): never {
  if (isSalesOff(error)) throw new QuoteSalesOffError();
  if (isDenied(error)) throw new QuoteDeniedError();
  if (sqlCode(error) === "22023") throw new QuoteInputError("the letter or share was refused");
  throw error;
}

async function ready(): Promise<void> {
  try {
    await requireSalesBarrier();
  } catch (error) {
    if (isSalesOff(error)) throw new QuoteSalesOffError();
    throw error;
  }
}

function offFieldsOn(fields: ShareFields): boolean {
  return SHARE_FIELDS_OFF.some((key) => fields[key]);
}

async function pdfBytes(title: string, lines: readonly string[]): Promise<Buffer> {
  const fonts = await loadPrintFonts();
  const coverage = printCoverage(fonts);
  for (const text of [title, ...lines]) {
    if (coverage(text).length > 0) throw new QuoteInputError("the letter or share was refused");
  }
  const date = new Date(0);
  const doc = new PDFDocument({
    size: "A4",
    margin: 48,
    compress: false,
    autoFirstPage: true,
    pdfVersion: "1.7",
    font: fonts.regular as unknown as string,
    info: {
      Title: title,
      Subject: "weft quote document",
      Producer: "Weft",
      Creator: "Weft",
      CreationDate: date,
      ModDate: date,
    },
  });
  doc.registerFont("regular", fonts.regular);
  doc.registerFont("bold", fonts.bold);
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  doc.font("bold").fontSize(14).text(title);
  doc.moveDown();
  doc.font("regular").fontSize(11);
  for (const line of lines) {
    if (line.length === 0) continue;
    doc.text(line);
    doc.moveDown(0.4);
  }
  doc.end();
  return finished;
}

function shareLines(source: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const reference = source.reference as {
    number?: string;
    revision?: number;
    title?: string | null;
  } | null;
  if (reference) {
    const title = typeof reference.title === "string" ? reference.title : "";
    lines.push(`${reference.number ?? ""} r${reference.revision ?? ""} ${title}`.trim());
  }
  if (typeof source.customer_name === "string") lines.push(source.customer_name);
  if (typeof source.delivery_address === "string") lines.push(source.delivery_address);
  if (typeof source.delivery_phone === "string") lines.push(source.delivery_phone);
  if (typeof source.delivery_notes === "string" && source.delivery_notes.length > 0) {
    lines.push(source.delivery_notes);
  }
  const rows = Array.isArray(source.lines) ? source.lines : [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const line = row as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof line.product === "string" && line.product) parts.push(line.product);
    if (typeof line.description === "string" && line.description) parts.push(line.description);
    if (typeof line.measurements === "string" && line.measurements) parts.push(line.measurements);
    if (typeof line.variant === "string" && line.variant) parts.push(line.variant);
    if (typeof line.options === "string" && line.options) parts.push(line.options);
    if (typeof line.quantity === "number") parts.push(String(line.quantity));
    if (typeof line.delivery_date === "string" && line.delivery_date)
      parts.push(line.delivery_date);
    if (parts.length > 0) lines.push(parts.join(" · "));
  }
  return lines;
}

/** Owner share settings. Null without the Sales settings grant. */
export async function readShareSettings(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<ShareSettings | null> {
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ settings: ShareSettings }>(
        "select weft.quote_share_settings_for() as settings",
      );
      const row = result.rows[0]?.settings;
      if (!row) return null;
      return {
        seconds: row.seconds,
        maxOpens: row.maxOpens,
        fields: parseShareFields(row.fields),
        warningAck: row.warningAck === true,
      };
    });
  } catch (error) {
    if (sqlCode(error) === "42501") return null;
    throw error;
  }
}

export async function changeShareSettings(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: {
    readonly seconds: unknown;
    readonly opens: unknown;
    readonly fields: unknown;
    readonly warning: unknown;
  },
): Promise<ShareSettings> {
  let seconds: number;
  let opens: number;
  let fields: ShareFields;
  try {
    seconds = clampShareSeconds(Number(input.seconds));
    opens = clampShareOpens(Number(input.opens));
    fields = parseShareFields(input.fields);
  } catch {
    throw new QuoteInputError("share settings refused");
  }
  const warning = input.warning === true;
  if (offFieldsOn(fields) && !warning) throw new QuoteInputError("share warning required");
  try {
    await ready();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: SHARE_SETTINGS_CHANGED_REF,
      target: { kind: "catalog", id: companyId },
      input: { seconds, opens, fields, warning },
    });
  } catch (error) {
    refuse(error);
  }
  const saved = await readShareSettings(pool, companyId, actor);
  if (!saved) throw new QuoteDeniedError();
  return saved;
}

export async function readQuoteLetter(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuoteLetter | null> {
  const quote = quoteIdOf(quoteId);
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ letter: QuoteLetter }>(
        "select weft.quote_letter_for($1) as letter",
        [quote],
      );
      return result.rows[0]?.letter ?? null;
    });
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
}

export async function saveQuoteLetter(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  body: unknown,
): Promise<QuoteLetter> {
  const quote = quoteIdOf(quoteId);
  const text = letterBody(body);
  try {
    await ready();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: LETTER_SAVED_REF,
      target: { kind: "quote", id: quote },
      input: { body: text },
    });
  } catch (error) {
    refuse(error);
  }
  const letter = await readQuoteLetter(pool, companyId, actor, quote);
  if (!letter) throw new QuoteDeniedError();
  return letter;
}

export async function approveQuoteLetter(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuoteLetter> {
  const quote = quoteIdOf(quoteId);
  const current = await readQuoteLetter(pool, companyId, actor, quote);
  if (!current || current.body.length === 0) throw new QuoteInputError("letter refused");
  try {
    await ready();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: LETTER_APPROVED_REF,
      target: { kind: "quote", id: quote },
      input: { hash: letterHash(current.body) },
    });
  } catch (error) {
    refuse(error);
  }
  const letter = await readQuoteLetter(pool, companyId, actor, quote);
  if (!letter) throw new QuoteDeniedError();
  return letter;
}

/** Optional assistant draft. A handwritten save is still required before approval. */
export async function prepareQuoteLetter(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuoteLetter> {
  const quote = quoteIdOf(quoteId);
  const quotes = await listQuotes(pool, companyId, actor, null);
  const found = quotes.find((row) => row.id === quote);
  if (!found) throw new QuoteDeniedError();
  const scope: VaultScope = { business: pool, companyId, actor };
  const adapter = await assistantQuestionAdapter(scope);
  if (!adapter) throw new QuoteInputError("letter prepare refused");
  const current = await readQuoteLetter(pool, companyId, actor, quote);
  const draft = await askQuestion(adapter, {
    question:
      "Write a short cover letter for this quote. Use only the quoted context. Do not add prices, contacts or health data.",
    context: [
      { kind: "record", text: found.title },
      { kind: "note", text: current?.body ?? "" },
    ],
    maxOutputBytes: LETTER_MAX,
    signal: AbortSignal.timeout(30_000),
    authorize: async () => (await readQuoteLetter(pool, companyId, actor, quote)) !== null,
  });
  return saveQuoteLetter(pool, companyId, actor, quote, draft);
}

async function finishLetter(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  outcome: "sent" | "uncertain",
): Promise<void> {
  await asViewer(pool, companyId, actor, async (client) => {
    await client.query("select weft.quote_letter_finish_send($1, $2)", [quote, outcome]);
  });
}

export async function sendQuoteLetter(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuoteLetter> {
  const quote = quoteIdOf(quoteId);
  const quotes = await listQuotes(pool, companyId, actor, null);
  const found = quotes.find((row) => row.id === quote);
  if (!found) throw new QuoteDeniedError();
  const threads = await listConversationThreads(pool, companyId, actor, {
    contactId: found.contactId,
  });
  const thread = threads.rows.find((row) => row.channelKind === "email") ?? threads.rows[0] ?? null;
  if (!thread) throw new QuoteInputError("letter send needs a conversation");
  const current = await readQuoteLetter(pool, companyId, actor, quote);
  if (!current?.approved) throw new QuoteInputError("letter refused");
  let body = current.body;
  try {
    await ready();
    const started = await performAction<{ body?: string }>(pool, {
      companyId,
      actor,
      via: "web",
      action: LETTER_SENT_REF,
      target: { kind: "quote", id: quote },
      input: { hash: letterHash(current.body) },
    });
    if (typeof started?.body === "string") body = started.body;
  } catch (error) {
    refuse(error);
  }
  const clientKey = `letter-${randomUUID().replaceAll("-", "")}`;
  try {
    const sent = await sendConversationReply(pool, companyId, actor, {
      threadId: thread.id,
      clientKey,
      body,
    });
    const ok =
      sent.deliveryStatus === "sent" ||
      sent.deliveryStatus === "delivered" ||
      sent.deliveryStatus === "read";
    await finishLetter(pool, companyId, actor, quote, ok ? "sent" : "uncertain");
  } catch {
    await finishLetter(pool, companyId, actor, quote, "uncertain");
  }
  const letter = await readQuoteLetter(pool, companyId, actor, quote);
  if (!letter) throw new QuoteDeniedError();
  return letter;
}

export async function printQuoteLetter(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<{ bytes: Buffer; fileName: string }> {
  const quote = quoteIdOf(quoteId);
  const letter = await readQuoteLetter(pool, companyId, actor, quote);
  if (!letter?.approved) throw new QuoteInputError("letter refused");
  let company = "Weft";
  try {
    const source = await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ source: unknown }>(
        "select weft.quote_print_source($1) as source",
        [quote],
      );
      return result.rows[0]?.source ?? null;
    });
    if (!source) throw new QuoteDeniedError();
    company = printInputOf(source, "it").company.name;
  } catch (error) {
    refuse(error);
  }
  const bytes = await pdfBytes(company, letter.body.split("\n"));
  return { bytes, fileName: SHARE_FILE_NAME };
}

export async function listShareFreeTexts(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<{ revision: number; texts: ShareFreeText[] } | null> {
  const quote = quoteIdOf(quoteId);
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{
        texts: { revision: number; texts: ShareFreeText[] };
      }>("select weft.quote_share_free_texts($1) as texts", [quote]);
      const listed = result.rows[0]?.texts;
      if (!listed) return null;
      const seen = new Set<string>();
      return {
        revision: listed.revision,
        texts: listed.texts.filter((item) => {
          if (seen.has(item.hash)) return false;
          seen.add(item.hash);
          return true;
        }),
      };
    });
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
}

export async function decideShareText(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  input: { readonly hash: unknown; readonly choice: unknown; readonly corrected?: unknown },
): Promise<{ revision: number; texts: ShareFreeText[] }> {
  const quote = quoteIdOf(quoteId);
  if (typeof input.hash !== "string" || !/^[0-9a-f]{64}$/.test(input.hash)) {
    throw new QuoteInputError("share text refused");
  }
  if (input.choice !== "include" && input.choice !== "correct" && input.choice !== "exclude") {
    throw new QuoteInputError("share text refused");
  }
  const corrected = typeof input.corrected === "string" ? input.corrected : null;
  try {
    await ready();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: SHARE_TEXT_DECIDED_REF,
      target: { kind: "quote", id: quote },
      input: { hash: Buffer.from(input.hash, "hex"), choice: input.choice, corrected },
    });
  } catch (error) {
    refuse(error);
  }
  const listed = await listShareFreeTexts(pool, companyId, actor, quote);
  if (!listed) throw new QuoteDeniedError();
  return listed;
}

export async function readQuoteShare(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuoteShareView | null> {
  const quote = quoteIdOf(quoteId);
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ share: QuoteShareView }>(
        "select weft.quote_share_for($1) as share",
        [quote],
      );
      const row = result.rows[0]?.share;
      if (!row) return null;
      return {
        seconds: row.seconds,
        maxOpens: row.maxOpens,
        fields: parseShareFields(row.fields),
        live: row.live === true,
        asset: row.asset,
        expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
        opensUsed: row.opensUsed,
        fileName: SHARE_FILE_NAME,
      };
    });
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
}

export async function issueQuoteShare(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<ShareIssue> {
  const quote = quoteIdOf(quoteId);
  let source: Record<string, unknown>;
  try {
    source = await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ source: Record<string, unknown> }>(
        "select weft.quote_share_source($1) as source",
        [quote],
      );
      const row = result.rows[0]?.source;
      if (!row) throw new QuoteDeniedError();
      return row;
    });
  } catch (error) {
    refuse(error);
  }
  const company = typeof source.company === "string" ? source.company : "Weft";
  const bytes = await pdfBytes(company, shareLines(source));
  const { token, hash } = newCapabilityToken();
  let asset = "";
  let seconds: number = SHARE_LIMITS.defaultSeconds;
  try {
    await ready();
    const issued = await performAction<{ asset?: string; seconds?: number }>(pool, {
      companyId,
      actor,
      via: "web",
      action: SHARE_ISSUED_REF,
      target: { kind: "quote", id: quote },
      input: { bytes, hash },
    });
    asset = typeof issued?.asset === "string" ? issued.asset : "";
    seconds = typeof issued?.seconds === "number" ? issued.seconds : seconds;
  } catch (error) {
    refuse(error);
  }
  if (!UUID.test(asset)) throw new QuoteDeniedError();
  return { url: `/files/s?file=${asset}#${token}`, asset, seconds };
}

export async function revokeQuoteShare(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<boolean> {
  const quote = quoteIdOf(quoteId);
  try {
    await ready();
    const revoked = await performAction<boolean>(pool, {
      companyId,
      actor,
      via: "web",
      action: SHARE_REVOKED_REF,
      target: { kind: "quote", id: quote },
      input: {},
    });
    return revoked === true;
  } catch (error) {
    refuse(error);
  }
}

/** Public preview. Does not consume an open. Null for a missing, expired or revoked code. */
export async function previewQuoteShare(
  pool: pg.Pool,
  companyId: string,
  asset: unknown,
  token: unknown,
): Promise<SharePreview | null> {
  if (
    typeof asset !== "string" ||
    !UUID.test(asset) ||
    typeof token !== "string" ||
    !TOKEN.test(token)
  ) {
    return null;
  }
  const hash = capabilityTokenHash(token);
  try {
    return await withCompany(pool, companyId, async (client) => {
      const result = await client.query<{ preview: SharePreview | null }>(
        "select weft.quote_share_preview($1, $2) as preview",
        [asset.toLowerCase(), hash],
      );
      const preview = result.rows[0]?.preview;
      if (!preview) return null;
      return {
        company: preview.company,
        fileName: SHARE_FILE_NAME,
        expiresAt: new Date(preview.expiresAt),
      };
    });
  } catch {
    return null;
  }
}

/** Public download. The first confirmed POST of a download id counts one open. */
export async function openShareDownload(
  pool: pg.Pool,
  companyId: string,
  asset: unknown,
  token: unknown,
  downloadId: unknown,
): Promise<ShareDownload | undefined> {
  if (
    typeof asset !== "string" ||
    !UUID.test(asset) ||
    typeof token !== "string" ||
    !TOKEN.test(token) ||
    typeof downloadId !== "string" ||
    !UUID.test(downloadId)
  ) {
    return undefined;
  }
  const hash = capabilityTokenHash(token);
  const file = asset.toLowerCase();
  const download = downloadId.toLowerCase();
  const read = (offset: number | null) =>
    withCompany(
      pool,
      companyId,
      async (client) =>
        (
          await client.query<{
            chunk: Buffer;
            byte_size: number;
            display_name: string;
            media_type: string;
          }>("select * from weft.asset_chunk($1,$2,$3,$4)", [file, hash, offset, download])
        ).rows[0],
    );
  const row = await read(null);
  if (!row || originalMediaType(row.chunk) !== row.media_type) return undefined;
  let offset = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const part = await read(offset);
          if (!part || part.chunk.length !== Math.min(CHUNK, row.byte_size - offset)) {
            throw new Error("share download refused");
          }
          controller.enqueue(new Uint8Array(part.chunk));
          offset += part.chunk.length;
          if (offset === row.byte_size) controller.close();
        } catch {
          controller.error(new Error("share download refused"));
        }
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    byteSize: row.byte_size,
    displayName: SHARE_FILE_NAME,
    mediaType: row.media_type,
  };
}
