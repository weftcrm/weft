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
const supplied = "weft.supplier_context(weft.quotes,jsonb)";
const current = "weft.supplier_current(weft.plugin_documents)";
const open = "weft.supplier_open(weft.plugin_documents)";
const linkPage = "weft.quote_share_preview(uuid,bytea)";
const issueLink = "weft.quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)";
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
const MADE =
  "makes a supplier document only from a standing check, for an approved supplier and a checked line";
const GIVEN =
  "gives an issued document to a supplier with the link of today, and only the last link works";
const OLD = "says that an old document is no longer current, also through a link that was given";
const KEPT =
  "replaces the document of a line for the same supplier, and a new check for production keeps it";
const APPROVED =
  "issues no preview made before a change of the approval, and keeps what was issued";
const USED = "keeps a check with an issued supplier document, and lets the shop check again";
const SHOWN = "shows and gives a supplier document only to who may update the order";
const SUPPLIED =
  "exports the supplier documents of a person, and removes their links with the rights of that person";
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
    "case when d.options ?| array['check','shopLine']",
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
  // The supplier document of a checked line (0167).
  supplierCode: mutant(
    MADE,
    "code",
    supplied,
    "((weft.quote_share_settings_row()).document_settings->'suppliers' ? (opts->>'supplier')) is not true",
    "false",
  ),
  supplierRight: mutant(MADE, "reader", supplied, "not weft.shop_allowed(q)", "false"),
  supplierCheck: mutant(
    MADE,
    "other check",
    supplied,
    "c.id::text is distinct from opts->>'shopCheck'",
    "false",
  ),
  supplierLine: mutant(MADE, "line without data", supplied, "if l is null then", "if false then"),
  oneLink: mutant(GIVEN, "both", issueLink, "and document_id is not distinct from doc", ""),
  outdated: mutant(OLD, "old link", current, "c.revision_id=(o.r).id", "true"),
  otherCode: mutant(
    OLD,
    "another code",
    linkPage,
    "and a.link_hash=p_hash\n        and a.revoked_at is null and a.expires_at>clock_timestamp()",
    "and a.revoked_at is null and a.expires_at>clock_timestamp()",
  ),
  expiredLink: mutant(
    OLD,
    "expired",
    linkPage,
    "and a.expires_at>clock_timestamp() and not weft.supplier_current(d)",
    "and not weft.supplier_current(d)",
  ),
  closedLink: mutant(
    OLD,
    "old link",
    "weft.document_close()",
    "and document_id is null returning",
    "returning",
  ),
  newer: mutant(
    KEPT,
    "a newer one",
    "weft.supplier_issued(uuid,text,text)",
    "order by d.issued_at desc",
    "order by d.issued_at",
  ),
  ownSupplier: mutant(
    KEPT,
    "another supplier",
    "weft.supplier_issued(uuid,text,text)",
    "and d.options->>'supplier'=p_supplier",
    "",
  ),
  version: mutant(
    APPROVED,
    "issued",
    open,
    "(weft.shop_card()).context_revision::text=d.evidence->>'generation'",
    "true",
  ),
  codeWithdrawn: mutant(
    APPROVED,
    "code not approved",
    open,
    "(weft.quote_share_settings_row()).document_settings->'suppliers' ? (d.options->>'supplier')",
    "true",
  ),
  usedCheck: mutant(
    USED,
    "kept",
    write,
    "if weft.shop_used(standing.id) then",
    "if (weft.shop_sheet(standing.id)).id is not null then",
  ),
  usedByHand: mutant(USED, "by hand", fixed, "or weft.shop_used(old.id)", ""),
  closedPreview: mutant(
    USED,
    "preview",
    write,
    "in (options->>'check',options->>'shopCheck')",
    "in (options->>'check')",
  ),
  supplierReader: mutant(
    SHOWN,
    "colleague",
    readable,
    "d.options ?| array['check','shopLine']",
    "d.options ? 'check'",
  ),
  linkReader: mutant(
    SHOWN,
    "file of the link",
    "weft.share_open(uuid,weft.quote_shares)",
    "weft.quote_accept_allowed(s.quote_id)",
    "true",
  ),
  onlyOpen: mutant(
    SHOWN,
    "production sheet",
    issueLink,
    "weft.supplier_open(d) is not true",
    "false",
  ),
  supplierExport: mutant(
    SUPPLIED,
    "documents",
    "weft.person_request(uuid,text)",
    "d.quote_id=any(quote_ids) and d.issued_at is not null and d.options ? 'shopLine'",
    "d.issued_at is not null and d.options ? 'shopLine'",
  ),
  waitingRights: mutant(
    SUPPLIED,
    "a request on a merged contact",
    open,
    "where weft.rights_pending(t))",
    "where false)",
  ),
  "cancel-papers": mutant(
    "asks to confirm the cancellation again when a supplier got another document or link",
    "a link",
    "weft.order_cancel_state(uuid,weft.quotes)",
    "from weft.order_supplier_papers(q.id) p",
    "from weft.order_supplier_papers(q.id) p where false",
  ),
};
