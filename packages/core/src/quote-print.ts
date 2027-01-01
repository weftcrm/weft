// SPDX-License-Identifier: AGPL-3.0-only

// Quote prints (S38). A print is an A4 PDF of one quote revision, made on
// this server from the Vendite template and the quote's own money snapshot.
// Its bytes are stored by the file store of S23 under their sha256. The bytes
// depend only on what the PDF shows and on the template: the same complete
// input (the revision's number, date, title, lines and money snapshot, the
// contact's and the company's names as they are now, both boxes, the
// language) with the same template version gives the same bytes, so the
// same hash and the same print row. A change of what the PDF shows (a
// renamed contact or company, other text in a box) or a new template
// version gives a new print; a change it does not show (spaces at the start
// of a box, say, which the PDF leaves out) does not. Earlier prints keep
// their bytes. A print counts once its bytes are stored: the row is reserved,
// the bytes written and checked, then the audited action publishes it.
//
// Sale terms, the notice and company details are separate Sales settings,
// empty until the company fills them: no legal text is written for it.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { FileStoreError, fileRoot, openStoredObject, storeObjectBytes } from "./files.ts";
import type { SalesRevision, Stored } from "./import/sales.ts";
import { asksForPayment, readPayments } from "./payments.ts";
import {
  assertPrintable,
  documentName,
  INLINE_TERMS_MAX,
  loadPrintFonts,
  loadPrintTemplate,
  type PrintExtras,
  PrintGlyphError,
  type PrintInput,
  type PrintLanguage,
  type PrintMoney,
  type PrintRule,
  printCoverage,
  renderQuotePdf,
  separateSections,
} from "./print.ts";
import {
  PRINT_SETTINGS_CHANGED_REF,
  QUOTE_EDITIONS_CHANGED,
  QUOTE_PRINTED_REF,
} from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier } from "./quote-gate.ts";
import {
  QuoteDeniedError,
  QuoteInputError,
  QuoteTextsMissingError,
  quoteDocumentOf,
  readSalesRevision,
} from "./quotes.ts";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: boxes keep line breaks and tabs only.
const BOX_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;

/** Combined terms and notice per language, and the separate company details limit. */
export const PRINT_TERMS_MAX = 60_000;
export const PRINT_DETAILS_MAX = 600;

interface PrintPair extends PrintExtras {
  readonly terms: string;
}

export interface PrintSettings extends PrintExtras {
  /** Optional complete English translation. Otherwise both languages share one pair. */
  readonly english?: PrintPair;
  readonly requireTexts?: boolean;
  /** Sale terms printed in a box under the totals. Empty prints no box. */
  readonly terms: string;
  /** Company details printed under the company name: address, VAT id, contacts. */
  readonly companyDetails: string;
}

/**
 * Why a box is refused: too long or with a control character, or with
 * characters the print fonts cannot draw (`_font`, named in `characters`).
 */
export type PrintSettingsProblem =
  "terms" | "details" | "terms_font" | "details_font" | "version" | "privacy_font";

export class PrintSettingsInputError extends Error {
  readonly code = "invalid" as const;
  readonly problem: PrintSettingsProblem;
  /** For a `_font` problem, the characters the fonts have no glyph for. */
  readonly characters: readonly string[];

  constructor(problem: PrintSettingsProblem, characters: readonly string[] = []) {
    super(`the print settings are refused: ${problem}`);
    this.name = "PrintSettingsInputError";
    this.problem = problem;
    this.characters = characters;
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
  const lines = value
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/\t/g, " ")
    .split("\n")
    .map((line) => line.trimEnd());
  // Avoid rescanning every suffix of a long run of empty lines.
  while (lines.at(-1) === "") lines.pop();
  return lines.join("\n").replace(/^\n+/, "");
}

function boxProblem(text: string, max: number): boolean {
  return [...text].length > max || BOX_CONTROL.test(text);
}

/** Optional settings, empty until saved. Null without the Sales settings grant. */
export async function readPrintSettings(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<PrintSettings | null> {
  return (await readPrintSettingsForm(pool, companyId, actor))?.settings ?? null;
}

/** One read also tells the form which limit the installed database enforces. */
export async function readPrintSettingsForm(pool: pg.Pool, companyId: string, actor: PersonActor) {
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{
        terms: string;
        company_details: string;
        extended: boolean;
        print_options?: Omit<PrintSettings, "terms" | "companyDetails">;
      }>(
        `select s.*, exists (select from pg_catalog.pg_attribute
          where attrelid = 'weft.quotes'::regclass and attname = 'paper_terms'
            and not attisdropped) as extended from weft.print_settings_for() s`,
      );
      const row = result.rows[0];
      return {
        settings: {
          terms: row?.terms ?? "",
          companyDetails: row?.company_details ?? "",
          ...row?.print_options,
        },
        supportsPrivacy: row?.print_options !== undefined,
        termsMax: row?.extended ? PRINT_TERMS_MAX : INLINE_TERMS_MAX,
      };
    });
  } catch (error) {
    if (sqlCode(error) === "42501") return null;
    throw error;
  }
}

/** Copy only the printable fields, omitting empty keys from old documents. */
export function printExtras(pair: PrintExtras): PrintExtras {
  return {
    ...(pair.privacy ? { privacy: pair.privacy } : {}),
    ...(pair.termsVersion ? { termsVersion: pair.termsVersion } : {}),
    ...(pair.privacyVersion ? { privacyVersion: pair.privacyVersion } : {}),
  };
}

type PairInput = {
  terms: unknown;
  privacy?: unknown;
  termsVersion?: unknown;
  privacyVersion?: unknown;
};

function printPair(input: PairInput): PrintPair {
  const terms = printBox(input.terms);
  const privacy = printBox(input.privacy);
  if (boxProblem(terms + privacy, PRINT_TERMS_MAX)) throw new PrintSettingsInputError("terms");
  const termsVersion = printBox(input.termsVersion).trim();
  const privacyVersion = printBox(input.privacyVersion).trim();
  if (
    [termsVersion, privacyVersion].some((v) => boxProblem(v, 32) || v.includes("\n")) ||
    (termsVersion && !terms) ||
    (privacyVersion && !privacy)
  )
    throw new PrintSettingsInputError("version");
  return { terms, ...printExtras({ privacy, termsVersion, privacyVersion }) };
}

/** Save a complete settings file through the same checks as a typed draft. */
export async function changePrintSettings(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: PairInput & {
    readonly companyDetails: unknown;
    english?: PairInput;
    requireTexts?: boolean;
  },
): Promise<PrintSettings> {
  const settings: PrintSettings = {
    ...printPair(input),
    companyDetails: printBox(input.companyDetails),
    ...(input.english ? { english: printPair(input.english) } : {}),
    ...(input.requireTexts ? { requireTexts: true } : {}),
  };
  if (boxProblem(settings.companyDetails, PRINT_DETAILS_MAX)) {
    throw new PrintSettingsInputError("details");
  }
  // A box with a character the PDF cannot draw would block every print.
  const coverage = printCoverage(await loadPrintFonts());
  const missingDetails = coverage(settings.companyDetails);
  if (missingDetails.length > 0) {
    throw new PrintSettingsInputError("details_font", missingDetails);
  }
  for (const pair of [settings, settings.english]) {
    if (!pair) continue;
    const missingTerms = coverage(pair.terms + (pair.termsVersion ?? ""));
    if (missingTerms.length > 0) throw new PrintSettingsInputError("terms_font", missingTerms);
    const missingPrivacy = coverage((pair.privacy ?? "") + (pair.privacyVersion ?? ""));
    if (missingPrivacy.length > 0)
      throw new PrintSettingsInputError("privacy_font", missingPrivacy);
  }
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    const { terms, companyDetails, ...options } = settings;
    const extended =
      Object.keys(options).length > 0 ||
      (await asViewer(
        pool,
        companyId,
        actor,
        async (client) =>
          (
            await client.query(
              "select to_regprocedure('weft.print_settings_save(uuid,text,text,jsonb)') is not null as ready",
            )
          ).rows[0].ready,
      ));
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: PRINT_SETTINGS_CHANGED_REF,
      target: { kind: "catalog", id: companyId },
      input: { terms, companyDetails, ...(extended ? { options } : {}) },
    });
  } catch (error) {
    if (isSalesOff(error)) throw new QuoteSalesOffError();
    if (isDenied(error)) throw new PrintSettingsDeniedError();
    const constraint = sqlConstraint(error);
    if (constraint === "sales_print_settings_details") {
      throw new PrintSettingsInputError("details");
    }
    if (
      constraint === "sales_print_settings_terms" ||
      constraint === "sales_print_settings_texts" ||
      sqlCode(error) === "22023"
    ) {
      throw new PrintSettingsInputError("terms");
    }
    throw error;
  }
  return settings;
}

export interface QuoteEditionProfile {
  readonly id: string;
  readonly scope: number;
  readonly counter: number;
  readonly kinds: readonly string[];
  readonly it: string | null;
  readonly en: string | null;
}

export type QuoteEditionChange =
  | { operation: "scope"; counter: number; kinds: readonly string[] }
  | {
      operation: "approve";
      counter: number;
      locale: PrintLanguage;
      expected: string | null;
      reviewed: Required<PrintPair>;
    }
  | { operation: "revoke"; counter: number; locale: PrintLanguage; expected: string };

export function readQuoteEditions(pool: pg.Pool, companyId: string, actor: PersonActor) {
  return asViewer(pool, companyId, actor, async (client) => {
    const { rows } = await client.query<{ profile: QuoteEditionProfile | null }>(
      "select weft.quote_edition_profile() as profile",
    );
    if (!rows[0]) throw new Error("Missing edition profile result");
    return rows[0].profile;
  });
}

/** Owner only. Review exactly the persisted strings, without further input conversions. */
export async function changeQuoteEditions(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: QuoteEditionChange,
) {
  await requireSalesBarrier();
  if (input.operation === "approve") {
    const coverage = printCoverage(await loadPrintFonts());
    for (const key of ["terms", "privacy", "termsVersion", "privacyVersion"] as const) {
      const field = input.reviewed[key];
      if (typeof field !== "string" || !field.trim()) throw new PrintSettingsInputError("terms");
      const missing = coverage(field);
      if (missing.length)
        throw new PrintSettingsInputError(
          key.startsWith("privacy") ? "privacy_font" : "terms_font",
          missing,
        );
    }
  }
  return performAction<QuoteEditionProfile>(pool, {
    companyId,
    actor,
    via: "web",
    action: `${QUOTE_EDITIONS_CHANGED}@1`,
    target: { kind: "catalog", id: companyId },
    input,
  });
}

interface PrintEdition {
  approval: string;
  source: string;
}

function editionReference(edition: PrintEdition) {
  return `${edition.approval} / ${edition.source}`;
}

interface PrintSource extends PrintExtras {
  edition?: PrintEdition;
  english?: PrintPair;
  requireTexts?: boolean;
  number: string;
  revision: number;
  title: string;
  status: string;
  date: string;
  contact: string;
  company: string;
  details: string;
  terms: string | null;
  document: unknown;
}

/** The printed money of a quote document, or null for a quote without prices. */
function printMoney(document: ReturnType<typeof quoteDocumentOf>): PrintInput["money"] {
  const { tax, totals } = document;
  if (!tax || !totals) return null;
  let rates: PrintMoney["rates"];
  if (tax.mode === "included_only") rates = [];
  else if (totals.discountedRates) {
    rates = totals.discountedRates.map(({ rateBps, netMinor, vatMinor }) => ({
      rateBps,
      netMinor,
      vatMinor,
    }));
  } else {
    const groups = new Map<number, { netMinor: bigint; vatMinor: bigint }>();
    for (const { money } of document.lines) {
      if (!money || money.rateBps === undefined) continue;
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
  const base = {
    currency: tax.currency,
    regime: tax.regimeId,
    version: tax.version,
    rule: tax.rule as PrintRule,
    discountBps: document.discountBps,
    ...(document.discountMinor ? { discountMinor: document.discountMinor } : {}),
    ...(totals.roundingMinor ? { roundingMinor: totals.roundingMinor } : {}),
    legalNotes: (tax.legalNotes ?? []).map((note) => ({ en: note.en, it: note.it })),
    grossMinor: totals.grossMinor,
    payableMinor: totals.payableMinor,
  };
  if (tax.mode === "included_only") return { ...base, mode: tax.mode, rates: [] };
  if (totals.netMinor === undefined || totals.vatMinor === undefined)
    throw new QuoteInputError("missing tax breakdown");
  return { ...base, rates, netMinor: totals.netMinor, vatMinor: totals.vatMinor };
}

/** What a print of this revision shows, from the database alone. */
export function printInputOf(source: unknown, language: PrintLanguage): PrintInput {
  const row = source as PrintSource;
  if (row.status === "accepted") throw new QuoteInputError("use the signed sheet");
  return documentPrintInput(row, language);
}
/**
 * What the document frozen at a signature (S93) shows. The snapshot already
 * holds the revision as it was signed, so the state of the quote does not matter.
 */
export function signedPrintInput(snapshot: unknown, language: PrintLanguage): PrintInput {
  return documentPrintInput(snapshot as PrintSource, language);
}
/** Null distinguishes an unrecorded paper original from an empty terms box. */
export function printedTerms(terms: string | null, language: PrintLanguage): string {
  return (
    terms ??
    (language === "it"
      ? "Per le condizioni di vendita consulta il foglio firmato."
      : "See the signed sheet for the terms of sale.")
  );
}

function pairOf(row: PrintSource, language: PrintLanguage) {
  return language === "en" && row.english ? row.english : row;
}

function missingTexts(row: PrintSource, language: PrintLanguage) {
  const pair = pairOf(row, language);
  return !!row.requireTexts && (!pair.terms?.trim() || !pair.privacy?.trim());
}

/** Sellers may see what will be printed without the settings grant. */
export async function quotePrintTexts(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
) {
  return asViewer(pool, companyId, actor, async (client) => {
    const row = (
      await client.query<{ source: PrintSource | null }>(
        "select weft.quote_print_source($1) - 'document' as source",
        [quote],
      )
    ).rows[0]?.source;
    function texts(language: PrintLanguage): PrintPair & { missing: boolean } {
      if (!row) return { missing: false, terms: "" };
      const pair = pairOf(row, language);
      return {
        terms: pair.terms ?? "",
        ...printExtras(pair),
        missing: missingTexts(row, language),
      };
    }
    return { it: texts("it"), en: texts("en") };
  });
}

function documentPrintInput(row: PrintSource, language: PrintLanguage): PrintInput {
  const pair = pairOf(row, language);
  const document = quoteDocumentOf(row.document);
  return {
    language,
    company: { name: row.company, details: row.details },
    terms: printedTerms(pair.terms, language),
    ...printExtras(pair),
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
            discountBps: line.money.discountBps,
            ...(line.money.discountMinor
              ? { discountMinor: BigInt(line.money.discountMinor) }
              : {}),
            ...(line.money.rateBps === undefined
              ? { vatIncluded: true as const }
              : {
                  vatIncluded: line.money.vatIncluded,
                  rateBps: line.money.rateBps,
                  netMinor: BigInt(line.money.netMinor),
                }),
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
  const refused = (error: unknown): never => {
    if (isSalesOff(error)) throw new QuoteSalesOffError();
    if (isDenied(error) || sqlCode(error) === "P0002") throw new QuoteDeniedError();
    if (sqlCode(error) === "P3945") throw new QuoteTextsMissingError();
    if (sqlCode(error) === "22023") throw new QuoteInputError("the print was refused");
    throw error;
  };
  const source = await asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      source: PrintSource;
      extended: boolean;
      privacy: boolean;
      editions: boolean;
    }>(
      `select weft.quote_print_source($1) as source,
        to_regprocedure('weft.quote_print_prepare(uuid,text)') is not null as editions,
        to_regprocedure('weft.quote_print_reserve_texts(uuid,uuid,bytea,bigint,text,integer,text,jsonb)') is not null as privacy,
        to_regprocedure('weft.quote_print_reserve_terms(uuid,uuid,bytea,bigint,text,integer,text)') is not null as extended`,
      [quote],
    );
    const row = result.rows[0];
    if (row?.editions && row.source?.status === "draft") {
      const prepared = await client.query<{ doc: PrintSource | null }>(
        "select weft.quote_print_prepare($1,$2) as doc",
        [quote, lang],
      );
      row.source = prepared.rows[0]?.doc ?? row.source;
    }
    return row;
  }).catch(refused);
  if (!source?.source) throw new QuoteDeniedError();
  const [base, fonts] = await Promise.all([loadPrintTemplate(), loadPrintFonts()]);
  const edition = source.source.edition;
  const template = edition ? { ...base, version: 3 } : base;
  // A character the fonts cannot draw is refused: it would print as nothing.
  const input = printInputOf(source.source, lang);
  const rendered = edition ? { ...input, reference: editionReference(edition) } : input;
  if (missingTexts(source.source, lang)) throw new QuoteTextsMissingError();
  assertPrintable(printCoverage(fonts), template, rendered);
  const { bytes } = await renderQuotePdf(template, fonts, rendered);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  // 1. The row, reserved before the bytes go to disk, so the sweeper of S23
  //    keeps them. No fact yet: a print counts once its bytes are stored.
  let reserved: { id: string; state: string };
  try {
    reserved = await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ id: string; state: string }>(
        edition
          ? "select * from weft.quote_print_reserve_bound($1,$2,decode($3,'hex'),$4,$5,$6,$7,$8,$9)"
          : source.privacy
            ? "select * from weft.quote_print_reserve_texts($1,$2,decode($3,'hex'),$4,$5,$6,$7,$8)"
            : source.extended
              ? "select * from weft.quote_print_reserve_terms($1,$2,decode($3,'hex'),$4,$5,$6,$7)"
              : "select * from weft.quote_print_reserve($1,$2,decode($3,'hex'),$4,$5,$6)",
        [
          quote,
          randomUUID(),
          sha256,
          bytes.byteLength,
          lang,
          template.version,
          ...(source.extended ? [input.terms] : []),
          ...(source.privacy ? [printExtras(input)] : []),
          ...(edition ? [edition] : []),
        ],
      );
      const row = result.rows[0];
      if (!row) throw new FileStoreError();
      return row;
    });
  } catch (error) {
    return refused(error);
  }
  const release = () =>
    asViewer(pool, companyId, actor, (client) =>
      client.query("select weft.quote_print_abandon($1)", [reserved.id]),
    ).catch(() => {
      // The worker of S23 removes a reservation left over within the hour.
      console.error("weft: a quote print reservation is left for the worker to remove");
    });
  // 2. The bytes, under the lock of their hash, unless they are stored already.
  if (reserved.state !== "published") {
    try {
      await asViewer(pool, companyId, actor, async (client) => {
        const held = await client.query<{ state: string | null }>(
          "select weft.quote_print_hold($1) as state",
          [reserved.id],
        );
        const state = held.rows[0]?.state;
        if (state === "published") return;
        if (state !== "pending") throw new FileStoreError();
        await storeObjectBytes(root, companyId, bytes);
      });
    } catch (error) {
      await release();
      throw error;
    }
  }
  // The stored object must be these bytes, also when an earlier print or
  // file stored them: a missing or damaged object (after a partial restore,
  // say) is refused, and no print is recorded for it.
  let stored: boolean;
  try {
    stored = await storedObjectIs(root, companyId, sha256, bytes.byteLength);
  } catch (error) {
    await release();
    throw error;
  }
  if (!stored) {
    await release();
    throw new FileStoreError();
  }
  // 3. The print: the action publishes the row and records the fact.
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_PRINTED_REF,
      target: { kind: "quote", id: quote },
      input: { print: reserved.id },
    });
  } catch (error) {
    await release();
    return refused(error);
  }
  const print = await quotePrintRow(pool, companyId, actor, quote, reserved.id);
  if (!print) throw new FileStoreError();
  return print;
}

/** Whether the stored object for a hash is there and holds exactly those bytes. */
export async function storedObjectIs(
  root: string,
  companyId: string,
  sha256: string,
  byteSize: number,
): Promise<boolean> {
  const stream = await openStoredObject(root, companyId, Buffer.from(sha256, "hex"), byteSize);
  if (!stream) return false;
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return size === byteSize && hash.digest("hex") === sha256;
}

/**
 * The characters of a quote the print fonts cannot draw, and the fields that
 * hold them, read from the database. Undefined when the quote prints, or is
 * not readable.
 */
export async function quotePrintGlyphs(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  language: unknown,
): Promise<PrintGlyphError | undefined> {
  if (typeof quoteId !== "string" || !UUID.test(quoteId)) return undefined;
  const lang = languageOf(language);
  const source = await asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ source: unknown }>(
      "select weft.quote_print_source($1) as source",
      [quoteId],
    );
    return result.rows[0]?.source ?? null;
  });
  if (!source) return undefined;
  try {
    const [template, fonts] = await Promise.all([loadPrintTemplate(), loadPrintFonts()]);
    assertPrintable(printCoverage(fonts), template, printInputOf(source, lang));
  } catch (error) {
    if (error instanceof PrintGlyphError) return error;
    throw error;
  }
  return undefined;
}

interface PrintRow {
  id: string;
  sha256: Buffer;
  byte_size: string;
  language: PrintLanguage;
  template_version: number;
  printed_at: Date;
}

function printOf(row: PrintRow): QuotePrint {
  return {
    id: row.id,
    sha256: row.sha256.toString("hex"),
    byteSize: Number(row.byte_size),
    language: row.language,
    templateVersion: row.template_version,
    printedAt: row.printed_at,
  };
}

/**
 * One published print of a quote, whatever its age: undefined when the quote
 * is not readable or the print is not one of its published prints.
 */
export async function quotePrintRow(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  printId: unknown,
): Promise<QuotePrint | undefined> {
  if (typeof quoteId !== "string" || !UUID.test(quoteId)) return undefined;
  if (typeof printId !== "string" || !UUID.test(printId)) return undefined;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<PrintRow>("select * from weft.quote_print_row($1, $2)", [
      quoteId,
      printId,
    ]);
    const row = result.rows[0];
    return row ? printOf(row) : undefined;
  });
}

/**
 * In lexical order each shared prefix occupies a contiguous run. Every point
 * where that run splits is therefore a first difference of adjacent texts.
 * Empty and missing boxes have their own labels and need no excerpt.
 */
export function termsExcerpts(terms: (string | null)[]) {
  const texts = [...new Set(terms.filter((t): t is string => !!t))].sort();
  const splits = new Set<number>();
  for (let i = 1; i < texts.length; i++) {
    const left = texts[i - 1] ?? "";
    const right = texts[i] ?? "";
    let at = 0;
    while (at < left.length && left[at] === right[at]) at++;
    splits.add(at);
  }
  if (!splits.size) splits.add(0);

  // Merge nearby differences. Keep two short windows visible and let the
  // reader expand any others without leaving the list of prints.
  const ranges: { start: number; end: number }[] = [];
  for (const at of [...splits].sort((a, b) => a - b)) {
    const start = Math.max(0, at - 40);
    const previous = ranges.at(-1);
    if (previous && at < previous.end) continue;
    ranges.push({ start: Math.max(start, previous?.end ?? 0), end: start + 120 });
  }
  const previews = texts.map((text) => {
    const fragments = [];
    for (const { start, end } of ranges) {
      if (start >= text.length) break;
      const slice = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
      fragments.push((start ? "…" : "") + slice + (end < text.length ? "…" : ""));
    }
    const excerpt = fragments.slice(0, 2).join(" ");
    const more = fragments.slice(2).join(" ");
    return { text, excerpt, more };
  });
  // Collapsed clauses, literal ellipses or whitespace can make different
  // previews look identical. In this case number the distinct texts once.
  const numbered =
    new Set(previews.map((p) => p.excerpt.replace(/\s+/g, " ").trim())).size < texts.length;
  return new Map(
    previews.map(({ text, excerpt, more }, i) => [
      text,
      { excerpt: numbered ? `[${i + 1}] ${excerpt}` : excerpt, ...(more ? { more } : {}) },
    ]),
  );
}

/** Different texts or protected publications require a choice. Include even the oldest print,
 * with the same download control as the recent list. */
export async function signedPrintChoices(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
) {
  return asViewer(pool, companyId, actor, async (client) => {
    const installed = await client.query(
      "select to_regprocedure('weft.quote_sheet_choices(uuid)') as ready",
    );
    if (!installed.rows[0].ready) return [];
    const { rows } = await client.query<
      PrintRow & {
        terms: string | null;
        time_zone: string;
        print_extras?: PrintExtras;
        edition?: PrintEdition;
        eligible?: boolean;
      }
    >("select * from weft.quote_sheet_choices($1)", [quote]);
    const previews = termsExcerpts(rows.map((row) => row.terms));
    const privacy = termsExcerpts(rows.map((row) => row.print_extras?.privacy ?? null));
    return rows.map((row) => ({
      ...printOf(row),
      ...(row.edition ? { reference: editionReference(row.edition) } : {}),
      ...(row.eligible === false ? { stale: true } : {}),
      ...(row.print_extras?.termsVersion ? { termsVersion: row.print_extras.termsVersion } : {}),
      ...(row.print_extras?.privacyVersion
        ? { privacyVersion: row.print_extras.privacyVersion }
        : {}),
      ...(privacy.size ? { privacy: privacy.get(row.print_extras?.privacy ?? "") ?? null } : {}),
      timeZone: row.time_zone,
      excerpt: row.terms,
      ...(row.terms ? previews.get(row.terms) : {}),
    }));
  });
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
    const result = await client.query<PrintRow>("select * from weft.quote_prints_for($1)", [
      quoteId,
    ]);
    return result.rows.map(printOf);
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

// Preserve each supplied amount independently, including historical rounding.
// Never feed an imported total back through the active tax or discount rules.
export function salesPrintInput(row: SalesRevision, language: PrintLanguage): PrintInput {
  const doc = row.document;
  function minor(value: string) {
    if (typeof value !== "string" || !/^-?[0-9]{1,30}$/.test(value))
      throw new QuoteInputError("invalid historical amount");
    return BigInt(value);
  }
  function bps(value: number) {
    return Number.isInteger(value) && value >= 0 && value <= 10000;
  }
  // A total without taxes has nothing beside it that a reader could take for a tax. Beside complete
  // taxes the declaration says nothing here: the database refuses it on a new document, and answers
  // for one that an older version took.
  const total = doc.money;
  const untaxed =
    total && "taxesNotRecorded" in total && total.taxesNotRecorded && !("vatMinor" in total)
      ? total
      : null;
  if (
    untaxed &&
    (untaxed.taxesNotRecorded !== true ||
      typeof untaxed.currency !== "string" ||
      !/^[A-Z]{3}$/.test(untaxed.currency) ||
      Object.keys(untaxed).length !== 3)
  )
    throw new QuoteInputError("invalid historical total without taxes");
  // Historical copies predate the mode field. Ignore a stray key on an old split.
  const money = untaxed || !total ? null : { ...(total as Stored<PrintMoney>) };
  if (money) delete money.mode;
  if (total !== null && !untaxed) {
    if (
      !money ||
      typeof money.currency !== "string" ||
      !/^[A-Z]{3}$/.test(money.currency) ||
      typeof money.regime !== "string" ||
      !money.regime.trim() ||
      typeof money.version !== "string" ||
      !money.version.trim() ||
      !["none", "before_tax", "after_tax"].includes(money.rule) ||
      !bps(money.discountBps) ||
      !Array.isArray(money.rates) ||
      !Array.isArray(money.legalNotes)
    )
      throw new QuoteInputError("invalid historical tax regime or document discount");
    let net = 0n;
    let vat = 0n;
    for (const rate of money.rates) {
      if (!rate || !bps(rate.rateBps)) throw new QuoteInputError("invalid historical tax rate");
      net += minor(rate.netMinor);
      vat += minor(rate.vatMinor);
    }
    const gross = minor(money.grossMinor);
    const due = minor(money.payableMinor);
    if (
      net !== minor(money.netMinor) ||
      vat !== minor(money.vatMinor) ||
      net + vat !== due ||
      (due !== gross &&
        (money.rule !== "after_tax" ||
          money.discountBps === 0 ||
          (gross >= 0n ? due < 0n || due > gross : due > 0n || due < gross)))
    )
      throw new QuoteInputError("inconsistent historical totals");
  }
  for (const line of doc.lines) {
    const value = line.money;
    if (
      value !== null &&
      (!money ||
        !value ||
        !bps(value.rateBps) ||
        !bps(value.discountBps) ||
        typeof value.vatIncluded !== "boolean")
    )
      throw new QuoteInputError("invalid historical line rate, discount or VAT mode");
  }
  return {
    language,
    company: doc.company,
    terms: doc.terms,
    inlineTerms: true,
    contact: doc.contact,
    date: doc.date,
    number: documentName(doc, language),
    ...(doc.label ? { labelled: true } : {}),
    ...(row.authorNotRecorded ? { authorNotRecorded: true } : {}),
    revision: doc.revision,
    title: doc.title,
    lines: doc.lines.map((line) => ({
      text: [line.text, ...line.extensions.map((e) => e.side + " · " + e.text)].join("\n"),
      quantity: line.quantity,
      money: line.money
        ? {
            ...line.money,
            unitMinor: minor(line.money.unitMinor),
            netMinor: minor(line.money.netMinor),
            grossMinor: minor(line.money.grossMinor),
          }
        : null,
    })),
    money: money
      ? {
          ...money,
          netMinor: minor(money.netMinor),
          vatMinor: minor(money.vatMinor),
          grossMinor: minor(money.grossMinor),
          payableMinor: minor(money.payableMinor),
          rates: money.rates.map((rate) => ({
            ...rate,
            netMinor: minor(rate.netMinor),
            vatMinor: minor(rate.vatMinor),
          })),
        }
      : null,
    ...(untaxed
      ? { untaxed: { currency: untaxed.currency, payableMinor: minor(untaxed.payableMinor) } }
      : {}),
  };
}

export async function downloadSalesCopy(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  id: string,
  language: PrintLanguage,
) {
  const row = await readSalesRevision(pool, company, actor, id);
  if (!row) return undefined;
  const input = salesPrintInput(row, language);
  const [base, fonts] = await Promise.all([loadPrintTemplate(), loadPrintFonts()]);
  const template = {
    ...base,
    labels: {
      en: { ...base.labels.en, title: row.kind === "order" ? "Order copy" : "Quote copy" },
      it: { ...base.labels.it, title: row.kind === "order" ? "Copia ordine" : "Copia preventivo" },
    },
  };
  assertPrintable(printCoverage(fonts), template, input);
  const { bytes } = await renderQuotePdf(template, fonts, input);
  return {
    body: new Uint8Array(bytes),
    byteSize: bytes.length,
    fileName: row.kind + "-copy-r" + input.revision + ".pdf",
  };
}

/** Separate A4 copy. Never reserve or replace a stored print or a signed sheet. */
export async function downloadPaymentCopy(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  item: string,
  account: string,
  language: PrintLanguage,
) {
  const view = await readPayments(pool, company, actor, item);
  const selected = view?.accounts.find((a) => a.id === account && a.active);
  if (!view || !selected || !asksForPayment(view)) return undefined;
  const history = view.historical
    ? await readSalesRevision(pool, company, actor, view.latest)
    : null;
  if (view.historical && !history) return undefined;
  if (!history && missingTexts(view.source as PrintSource, language))
    throw new QuoteTextsMissingError();
  const input = history
    ? salesPrintInput(history, language)
    : documentPrintInput(view.source as PrintSource, language);
  const [base, fonts] = await Promise.all([loadPrintTemplate(), loadPrintFonts()]);
  const template = {
    ...base,
    labels: {
      en: { ...base.labels.en, title: "Payment copy" },
      it: { ...base.labels.it, title: "Copia per pagamento" },
    },
  };
  const received = BigInt(view.net);
  const bank = [language === "it" ? "Conto bancario" : "Bank account", selected.details].join("\n");
  const copy = {
    ...input,
    // The amount to pay is what is still due, not the total of the document.
    ...(received > 0n ? { received } : {}),
    ...(separateSections(input)
      ? { bank }
      : { inlineTerms: true, terms: [input.terms, bank].filter(Boolean).join("\n") }),
  };
  assertPrintable(printCoverage(fonts), template, copy);
  const { bytes } = await renderQuotePdf(template, fonts, copy);
  return { body: new Uint8Array(bytes), byteSize: bytes.length, fileName: "payment-copy.pdf" };
}
