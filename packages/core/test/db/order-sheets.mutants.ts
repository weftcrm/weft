// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the check of the shop and of the production sheet: one for each guard.
// MUTANT_SUITE=order-sheets scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const standing = "weft.shop_check(weft.quotes,weft.order_revisions)";
const allowed = "weft.shop_allowed(weft.quotes)";
const view = "weft.shop_view(weft.quotes)";
const write = "weft.shop_check_write(uuid,weft.quotes,text,jsonb)";
const source = "weft.shop_context(weft.quotes,jsonb)";
const card = "weft.shop_card()";
const fixed = "weft.shop_check_fixed()";
const api = "weft.plugin_document(text,uuid,jsonb,bytea)";
const customer = "weft.document_context(uuid,weft.quotes,jsonb)";
const readable = "weft.document_readable(uuid,uuid,weft.plugin_documents)";

const CUSTOMER =
  "gives the document of the customer the checked data of the line, with the parts filled later";
const FISCAL =
  "lets who may update the order fill the tax identifiers, and nobody who only reads it";
const READY = "checks an order only after the signature and with every side complete";
const RIGHTS = "shows the check and the sheets only to who may update the order";
const PRINTED =
  "prints numbers, units and notes by side, and names the lines that it does not cover";
const WITHDRAWN = "withdraws a check until the sheet is issued, and closes its preview";
const CHANGED = "takes the check away with a change of the order, and keeps the old sheet readable";
const DIGEST = "takes the check away when the checked data change under the same revision";
const VERSION = "makes a second version of the same order only from a new check";
const TOGETHER = "saves one check and one sheet when two people act at the same moment";
const ENDED = "keeps the sheet of an order that ended, and issues no other";
const NOTES = "refuses a note that no sheet can hold";
const OFF = "offers nothing while Sales or the plugin is off, and still opens what was issued";
const OTHER = "refuses a sheet when the plugin chosen after the check has none of the lines";
const FIXED = "never changes a check after its sheet, not even by hand";
const EXPORT = "exports the checks of a person, and the order stops the erasure of that person";

export const ORDER_SHEET_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  customerData: mutant(CUSTOMER, "signed", customer, "if checked<>'[]'", "if false"),
  // The right itself has its mutant in the older suite (fiscal_owner in document.mutants.ts).
  fiscalSeller: mutant(FISCAL, "labels", api, "or weft.completion_allowed(q.id) is true", ""),
  openPart: mutant(READY, "open part", write, "perform weft.production_ready(q.id);", "perform 1;"),
  oldPage: mutant(
    READY,
    "old page",
    write,
    "p_options->>'revision' is distinct from ord.id::text",
    "false",
  ),
  viewRight: mutant(RIGHTS, "reader", view, "weft.quote_accept_allowed(q.id) is not true", "false"),
  listRight: mutant(
    RIGHTS,
    "not listed",
    readable,
    "weft.quote_accept_allowed(d.quote_id)",
    "true",
  ),
  assigned: mutant(
    RIGHTS,
    "colleague",
    readable,
    "case when d.options ? 'check'",
    "case when false",
  ),
  writeRight: mutant(RIGHTS, "no check", allowed, "weft.completion_allowed(q.id) is true", "true"),
  kept: mutant(PRINTED, "kept", api, "case when ctx ? 'shop'", "case when false"),
  withdrawn: mutant(WITHDRAWN, "withdrawn", standing, "c.withdrawn_at is null", "true"),
  otherId: mutant(
    WITHDRAWN,
    "id",
    write,
    "standing.id::text is distinct from p_options->>'id'",
    "false",
  ),
  emptied: mutant(WITHDRAWN, "emptied", write, "and c.notes<>'[]'", "and false"),
  issuedCheck: mutant(
    WITHDRAWN,
    "issued",
    write,
    "standing.id is null or sheet is not null",
    "standing.id is null",
  ),
  revision: mutant(CHANGED, "fallen", standing, "c.revision_id=ord.id", "true"),
  digest: mutant(
    DIGEST,
    "digest",
    standing,
    "and c.seen=sha256",
    "and c.seen is distinct from sha256",
  ),
  oneSheet: mutant(
    VERSION,
    "one sheet for a check",
    source,
    "(weft.shop_sheet(c.id)).id is not null",
    "false",
  ),
  after: mutant(
    VERSION,
    "old page",
    write,
    "p_options->>'after' is distinct from standing.id::text",
    "false",
  ),
  twoChecks: mutant(
    TOGETHER,
    "checks",
    write,
    "(standing.id is not null and sheet is null)\n    or p_options->>'after' is distinct from standing.id::text",
    "false",
  ),
  emptyOrder: mutant(ENDED, "no lines", view, "or jsonb_array_length(ord.document->'lines')=0", ""),
  cancelled: mutant(ENDED, "cancelled", allowed, "q.status='accepted'", "true"),
  noteLine: mutant(NOTES, "note", write, "where l->>'line'=n->>'line' and", "where"),
  noteTwice: mutant(
    NOTES,
    "twice",
    write,
    "count(*)<>count(distinct (n->>'line',n->>'part'))",
    "false",
  ),
  approval: mutant(
    OFF,
    "not approved again",
    card,
    "p.context_revision::text=s.config->>'generation' and",
    "",
  ),
  otherPlugin: mutant(OTHER, "no sheet", source, "mine='[]'", "false"),
  noDelete: mutant(FIXED, "delete", fixed, "tg_op='DELETE' or", ""),
  afterSheet: mutant(
    FIXED,
    "after the sheet",
    fixed,
    "(weft.shop_sheet(old.id)).id is not null or",
    "",
  ),
  exported: mutant(
    EXPORT,
    "export",
    "weft.person_request(uuid,text)",
    "c.quote_id=any(quote_ids) order by c.checked_at",
    "true order by c.checked_at",
  ),
};
