// SPDX-License-Identifier: AGPL-3.0-only
// Document numbering (S37, OC5). Quotes and orders have separate series, one
// per document type per company per year. A series has a prefix and a format
// template with the tokens {prefix}, {year}, {seq} (unpadded) and {seq:N}
// (zero-padded to N digits, N from 1 to 9) and literal text. The database
// allocates numbers and repeats every check below at save; these checks name
// the rule a form breaks. A template change applies to new numbers only.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { NUMBERING_CHANGED_ID } from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier } from "./quote-gate.ts";

export const NUMBERING_CHANGED = NUMBERING_CHANGED_ID;
export const DEFAULT_TEMPLATE = "{prefix}-{year}/{seq:4}";
export const DEFAULT_PREFIXES = { quote: "PRV", order: "ORD" } as const;

export type SeriesKind = "quote" | "order";

export interface Series {
  readonly kind: SeriesKind;
  readonly prefix: string;
  readonly template: string;
}

export interface Numbering {
  readonly quote: Series;
  readonly order: Series;
}

/** Both series with the company-local year at the time they were read. */
export interface SavedNumbering extends Numbering {
  readonly year: number;
}

/** Why a configuration is refused. Each code names one rule. */
export type NumberingProblem =
  | "prefix_empty"
  | "prefix_invalid"
  | "prefix_same"
  | "template_invalid"
  | "template_prefix"
  | "template_seq"
  | "template_year"
  | "number_repeat";

export class NumberingInputError extends Error {
  readonly code = "invalid" as const;
  readonly problem: NumberingProblem;
  readonly kind: SeriesKind | null;

  constructor(problem: NumberingProblem, kind: SeriesKind | null) {
    super(`the numbering is refused: ${problem}`);
    this.name = "NumberingInputError";
    this.problem = problem;
    this.kind = kind;
  }
}

export class NumberingDeniedError extends Error {
  readonly code = "denied" as const;

  constructor() {
    super("the Sales settings grant is required");
    this.name = "NumberingDeniedError";
  }
}

const TOKEN = /\{(?:prefix|year|seq|seq:[1-9])\}/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: numbers must not contain controls.
const CONTROL = /[\u0000-\u001F\u007F]/;

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/**
 * The text without leading and trailing whitespace: every character a
 * JavaScript \s matches, the nonbreaking and ideographic spaces included.
 * weft.document_trim() makes the same in the database.
 */
export function documentTrim(text: string): string {
  return text.trim();
}

/**
 * The key two prefixes or two numbers are compared by. It has one
 * definition, weft.document_key() in the database, and this asks it, so
 * core never compares by a key of its own.
 */
export async function documentKey(db: pg.Pool | pg.PoolClient, text: string): Promise<string> {
  const result = await db.query<{ key: string }>("select weft.document_key($1) as key", [text]);
  return result.rows[0]?.key ?? "";
}

/** The first rule a prefix breaks, or null. The prefix is compared trimmed. */
export function prefixProblem(prefix: string): NumberingProblem | null {
  const trimmed = documentTrim(prefix);
  if (trimmed === "") return "prefix_empty";
  if ([...trimmed].length > 16 || CONTROL.test(prefix) || /[{}]/.test(prefix)) {
    return "prefix_invalid";
  }
  return null;
}

/** The first rule a template breaks, or null. Every series here is yearly. */
export function templateProblem(template: string): NumberingProblem | null {
  if ([...template].length < 1 || [...template].length > 60 || CONTROL.test(template)) {
    return "template_invalid";
  }
  if (/[{}]/.test(template.replace(TOKEN, ""))) return "template_invalid";
  if (count(template, /\{prefix\}/g) !== 1) return "template_prefix";
  if (count(template, /\{seq(?::[1-9])?\}/g) !== 1) return "template_seq";
  if (count(template, /\{year\}/g) < 1) return "template_year";
  return null;
}

/**
 * Throws NumberingInputError for the first rule one series breaks. Whether
 * the two prefixes are the same is decided by the database alone
 * (weft.document_key()), and the save names it as prefix_same.
 */
export function checkNumbering(numbering: Numbering): Numbering {
  for (const series of [numbering.quote, numbering.order]) {
    const problem = prefixProblem(series.prefix) ?? templateProblem(series.template);
    if (problem) throw new NumberingInputError(problem, series.kind);
  }
  return {
    quote: { ...numbering.quote, prefix: documentTrim(numbering.quote.prefix) },
    order: { ...numbering.order, prefix: documentTrim(numbering.order.prefix) },
  };
}

/**
 * The number a valid series gives for one year and sequence. A sequence
 * longer than N digits is printed in full, never truncated.
 */
export function formatNumber(series: Omit<Series, "kind">, year: number, seq: number): string {
  const problem = prefixProblem(series.prefix) ?? templateProblem(series.template);
  if (problem) throw new NumberingInputError(problem, null);
  if (!Number.isInteger(year) || year < 1 || year > 9999 || !Number.isInteger(seq) || seq < 1) {
    throw new NumberingInputError("template_invalid", null);
  }
  const width = Number(series.template.match(/\{seq:([1-9])\}/)?.[1] ?? 0);
  const digits = String(seq).padStart(width, "0");
  const prefix = documentTrim(series.prefix);
  // Replacement callbacks, so a $ in a prefix is printed as typed.
  return series.template
    .replace(/\{seq(?::[1-9])?\}/, () => digits)
    .replaceAll("{year}", () => String(year).padStart(4, "0"))
    .replace("{prefix}", () => prefix);
}

function sqlConstraint(error: unknown): unknown {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  return typeof cause === "object" && cause !== null && "constraint" in cause
    ? cause.constraint
    : undefined;
}

function sqlCode(error: unknown): unknown {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  return typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
}

/**
 * Both series, defaults included, and the company-local year now. Null
 * without the Sales settings grant.
 */
export async function readNumbering(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<SavedNumbering | null> {
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{
        kind: SeriesKind;
        prefix: string;
        template: string;
        local_year: number;
      }>("select * from weft.document_series_for()");
      const quote = result.rows.find((row) => row.kind === "quote");
      const order = result.rows.find((row) => row.kind === "order");
      if (!quote || !order) return null;
      const series = (row: typeof quote): Series => ({
        kind: row.kind,
        prefix: row.prefix,
        template: row.template,
      });
      return { quote: series(quote), order: series(order), year: quote.local_year };
    });
  } catch (error) {
    if (sqlCode(error) === "42501") return null;
    throw error;
  }
}

/** Saves both series. Existing documents keep their numbers. Audited. */
export async function changeNumbering(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: {
    readonly quotePrefix: unknown;
    readonly quoteTemplate: unknown;
    readonly orderPrefix: unknown;
    readonly orderTemplate: unknown;
  },
): Promise<Numbering> {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const numbering = checkNumbering({
    quote: { kind: "quote", prefix: text(input.quotePrefix), template: text(input.quoteTemplate) },
    order: { kind: "order", prefix: text(input.orderPrefix), template: text(input.orderTemplate) },
  });
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: `${NUMBERING_CHANGED}@1`,
      target: { kind: "catalog", id: companyId },
      input: {
        quotePrefix: numbering.quote.prefix,
        quoteTemplate: numbering.quote.template,
        orderPrefix: numbering.order.prefix,
        orderTemplate: numbering.order.template,
      },
    });
  } catch (error) {
    const cause = error instanceof ActionFailedError ? error.cause : error;
    if (cause instanceof QuoteSalesOffError || error instanceof QuoteSalesOffError) {
      throw new QuoteSalesOffError();
    }
    const code = sqlCode(error);
    if (code === "55000") throw new QuoteSalesOffError();
    if (
      code === "42501" ||
      error instanceof ActionDeniedError ||
      cause instanceof ActionDeniedError
    )
      throw new NumberingDeniedError();
    const constraint = sqlConstraint(error);
    if (code === "23505") throw new NumberingInputError("number_repeat", null);
    if (constraint === "document_series_prefix_same") {
      throw new NumberingInputError("prefix_same", null);
    }
    if (constraint === "document_series_prefix") {
      throw new NumberingInputError("prefix_invalid", null);
    }
    if (code === "22023" || code === "23514") {
      throw new NumberingInputError("template_invalid", null);
    }
    throw error;
  }
  return numbering;
}
