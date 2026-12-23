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

export const MUTANTS: Readonly<Record<string, Mutant>> = {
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
    "status=case when review or not complete then 'review' else 'done' end",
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
    "weft.purpose_whose(jsonb,text[],uuid[],boolean)",
    "return case when found_id::uuid = any(tree) then 'mine' else 'other' end;",
    "return 'mine';",
  ),
  shared_unknown: m(
    "weft.purpose_whose(jsonb,text[],uuid[],boolean)",
    "if owner is null then return case when shared then 'unknown' else 'mine' end; end if;",
    "if owner is null then return 'mine'; end if;",
  ),
  other_skip: m(
    "weft.purpose_cut(jsonb,jsonb,uuid[],boolean,boolean,text[])",
    "if whose='other' then continue; end if;",
    "null;",
  ),
  whole_other: m(
    "weft.purpose_cut(jsonb,jsonb,uuid[],boolean,boolean,text[])",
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
    "undeclared := weft.purpose_entry(snap,s.resource) is null and s.target->>'purpose' is distinct from e.purpose;",
    "undeclared := false;",
  ),
  sheet_redact: m(
    "weft.purpose_item_apply(uuid)",
    "where company_id=tenant and id=s.id;\n    perform weft.purpose_item_done(p_item, case",
    "where false;\n    perform weft.purpose_item_done(p_item, case",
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
    "weft.replay_right(uuid,bigint,integer,uuid)",
    "case when head=4 then prior.id end, item);",
    "case when head=4 then prior.id end, weft.purpose_snapshot(installation, p_purpose));",
  ),
  restore_declaration: m(
    "weft.replay_right(uuid,bigint,integer,uuid)",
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
    "weft.purpose_cut(jsonb,jsonb,uuid[],boolean,boolean,text[])",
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
    "weft.purpose_redact_binding(jsonb,jsonb,uuid[],boolean)",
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
    "if weft.purpose_held(record) or weft.purpose_stopped(installation, resource, persons) then",
    "if false then",
  ),
  person_scope: m(
    "weft.purpose_stopped(uuid,text,uuid[])",
    "and weft.purpose_tree(e.subject_id) && persons",
    "and true",
  ),
  tenant_scope: m(
    "weft.purpose_stopped(uuid,text,uuid[])",
    "where e.company_id=weft.current_company_id() and e.plugin=installation",
    "where e.plugin=installation",
    "Row-level security on purpose_erasures already limits the rows to the current company.",
  ),
  stopped_review: m(
    "weft.purpose_stopped(uuid,text,uuid[])",
    "and (e.status in ('queued','running') or",
    "and (e.status in ('queued','running','review') or",
  ),
  stopped_none: m(
    "weft.purpose_stopped(uuid,text,uuid[])",
    "\n      and coalesce(weft.purpose_entry(d.body, p_resource)->>'erase','undeclared')<>'none')",
    ")",
  ),
  active_review: m(
    "weft.purpose_erasure_active(uuid)",
    "e.status in ('queued','running')",
    "e.status in ('queued','running','review')",
  ),
  consent_pending: m("weft.consent_pending(uuid)", " or weft.purpose_erasure_active($1)", ""),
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
  other_plugins: m("weft.open_purpose_erasures()", "and p.id<>e.plugin", "and false"),
  item_owner: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "if e.status<>'review' or not weft.purpose_owner_scope(viewer, e.subject_id) then return false; end if;",
    "if e.status<>'review' then return false; end if;",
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
    "if item.kind in ('record','company') and not weft.purpose_held(item.record_id) then",
    "if false then",
  ),
  batch: m(
    "weft.purpose_sweep(integer)",
    "order by kind, id limit budget-n loop",
    "order by kind, id loop",
  ),
  // Queued work of that person, plugin and purpose only.
  queued_other: m(
    "weft.purpose_collect(uuid)",
    "and (t.contact_id=any(tree) or t.id=any(weft.web_covers(tree)))",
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
    "where company_id=tenant and subject=any(tree) and plugin=e.plugin\n      and purpose=e.purpose and declared_yes_at is not null;",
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
    "delete from weft.purpose_erasures where company_id=tenant and subject_id=p_subject;",
    "",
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
    "if weft.purpose_erasure_weaker(old.manifest, new.manifest) and not exists(",
    "if false and not exists(",
  ),
  weaker_accept: m(
    "weft.purpose_keep_erasure()",
    "and a.plugin_id=new.plugin_id and a.xact=pg_current_xact_id()) then",
    "and false) then",
  ),
  weaker_rank: m(
    "weft.purpose_erasure_weaker(jsonb,jsonb)",
    "if now is null or now<was then return true; end if;",
    "if now is null then return true; end if;",
  ),
  weaker_xact: {
    ...m(
      "weft.purpose_keep_erasure()",
      "and a.plugin_id=new.plugin_id and a.xact=pg_current_xact_id()) then",
      "and a.plugin_id=new.plugin_id) then",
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
    "            insert into weft.consent_withdrawers(company_id,state_id,subject_id)\n              values(new.company_id,new.id,person) on conflict do nothing;",
    "            null;",
  ),
  withdrawer_review: m(
    "weft.capture_withdrawal()",
    "          perform weft.open_withdrawer_review(person, new.plugin, withdrawn_purpose, journal, snap);",
    "          null;",
  ),
  withdrawer_stop: m(
    "weft.purpose_stopped(uuid,text,uuid[])",
    " or (e.status='review' and e.reason='withdrawer_unknown')",
    "",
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
    "weft.replay_right(uuid,bigint,integer,uuid)",
    "    named := named || prior.subject_id;",
    "    null;",
  ),
  replay_withdrawers: m(
    "weft.replay_right(uuid,bigint,integer,uuid)",
    "    if found and prior.operation=4 and cardinality(weft.purpose_subjects(prior.subject_id))>1 then",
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
    "weft.purpose_item_apply(uuid)",
    "    loose := loose || array(select f from unnest(protected) f where not f=any(owned));",
    "    loose := loose || array(select f from unnest(protected) f where not f=any(mine));",
  ),
  sheet_owner_claimed: m(
    "weft.purpose_item_apply(uuid)",
    "      group by f having count(distinct o.subject_id)>1);",
    "      group by f having false);",
  ),
  sheet_owner_purpose: m(
    "weft.purpose_item_apply(uuid)",
    "        and o.subject_id=any(tree) and o.purpose=e.purpose and f=any(protected) and not f=any(loose));",
    "        and o.subject_id=any(tree) and f=any(protected) and not f=any(loose));",
  ),
  sheet_owner_people: m(
    "weft.purpose_item_apply(uuid)",
    "      ||array(select o.subject_id from weft.plugin_sheet_owners o\n        where o.company_id=tenant and o.sheet=s.id and o.removed_at is null)) x);",
    "      ) x);",
  ),
  sheet_owner_removed: m(
    "weft.purpose_item_apply(uuid)",
    "    update weft.plugin_sheet_owners o set removed_at=clock_timestamp(), evidence_id=null",
    "    update weft.plugin_sheet_owners o set removed_at=null",
  ),
  retry_run: m(
    "weft.decide_purpose_item(uuid,text,text)",
    "  retry := p_decision='erase' and item.kind",
    "  retry := false and item.kind",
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
    fn: "0122_purpose_erasure",
    from: "set had_proof = coalesce(weft.consent_status(r.subject, p, r.purpose)='revoked', false)",
    to: "set had_proof = false",
    suite: MIGRATION_TEST,
  },
  classify_erased: {
    fn: "0122_purpose_erasure",
    from: "            and x.had_proof is null and x.plugin is not null\n            and not exists(select from weft.contacts c where c.company_id=tenant and c.id=x.subject\n              and c.erased_at is not null)",
    to: "            and x.had_proof is null and x.plugin is not null",
    suite: MIGRATION_TEST,
  },
  export_had_proof: m(
    "weft.consent_export(uuid[])",
    "'version',version,'hadProof',had_proof)",
    "'version',version)",
  ),
};

export async function applyMutant(admin: pg.Client, name: string | undefined) {
  if (!name) return;
  const mutant = MUTANTS[name];
  if (!mutant) throw Error(`unknown mutant ${name}`);
  // A migration text mutant changes the file, not an installed function.
  if (!mutant.fn.includes("(")) return;
  const found = await admin.query<{ def: string }>(
    "select pg_get_functiondef($1::regprocedure) as def",
    [mutant.fn],
  );
  const def = found.rows[0]?.def ?? "";
  if (!def.includes(mutant.from)) throw Error(`mutant ${name} does not match ${mutant.fn}`);
  await admin.query(def.replace(mutant.from, () => mutant.to));
}
