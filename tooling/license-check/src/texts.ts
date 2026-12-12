// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";

/** Whitespace-insensitive SHA-256 of the canonical licence texts kept in this repository. */
const CANONICAL_SHA256: Record<string, string> = {
  // GNU AGPL-3.0, the official text (gnu.org/licenses/agpl-3.0.txt).
  "AGPL-3.0-only": "2cd0fb7883a3b3553dedbb0bad171646d46f51e2642951aae7c59cb5cec86c46",
  // Creative Commons CC0 1.0 Universal legal code (legalcode.txt).
  "CC0-1.0": "05d9f1a0af61535887a399e161c9d14d1f898043b61d05fe4854ed8c6460179c",
  // Unicode License v3 (unicode.org/license.txt), excluding the copyright line.
  "Unicode-3.0": "5c5512ba03776ada54bf42f20e2310191338dc5ee895b2042be9a4105b5c6998",
};

const MIT_BODY = `MIT License
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(normalizeText(text)).digest("hex");
}

/** Licence ids whose full text this checker can verify. */
export function hasCanonicalText(license: string): boolean {
  return license === "MIT" || license in CANONICAL_SHA256;
}

/**
 * Checks a LICENSE file against the canonical text of a licence. Returns a reason when it does
 * not match, undefined when it does. MIT must carry exactly one non-empty copyright line.
 */
export function verifyLicenseText(license: string, text: string): string | undefined {
  if (license === "MIT") {
    const lines = text.split("\n");
    const copyright = lines.filter((line) => /^\s*Copyright\b/i.test(line));
    if (copyright.length !== 1 || normalizeText(copyright[0] ?? "").length <= "Copyright".length) {
      return "MIT licence text needs exactly one copyright line";
    }
    const body = lines.filter((line) => !/^\s*Copyright\b/i.test(line)).join("\n");
    return normalizeText(body) === normalizeText(MIT_BODY)
      ? undefined
      : "text is not the canonical MIT licence";
  }
  if (license === "Unicode-3.0") {
    const lines = text.split("\n");
    const isCopyright = (line: string) =>
      /^Copyright © \d{4}(?:-\d{4})? Unicode, Inc\.$/.test(normalizeText(line));
    if (lines.filter(isCopyright).length !== 1) {
      return "Unicode-3.0 licence text needs exactly one Unicode, Inc. copyright line";
    }
    text = lines.filter((line) => !isCopyright(line)).join("\n");
  }
  const expected = CANONICAL_SHA256[license];
  if (!expected) return `no canonical text known for ${license}`;
  return sha256(text) === expected ? undefined : `text is not the canonical ${license} licence`;
}

/** GNU copyleft licence titles; their presence in a licence file of a dependency is disqualifying. */
export const GNU_COPYLEFT_TITLE =
  /GNU (AFFERO |LESSER |LIBRARY )?GENERAL PUBLIC LICENSE|GNU AFFERO GPL/i;
