// SPDX-License-Identifier: AGPL-3.0-only
// When a change on a line or on the document takes the total of a quote to zero. The page asks for
// the confirmation there. The database decides: this only lets a person answer before the save.
import type { QuoteDocument } from "@weft/core";

type Line = QuoteDocument["lines"][number];

/** The discount of a line: in percent, or in the currency. */
export interface LineDiscount {
  readonly discountBps: number;
  readonly discountMinor?: string | undefined;
}

/** An amount after a discount in percent, half a cent up, as the database rounds it. */
export const lessPercent = (amount: bigint, bps: bigint): bigint =>
  (amount * (10_000n - bps) + 5_000n) / 10_000n;

/** The price of a line times its quantity, less its discount. */
export const lineAmount = (
  unit: bigint,
  quantity: number,
  { discountBps, discountMinor }: LineDiscount,
): bigint => lessPercent(unit * BigInt(quantity), BigInt(discountBps)) - BigInt(discountMinor ?? 0);

const amountOf = ({ money, quantity }: Line): bigint =>
  money ? lineAmount(BigInt(money.unitMinor), quantity, money) : 0n;

/** What a discount on the document is taken from: the total with VAT, or the prices as they are. */
export function documentBase({ lines, tax, totals }: QuoteDocument): bigint {
  if (tax?.rule !== "before_tax") return totals?.grossMinor ?? 0n;
  return lines.reduce((sum, line) => sum + amountOf(line), 0n);
}

/**
 * The amount of a line, after its discount, that leaves a total of zero. Undefined when no amount
 * does, or when the total is zero already.
 */
export function zeroLeft(document: QuoteDocument, id: string): bigint | undefined {
  const { lines, tax, totals, discountMinor } = document;
  const money = lines.find((line) => line.id === id)?.money;
  if (!money || !totals || totals.payableMinor === 0n) return undefined;
  const before = tax?.rule === "before_tax";
  const others = lines
    .filter((line) => line.id !== id)
    .reduce(
      (sum, line) => sum + (before ? amountOf(line) : BigInt(line.money?.grossMinor ?? 0)),
      0n,
    );
  const left = BigInt(discountMinor ?? 0) - others;
  if (left < 0n) return undefined;
  if (before || money.vatIncluded) return left;
  // The price is without VAT and the discount of the document is taken with VAT.
  const rate = BigInt(money.rateBps);
  const net = (left * 10_000n + (10_000n + rate) / 2n) / (10_000n + rate);
  return net + (net * rate + 5_000n) / 10_000n === left ? net : undefined;
}
