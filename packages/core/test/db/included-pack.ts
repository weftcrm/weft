// SPDX-License-Identifier: AGPL-3.0-only
// A synthetic pack for the database and MCP suites. Kept outside the release.

import type pg from "pg";
import { asViewer } from "../../src/contacts.ts";
import { installPlugin, type PersonActor } from "../../src/index.ts";
export function fyDocument(rate: number, validFrom: string) {
  return {
    schema: "tax.regime@1",
    purpose: "tax-regime",
    path: "regime.json",
    regime_id: "fy",
    mark: "none",
    currency: "EUR",
    rounding: "half_up",
    categories: [{ id: "ordinary", label: { en: "Ordinary", it: "Ordinaria" } }],
    rates: [{ category: "ordinary", rate_bps: rate, valid_from: validFrom, valid_to: null }],
    line_fields: [],
    document_fields: [],
    legal_notes: [{ en: "Fixture regime.", it: "Regime di prova." }],
  };
}

const FY_CARD = JSON.stringify({
  format: 2,
  id: "com.example.tax-fy",
  version: "0.1.0",
  publisher: "example",
  engines: { weft: ">=0.1.0 <1.0.0" },
  requiresCapabilities: {},
  providesCapabilities: { "tax.regime": "1" },
  data: { grants: [], export: false, search: [] },
  actions: [],
});
export const included = {
  ...fyDocument(500, "2000-01-01"),
  mark: "unverified",
  mode: "included_only",
  categories: [],
  rates: [],
};

export async function installIncluded(business: pg.Pool, company: string, owner: PersonActor) {
  await installPlugin(business, company, owner, FY_CARD);
  const saved = await asViewer(business, company, owner, (c) =>
    c.query("select weft.tax_regime_store($1,$2::jsonb) as answer", [
      "com.example.tax-fy",
      JSON.stringify(included),
    ]),
  );
  if (saved.rows[0]?.answer !== "stored") throw Error("missing fixture regime");
}
