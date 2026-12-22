// SPDX-License-Identifier: AGPL-3.0-only
export interface NormalizedPhone {
  e164: string;
  country: string;
  callingCode: string;
  last4: string;
}

// Prefix-to-ISO-3166-1 alpha-2 table sorted longest prefix first so 3-digit
// codes (e.g. +378 San Marino) match before 2-digit codes (e.g. +39 Italy).
const CALLING_PREFIXES: readonly (readonly [string, string])[] = [
  ["378", "SM"],
  ["376", "AD"],
  ["377", "MC"],
  ["351", "PT"],
  ["352", "LU"],
  ["353", "IE"],
  ["356", "MT"],
  ["357", "CY"],
  ["358", "FI"],
  ["359", "BG"],
  ["370", "LT"],
  ["371", "LV"],
  ["372", "EE"],
  ["385", "HR"],
  ["386", "SI"],
  ["420", "CZ"],
  ["421", "SK"],
  ["423", "LI"],
  ["30", "GR"],
  ["31", "NL"],
  ["32", "BE"],
  ["33", "FR"],
  ["34", "ES"],
  ["36", "HU"],
  ["39", "IT"],
  ["40", "RO"],
  ["41", "CH"],
  ["43", "AT"],
  ["44", "GB"],
  ["45", "DK"],
  ["46", "SE"],
  ["47", "NO"],
  ["48", "PL"],
  ["49", "DE"],
];

export const KNOWN_COUNTRIES: ReadonlySet<string> = new Set(CALLING_PREFIXES.map(([, iso]) => iso));

/**
 * Strictly normalize a phone number to E.164 (+<digits>, 7..15 digits)
 * and identify its country code. Refuses malformed or unmapped numbers.
 */
export function normalizeSmsPhone(raw: unknown): NormalizedPhone | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32 || /\(\s*0\s*\)/.test(trimmed)) return null;
  if (!/^[+0-9\s().-]+$/.test(trimmed)) return null;
  let compact = trimmed.replace(/[\s().-]/g, "");
  if (compact.startsWith("00")) compact = "+" + compact.slice(2);
  if (!/^\+[1-9][0-9]{6,14}$/.test(compact)) return null;
  const digits = compact.slice(1);
  for (const [prefix, country] of CALLING_PREFIXES) {
    if (digits.startsWith(prefix) && digits.length >= prefix.length + 4) {
      // Keep Italy's significant fixed-line zero. Fail closed on trunk prefixes.
      if (digits[prefix.length] === "0" && country !== "IT") return null;
      return {
        e164: compact,
        country,
        callingCode: prefix,
        last4: digits.slice(-4),
      };
    }
  }
  return null;
}

export function normalizeAllowedCountries(raw: readonly string[]): string[] | null {
  const out = new Set<string>();
  for (const item of raw) {
    const code = item.trim().toUpperCase();
    if (!code) continue;
    if (!KNOWN_COUNTRIES.has(code)) return null;
    out.add(code);
  }
  return [...out].sort();
}
