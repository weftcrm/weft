// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the access to what a confirmed sheet leaves behind (0129).
// MUTANT_SUITE=sheet-access scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const rule = "weft.sheets_open(uuid,uuid,uuid[],uuid[])";
const share = "weft.share_open(uuid,weft.quote_shares)";
const fact = "weft.fact_source_open(uuid,weft.audit_facts)";
const api = "weft.plugin_document(text,uuid,jsonb,bytea)";
const flow = "weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)";
const visible = "weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)";

const sheets = "weft.sheets_open(viewer,q.contact_id,f.purchase_people||f.subject_id,array[f.id])";

const FILES = "keeps the supplier PDF of an owner flow out of the contact's files";
const OPEN = "leaves the supplier PDF of an open flow to whoever may open its sheet";
const HISTORY = "asks for the access of the sheet in the history of its PDF";
const OLD = "shows a fact written without the id of its file to the owner only";
const LIST = "lists the documents of a quote with the access of the reader";
const SURVEY = "hides the confirmation of an owner sheet in the contact's history";
const SOURCE = "refuses the sheet of an owner flow to an open flow, also for the owner";
const CHECK = "keeps an open flow, its sources and its history as they were";
const REPEAT = "answers a repeated id of a hidden sheet as an unknown one";
const PAGE = "tells an open page when a document may no longer be read";

export const MUTANTS: Readonly<Record<string, RecordMutant>> = {
  file: mutant(
    FILES,
    "seller files",
    "weft.asset_visible(uuid)",
    "weft.share_open(viewer,s) is not true",
    "false",
  ),
  owner: mutant(FILES, "seller files", rule, "h.target->>'access'='owner'", "false"),
  owner_reads: mutant(FILES, "owner files", rule, "weft.record_web_owner(viewer) or", ""),
  own_sheet: mutant(FILES, "replaced sheet", share, "h.generation=s.generation or", ""),
  current_sheet: mutant(OPEN, "reserved later", share, "or h.purchase_current", ""),
  people: mutant(
    LIST,
    "pair list",
    rule,
    "weft.flow_person_ok(viewer,anchor,x) is not true",
    "false",
  ),
  bound: mutant(
    LIST,
    "reserved list",
    api,
    `=q.id::text\n        and ${sheets}`,
    "=q.id::text and true",
  ),
  lines: mutant(
    LIST,
    "reserved list",
    api,
    `config->>'generation'\n          and ${sheets}`,
    "config->>'generation' and true",
  ),
  links: mutant(LIST, "reserved list", api, "and weft.share_open(viewer,s)", ""),
  ordinary: mutant(LIST, "ordinary link", "weft.quote_share_for(uuid)", "and line_id is null", ""),
  history: mutant(HISTORY, "seller contact", visible, "and weft.fact_source_open(p_person,f)", ""),
  history_file: mutant(HISTORY, "seller contact", fact, "'core.asset.linked',", ""),
  history_issued: mutant(HISTORY, "clerk issued", fact, "'core.quote.share_issued',", ""),
  history_revoked: mutant(HISTORY, "clerk revoked", fact, ",'core.quote.share_revoked'", ""),
  history_owner: mutant(
    HISTORY,
    "owner quote",
    fact,
    "or weft.record_web_owner(viewer) then",
    "then",
  ),
  file_id: mutant(HISTORY, "seller contact", "weft.asset_trace(uuid,text)", "'share',", "'lost',"),
  old: mutant(
    OLD,
    "old file",
    fact,
    "if body is null then return false",
    "if body is null then return true",
  ),
  survey: mutant(
    SURVEY,
    "seller survey",
    fact,
    "return weft.sheets_open(viewer,h.subject_id,array[h.subject_id],array[h.id]) is true",
    "return true",
  ),
  number: mutant(SURVEY, "seller survey", fact, "'core.plugin.number.assigned',", ""),
  source: mutant(
    SOURCE,
    "owner sheet",
    "weft.flow_source_before_purpose(uuid,weft.plugins,uuid,jsonb,uuid)",
    "block->>'access'='owner' and",
    "",
  ),
  source_access: mutant(
    SOURCE,
    "owner options",
    flow,
    "b||jsonb_build_object('access',spec->'access'),s.id)",
    'b||\'{"access":"owner"}\',s.id)',
  ),
  record_check: mutant(
    CHECK,
    "record check",
    flow,
    "case when target_key->>'phase'='check'",
    "case when false",
  ),
  repeated: mutant(REPEAT, "hidden id", flow, "if found and prior.actor<>viewer", "if false"),
  repeated_receipt: mutant(
    REPEAT,
    "same receipt",
    flow,
    "request_key:=md5(request_key::text||viewer::text)::uuid;",
    "request_key:=gen_random_uuid();",
  ),
  page: mutant(
    PAGE,
    "preview of another person",
    api,
    "(p_mode='check' and actor=viewer)",
    "p_mode='check'",
  ),
  page_access: mutant(
    PAGE,
    "preview after the move",
    api,
    "if weft.document_readable(viewer,q.contact_id,d) is not true",
    "if false",
  ),
  locks: mutant(
    "takes the team lock before it writes the acceptance of a weaker erasure",
    "lock order",
    "weft.accept_weaker_erasure(text)",
    "perform weft.lock_team(weft.require_company());",
    "",
  ),
};
