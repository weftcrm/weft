// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the reading permission of plugin records (0128). WEFT_RECORD_MUTANT=<name>
// replaces one fragment of one installed function before the suite runs, or disables one
// trigger. scripts/record-mutants.sh runs, for each mutant, the one test that must fail: a
// mutant is caught only when that test ran and failed.
import type pg from "pg";

interface RecordMutant {
  /** Function to change, as `weft.name(argument types)`; or `trigger:<table>`. */
  readonly fn: string;
  readonly from: string;
  readonly to: string;
  /** The title of the test that must fail. */
  readonly test: string;
  /** Where that test is, in this folder. */
  readonly file: "record-permission" | "letter";
}

type Change = readonly [fn: string, from: string, to: string];
const group = (
  test: string,
  changes: Readonly<Record<string, Change>>,
  file: RecordMutant["file"] = "record-permission",
) =>
  Object.fromEntries(
    Object.entries(changes).map(([name, [fn, from, to]]) => [name, { fn, from, to, test, file }]),
  );

const open = "weft.level_open(uuid,text)";
const holds = "weft.holds_level(uuid,text)";
const one = "weft.type_open(uuid,uuid,text)";
const types = "weft.types_open(uuid,uuid,text[])";
const keep = "weft.keep_record_access()";
const accept = "weft.accept_record_access(jsonb)";
const spend = "weft.record_access_spend(uuid,jsonb)";
const store = "weft.store_record_levels()";
const read = "weft.flow_types(jsonb,text,text)";
const shape = "weft.plugin_card_before_purpose(jsonb)";
const flow = "weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)";
const record =
  "weft.company_record_before_purpose(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)";
const history = "weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)";
const readable = "weft.document_readable(uuid,uuid,weft.plugin_documents)";
const live = "weft.quote_share_live(weft.quote_shares)";
const pinSheet = "weft.pin_sheet_types()";
const pinShare = "weft.pin_share_types()";
const share = "weft.share_open(uuid,weft.quote_shares)";
const list = "weft.plugin_document(text,uuid,jsonb,bytea)";
const LOCK = "perform weft.lock_team(weft.require_company());";

export const RECORD_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  ...group("gives the permission to the owner and offers it for a custom role only", {
    templates_offer: [
      "weft.team_templates()",
      "or (g.resource='plugin' and g.operation='read' and g.fields='{reserved}')",
      "",
    ],
  }),
  ...group(
    "reads a reserved type with the permission and answers everybody else as for a missing record",
    {
      open_holds: [open, "and weft.holds_level(viewer,level)", ""],
      holds_operation: [holds, "'read'", "'update'"],
      access_level: [
        "weft.company_access(uuid,text,text)",
        "weft.type_open(viewer,card.id,resource_name)",
        "true",
      ],
      write_owner: [record, "not weft.record_web_owner(viewer)", "false"],
      write_only_levels: [record, "and weft.stored_level(p.id,p_resource) is not null", ""],
      history_level: [history, "and weft.type_open(p_person,d.plugin,d.resource)", ""],
      store_trigger: ["trigger:plugins", "store_record_levels", ""],
    },
  ),
  ...group("gives a context only to people who can read at least one company type", {
    context_level: [
      "weft.plugin_context_rights(uuid,text[],text,uuid)",
      "and weft.type_open(p_person,p.id,g->>'resource')",
      "",
    ],
    holds_level: [holds, "level='plugin.reserved' and", ""],
  }),
  ...group(
    "refuses the next call of an open context when the permission, the role or the person goes",
    {
      holds_active: [holds, "and u.deactivated_at is null", ""],
      holds_scope: [
        "weft.grant_covers(uuid,text,text,text[],uuid,uuid[],uuid)",
        "and weft.scope_matches(p_person, b.scope, p_resource, p_record, p_sites, p_assignee)",
        "",
      ],
    },
  ),
  ...group("reads nothing with a level in a transaction that keeps its first snapshot", {
    open_snapshot: [open, "current_setting('transaction_isolation')='read committed'", "true"],
  }),
  ...group("keeps assistants out, whatever the person holds", {
    open_web: [open, "and s.credential='web'", ""],
    open_person: [open, "s.person=viewer", "true"],
    open_null: [open, "level is null or", "false or"],
  }),
  ...group("accepts no level but the owner and the permission", {
    shape_values: [
      shape,
      `s.value->'access' not in ('"owner"','"plugin.reserved"')`,
      "jsonb_typeof(s.value->'access') is distinct from 'string'",
    ],
    shape_scope: [shape, "or not weft.company_only(p_card,s.key)", ""],
  }),
  ...group("tightens without asking and never drops a level", {
    store_change: [
      store,
      `do update set level=excluded.level,
        reserved=weft.plugin_record_levels.reserved or excluded.reserved
      where weft.plugin_record_levels.level<>excluded.level`,
      "do nothing",
    ],
    keep_none: [keep, "where weft.record_level(new.manifest,t) is null\n", "where false\n"],
    keep_same: [keep, "\n      and weft.stored_level(old.id,t)='owner';", ";"],
    keep_stored: [keep, "or weft.stored_level(old.id,t) is not null", ""],
    keep_rows: [
      keep,
      "set owner_only=weft.owner_record(new.manifest,d.resource)",
      "set owner_only=owner_only",
    ],
  }),
  ...group("asks the owner before the owner's data opens to a permission, and only once", {
    keep_review: [keep, "if types is not null then", "if false then"],
    keep_installation: [keep, "'installation',old.id,", "'installation',null,"],
    keep_revision: [keep, "old.context_revision", "null"],
    keep_digest: [keep, "k.package_digest", "null"],
    keep_audit: [keep, "perform weft.plugin_fact(", "perform concat("],
    keep_audit_types: [keep, "||array(select k from jsonb_object_keys(types) k order by k)", ""],
    accept_owner: [accept, "if not weft.require_erasure_owner() then return false; end if;", ""],
    spend_exact: [spend, "and a.review=needed", ""],
  }),
  ...group("counts an approval once, for its person and its transaction", {
    accept_old: [accept, "xact<>pg_current_xact_id()", "false"],
    spend_person: [spend, "and a.person=weft.require_open_session()", ""],
    spend_xact: [spend, "and a.xact=pg_current_xact_id()", ""],
    spend_once: [
      spend,
      "delete from weft.record_access_accepts a where",
      "perform from weft.record_access_accepts a where",
    ],
  }),
  ...group("takes the team lock before it approves, and decides after it", {
    accept_lock: [accept, LOCK, ""],
    erasure_lock: ["weft.accept_weaker_erasure(text)", LOCK, ""],
  }),
  ...group("never opens reserved data by restoring the previous version", {
    keep_update: [keep, "and k.previous_package->'manifest'=old.manifest", ""],
  }),
  ...group("never opens the retained data of the owner by installing again", {
    keep_package: [
      keep,
      "and k.manifest=new.manifest and k.previous_package->'manifest'=old.manifest",
      "",
    ],
  }),
  ...group("keeps the requirement on the flow, its sheets, their archive and what reads them", {
    flow_open: [
      flow,
      "if weft.types_open(viewer,card.id,weft.flow_types(card.manifest,slot_name,resource_name)) is not true",
      "if false",
    ],
    flow_sheet: [
      flow,
      "if current_sheet.id is not null and weft.sheet_open(viewer,current_sheet) is not true",
      "if false",
    ],
    flow_chain: [read, "where b->>'component'='sheet'", "where false"],
    sheet_pin: ["trigger:plugin_sheets", "pin_sheet_types", ""],
    sheet_types: [
      "weft.sheet_open(uuid,weft.plugin_sheets)",
      "and weft.types_open(viewer,s.plugin,s.company_types)",
      "",
    ],
    archive_open: ["weft.sheet_archive(uuid,uuid)", "and weft.sheet_open(viewer,s)", ""],
    source_open: [
      "weft.flow_source_before_purpose(uuid,weft.plugins,uuid,jsonb,uuid)",
      "and weft.sheet_open(viewer,s)",
      "",
    ],
    history_sheet: [history, "and weft.sheet_open(p_person,s) is not true", "and false"],
  }),
  ...group("closes the sheets already confirmed when their open catalogue gets a permission", {
    // The defect of the first version: only the types reserved at that moment were kept.
    pin_level: [read, "where t is not null", "where weft.record_level(card,t)='plugin.reserved'"],
    pin_versions: [
      pinSheet,
      "(h.resource=new.resource and h.subject_id=new.subject_id and h.target=new.target)",
      "false",
    ],
    pin_sources: [pinSheet, "where b->>'component'='sheet'", "where false"],
    pin_unknown: [
      pinSheet,
      "if origin.company_types is null then new.company_types:=null; return new; end if;",
      "",
    ],
    types_unknown: [
      types,
      "when types is null then weft.record_web_owner(viewer)",
      "when types is null then true",
    ],
  }),
  ...group(
    "leaves only the owner reading reserved data of a plugin that is off, damaged or removed",
    {
      stopped_state: [one, "and p.state='enabled'", ""],
      stopped_integrity: [one, "and not p.integrity_failed", ""],
      stopped_owner: [one, "or weft.record_web_owner(viewer)", ""],
      stopped_open: [one, "weft.stored_level(installation,type) is null or", ""],
    },
  ),
  ...group("leaves the owner rule of old cards as it was", {
    types_owner: [types, "and l.reserved", ""],
    sheet_owner: [
      "weft.sheet_open(uuid,weft.plugin_sheets)",
      "(s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))",
      "true",
    ],
  }),
  ...group(
    "freezes purchase choices and issues one preview per supplier line, bound to both people",
    {
      document_context: [
        "weft.document_context(uuid,weft.quotes,jsonb)",
        "or not weft.sheet_open(viewer,s)",
        "",
      ],
      document_lines: [
        list,
        "f.generation::text=config->>'generation' and weft.sheet_open(viewer,f)",
        "f.generation::text=config->>'generation'",
      ],
      document_bound: [
        list,
        "f.target->>'quote'=q.id::text and weft.sheet_open(viewer,f)",
        "f.target->>'quote'=q.id::text",
      ],
      document_links: [list, "and weft.share_open(viewer,s)", ""],
      document_pin: ["trigger:plugin_documents", "pin_document_types", ""],
      document_pinned: [readable, "and weft.types_open(viewer,d.types_plugin,d.company_types)", ""],
      document_sheet: [
        readable,
        "where not weft.sheet_open(viewer,h)",
        "where h.target->>'access'='owner'",
      ],
      link_issuer: [
        live,
        "and weft.types_permitted(p_share.issuer,p_share.types_plugin,p_share.company_types)",
        "",
      ],
      link_level: [
        "weft.types_permitted(uuid,uuid,text[])",
        "and weft.holds_level(person,l.level) is not true",
        "and false",
      ],
      link_pin: ["trigger:quote_shares", "pin_share_types", ""],
      link_current: [pinShare, "new.line_id::text", "new.quote_id::text"],
      share_types: [share, "and weft.types_open(viewer,s.types_plugin,s.company_types)", ""],
      share_owner: [share, "(not s.owner_only or weft.record_web_owner(viewer))", "true"],
      share_state: ["weft.quote_share_for(uuid)", "and weft.share_open(person,quote_shares)", ""],
      share_file: [
        "weft.asset_visible(uuid)",
        "and weft.share_open(viewer,s) is not true",
        "and false",
      ],
    },
    "letter",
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
