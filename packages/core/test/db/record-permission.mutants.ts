// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the reading permission of plugin records (0128). WEFT_RECORD_MUTANT=<name>
// replaces one fragment of one installed function before the suite runs, or disables one
// trigger. scripts/record-mutants.sh runs the suite once per mutant: every run must fail.
import type pg from "pg";

interface RecordMutant {
  /** Function to change, as `weft.name(argument types)`; or `trigger:<table>`. */
  readonly fn: string;
  readonly from: string;
  readonly to: string;
  /** The guard is reached only by the document suite. */
  readonly letter?: true;
}

const m = (fn: string, from: string, to: string): RecordMutant => ({ fn, from, to });
const d = (fn: string, from: string, to: string): RecordMutant => ({ fn, from, to, letter: true });

const open = "weft.level_open(uuid,text)";
const holds = "weft.holds_level(uuid,text)";
const keep = "weft.keep_record_access()";
const accept = "weft.accept_record_access(text,jsonb)";
const spend = "weft.record_access_spend(uuid,text,jsonb)";
const check = "weft.check_record_levels()";
const store = "weft.store_record_levels()";
const reserved = "weft.flow_reserved(jsonb,text,text)";
const shape = "weft.plugin_card_before_purpose(jsonb)";
const flow = "weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)";
const record =
  "weft.company_record_before_purpose(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)";
const history = "weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)";
const readable = "weft.document_readable(uuid,uuid,weft.plugin_documents)";
const live = "weft.quote_share_live(weft.quote_shares)";

export const RECORD_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  // Who holds a level.
  open_web: m(open, "and s.credential='web'", ""),
  open_person: m(open, "s.person=viewer", "true"),
  open_holds: m(open, "and weft.holds_level(viewer,level)", ""),
  open_null: m(open, "level is null or", ""),
  holds_active: m(holds, "and u.deactivated_at is null", ""),
  holds_operation: m(holds, "'read'", "'update'"),
  holds_scope: m(
    "weft.grant_covers(uuid,text,text,text[],uuid,uuid[],uuid)",
    "and weft.scope_matches(p_person, b.scope, p_resource, p_record, p_sites, p_assignee)",
    "",
  ),
  templates_offer: m(
    "weft.team_templates()",
    "or (g.resource='plugin' and g.operation='read' and g.fields='{reserved}')",
    "",
  ),
  // Records.
  access_level: m(
    "weft.company_access(uuid,text,text)",
    "weft.level_open(viewer,weft.record_level(card.manifest,resource_name))",
    "true",
  ),
  write_owner: m(record, "not weft.record_web_owner(viewer)", "false"),
  write_only_levels: m(record, "and weft.record_level(p.manifest,p_resource) is not null", ""),
  context_level: m(
    "weft.plugin_context_rights(uuid,text[],text,uuid)",
    "and weft.level_open(p_person,weft.record_level(p.manifest,g->>'resource'))",
    "",
  ),
  history_level: m(
    history,
    "and weft.level_open(p_person,weft.stored_level(d.plugin,d.resource))",
    "",
  ),
  // The card.
  shape_text: m(shape, "jsonb_typeof(s.value->'access') is distinct from 'string'", "false"),
  shape_pattern: m(shape, "[.][a-z][a-z0-9_]{0,62}$", ""),
  shape_scope: m(shape, "or not weft.company_only(p_card,s.key)", ""),
  check_resource: m(check, "f.resource=split_part(s.value->>'access','.',1) and", ""),
  check_field: m(check, "and f.field=split_part(s.value->>'access','.',2)", ""),
  check_write_only: m(check, "and not f.write_only", ""),
  check_trigger: m("trigger:plugins", "check_record_levels", ""),
  store_trigger: m("trigger:plugins", "store_record_levels", ""),
  store_change: m(
    store,
    "do update set level=excluded.level\n      where weft.plugin_record_levels.level<>excluded.level",
    "do nothing",
  ),
  // Changing the level.
  keep_none: m(keep, "(weft.record_level(new.manifest,t) is null\n", "(false\n"),
  keep_stored: m(keep, "or weft.stored_level(old.id,t) is not null", ""),
  keep_review: m(keep, "if needed is not null and not", "if false and not"),
  keep_from: m(keep, "not (weft.stored_level(old.id,t)='owner'\n          and", "not (true and"),
  keep_target: m(keep, "\n          and weft.record_level(new.manifest,t)='plugin.reserved')", ")"),
  keep_same: m(keep, "\n      and weft.stored_level(old.id,t)='owner';", ";"),
  keep_audit: m(keep, "if needed is not null then", "if false then"),
  keep_audit_types: m(keep, "||array(select k from jsonb_object_keys(needed) k order by k)", ""),
  keep_rows: m(
    keep,
    "set owner_only=weft.owner_record(new.manifest,d.resource)",
    "set owner_only=owner_only",
  ),
  accept_owner: m(accept, "if not weft.require_erasure_owner() then return false; end if;", ""),
  accept_old: m(accept, "xact<>pg_current_xact_id()", "false"),
  spend_exact: m(spend, "and a.levels=needed", ""),
  spend_plugin: m(spend, "and a.plugin_id=p_plugin", ""),
  spend_xact: m(spend, "and a.xact=pg_current_xact_id()", ""),
  // Flows and sheets.
  reserved_flow: m(
    flow,
    "if weft.types_open(viewer,card.id,weft.flow_reserved(card.manifest,slot_name,resource_name)) is not true",
    "if false",
  ),
  reserved_sheet: m(
    flow,
    "if current_sheet.id is not null and weft.sheet_open(viewer,current_sheet) is not true",
    "if false",
  ),
  reserved_chain: m(reserved, "where b->>'component'='sheet'", "where false"),
  reserved_owner: m(
    reserved,
    "weft.record_level(card,f.spec->>'catalog')<>'owner'",
    "weft.record_level(card,f.spec->>'catalog') is not null",
  ),
  sheet_pin: m("trigger:plugin_sheets", "pin_sheet_types", ""),
  sheet_pinned: m("weft.sheet_types(weft.plugin_sheets)", "s.reserved_types||", ""),
  sheet_current: m(
    "weft.sheet_types(weft.plugin_sheets)",
    "weft.flow_reserved(p.manifest,s.target->>'slot',s.resource)",
    "'{}'::text[]",
  ),
  sheet_types: m(
    "weft.sheet_open(uuid,weft.plugin_sheets)",
    "and weft.types_open(viewer,s.plugin,weft.sheet_types(s))",
    "",
  ),
  sheet_owner: m(
    "weft.sheet_open(uuid,weft.plugin_sheets)",
    "(s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))",
    "true",
  ),
  types_purged: m("weft.types_open(uuid,uuid,text[])", ",'owner')", ",null)"),
  archive_open: m("weft.sheet_archive(uuid,uuid)", "and weft.sheet_open(viewer,s)", ""),
  source_open: m(
    "weft.flow_source_before_purpose(uuid,weft.plugins,uuid,jsonb,uuid)",
    "and weft.sheet_open(viewer,s)",
    "",
  ),
  // Documents.
  document_context: d(
    "weft.document_context(uuid,weft.quotes,jsonb)",
    "or not weft.sheet_open(viewer,s)",
    "",
  ),
  document_lines: d(
    "weft.plugin_document(text,uuid,jsonb,bytea)",
    " and weft.sheet_open(viewer,f)",
    "",
  ),
  document_pin: d("trigger:plugin_documents", "pin_document_types", ""),
  document_pinned: d(
    readable,
    "and p.plugin_id=d.evidence->>'plugin'),d.reserved_types)",
    "and p.plugin_id=d.evidence->>'plugin'),'{}')",
  ),
  document_sheet: d(
    readable,
    "where not weft.sheet_open(viewer,h)",
    "where h.target->>'access'='owner'",
  ),
  document_owner: d(
    "weft.sheet_open(uuid,weft.plugin_sheets)",
    "(s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))",
    "true",
  ),
  link_issuer: d(
    live,
    "from unnest(weft.sheet_types(f)) t where",
    "from unnest(weft.sheet_types(f)) t where false and",
  ),
};

export async function applyRecordMutant(admin: pg.Client | pg.Pool, name: string | undefined) {
  if (!name) return;
  const mutant = RECORD_MUTANTS[name];
  if (!mutant) throw Error(`unknown mutant ${name}`);
  if (mutant.fn.startsWith("trigger:")) {
    await admin.query(
      `alter table weft.${mutant.fn.slice("trigger:".length)} disable trigger ${mutant.from}`,
    );
    return;
  }
  const found = await admin.query<{ def: string }>(
    "select pg_get_functiondef(to_regprocedure($1)) as def",
    [mutant.fn],
  );
  const def = found.rows[0]?.def ?? "";
  // A fragment that is missing or repeated would change nothing, or something else.
  if (def.split(mutant.from).length !== 2)
    throw Error(`mutant ${name} does not match ${mutant.fn}`);
  await admin.query(def.replace(mutant.from, () => mutant.to)).catch((error: Error) => {
    throw Error(`mutant ${name} does not install: ${error.message}`);
  });
}
