// SPDX-License-Identifier: AGPL-3.0-only

/** Internal test server only. Read at request time so all installs use the same build. */
export function salesAcceptanceEnabled(): boolean {
  return process.env.WEFT_SALES_ACCEPTANCE === "1";
}
