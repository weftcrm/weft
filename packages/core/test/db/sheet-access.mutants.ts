// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the access to what a confirmed sheet leaves behind (0134).
// MUTANT_SUITE=sheet-access scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const rule = "weft.sheets_open(uuid,uuid,uuid[],uuid[])";
const one = "weft.sheet_row_open(uuid,weft.plugin_sheets)";
const share = "weft.share_open(uuid,weft.quote_shares)";
const fact = "weft.fact_source_open(uuid,weft.audit_facts)";
const api = "weft.plugin_document(text,uuid,jsonb,bytea)";
const flow = "weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)";
const sheet = "weft.sheet_open(uuid,weft.plugin_sheets)";
const reader = "weft.record_history_for_s20(text,uuid,uuid)";
const person = "weft.person_request(uuid,text)";
const visible = "weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)";

const sheets = "weft.sheet_open(viewer,f)";

const FILES = "keeps the supplier PDF of an owner flow out of the contact's files";
const OPEN = "leaves the supplier PDF of an open flow to whoever may open its sheet";
const HISTORY = "asks for the access of the sheet in the history of its PDF";
const OLD = "shows a fact written without the id of its file to the owner only";
const LIST = "lists the documents of a quote with the access of the reader";
const SURVEY = "hides the confirmation of an owner sheet in the contact's history";
const SOURCE = "refuses the sheet of an owner flow to an open flow, also for the owner";
const CHECK = "keeps an open flow, its sources and its history as they were";
const PAIR = "closes the history of a document for two people to whoever lost one of them";
const EXPORT = "exports the links of the documents that the reader may open";
const ROLE = "reads the role once, before it looks for the source of old facts";
const CATALOG = "refuses an owner-only record type to an open flow, also for the owner";
const PEOPLE = "asks for every person of a sheet in the history of its confirmation";
const AUTHOR = "answers the author of a sheet that they can no longer open as anybody else";
const REPEAT = "answers a repeated id of a hidden sheet as an unknown one";
const TABLE = "gives the same answer in every reader for each right that is taken away";
const KEPT = "keeps the older rows of the owner out of an open flow";
const COPY = "asks for the present access in the history of a restored copy";

const WAITS =
  "prepares no supplier PDF of a line with an open part, and closes the page that shows one";

export const SHEET_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  file: mutant(
    FILES,
    "seller files",
    "weft.asset_visible(uuid)",
    "weft.share_open(viewer,s) is not true",
    "false",
  ),
  owner: mutant(
    FILES,
    "seller files",
    one,
    "h.target->>'access' is distinct from 'owner' or",
    "true or",
  ),
  owner_reads: mutant(FILES, "owner files", one, "or weft.record_web_owner(viewer)", ""),
  no_sheet: mutant(OPEN, "no sheet", rule, "cardinality(sheets)>0 or", "true or"),
  quote_title: mutant(TABLE, "readers", one, "'{title}'", "'{lines}'"),
  quote_lines: mutant(TABLE, "readers", one, "'{lines}'", "'{title}'"),
  archive: mutant(
    TABLE,
    "readers",
    "weft.sheet_archive(uuid,uuid)",
    "and weft.sheet_row_open(viewer,s)",
    "",
  ),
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
  bound_people: mutant(
    TABLE,
    "readers",
    api,
    `=q.id::text\n        and ${sheets}`,
    "=q.id::text and weft.sheets_open(viewer,q.contact_id,f.purchase_people||f.subject_id,array[f.id])",
  ),
  links: mutant(LIST, "reserved list", api, "and weft.share_open(viewer,s)", ""),
  ordinary: mutant(LIST, "ordinary link", "weft.quote_share_for(uuid)", "and line_id is null", ""),
  history: mutant(HISTORY, "seller contact", visible, "and weft.fact_source_open(p_person,f)", ""),
  history_file: mutant(HISTORY, "seller contact", fact, "'core.asset.linked',", ""),
  history_issued: mutant(HISTORY, "clerk issued", fact, "'core.quote.share_issued',", ""),
  history_revoked: mutant(HISTORY, "clerk revoked", fact, ",'core.quote.share_revoked'", ""),
  history_owner: mutant(
    PAIR,
    "owner without the second",
    fact,
    "return coalesce(readable,weft.record_web_owner(viewer))",
    "return readable or weft.record_web_owner(viewer)",
  ),
  history_people: mutant(PEOPLE, "lost second", sheet, "r.record_id=h.id", "false"),
  history_role: mutant(ROLE, "role reads", reader, "(reader_owner or", "(true or"),
  export_links: mutant(
    EXPORT,
    "without the second",
    person,
    "s.participants && visible and weft.share_open(viewer,s)",
    "s.participants && visible",
  ),
  export_quote: mutant(
    EXPORT,
    "without the second",
    person,
    "s.quote_id=q.id and weft.share_open(viewer,s)",
    "s.quote_id=q.id",
  ),
  export_says: mutant(
    EXPORT,
    "without the second",
    person,
    "weft.share_open(viewer,s) is not true",
    "false",
  ),
  file_id: mutant(HISTORY, "seller contact", "weft.asset_trace(uuid,text)", "'share',", "'lost',"),
  old: mutant(
    ROLE,
    "one old fact",
    fact,
    "if body is null then return weft.record_web_owner(viewer)",
    "if body is null then return true",
  ),
  old_owner: mutant(
    OLD,
    "old for the owner",
    fact,
    "if body is null then return weft.record_web_owner(viewer)",
    "if body is null then return false",
  ),
  survey: mutant(
    SURVEY,
    "seller survey",
    fact,
    "return weft.sheet_open(viewer,h) is true",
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
  catalog: mutant(
    CATALOG,
    "owner catalogue",
    flow,
    "weft.owner_record(card.manifest,spec->>'catalog')",
    "false",
  ),
  kept_version: mutant(
    KEPT,
    "kept version",
    flow,
    "(not d.owner_only or owner_rows);",
    "(not d.owner_only or true);",
  ),
  kept_pick: mutant(
    KEPT,
    "kept pick",
    flow,
    "(not d.owner_only or owner_rows) and d.record_key",
    "(not d.owner_only or true) and d.record_key",
  ),
  kept_page: mutant(
    KEPT,
    "kept page",
    flow,
    "(not d.owner_only or owner_rows)\n            and (needle",
    "(not d.owner_only or true)\n            and (needle",
  ),
  kept_whole: mutant(
    KEPT,
    "kept catalogue",
    flow,
    "(not d.owner_only or owner_rows) order by",
    "(not d.owner_only or true) order by",
  ),
  kept_flow: mutant(
    KEPT,
    "kept version",
    flow,
    "owner_rows:=spec->>'access' is not distinct from 'owner' and",
    "owner_rows:=",
  ),
  kept_owner: mutant(
    KEPT,
    "owner flow",
    flow,
    "owner_rows:=spec->>'access' is not distinct from 'owner' and weft.record_web_owner(viewer)",
    "owner_rows:=false",
  ),
  restored: mutant(
    COPY,
    "second in custody",
    rule,
    "weft.flow_person_ok(viewer,anchor,x) is not true",
    "false",
  ),
  lost_document: mutant(
    COPY,
    "lost document",
    fact,
    "return coalesce(readable,weft.record_web_owner(viewer))",
    "return coalesce(readable,true)",
  ),
  repeated: mutant(REPEAT, "hidden id", flow, "while prior.id is not null and", "while false and"),
  repeated_author: mutant(
    AUTHOR,
    "lost contact",
    flow,
    "while prior.id is not null and",
    "while prior.actor<>viewer and",
  ),
  repeated_people: mutant(AUTHOR, "lost second", sheet, "r.record_id=h.id", "false"),
  repeated_quote: mutant(AUTHOR, "lost quote", one, "or exists(", "or true or exists("),
  repeated_twice: mutant(
    AUTHOR,
    "lost twice",
    flow,
    "s.request_id=request_key;\n      end loop;",
    "s.request_id=request_key;\n      exit; end loop;",
  ),
  repeated_receipt: mutant(
    REPEAT,
    "same receipt",
    flow,
    "request_key:=md5(request_key::text||viewer::text)::uuid;",
    "request_key:=gen_random_uuid();",
  ),
  locks: mutant(
    "takes the team lock before it writes the acceptance of a weaker erasure",
    "lock order",
    "weft.accept_weaker_erasure(text)",
    "perform weft.lock_team(weft.require_company());",
    "",
  ),
  production_prepare: mutant(
    WAITS,
    "prepare",
    "weft.document_context(uuid,weft.quotes,jsonb)",
    "perform weft.production_ready(q.id,(opts->>'line')::uuid);",
    "",
  ),
  production_list: mutant(
    WAITS,
    "list",
    api,
    "and not weft.production_waits(q.id,(f.target->>'line')::uuid)",
    "",
  ),
};
