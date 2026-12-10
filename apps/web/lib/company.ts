// SPDX-License-Identifier: AGPL-3.0-only
// The company this instance serves. v1 holds exactly one company per database,
// and row-level security shows a company's rows only to a transaction that names
// it, so the app is told which one: WEFT_COMPANY_ID, its uuid. It is not a secret.
// Pages that read company data before anyone signs in (the status page) use it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The company id from WEFT_COMPANY_ID, or undefined when it is missing or not a uuid. */
export function instanceCompanyId(): string | undefined {
  const id = process.env.WEFT_COMPANY_ID?.trim();
  return id !== undefined && UUID.test(id) ? id : undefined;
}
