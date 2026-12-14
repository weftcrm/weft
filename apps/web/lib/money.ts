// SPDX-License-Identifier: AGPL-3.0-only
// Human euros in, integer cents out. No floating point.

const EUROS = /^(\d{1,12})(?:[.,](\d{1,2}))?$/;
const CAP = 999_999_999_999n;

/** "120" is 12000 cents. "98,36" and "98.36" are 9836 cents. Null when it does not fit. */
export function parseEuros(raw: string): bigint | null {
  const match = EUROS.exec(raw.trim());
  if (!match) return null;
  const whole = BigInt(match[1] ?? "0");
  const frac = (match[2] ?? "").padEnd(2, "0");
  const cents = whole * 100n + BigInt(frac === "" ? "0" : frac);
  if (cents > CAP) return null;
  return cents;
}

/** Cents drawn for the person's language. Italian uses a comma. */
export function formatMinor(minor: bigint, locale: string): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, "0");
  const separator = locale === "it" ? "," : ".";
  return `${negative ? "-" : ""}${whole.toString()}${separator}${frac}`;
}
