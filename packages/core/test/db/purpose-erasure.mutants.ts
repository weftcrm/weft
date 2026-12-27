// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the purpose erasure engine. `WEFT_PURPOSE_MUTANT=<name>` makes
// the suite replace one fragment of one installed function before it runs;
// scripts/purpose-mutants.sh runs the suite once per mutant: every run of a
// mutant that is not marked equivalent must fail.
import type pg from "pg";

export interface Mutant {
  /** Function to change, as `weft.name(argument types)`. */
  readonly fn: string;
  /** Exact text of the installed definition to replace. */
  readonly from: string;
  readonly to: string;
  /** Why the change cannot alter behaviour, for a mutant no test can catch. */
  readonly equivalent?: string;
  /** Runs this test instead of the purpose suite: a migration text mutant, or
   * a function mutant only another suite can catch. */
  readonly suite?: { readonly file: string; readonly test: string };
}

const MIGRATION_TEST = {
  file: "test/db/migrations.db.test.ts",
  test: "classifies old refusals once",
};

const PLUGINS_TEST = {
  file: "test/db/plugins.db.test.ts",
  test: "catalogue reinstall",
};

const m = (fn: string, from: string, to: string, equivalent?: string): Mutant =>
  equivalent ? { fn, from, to, equivalent } : { fn, from, to };

const importOriginal = "weft.import_original(text,uuid,bytea,text,text,text,jsonb,bytea)";
const queueOriginals = "weft.queue_uncertain_originals()";
const matchesOriginal = "weft.original_matches(weft.private_assets,weft.purpose_erasures)";
const receiptCut = "weft.receipt_cut(weft.plugin_company_records,jsonb,uuid[],jsonb,text)";

export const MUTANTS: Readonly<Record<string, Mutant>> = {
  owner_bound_plugin: m(matchesOriginal, "where st.plugin=e.plugin", "where true"),
  owner_kept_external: m("weft.asset_visible(uuid)", "or weft.original_kept(p_asset)", ""),
  owner_kept_export: m("weft.person_request(uuid,text)", "and not weft.original_kept(h.id)", ""),
  owner_direct_link: m(
    queueOriginals,
    "and weft.original_matches(a,new)",
    "and new.status='queued' and weft.original_matches(a,new)",
  ),
  owner_review_scope: m(
    "weft.original_waits(uuid)",
    "and weft.purpose_is(e.purpose,a.consent_purpose)",
    "",
  ),
  owner_review_flag: m("weft.original_waits(uuid)", "and a.owner_uncertain", ""),
  owner_review_reason: m("weft.original_waits(uuid)", "and e.reason is not null", ""),
  owner_review_note: m("weft.original_waits(uuid)", "and e.note is null", ""),
  owner_review_match: m("weft.original_waits(uuid)", "and weft.original_matches(a,e)", ""),
  owner_direct_review: m("weft.original_waits(uuid)", "and e.status='review'", "and false"),
  owner_direct_pending: m(queueOriginals, "where new.status in ('queued','running')", ""),
  receipt_kind: m(receiptCut, "entry->>'erase' is distinct from 'record'", "false"),
  receipt_state_join: m(receiptCut, "and st.id=r.state", ""),
  receipt_state_resource: m(receiptCut, "st.resource=evidence->>'state'", "true"),
  receipt_reference: m(
    receiptCut,
    "st.value->>(evidence#>>'{fields,proofRef}')=c.record_key",
    "true",
  ),
  receipt_state_purpose: m(
    receiptCut,
    "weft.purpose_is(p_purpose,st.value->>(evidence#>>'{fields,purpose}'))",
    "true",
  ),
  receipt_body_purpose: m(
    receiptCut,
    "ticket.body->>'purpose'=st.value->>(evidence#>>'{fields,purpose}')",
    "true",
  ),
  receipt_session: m(receiptCut, "ticket.body->>'session'=r.id::text", "true"),
  receipt_person: m(receiptCut, "ticket.body->>'subject'=r.subject::text", "true"),
  receipt_responder: m(receiptCut, "ticket.body->>'responder'=r.responder::text", "true"),
  receipt_state_subject: m(receiptCut, "weft.purpose_subjects(st.id)=array[r.subject]", "true"),
  receipt_proof_subject: m(receiptCut, "r.subject=any(weft.purpose_subjects(c.id))", "true"),
  owner_boolean: m(importOriginal, "jsonb_typeof(p_row->'ownerUncertain') <> 'boolean'", "false"),
  owner_consent: m(importOriginal, "or jsonb_typeof(evidence) is distinct from 'object'", ""),
  owner_adapter: m(importOriginal, "or p_adapter is distinct from 'private_assets'", ""),
  owner_purpose: m(importOriginal, "or p_row->>'purpose' is distinct from 'consent'", ""),
  owner_row: m(importOriginal, "coalesce((p_row->>'ownerUncertain')::boolean,false)", "false"),
  owner_fixed: m(
    "weft.asset_immutable()",
    "new.owner_uncertain is distinct from old.owner_uncertain",
    "false",
  ),
  owner_author: m("weft.consent_options(uuid)", "when a.author_not_recorded", "when false"),
  owner_link: m(queueOriginals, "set link_hash=null", "set link_hash=a.link_hash"),
  owner_subject: m(matchesOriginal, "and s.subject_id=any(weft.purpose_closes(e))", ""),
  owner_plugin: m(matchesOriginal, "a.history_plugin=e.plugin", "true"),
  owner_use: m(queueOriginals, "and weft.purpose_is(new.purpose,a.consent_purpose)", ""),
  owner_again: m(queueOriginals, "set outcome='pending'", "set outcome='kept'"),
  owner_pending: m("weft.original_waits(uuid)", "in ('pending','review')", "= 'review'"),
  owner_review: m("weft.original_waits(uuid)", "in ('pending','review')", "= 'pending'"),
  owner_external: m("weft.asset_visible(uuid)", "if weft.original_waits(p_asset)", "if false"),
  owner_internal: m("weft.internal_asset(uuid)", "if weft.original_waits(item)", "if false"),
  owner_export: m("weft.person_request(uuid,text)", "not weft.original_waits(h.id) and ", ""),
  owner_keep: m("weft.internal_asset(uuid)", "weft.original_kept(a.id)", "false"),
  owner_withdraw: m(
    "weft.withdraw_before_documents(uuid,boolean)",
    "when health and a.owner_uncertain",
    "when false",
  ),
  owner_bytes: m("weft.withdraw_before_documents(uuid,boolean)", "and not a.owner_uncertain", ""),
  owner_part: m("weft.purpose_drop_file(uuid,uuid[])", "and not a.owner_uncertain", ""),
  owner_item: m(
    "weft.purpose_item_apply(uuid)",
    "and id=item.record_id and owner_uncertain",
    "and false",
  ),
  receipt_subject: m(receiptCut, "select r.subject", "select r.responder"),
  receipt_company: m(receiptCut, "r.company_id=c.company_id", "true"),
  receipt_plugin: m(receiptCut, "st.plugin=c.plugin", "true"),
  receipt_proof: m(receiptCut, "r.proof=c.id", "true"),
  receipt_id: m(receiptCut, "r.id::text=c.value->>'receipt'", "true"),
  receipt_digest: m(receiptCut, "encode(r.digest,'hex')=c.value->>'sha256'", "true"),
  receipt_format: m(receiptCut, "c.value->>'format'='application/json'", "true"),
  receipt_owner: m(
    receiptCut,
    "and c.value #> path is distinct from to_jsonb(person)",
    "and false",
  ),
  receipt_tree: m(receiptCut, "or not person=any(tree)", ""),
  reader_decisions: m(
    "weft.sheet_open_payload(uuid,uuid,weft.plugin_sheets,weft.plugins,boolean)",
    "coalesce(result->'decisions','{}')-closed",
    "result->'decisions'",
  ),
  // A card that promises erasure needs a complete declaration.
  copy_ready: m(
    "weft.consent_copy_issue(jsonb,jsonb,text)",
    "and not ready then\n    return 'Automatic",
    "and false then\n    return 'Automatic",
  ),
  copy_text_ready: m(
    "weft.consent_copy_issue(jsonb,jsonb,text)",
    "if not ready and ((field",
    "if false and ((field",
  ),
  complete_types: m(
    "weft.purpose_snapshot_complete(jsonb)",
    "if weft.purpose_entry(snap, t) is null then return false; end if;",
    "null;",
  ),
  complete_flow: m(
    "weft.purpose_snapshot_complete(jsonb)",
    "if not exists(select from jsonb_array_elements(entry->'parts') p where p->>'path'=name) then\n          return false;",
    "if false then\n          return false;",
  ),
  complete_evidence: m(
    "weft.purpose_snapshot_complete(jsonb)",
    "      entry := weft.purpose_entry(snap, name);\n      if entry is null or entry->>'erase'='none' then return false; end if;",
    "      entry := weft.purpose_entry(snap, name);",
  ),
  finish_review: m(
    "weft.purpose_finish(uuid)",
    "status=case when review or not complete or unnamed then 'review' else 'done' end",
    "status='done'",
  ),
  // Every link of the person and the merge tree.
  merge_tree: m(
    "weft.purpose_tree(uuid)",
    "join tree on c.merged_into=tree.id",
    "join tree on false",
  ),
  collect_links: m(
    "weft.purpose_collect(uuid)",
    "and s.kind='plugin' and s.record_id=d.id and s.subject_id=any(tree) and s.ended_at is null)\n          -- A record of nobody",
    "and false)\n          -- A record of nobody",
  ),
  collect_none: m(
    "weft.purpose_collect(uuid)",
    "        and coalesce(weft.purpose_entry(snap,d.resource)->>'erase','undeclared')<>'none'\n    on conflict do nothing;",
    "    on conflict do nothing;",
    "A record of a type declared outside the purpose has no part to cut: its item is dropped unchanged.",
  ),
  collect_state_purpose: m(
    "weft.purpose_collect(uuid)",
    "and (d.resource is distinct from state_res or d.value->>purpose_field=e.purpose)",
    "and true",
  ),
  unmerge_stop: m(
    "weft.purpose_unmerge_stop()",
    "and not weft.purpose_engine_active()\n    and (",
    "and false\n    and (",
  ),
  // Parts of shared records: another person's data is never erased.
  owner_whose: m(
    "weft.purpose_whose(jsonb,text[],uuid[],boolean,uuid[])",
    "return case when found_id::uuid = any(tree) then 'mine'\n",
    "return case when true then 'mine'\n",
  ),
  shared_unknown: m(
    "weft.purpose_whose(jsonb,text[],uuid[],boolean,uuid[])",
    "if owner is null then return case when shared then 'unknown' else 'mine' end; end if;",
    "if owner is null then return 'mine'; end if;",
  ),
  other_skip: m(
    "weft.purpose_cut(jsonb,jsonb,uuid[],boolean,boolean,text[],uuid[])",
    "if whose='other' then continue; end if;",
    "null;",
  ),
  whole_other: m(
    "weft.purpose_cut(jsonb,jsonb,uuid[],boolean,boolean,text[],uuid[])",
    `when 'other' then '{"whole":"other"}'::jsonb`,
    `when 'other' then '{"whole":"erase"}'::jsonb`,
  ),
  value_type: m(
    "weft.purpose_paths(jsonb,text[],text[])",
    "if jsonb_typeof(v) <> 'object' then raise exception 'purpose value' using errcode='WPV01'; end if;",
    "if jsonb_typeof(v) <> 'object' then return; end if;",
  ),
  undeclared_sheet: m(
    "weft.purpose_item_apply(uuid)",
    "undeclared := plain is null and s.target->>'purpose' is distinct from e.purpose;",
    "undeclared := false;",
  ),
  sheet_redact: m(
    "weft.purpose_item_apply(uuid)",
    "      where company_id=tenant and id=s.id;\n    perform weft.purpose_sheet_close(s.id, tree, e.purpose);\n    perform weft.purpose_item_done(",
    "      where false;\n    perform weft.purpose_sheet_close(s.id, tree, e.purpose);\n    perform weft.purpose_item_done(",
  ),
  // A new snapshot per erasure; a running one keeps its own.
  snapshot_refresh: m(
    "weft.enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid)",
    "set declaration_id=case when weft.purpose_erasures.status in ('queued','running')\n          then weft.purpose_erasures.declaration_id else excluded.declaration_id end,",
    "set declaration_id=excluded.declaration_id,",
  ),
  snapshot_stale: m(
    "weft.enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid)",
    "set declaration_id=case when weft.purpose_erasures.status in ('queued','running')\n          then weft.purpose_erasures.declaration_id else excluded.declaration_id end,",
    "set declaration_id=weft.purpose_erasures.declaration_id,",
  ),
  kept_stays: m(
    "weft.purpose_collect(uuid)",
    "where company_id=tenant and erasure_id=p_erasure and outcome='erased';",
    "where company_id=tenant and erasure_id=p_erasure and outcome in ('erased','kept');",
  ),
  // Restore replays with the recorded declaration and stays closed.
  capture_enqueue: m(
    "weft.capture_withdrawal()",
    "perform weft.enqueue_purpose_erasure(person, new.plugin, withdrawn_purpose, 'withdrawal', journal, snap);",
    "null;",
  ),
  snapshot_journal: m(
    "weft.capture_withdrawal()",
    "      perform weft.rights_append(7, snap);\n    end if;",
    "    end if;",
  ),
  replay_snapshot: m(
    "weft.replay_right_before_documents(uuid,bigint,integer,uuid)",
    "case when head=4 then prior.id end, item);",
    "case when head=4 then prior.id end, weft.purpose_snapshot(installation, p_purpose));",
  ),
  restore_declaration: m(
    "weft.replay_right_before_documents(uuid,bigint,integer,uuid)",
    "  if not found then\n    raise exception 'purpose erasure declaration unavailable'",
    "  if false then\n    raise exception 'purpose erasure declaration unavailable'",
  ),
  restore_closed: m(
    "weft.finish_purpose_erasures(uuid[])",
    "return not exists(select from weft.purpose_erasure_items i",
    "return true or exists(select from weft.purpose_erasure_items i",
  ),
  // Consent originals of the same plugin and purpose only.
  originals_purpose: m("weft.purpose_collect(uuid)", "and a.consent_purpose=e.purpose", "and true"),
  originals_plugin: m(
    "weft.purpose_collect(uuid)",
    "and (a.history_plugin=e.plugin or exists(",
    "and (true or exists(",
  ),
  // Purpose files only, erased for real; ordinary files stay with a reminder.
  file_part: m(
    "weft.purpose_cut(jsonb,jsonb,uuid[],boolean,boolean,text[],uuid[])",
    "files := files || to_jsonb(base #>> concrete);",
    "null;",
  ),
  file_remove: m(
    "weft.purpose_drop_file(uuid,uuid[])",
    "delete from weft.files where company_id=tenant and id=p_file returning sha256 into hash;",
    "select sha256 into hash from weft.files where company_id=tenant and id=p_file;",
  ),
  file_bytes: m(
    "weft.purpose_drop_file(uuid,uuid[])",
    "insert into weft.file_byte_drops(company_id,sha256) values(tenant,hash) on conflict do nothing;",
    "null;",
  ),
  files_reminder: m(
    "weft.purpose_finish(uuid)",
    "files_reminder=exists(select from weft.files f where f.company_id=tenant and f.contact_id=any(tree)\n      and f.removed_at is null),",
    "files_reminder=false,",
  ),
  // History and undo lose the erased values; the fact stays.
  history_redact: m(
    "weft.purpose_finish(uuid)",
    "perform weft.purpose_redact_history(p_erasure);",
    "null;",
  ),
  redact_parts: m(
    "weft.purpose_redact_binding(jsonb,jsonb,uuid[],boolean,uuid[])",
    "if cut_parts and entry->>'erase'='parts' then",
    "if false then",
  ),
  team_effects_redact: m(
    "weft.purpose_redact_history(uuid)",
    "update weft.team_effects set previous=texts",
    "update weft.team_effects set previous=previous",
  ),
  // A review holds only its own items; the owner closes each reason.
  write_stop: m(
    "weft.purpose_write_stop()",
    "if weft.purpose_on_hold(record) or stopped then",
    "if false then",
  ),
  person_scope: m(
    "weft.purpose_stopped(uuid,text,uuid[],text)",
    "and weft.purpose_closes(e) && persons",
    "and true",
  ),
  tenant_scope: m(
    "weft.purpose_stopped(uuid,text,uuid[],text)",
    "where e.company_id=weft.current_company_id() and e.plugin=installation",
    "where e.plugin=installation",
    "Row-level security on purpose_erasures already limits the rows to the current company.",
  ),
  stopped_review: m(
    "weft.purpose_stopped(uuid,text,uuid[],text)",
    "and (e.status in ('queued','running') or",
    "and (e.status in ('queued','running','review') or",
  ),
  stopped_none: m(
    "weft.purpose_stopped(uuid,text,uuid[],text)",
    "\n      and coalesce(weft.purpose_entry(d.body, p_resource)->>'erase','undeclared')<>'none')",
    ")",
  ),
  active_review: m(
    "weft.purpose_erasure_active(uuid)",
    "e.status in ('queued','running')",
    "e.status in ('queued','running','review')",
  ),
  consent_pending: m(
    "weft.purpose_erasure_blocks(uuid,uuid,text)",
    "where e.company_id=weft.current_company_id() and e.plugin=$2 and weft.purpose_is(e.purpose,$3)",
    "where e.company_id=weft.current_company_id() and false",
  ),
  read_person_block: m(
    "weft.plugin_record_read(bytea,text,uuid,text,text,text[])",
    "if found and weft.purpose_stopped(installation, p_resource, array[p_target]) then",
    "if false then",
  ),
  list_person_block: m(
    "weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text)",
    "    if weft.purpose_stopped(installation, p_resource, array[p_target]) then",
    "    if false then",
  ),
  list_company_block: m(
    "weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text)",
    "if record is not null and weft.purpose_stopped(installation, p_resource, weft.purpose_subjects(record)) then",
    "if false then",
    "A company-target list reaches only records of company-scoped types, which the collection never takes as purpose items.",
  ),
  read_company_block: m(
    "weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)",
    "if found and weft.purpose_stopped(item.plugin, p_resource, weft.purpose_subjects(item.id)) then",
    "if false then",
  ),
  outcome_owner: m(
    "weft.open_purpose_erasures()",
    "where e.company_id=tenant and weft.purpose_owner_scope(viewer, e.subject_id)",
    "where e.company_id=tenant",
  ),
  decided_item: m(
    "weft.open_purpose_erasures()",
    "where u.id=i.decided_by)",
    "where u.id=i.decided_by and u.deactivated_at is null)",
  ),
  decided_erasure: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    ", decided_at=clock_timestamp()",
    "",
  ),
  other_plugins: m("weft.open_purpose_erasures()", "and p.id<>e.plugin", "and false"),
  item_owner: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "(e.status<>'review' and item.outcome<>'kept') or not weft.purpose_owner_scope(viewer, e.subject_id)",
    "(e.status<>'review' and item.outcome<>'kept')",
  ),
  erasure_owner: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    "\n    or not weft.purpose_owner_scope(viewer, e.subject_id) then return false; end if;",
    " then return false; end if;",
  ),
  item_keep_note: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "\n    or (p_decision='keep' and length(btrim(coalesce(p_note,''))) not between 1 and 500) then",
    " then",
  ),
  item_release: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "perform weft.purpose_release(p_item);",
    "null;",
  ),
  item_purge: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "perform weft.purpose_purge(p_item);",
    "null;",
  ),
  settle_note: m(
    "weft.purpose_settle(uuid)",
    "\n    and (e.reason is null or e.note is not null) then",
    " then",
  ),
  start_source: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    "if e.reason<>'merge_close' then return false; end if;",
    "null;",
  ),
  merge_close_journal: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    "operation=6\n        order by ordinal desc limit 1), snap);\n    perform weft.rights_append(7, snap);",
    "operation=6\n        order by ordinal desc limit 1), snap);",
  ),
  withdrawer_decided_journal: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    "operation=8\n        order by ordinal desc limit 1), snap);\n    perform weft.rights_append(7, snap);",
    "operation=8\n        order by ordinal desc limit 1), snap);",
  ),
  merge_health: m(
    "weft.capture_merge_close()",
    "  if health then\n    perform weft.open_merge_close_review",
    "  if true then\n    perform weft.open_merge_close_review",
  ),
  declared_health: m(
    "weft.consent_answer(bytea,boolean,text,bytea)",
    "if not live and p.manifest->'data'->'consentEvidence'->'healthPurposes' ? r.purpose then",
    "if not live then",
  ),
  declared_live: m(
    "weft.consent_answer(bytea,boolean,text,bytea)",
    "if not live and p.manifest->'data'->'consentEvidence'->'healthPurposes' ? r.purpose then",
    "if p.manifest->'data'->'consentEvidence'->'healthPurposes' ? r.purpose then",
  ),
  // One failing item goes to review alone; small batches.
  savepoint: m(
    "weft.purpose_item_run(uuid)",
    "  exception when others then\n    get stacked diagnostics",
    "  exception when division_by_zero then\n    get stacked diagnostics",
  ),
  value_reason: m(
    "weft.purpose_item_run(uuid)",
    "reason=case when code='WPV01' then 'value' else 'failed' end",
    "reason='failed'",
  ),
  failed_hold: m(
    "weft.purpose_item_run(uuid)",
    "if item.kind in ('record','company') and not weft.purpose_on_hold(item.record_id) then",
    "if false then",
  ),
  batch: m(
    "weft.purpose_sweep(integer)",
    ",false), kind, id limit budget-n loop",
    ",false), kind, id loop",
  ),
  // Queued work of that person, plugin and purpose only.
  queued_other: m(
    "weft.purpose_collect(uuid)",
    "and (t.contact_id=any(tree) or (t.id=any(weft.web_covers(tree)) and not weft.web_prior(m.id)))",
    "and true",
  ),
  automation_person: m(
    "weft.purpose_collect(uuid)",
    "where r.company_id=tenant and r.installation=e.plugin and r.contact_id=any(tree)",
    "where r.company_id=tenant and r.installation=e.plugin",
  ),
  message_failed: m(
    "weft.purpose_item_apply(uuid)",
    "delivery_status=case when direction='outbound' and delivery_status in ('queued','uncertain') then 'failed'\n        else delivery_status end",
    "delivery_status=delivery_status",
  ),
  event_tombstone: m(
    "weft.purpose_item_apply(uuid)",
    "payload=(payload-array['name','mime','media','body'])||jsonb_build_object('body','—','removed',true)",
    "payload=payload",
  ),
  // What derives from the purpose is cleared.
  ai_clear: m(
    "weft.purpose_finish(uuid)",
    "update weft.record_ai_turns t set content='{}'::jsonb",
    "update weft.record_ai_turns t set content=t.content",
  ),
  declared_yes_clear: m(
    "weft.purpose_finish(uuid)",
    "where company_id=tenant and subject=any(tree) and plugin=e.plugin\n      and weft.purpose_is(e.purpose,purpose) and declared_yes_at is not null;",
    "where false;",
  ),
  receipts_clear: m(
    "weft.purpose_finish(uuid)",
    "where r.company_id=tenant and r.subject=any(tree)",
    "where false and r.company_id=tenant and r.subject=any(tree)",
  ),
  // The kept withdrawal record (owner conditions A, B, C).
  state_withdrawn: m(
    "weft.purpose_withdrawn(uuid)",
    "and i.kind='company' and i.record_id=$1 and i.outcome='kept' and i.reason='withdrawal'",
    "and false",
  ),
  declaration_drop: m(
    "weft.purpose_finish(uuid)",
    "  update weft.record_ai_turns t set content='{}'::jsonb",
    "  delete from weft.consent_declarations where company_id=tenant and subject=any(tree)\n    and plugin=e.plugin and purpose=e.purpose;\n  update weft.record_ai_turns t set content='{}'::jsonb",
  ),
  state_fields: m(
    "weft.purpose_item_apply(uuid)",
    "snap#>'{evidence,fields,revokedAt}')) k",
    "snap#>'{evidence,fields,revokedAt}', 'note')) k",
  ),
  state_label: m(
    "weft.purpose_item_apply(uuid)",
    "set label='—', version=version+1,",
    "set version=version+1,",
  ),
  whole_state: m(
    "weft.own_consent_record(uuid,uuid)",
    "  or exists(select from weft.purpose_erasure_items i",
    "  or false and exists(select from weft.purpose_erasure_items i",
  ),
  whole_state_delete: m(
    "weft.erase_subject_before_purpose(uuid)",
    "and c.id=i.record_id and not exists(",
    "and false and not exists(",
  ),
  whole_erasures: m(
    "weft.erase_subject_before_purpose(uuid)",
    "delete from weft.purpose_erasures e where e.company_id=tenant and e.subject_id=p_subject\n",
    "delete from weft.purpose_erasures e where false\n",
  ),
  whole_had_proof: m(
    "weft.erase_subject_before_purpose(uuid)",
    "update weft.consent_refusals set had_proof=null where company_id=tenant and subject=p_subject;",
    "",
  ),
  whole_engine: m(
    "weft.erase_subject(uuid)",
    "started := weft.purpose_engine_begin();",
    "started := false;",
  ),
  // P6: a manifest that erases less needs the owner's acceptance in the same
  // transaction, on every path that writes it.
  weaker_guard: m(
    "weft.purpose_keep_erasure()",
    "if (weft.purpose_erasure_weaker(old.manifest, new.manifest)",
    "if (false",
  ),
  weaker_accept: m(
    "weft.purpose_keep_erasure()",
    "and not weft.purpose_weaker_spend(new.company_id, new.plugin_id, 'card') then",
    "and true then",
  ),
  weaker_rank: m(
    "weft.purpose_erasure_weaker(jsonb,jsonb)",
    "if now is null or now<was then return true; end if;",
    "if now is null then return true; end if;",
  ),
  weaker_xact: {
    ...m(
      "weft.purpose_weaker_spend(uuid,text,text)",
      "\n    and a.xact=pg_current_xact_id() and (",
      "\n    and (",
    ),
    suite: PLUGINS_TEST,
  },
  weaker_owner: {
    ...m(
      "weft.accept_weaker_erasure(text)",
      "if not weft.require_erasure_owner() then return false; end if;",
      "",
    ),
    suite: PLUGINS_TEST,
  },
  // P3b: an owner ID is another person's only when that person is a live
  // subject of the item.
  known_subject: m("weft.purpose_known(uuid[],uuid[])", "and c.id=any(coalesce($1,'{}'))", ""),
  known_erased: m("weft.purpose_known(uuid[],uuid[])", "and c.erased_at is null", ""),
  whose_known: m(
    "weft.purpose_whose(jsonb,text[],uuid[],boolean,uuid[])",
    "when found_id::uuid = any(coalesce(known,'{}')) then 'other' else 'unknown' end;",
    "else 'other' end;",
  ),
  // P3e: only the person whose withdrawal was recorded.
  writer_row: m(
    "weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)",
    "  if p_op='update' then\n    select d.* into item",
    "  if false then\n    select d.* into item",
  ),
  withdrawer_pick: m(
    "weft.capture_withdrawal()",
    "if writer=any(people) then withdrawers := array[writer]; end if;",
    "withdrawers := people;",
  ),
  withdrawer_record: m(
    "weft.capture_withdrawal()",
    "          insert into weft.consent_withdrawers(company_id,state_id,subject_id)\n            values(new.company_id,new.id,person) on conflict do nothing;",
    "          null;",
  ),
  withdrawer_review: m(
    "weft.capture_withdrawal()",
    "          perform weft.open_withdrawer_review(person, new.plugin, withdrawn_purpose, journal, snap);",
    "          null;",
  ),
  withdrawer_stop: m(
    "weft.purpose_stopped(uuid,text,uuid[],text)",
    "(e.reason='withdrawer_unknown' or (e.reason='merge_check' and e.note is null))",
    "(e.reason='merge_check' and e.note is null)",
  ),
  withdrawer_status: m(
    "weft.consent_status(uuid,weft.plugins,text)",
    "\n      and not weft.withdrawn_by_others(s.id,c);",
    ";",
  ),
  withdrawer_decided: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    "    perform weft.rights_append(8, e.subject_id);",
    "",
  ),
  replay_named: m(
    "weft.replay_right_before_documents(uuid,bigint,integer,uuid)",
    "    named := named || prior.subject_id;",
    "    null;",
  ),
  replay_withdrawers: m(
    "weft.replay_right_before_documents(uuid,bigint,integer,uuid)",
    "    if found and prior.operation=4 and cardinality(weft.purpose_state_people(prior.subject_id))>1 then",
    "    if false then",
  ),
  one_subject: m(
    "weft.consent_state_one_subject()",
    "    raise exception 'a consent state names one person' using errcode='WPS01';",
    "    null;",
  ),
  // Suspicions: one hold per record, a retry from the record as it is, and
  // no item left pending.
  orphan_collect: m(
    "weft.purpose_collect(uuid)",
    "          or (d.contact_id is null and not exists(",
    "          or (false and not exists(",
  ),
  orphan_shared: m(
    "weft.purpose_item_apply(uuid)",
    "    shared := coalesce(cardinality(people),0)=0 or exists(select from unnest(people) x where not x=any(tree));\n    cut := weft.purpose_cut(d.value,",
    "    shared := exists(select from unnest(people) x where not x=any(tree));\n    cut := weft.purpose_cut(d.value,",
  ),
  held_elsewhere: m(
    "weft.purpose_item_apply(uuid)",
    "    if weft.purpose_held_elsewhere(d.id, p_item) then",
    "    if false then",
  ),
  held_elsewhere_whole: m(
    "weft.purpose_item_apply(uuid)",
    "    if weft.purpose_held_elsewhere(c.id, p_item) then",
    "    if false then",
  ),
  held_elsewhere_sheet: m(
    "weft.purpose_item_apply(uuid)",
    "    if weft.purpose_held_elsewhere(s.id, p_item) then",
    "    if false then",
  ),
  // Sheets of the flow structure: owner rows say whose each protected value is.
  sheet_owner_collect: m(
    "weft.purpose_collect(uuid)",
    "          or exists(select from weft.plugin_sheet_owners o where o.company_id=tenant and o.sheet=s.id",
    "          or false and exists(select from weft.plugin_sheet_owners o where o.company_id=tenant and o.sheet=s.id",
  ),
  sheet_owner_mine: m(
    "weft.purpose_item_apply(uuid)",
    "    cut := weft.purpose_cut(coalesce(s.payload->'values','{}'), plain, tree, false, true, mine);",
    "    cut := weft.purpose_cut(coalesce(s.payload->'values','{}'), plain, tree, false, true, '{}');",
  ),
  sheet_owner_other: m(
    "weft.sheet_value_whose(uuid,uuid[],text)",
    "then 'mine' else 'other' end\n",
    "then 'mine' else 'mine' end\n",
  ),
  sheet_owner_claimed: m(
    "weft.sheet_value_whose(uuid,uuid[],text)",
    "      when c.n>1 and $2 is not null and not (c.subjects && $2) then 'other'",
    "      when c.n>1 then 'other'",
  ),
  sheet_owner_purpose: m(
    "weft.sheet_value_whose(uuid,uuid[],text)",
    " and weft.purpose_is($3,c.purposes[1]) then 'mine'",
    " then 'mine'",
  ),
  sheet_owner_people: m(
    "weft.purpose_item_apply(uuid)",
    "||array_remove(array[s.subject_id],null)) x);\n      shared := exists",
    ") x);\n      shared := exists",
  ),
  sheet_owner_removed: m(
    "weft.purpose_sheet_close(uuid,uuid[],text)",
    "set removed_at=clock_timestamp(), evidence_id=null",
    "set removed_at=null, evidence_id=null",
  ),
  // Review 3: the six mutants that survived it.
  r3_weaker_same_file: m(
    "weft.purpose_same_owner(jsonb,jsonb)",
    "\n    and a->'file' is not distinct from b->'file'",
    "",
  ),
  r3_writer_cleanup: m(
    "weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)",
    "    delete from weft.purpose_writers where company_id=tenant and xact=pg_current_xact_id();",
    "    null;",
  ),
  r3_orphan_company_collect: m(
    "weft.purpose_collect(uuid)",
    "          or (not exists(",
    "          or (false and not exists(",
  ),
  r3_sheet_plain_strip: m(
    "weft.purpose_item_apply(uuid)",
    "plain := case when plain is null then null else",
    "plain := case when true then plain else",
  ),
  r3_sheet_owner_evidence_null: m(
    "weft.purpose_sheet_close(uuid,uuid[],text)",
    "set removed_at=clock_timestamp(), evidence_id=null",
    "set removed_at=clock_timestamp()",
  ),
  r3_withdrawer_owner_insert: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    "      insert into weft.consent_withdrawers(company_id,state_id,subject_id)\n        values(tenant,state,e.subject_id) on conflict do nothing;",
    "      null;",
  ),
  // Review 3 P1: one answer to whose a sheet value is, for every path.
  whose_none: m(
    "weft.sheet_value_whose(uuid,uuid[],text)",
    "      else 'unknown' end,",
    "      else 'other' end,",
  ),
  whose_active: m(
    "weft.sheet_value_whose(uuid,uuid[],text)",
    "and o.sheet=$1 and o.removed_at is null and p.f=any(o.fields)",
    "and o.sheet=$1 and p.f=any(o.fields)",
  ),
  whose_payload: m(
    "weft.sheet_value_whose(uuid,uuid[],text)",
    "      or coalesce((select s.payload ? 'owners' from s), false) yes)",
    "      or false yes)",
  ),
  whose_legacy: m(
    "weft.sheet_value_whose(uuid,uuid[],text)",
    "    case when not (select yes from structured) then 'legacy'",
    "    case when false then 'legacy'",
  ),
  withdraw_mine: m(
    "weft.purpose_withdraw_sheets(uuid)",
    "          and w.whose='mine' and w.field=any(o.fields));",
    "          and w.field=any(o.fields));",
  ),
  withdraw_bound: m(
    "weft.purpose_withdraw_sheets(uuid)",
    "          and (o.evidence_id=state or (o.evidence_id is null and s.evidence_id=state))\n          and w.whose",
    "          and true\n          and w.whose",
  ),
  withdraw_close: m(
    "weft.purpose_withdraw_sheets(uuid)",
    "      update weft.plugin_sheet_owners o set removed_at=clock_timestamp(), evidence_id=null",
    "      update weft.plugin_sheet_owners o set removed_at=null",
  ),
  withdraw_proof: m(
    "weft.purpose_withdraw_sheets(uuid)",
    "    if s.evidence_id=state and s.subject_id=any(persons) then",
    "    if false then",
  ),
  withdraw_keys: m(
    "weft.purpose_withdraw_sheets(uuid)",
    "    perform weft.purpose_sheet_owner_keys(s.id);\n    -- The sheet's",
    "    -- The sheet's",
  ),
  withdrawers_one: m(
    "weft.purpose_state_withdrawers(uuid)",
    "case when cardinality(x.people)=1 then x.people",
    "case when cardinality(x.people)>=1 then x.people",
  ),
  withdraw_sheets_call: m(
    "weft.withdraw_before_documents(uuid,boolean)",
    "  perform weft.purpose_withdraw_sheets(item);",
    "",
  ),
  withdraw_asset_link: m(
    "weft.withdraw_before_documents(uuid,boolean)",
    "      and not (cardinality(persons)>0",
    "      and not (false",
  ),
  withdraw_asset_bytes: m(
    "weft.withdraw_before_documents(uuid,boolean)",
    "        and s.record_id=a.id and s.subject_id=any(persons))\n    returning a.id)",
    "        and true)\n    returning a.id)",
  ),
  replay_withdraw: m(
    "weft.replay_right_before_documents(uuid,bigint,integer,uuid)",
    "      perform weft.withdraw_evidence(prior.subject_id, true);",
    "      null;",
  ),
  collect_owner_purpose: m(
    "weft.purpose_collect(uuid)",
    "            and o.subject_id=any(tree) and o.purpose=e.purpose))",
    "            and o.subject_id=any(tree)))",
  ),
  residue_check: m(
    "weft.purpose_finish(uuid)",
    "  perform weft.purpose_residue(p_erasure);\n  review :=",
    "  review :=",
  ),
  residue_active: m(
    "weft.purpose_residue(uuid)",
    "      and (o.removed_at is null or exists(",
    "      and (false or exists(",
  ),
  residue_closed: m(
    "weft.purpose_residue(uuid)",
    "      and (o.removed_at is null or exists(",
    "      and (o.removed_at is null or false and exists(",
    "A closed row of the person and purpose leads weft.purpose_collect to its sheet, and weft.purpose_item_apply holds every value weft.sheet_value_whose calls unknown, so the item is already in review when the check runs. The check stays for a value that comes back by another path.",
  ),
  reader_closed: m(
    "weft.sheet_open_payload(uuid,uuid,weft.plugin_sheets,weft.plugins,boolean)",
    "  if cardinality(closed)=0 then return result; end if;",
    "  return result;",
  ),
  flow_closed: m(
    "weft.flow_source(uuid,weft.plugins,uuid,jsonb,uuid)",
    "'values',coalesce(x.r->'values','{}')-y.closed",
    "'values',coalesce(x.r->'values','{}')",
  ),
  // Every reader closes a value nobody can tell apart and a value whose
  // person and purpose wait for an erasure.
  closed_unknown: m(
    "weft.sheet_closed_fields(uuid)",
    "    and (w.whose='unknown'\n      or",
    "    and (false\n      or",
  ),
  closed_owner: m(
    "weft.sheet_closed_fields(uuid)",
    "      or (w.subject_id is not null and weft.purpose_erasure_blocks(w.subject_id, s.plugin, w.purpose))",
    "      or (false)",
  ),
  closed_legacy: m(
    "weft.sheet_closed_fields(uuid)",
    "          and (weft.purpose_erasure_blocks(s.subject_id, s.plugin, e.purpose)\n            or exists",
    "          and (false\n            or exists",
  ),
  closed_linked: m(
    "weft.sheet_closed_fields(uuid)",
    "            or exists(select from weft.record_subjects rs",
    "            or false and exists(select from weft.record_subjects rs",
  ),
  closed_legacy_purpose: m(
    "weft.sheet_closed_fields(uuid)",
    "\n          and weft.purpose_is(e.purpose,coalesce(s.target->>'purpose', e.purpose))",
    "",
  ),
  closed_legacy_any: m(
    "weft.sheet_closed_fields(uuid)",
    "weft.purpose_is(e.purpose,coalesce(s.target->>'purpose', e.purpose))",
    "e.purpose=s.target->>'purpose'",
  ),
  // Found by review 4: each guard has its own test.
  r4_state_people_owners: m(
    "weft.purpose_state_people(uuid)",
    "      select o.subject_id x from weft.plugin_sheet_owners o\n        where o.company_id=weft.current_company_id() and o.evidence_id=$1\n      union select s.subject_id from",
    "      select s.subject_id x from",
  ),
  r4_erase_sheet_values_mine: m(
    "weft.erase_sheet_values(uuid,uuid,text)",
    "      where w.whose='mine' and w.field=any(owner.fields)));",
    "      where w.field=any(owner.fields)));",
  ),
  r4_blocks_answer: m(
    "weft.consent_answer(bytea,boolean,text,bytea)",
    "\n    or weft.purpose_erasure_blocks(r.subject,r.plugin,r.purpose) or",
    " or",
  ),
  r4_blocks_declare: m(
    "weft.consent_declare(uuid,uuid,text,text,uuid,bytea,text,uuid[],text)",
    " or weft.purpose_erasure_blocks(p_subject,p_plugin,p_purpose)\n    or weft.consent_status",
    "\n    or weft.consent_status",
  ),
  r4_residue_settle: m(
    "weft.purpose_settle(uuid)",
    "  perform weft.purpose_residue(p_erasure);\n  if not exists",
    "  if not exists",
  ),
  sheet_stop_manual: m(
    "weft.purpose_sheet_stopped(uuid,uuid,text,uuid[],jsonb)",
    "  select (target->'manual' is distinct from 'true'::jsonb\n      and",
    "  select (true\n      and",
  ),
  sheet_stop_purpose: m(
    "weft.purpose_sheet_stopped(uuid,uuid,text,uuid[],jsonb)",
    "persons, target->>'purpose'))",
    "persons, null))",
  ),
  sheet_stop_owner: m(
    "weft.purpose_sheet_stopped(uuid,uuid,text,uuid[],jsonb)",
    "    or exists(select from weft.plugin_sheet_owners o",
    "    or false and exists(select from weft.plugin_sheet_owners o",
  ),
  stopped_purpose: m(
    "weft.purpose_stopped(uuid,text,uuid[],text)",
    "\n      and (p_purpose is null or weft.purpose_is(e.purpose,p_purpose))",
    "",
  ),
  blocks_status: m(
    "weft.purpose_erasure_blocks(uuid,uuid,text)",
    "(e.reason='withdrawer_unknown' or (e.reason='merge_check' and e.note is null))",
    "(e.reason='merge_check' and e.note is null)",
  ),
  blocks_issue: m(
    "weft.consent_issue(uuid,uuid,text,text,text,uuid,date,bytea,boolean)",
    "\n    or weft.purpose_erasure_blocks(p_subject,p_plugin,p_purpose) then return null;",
    " then return null;",
  ),
  owner_keys: m(
    "weft.purpose_sheet_owner_keys(uuid)",
    "    where s.company_id=tenant and s.id=p_sheet and jsonb_typeof(s.payload->'owners')='object'",
    "    where false and s.id=p_sheet and jsonb_typeof(s.payload->'owners')='object'",
  ),
  owner_keys_held: m(
    "weft.purpose_sheet_owner_keys(uuid)",
    "        where coalesce(s.payload->'values','{}') ? k or exists(",
    "        where coalesce(s.payload->'values','{}') ? k or false and exists(",
  ),
  weaker_spend: m(
    "weft.purpose_weaker_spend(uuid,text,text)",
    "  delete from weft.purpose_weaker_accepts a",
    "  perform from weft.purpose_weaker_accepts a",
  ),
  weaker_old_rows: m(
    "weft.accept_weaker_erasure(text)",
    "  delete from weft.purpose_weaker_accepts where company_id=weft.require_company() and xact<>pg_current_xact_id();",
    "",
  ),
  automation_pause: m(
    "weft.purpose_item_apply(uuid)",
    "        update weft.automation_rules set paused=true where company_id=tenant and id=item.record_id;",
    "        null;",
  ),
  automation_collect: m(
    "weft.purpose_collect(uuid)",
    "        and coalesce(weft.purpose_entry(snap,r.resource)->>'erase','undeclared')<>'none'\n    on conflict do nothing;\nend",
    "        and weft.purpose_entry(snap,r.resource) is not null\n    on conflict do nothing;\nend",
  ),
  retry_run: m(
    "weft.decide_purpose_item(uuid,text,text)",
    " and p_decision='erase' and item.kind in",
    " and false and item.kind in",
  ),
  retry_wait: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "  if retry and weft.purpose_held_elsewhere(item.record_id, p_item) then return false; end if;",
    "",
  ),
  run_pending: m(
    "weft.purpose_item_run(uuid)",
    "    update weft.purpose_erasure_items set outcome='review', reason='failed', updated_at=clock_timestamp()\n      where company_id=tenant and id=p_item and outcome='pending';",
    "",
    "Every branch of weft.purpose_item_apply ends with weft.purpose_item_done or raises: no item leaves it pending. The guard keeps a future branch from looping the sweep.",
  ),
  // Old refusals are classified once by the migration. These change the
  // text of the migration itself, so the migration test catches them.
  classify: {
    fn: "0124_purpose_erasure",
    from: "set had_proof = coalesce(weft.consent_status(r.subject, p, r.purpose)='revoked', false)",
    to: "set had_proof = false",
    suite: MIGRATION_TEST,
  },
  classify_erased: {
    fn: "0124_purpose_erasure",
    from: "            and x.had_proof is null and x.plugin is not null\n            and not exists(select from weft.contacts c where c.company_id=tenant and c.id=x.subject\n              and c.erased_at is not null)",
    to: "            and x.had_proof is null and x.plugin is not null",
    suite: MIGRATION_TEST,
  },
  export_had_proof: m(
    "weft.consent_export(uuid[])",
    "'version',version,'hadProof',had_proof)",
    "'version',version)",
  ),
  // A replay takes the contacts that the journal names, and no merge of the copy.
  names_engine: m(
    "weft.enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid)",
    "'queued',snapshot,weft.replay_people(person))",
    "'queued',snapshot,null)",
  ),
  names_documents: m(
    "weft.document_forget(uuid)",
    "coalesce(weft.replay_people(who),weft.document_contact_family(who))",
    "weft.document_contact_family(who)",
  ),
  names_all: m("weft.replay_people(uuid)", "coalesce(r.people,array[who])", "array[who]"),
  names_written: m("weft.rights_append(integer,uuid)", "if op=7 then", "if false then"),
  names_echo: m(
    "weft.rights_name(uuid,uuid[])",
    "or exists(select from weft.rights_replays r\n    where r.company_id=weft.require_company() and r.xact=pg_current_xact_id())",
    "",
  ),
  names_again: m(
    "weft.enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid)",
    "people=excluded.people",
    "people=weft.purpose_erasures.people",
  ),
  names_request: m(
    "weft.person_request(uuid,text)",
    "perform weft.rights_name(weft.rights_last(5,p_subject),weft.document_contact_family(p_subject));",
    "null;",
  ),
  names_withdrawal: m(
    "weft.capture_withdrawal()",
    "perform weft.rights_name(weft.rights_last(case when health then 4 else 3 end,new.id),gone);",
    "null;",
  ),
  check_reason: m(
    "weft.purpose_finish(uuid)",
    "case when unnamed then 'merge_check' when complete",
    "case when complete",
  ),
  check_queued: m(
    "weft.purpose_finish(uuid)",
    "unnamed := unnamed and e.people is not null;",
    "null;",
  ),
  check_closed: m(
    "weft.purpose_closes(weft.purpose_erasures)",
    "(e).reason='merge_check'",
    "false",
  ),
  check_stop: m(
    "weft.purpose_stopped(uuid,text,uuid[],text)",
    "(e.reason='withdrawer_unknown' or (e.reason='merge_check' and e.note is null))",
    "e.reason='withdrawer_unknown'",
  ),
  check_block: m(
    "weft.purpose_erasure_blocks(uuid,uuid,text)",
    "(e.reason='withdrawer_unknown' or (e.reason='merge_check' and e.note is null))",
    "e.reason='withdrawer_unknown'",
  ),
  check_declaration: m(
    "weft.decide_purpose_erasure(uuid,text,text)",
    "case when e.reason='merge_check' then e.declaration_id else weft.purpose_snapshot(e.plugin, e.purpose) end",
    "weft.purpose_snapshot(e.plugin, e.purpose)",
  ),
  past_time: m(
    "weft.name_past_erasures()",
    "weft.merged_throughout(old.subject_id,old.created_at,old.updated_at)",
    "weft.purpose_tree(old.subject_id)",
  ),
  past_between: m(
    "weft.merged_throughout(uuid,timestamptz,timestamptz)",
    "((m.merged_at>since and m.merged_at<=until) or",
    "(false or",
  ),
  past_separated: m(
    "weft.merged_throughout(uuid,timestamptz,timestamptz)",
    "or (m.undone_at>since and m.undone_at<=until)",
    "",
  ),
  past_checked: m("weft.name_past_erasures()", ",'merge_check')", ")"),
  // The erasure of a whole person.
  person_confirm: m("weft.person_request(uuid,text)", "and cardinality(tree)=contacts ", ""),
  person_blocked: m(
    "weft.person_erase_run(uuid,boolean)",
    "if not weft.person_blocked(tree) then",
    "if true then",
  ),
  person_order: m(
    "weft.person_erase_run(uuid,boolean)",
    "order by d.depth desc,d.id",
    "order by d.depth,d.id",
  ),
  person_names: m(
    "weft.person_erase_run(uuid,boolean)",
    "if cardinality(tree)>1 then",
    "if false then",
  ),
  person_values: m("weft.without_people(text,uuid[])", "v := replace(", "v := v; perform replace("),
  person_kept: m(
    "weft.rights_kept(uuid,uuid)",
    "where i.company_id",
    "where false and i.company_id",
  ),
  person_job: m("weft.sweep_purpose_erasures()", "weft.person_erase_resume(root,false)", "false"),
  person_decision: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "if e.purpose='*' then perform weft.person_erase_resume",
    "if false then perform weft.person_erase_resume",
  ),
  person_numbers: m(
    "weft.forget_number_key()",
    "if weft.purpose_engine_active() then",
    "if false then",
  ),
  person_states_last: m(
    "weft.purpose_sweep(integer)",
    "order by coalesce(",
    "order by not coalesce(",
  ),
  person_retention: m("weft.sweep_plugin_installations()", "and e.status<>'done')", "and false)"),
  person_notices: m("weft.erase_subject(uuid)", "if result then", "if false then"),
  person_every_purpose: m("weft.purpose_is(text,text)", "mine='*' or ", ""),
};

export async function applyMutant(admin: pg.Client, name: string | undefined) {
  if (!name) return;
  const mutant = MUTANTS[name];
  if (!mutant) throw Error(`unknown mutant ${name}`);
  // A migration text mutant changes the file, not an installed function.
  if (!mutant.fn.includes("(")) return;
  // A function that does not exist matches nothing: the run must say so, not
  // count the failed setup as a caught mutant.
  const found = await admin.query<{ def: string }>(
    "select pg_get_functiondef(to_regprocedure($1)) as def",
    [mutant.fn],
  );
  const def = found.rows[0]?.def ?? "";
  if (!def.includes(mutant.from)) throw Error(`mutant ${name} does not match ${mutant.fn}`);
  // A mutant the server refuses to install changes nothing either.
  await admin.query(def.replace(mutant.from, () => mutant.to)).catch((error: Error) => {
    throw Error(`mutant ${name} does not install: ${error.message}`);
  });
}
