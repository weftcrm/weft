// SPDX-License-Identifier: AGPL-3.0-only
// Quote prints (S38). A print is an A4 PDF of one quote revision, made on
// this server from the Vendite template and the quote's own money snapshot.
// Its bytes are stored by the file store of S23 under their sha256. The same
// revision printed again with the same settings, language and template gives
// the same bytes, so the same hash and the same print row.
//
// Sale terms and the company details are two boxes of the Sales settings,
// empty until the company fills them: no legal text is written for it.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { FileStoreError, fileRoot, openStoredObject, storeObjectBytes } from "./files.ts";
import {
  loadPrintFonts,
  loadPrintTemplate,
  type PrintInput,
  type PrintLanguage,
  type PrintMoney,
  type PrintRule,
  renderQuotePdf,
} from "./print.ts";
import { PRINT_SETTINGS_CHANGED_REF, QUOTE_PRINTED_REF } from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier } from "./quote-gate.ts";
import { QuoteDeniedError, QuoteInputError, quoteDocumentOf } from "./quotes.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: boxes keep line breaks and tabs only.
const BOX_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;

/** The longest sale terms and company details, in characters. */
export const PRINT_TERMS_MAX = 4000;
export const PRINT_DETAILS_MAX = 600;

export interface PrintSettings {
  /** Sale terms printed in a box under the totals. Empty prints no box. */
  readonly terms: string;
  /** Company details printed under the company name: address, VAT id, contacts. */
  readonly companyDetails: string;
}

export type PrintSettingsProblem = "terms" | "details";

export class PrintSettingsInputError extends Error {
  readonly code = "invalid" as const;
  readonly problem: PrintSettingsProblem;

  constructor(problem: PrintSettingsProblem) {
    super(`the print settings are refused: ${problem}`);
    this.name = "PrintSettingsInputError";
    this.problem = problem;
  }
}

export class PrintSettingsDeniedError extends Error {
  readonly code = "denied" as const;

  constructor() {
    super("the Sales settings grant is required");
    this.name = "PrintSettingsDeniedError";
  }
}

export interface QuotePrint {
  readonly id: string;
  /** Lowercase hex of the sha256 of the bytes. */
  readonly sha256: string;
  readonly byteSize: number;
  readonly language: PrintLanguage;
  readonly templateVersion: number;
  readonly printedAt: Date;
}

export interface QuotePrintDownload {
  readonly fileName: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly body: ReadableStream<Uint8Array>;
}

function sqlCode(error: unknown): unknown {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  return typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
}

function sqlConstraint(error: unknown): unknown {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  return typeof cause === "object" && cause !== null && "constraint" in cause
    ? cause.constraint
    : undefined;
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
    error instanceof ActionDeniedError ||
    cause instanceof ActionDeniedError
  );
}

/**
 * A box as saved: line breaks made \n, trailing spaces of each line and
 * blank lines at both ends removed. Tabs become spaces.
 */
export function printBox(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

function boxProblem(text: string, max: number): boolean {
  return [...text].length > max || BOX_CONTROL.test(text);
}

/** Both boxes, empty until saved. Null without the Sales settings grant. */
export async function readPrintSettings(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<PrintSettings | null> {
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ terms: string; company_details: string }>(
        "select * from weft.print_settings_for()",
      );
      const row = result.rows[0];
      return { terms: row?.terms ?? "", companyDetails: row?.company_details ?? "" };
    });
  } catch (error) {
    if (sqlCode(error) === "42501") return null;
    throw error;
  }
}

/** Saves both boxes. Audited with the texts before and after. */
export async function changePrintSettings(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: { readonly terms: unknown; readonly companyDetails: unknown },
): Promise<PrintSettings> {
  const settings = { terms: printBox(input.terms), companyDetails: printBox(input.companyDetails) };
  if (boxProblem(settings.terms, PRINT_TERMS_MAX)) throw new PrintSettingsInputError("terms");
  if (boxProblem(settings.companyDetails, PRINT_DETAILS_MAX)) {
    throw new PrintSettingsInputError("details");
  }
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: PRINT_SETTINGS_CHANGED_REF,
      target: { kind: "catalog", id: companyId },
      input: settings,
    });
  } catch (error) {
    if (isSalesOff(error)) throw new QuoteSalesOffError();
    if (isDenied(error)) throw new PrintSettingsDeniedError();
    const constraint = sqlConstraint(error);
    if (constraint === "sales_print_settings_details") {
      throw new PrintSettingsInputError("details");
    }
    if (constraint === "sales_print_settings_terms" || sqlCode(error) === "22023") {
      throw new PrintSettingsInputError("terms");
    }
    throw error;
  }
  return settings;
}

interface PrintSource {
  number: string;
  revision: number;
  title: string;
  status: string;
  date: string;
  contact: string;
  company: string;
  details: string;
  terms: string;
  document: unknown;
}

/** The printed money of a quote document, or null for a quote without prices. */
function printMoney(document: ReturnType<typeof quoteDocumentOf>): PrintMoney | null {
  const { tax, totals } = document;
  if (!tax || !totals) return null;
  let rates: PrintMoney["rates"];
  if (totals.discountedRates) {
    rates = totals.discountedRates.map(({ rateBps, netMinor, vatMinor }) => ({
      rateBps,
      netMinor,
      vatMinor,
    }));
  } else {
    const groups = new Map<number, { netMinor: bigint; vatMinor: bigint }>();
    for (const { money } of document.lines) {
      if (!money) continue;
      const group = groups.get(money.rateBps) ?? { netMinor: 0n, vatMinor: 0n };
      groups.set(money.rateBps, {
        netMinor: group.netMinor + BigInt(money.netMinor),
        vatMinor: group.vatMinor + BigInt(money.vatMinor),
      });
    }
    rates = [...groups.entries()]
      .sort(([a], [b]) => a - b)
      .map(([rateBps, group]) => ({ rateBps, ...group }));
  }
  return {
    currency: tax.currency,
    regime: tax.regimeId,
    version: tax.version,
    rule: tax.rule as PrintRule,
    discountBps: document.discountBps,
    legalNotes: (tax.legalNotes ?? []).map((note) => ({ en: note.en, it: note.it })),
    rates,
    netMinor: totals.netMinor,
    vatMinor: totals.vatMinor,
    grossMinor: totals.grossMinor,
    payableMinor: totals.payableMinor,
  };
}

/** What a print of this revision shows, from the database alone. */
export function printInputOf(source: unknown, language: PrintLanguage): PrintInput {
  const row = source as PrintSource;
  const document = quoteDocumentOf(row.document);
  return {
    language,
    company: { name: row.company, details: row.details },
    terms: row.terms,
    contact: row.contact,
    number: row.number,
    revision: row.revision,
    date: row.date,
    title: row.title,
    lines: document.lines.map((line) => ({
      text: line.text,
      quantity: line.quantity,
      money: line.money
        ? {
            unitMinor: BigInt(line.money.unitMinor),
            vatIncluded: line.money.vatIncluded,
            rateBps: line.money.rateBps,
            discountBps: line.money.discountBps,
            netMinor: BigInt(line.money.netMinor),
            grossMinor: BigInt(line.money.grossMinor),
          }
        : null,
    })),
    money: printMoney(document),
  };
}

function languageOf(value: unknown): PrintLanguage {
  if (value === "en" || value === "it") return value;
  throw new QuoteInputError("a print language is en or it");
}

function quoteIdOf(value: unknown): string {
  if (typeof value === "string" && UUID.test(value)) return value.toLowerCase();
  throw new QuoteDeniedError();
}

/**
 * Prints one quote revision and stores the PDF. Returns the print, which is
 * the earlier print of the same bytes when there is one. Refused while Sales
 * is off and without the quote read grant for its title and lines.
 */
export async function printQuote(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  language: unknown,
  root = fileRoot(),
): Promise<QuotePrint> {
  const quote = quoteIdOf(quoteId);
  const lang = languageOf(language);
  try {
    await requireSalesBarrier();
  } catch (error) {
    if (isSalesOff(error)) throw new QuoteSalesOffError();
    throw error;
  }
  const source = await asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ source: unknown }>(
      "select weft.quote_print_source($1) as source",
      [quote],
    );
    return result.rows[0]?.source ?? null;
  });
  if (!source) throw new QuoteDeniedError();
  const [template, fonts] = await Promise.all([loadPrintTemplate(), loadPrintFonts()]);
  const { bytes } = await renderQuotePdf(template, fonts, printInputOf(source, lang));
  let added: string;
  const fresh = randomUUID();
  const sha256 = createHash("sha256").update(bytes).digest();
  try {
    const output = await performAction<string>(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_PRINTED_REF,
      target: { kind: "quote", id: quote },
      input: {
        print: fresh,
        sha256: sha256.toString("hex"),
        byteSize: bytes.byteLength,
        language: lang,
        templateVersion: template.version,
      },
    });
    added = typeof output === "string" && UUID.test(output) ? output : fresh;
  } catch (error) {
    // Nothing is on disk yet: the row comes first, the bytes after it.
    if (isSalesOff(error)) throw new QuoteSalesOffError();
    if (isDenied(error) || sqlCode(error) === "P0002") throw new QuoteDeniedError();
    if (sqlCode(error) === "22023") throw new QuoteInputError("the print was refused");
    throw error;
  }
  try {
    await asViewer(pool, companyId, actor, async (client) => {
      const held = await client.query<{ state: string | null }>(
        "select weft.quote_print_hold($1) as state",
        [added],
      );
      const state = held.rows[0]?.state;
      if (state === "published") return;
      if (state !== "pending") throw new FileStoreError();
      // Under the lock of these bytes, so the sweeper of S23 cannot unlink
      // them between the write and the publication.
      await storeObjectBytes(root, companyId, bytes);
      await client.query("select weft.quote_print_publish($1)", [added]);
    });
  } catch (error) {
    await asViewer(pool, companyId, actor, (client) =>
      client.query("select weft.quote_print_abandon($1)", [added]),
    ).catch(() => undefined);
    throw error;
  }
  const prints = await listQuotePrints(pool, companyId, actor, quote);
  const print = prints.find((item) => item.id === added);
  if (!print) throw new FileStoreError();
  return print;
}

/** The prints of a revision, newest first. Empty when the quote is not readable. */
export async function listQuotePrints(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuotePrint[]> {
  if (typeof quoteId !== "string" || !UUID.test(quoteId)) return [];
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      id: string;
      sha256: Buffer;
      byte_size: string;
      language: PrintLanguage;
      template_version: number;
      printed_at: Date;
    }>("select * from weft.quote_prints_for($1)", [quoteId]);
    return result.rows.map((row) => ({
      id: row.id,
      sha256: row.sha256.toString("hex"),
      byteSize: Number(row.byte_size),
      language: row.language,
      templateVersion: row.template_version,
      printedAt: row.printed_at,
    }));
  });
}

/** A file name from the quote number: letters, digits, dot, dash and underscore. */
export function printFileName(number: string, revision: number): string {
  const stem = number.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return `${stem || "quote"}-r${revision}.pdf`;
}

/**
 * Opens a stored print for download. Undefined when the quote or the print
 * is not readable, or the bytes are missing. Allowed while Sales is off.
 */
export async function openQuotePrintDownload(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  printId: unknown,
  root = fileRoot(),
): Promise<QuotePrintDownload | undefined> {
  if (typeof quoteId !== "string" || !UUID.test(quoteId)) return undefined;
  if (typeof printId !== "string" || !UUID.test(printId)) return undefined;
  const row = await asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      sha256: Buffer;
      byte_size: string;
      number: string;
      revision: number;
    }>("select * from weft.quote_print_download($1, $2)", [quoteId, printId]);
    return result.rows[0];
  });
  if (!row) return undefined;
  const byteSize = Number(row.byte_size);
  const body = await openStoredObject(root, companyId, row.sha256, byteSize);
  if (!body) return undefined;
  return {
    fileName: printFileName(row.number, row.revision),
    byteSize,
    sha256: row.sha256.toString("hex"),
    body,
  };
}
