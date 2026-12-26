// SPDX-License-Identifier: AGPL-3.0-only
// MUTANT_SUITE=tax-included scripts/record-mutants.sh
import { mutant } from "./record-permission.mutants.ts";

const PRICE = "keeps an included price without inventing a rate";
const LIST = "refuses a list without tax from a file, a form and an old catalogue";
const TOTAL = "discounts and rounds the gross, with no tax in the print, signature or export";
const SHARE = "shares a fixed discount across included lines and undoes a price after switching";
const AMOUNTS = "weft.document_amounts(jsonb)";
export const INCLUDED_MUTANTS = {
  arrays: mutant(
    "admits only empty arrays for included prices in both validators",
    "invalid pack",
    "weft.tax_regime_problem(jsonb)",
    "then n<>0 else n < 1 or n > 32",
    "then false else n < 1 or n > 32",
  ),
  preview: mutant(
    PRICE,
    "net preview",
    "weft.tax_line(bigint,boolean,text)",
    "case when p_vat_included then 'ready'",
    "case when true then 'ready'",
  ),
  split: mutant(
    PRICE,
    "whole split",
    "weft.line_regime()",
    "if included <>",
    "if false and included <>",
  ),
  unpriced: mutant(
    "rejects a tax category even on an unpriced note and its history",
    "unpriced history",
    "weft.line_regime()",
    "if included <>",
    "if new.unit_minor is not null and included <>",
  ),
  flag: mutant(
    PRICE,
    "included flag",
    "constraint weft.quote_lines quote_line_money",
    "AND vat_included AND",
    "AND true AND",
  ),
  list: mutant(LIST, "new list", "weft.list_regime()", "if exists(", "if false and exists("),
  excluded: mutant(
    LIST,
    "old list",
    "weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer,bigint)",
    "if p_included is not true",
    "if false",
  ),
  rounding: mutant(
    TOTAL,
    "payable",
    AMOUNTS,
    "(gross-off-cut)::text,'roundingMinor',cut::text,'rates'",
    "(gross-off)::text,'roundingMinor',cut::text,'rates'",
  ),
  export: mutant(
    TOTAL,
    "export",
    "weft.person_request(uuid,text)",
    "{category,rate_bps,net_minor,vat_minor}",
    "{category,rate_bps,net_minor}",
  ),
  allocation: mutant(
    SHARE,
    "parts",
    AMOUNTS,
    "to_jsonb((amounts[i]-parts[i])::text)",
    "to_jsonb(amounts[i]::text)",
  ),
  revision: mutant(
    SHARE,
    "no guessed category",
    "weft.quote_revise(uuid,uuid,uuid)",
    "if found_quote.tax_snapshot",
    "if false and found_quote.tax_snapshot",
  ),
  order: mutant(
    "allows removals across modes and refuses additions",
    "mixed order",
    "weft.order_amend(jsonb,jsonb,jsonb,uuid)",
    "if coalesce(p_doc#>>'{tax,mode}'",
    "if false and coalesce(p_doc#>>'{tax,mode}'",
  ),
};
