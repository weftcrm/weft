// SPDX-License-Identifier: AGPL-3.0-only
// Generic tax arithmetic. The numbers come from the selected pack. This module
// names no country and never uses a floating-point amount.

/** Largest amount, in minor units, a price or a line may hold. One past it is refused. */
export const MONEY_CAP = 999_999_999_999n;
/** Largest rate in basis points (100% ). One past it is refused. */
export const RATE_CAP = 10_000;

export interface TaxLineInput {
  readonly amountMinor: bigint;
  readonly vatIncluded: boolean;
  readonly rateBps: number;
  readonly rounding: string;
}

export type TaxLineResult =
  | {
      readonly ok: true;
      readonly netMinor: bigint;
      readonly vatMinor: bigint;
      readonly grossMinor: bigint;
    }
  | { readonly ok: false; readonly code: "invalid" };

export interface RegimeRate {
  readonly category: string;
  readonly rate_bps: number;
  readonly valid_from: string;
  readonly valid_to: string | null;
}

export interface RegimeDocument {
  readonly rounding: string;
  readonly rates: readonly RegimeRate[];
}

/** Half up for a non-negative numerator and a positive denominator. Null when it is not defined. */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint | null {
  if (denominator <= 0n || numerator < 0n) return null;
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder * 2n >= denominator) return quotient + 1n;
  return quotient;
}

/**
 * VAT from pack data. Inclusive: the amount is the gross. Exclusive: the amount
 * is the net. Never throws. A rate, a rounding rule or an amount outside the
 * limit answers `{ ok: false }`.
 */
export function taxLine(input: TaxLineInput): TaxLineResult {
  try {
    if (input.rounding !== "half_up") return { ok: false, code: "invalid" };
    if (
      typeof input.rateBps !== "number" ||
      !Number.isInteger(input.rateBps) ||
      input.rateBps < 0 ||
      input.rateBps > RATE_CAP
    ) {
      return { ok: false, code: "invalid" };
    }
    if (
      typeof input.amountMinor !== "bigint" ||
      input.amountMinor < 0n ||
      input.amountMinor > MONEY_CAP
    ) {
      return { ok: false, code: "invalid" };
    }
    const rate = BigInt(input.rateBps);
    if (input.vatIncluded) {
      const net = divRoundHalfUp(input.amountMinor * 10_000n, 10_000n + rate);
      if (net === null) return { ok: false, code: "invalid" };
      return {
        ok: true,
        netMinor: net,
        vatMinor: input.amountMinor - net,
        grossMinor: input.amountMinor,
      };
    }
    const vat = divRoundHalfUp(input.amountMinor * rate, 10_000n);
    if (vat === null) return { ok: false, code: "invalid" };
    return {
      ok: true,
      netMinor: input.amountMinor,
      vatMinor: vat,
      grossMinor: input.amountMinor + vat,
    };
  } catch {
    return { ok: false, code: "invalid" };
  }
}

/**
 * The rate in basis points that covers `onDate` (`YYYY-MM-DD`) for `category`.
 * When several ranges cover the day, the latest `valid_from` wins. Null when
 * none does. The date is the caller's validity input for a pure test; the
 * database line uses the statement clock and takes no timestamp.
 */
export function rateBpsAt(
  document: RegimeDocument,
  category: string,
  onDate: string,
): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(onDate)) return null;
  let best: { readonly from: string; readonly rate: number } | null = null;
  for (const rate of document.rates) {
    if (rate.category !== category) continue;
    if (rate.valid_from > onDate) continue;
    if (rate.valid_to !== null && rate.valid_to < onDate) continue;
    if (best === null || rate.valid_from > best.from) {
      best = { from: rate.valid_from, rate: rate.rate_bps };
    }
  }
  return best?.rate ?? null;
}
