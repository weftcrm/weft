-- SPDX-License-Identifier: AGPL-3.0-only
-- An erasure takes the contacts merged into the person, and a restored copy can miss a merge or
-- have one that was undone since. So the journal of the rights names the contacts: operation 10
-- says which entry it completes, and one operation 11 for each contact follows it. A replay uses
-- these names and never the merges of the copy. A reader that looks for the entry before another
-- one passes over 10 and 11, and over 9, the personal document that is gone.
alter table weft.person_rights drop constraint person_rights_operation_check;
alter table weft.person_rights add constraint person_rights_operation_check
  check (operation between 1 and 11);
create index person_rights_named on weft.person_rights(company_id,subject_id) where operation=10;

-- The contacts of an erasure that ended, or that a replay carries out. Null while it runs: then
-- the merges decide, and no merge can change before it ends.
alter table weft.purpose_erasures add column people uuid[];
alter table weft.purpose_erasures drop constraint purpose_erasures_reason_check,
  add constraint purpose_erasures_reason_check check (reason in
    ('merge_close','declaration_missing','declaration_incomplete','withdrawer_unknown','merge_check'));

-- The transaction that replays the journal, with the contacts named for the present entry. Only
-- the replay writes here, and it removes the row before it returns.
create table weft.rights_replays (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  xact xid8 not null,
  people uuid[],
  primary key (company_id, xact),
  unique (company_id, id)
);
alter table weft.rights_replays enable row level security;
alter table weft.rights_replays force row level security;
create policy rights_replays_tenant on weft.rights_replays
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The contacts an entry reaches in a replay: the named ones or, without names, `who` alone. Null
-- outside of the replay of an entry.
create function weft.replay_people(who uuid) returns uuid[]
language sql stable set search_path='' as $$
  select coalesce(r.people,array[who]) from weft.rights_replays r
    where r.company_id=weft.current_company_id() and r.xact=pg_current_xact_id_if_assigned()
$$;
revoke all on function weft.replay_people(uuid) from public;

-- Names the contacts of an entry. A replay adds nothing to the journal that it repeats.
create function weft.rights_name(entry uuid, people uuid[]) returns void
language plpgsql set search_path='' as $$
declare who uuid;
begin
  if entry is null or coalesce(cardinality(people),0)=0 or exists(select from weft.rights_replays r
    where r.company_id=weft.require_company() and r.xact=pg_current_xact_id()) then return; end if;
  perform weft.rights_append(10,entry);
  foreach who in array people loop perform weft.rights_append(11,who); end loop;
end $$;
revoke all on function weft.rights_name(uuid,uuid[]) from public;

create function weft.rights_last(op integer, subject uuid) returns uuid
language sql stable set search_path='' as $$
  select id from weft.person_rights where company_id=weft.current_company_id()
    and operation=$1 and subject_id=$2 order by ordinal desc limit 1
$$;
revoke all on function weft.rights_last(integer,uuid) from public;

-- Whose data the engine erases for this erasure.
create function weft.purpose_group(e weft.purpose_erasures) returns uuid[]
language sql stable set search_path='' as $$
  select coalesce((e).people,weft.purpose_tree((e).subject_id))
$$;
revoke all on function weft.purpose_group(weft.purpose_erasures) from public;

-- Whose data stays closed because of it. While the owner has to check the merges, this is also
-- every contact that the merges of today join to the person.
create function weft.purpose_closes(e weft.purpose_erasures) returns uuid[]
language sql stable set search_path='' as $$
  select case when (e).status='review' and (e).reason='merge_check' and (e).note is null
    then weft.purpose_tree((e).subject_id) else weft.purpose_group(e) end
$$;
revoke all on function weft.purpose_closes(weft.purpose_erasures) from public;

-- The contacts whose shared documents go with the withdrawal of this state.
create function weft.withdrawal_people(state uuid) returns uuid[]
language sql stable set search_path='' as $$
  select coalesce(array_agg(distinct f.id order by f.id),'{}')
    from (select weft.purpose_state_withdrawers($1) people) w
    cross join lateral unnest(case when cardinality(w.people)>0 then w.people
      else weft.purpose_state_people($1) end) p(id)
    cross join lateral unnest(weft.document_contact_family(p.id)) f(id)
$$;
revoke all on function weft.withdrawal_people(uuid) from public;

-- The person whose data an entry 7 erased, or null when the journal does not say it.
create function weft.rights_erased(seq bigint) returns uuid
language plpgsql stable set search_path='' as $$
declare tenant uuid:=weft.require_company(); prior weft.person_rights%rowtype;
begin
  select * into prior from weft.person_rights where company_id=tenant and ordinal<seq
    and operation not in (9,10,11) order by ordinal desc limit 1;
  if prior.operation=8 then return prior.subject_id; end if;
  if prior.operation<>6 then return null; end if;
  return (select subject from weft.consent_declarations where company_id=tenant and id=prior.subject_id);
end $$;
revoke all on function weft.rights_erased(bigint) from public;

-- No merge can change while an erasure waits, so its entry gets its names at once: a copy
-- opened before the erasure ends has them too.
create or replace function weft.rights_append(op integer,subject uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); entry weft.person_rights%rowtype; who uuid;
begin
  perform weft.lock_team(tenant);
  insert into weft.person_rights(company_id,ordinal,operation,subject_id)
    select tenant,coalesce(max(ordinal),0)+1,op,subject from weft.person_rights where company_id=tenant
    returning * into entry;
  if op=7 then who := weft.rights_erased(entry.ordinal); end if;
  if who is not null then perform weft.rights_name(entry.id,weft.purpose_tree(who)); end if;
end $$;

-- Entries 7 without names, with the erasure that carried them out.
create function weft.rights_unnamed() returns table(entry uuid, erasure uuid)
language sql stable set search_path='' as $$
  select j.id,e.id from weft.person_rights j
    join weft.purpose_declarations d on d.company_id=j.company_id and d.id=j.subject_id
    cross join lateral (select weft.rights_erased(j.ordinal) id) who
    join weft.purpose_erasures e on e.company_id=j.company_id and e.subject_id=who.id
      and e.plugin=(d.body->>'plugin')::uuid and e.purpose=d.body->>'purpose'
    where j.company_id=weft.require_company() and j.operation=7 and not exists(
      select from weft.person_rights n where n.company_id=j.company_id and n.operation=10 and n.subject_id=j.id)
    order by j.ordinal
$$;
revoke all on function weft.rights_unnamed() from public;

-- The contacts that were merged into the person for the whole time from `since` to `until`, or
-- null when a merge or a separation in between makes that uncertain.
create function weft.merged_throughout(who uuid, since timestamptz, until timestamptz) returns uuid[]
language sql stable set search_path='' as $$
  with recursive tree(id) as (
    select who
    union select m.absorbed_id from tree t join weft.contact_merges m on m.survivor_id=t.id
      where m.company_id=weft.require_company() and m.merged_at<=since
        and (m.undone_at is null or m.undone_at>since))
  select case when not exists(select from weft.contact_merges m join tree t on m.survivor_id=t.id
      where m.company_id=weft.require_company()
        and ((m.merged_at>since and m.merged_at<=until) or (m.undone_at>since and m.undone_at<=until)))
    then (select array_agg(id order by id) from tree) end
$$;
revoke all on function weft.merged_throughout(uuid,timestamptz,timestamptz) from public;

-- Names the contacts of the erasures that ended before this version. An uncertain one stays
-- without names, and the owner checks it after a restore. The migration cannot do it: it also
-- runs on a restored copy, whose journal must stay a prefix of the replica.
create function weft.name_past_erasures() returns integer
language plpgsql set search_path='' as $$
declare old record; people uuid[]; n integer:=0;
begin
  for old in select u.entry,e.* from weft.rights_unnamed() u join weft.purpose_erasures e on e.id=u.erasure
      where e.status in ('done','review') and coalesce(e.reason,'') not in
        ('merge_close','withdrawer_unknown','merge_check') loop
    people := coalesce(old.people,weft.merged_throughout(old.subject_id,old.created_at,old.updated_at));
    if people is not null then
      perform weft.rights_name(old.entry,people);
      n := n+1;
    end if;
  end loop;
  return n;
end $$;
revoke all on function weft.name_past_erasures() from public;

create or replace function weft.sweep_purpose_erasures() returns integer
language plpgsql security definer set search_path='' as $$
begin
  return weft.purpose_sweep(100)+weft.name_past_erasures();
end $$;

do $patch$
declare f record; body text; n integer;
begin
  for f in select * from (values
    -- What stays closed.
    ('purpose_erasure_active(uuid)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_closes(e)'),
    ('purpose_erasure_blocks(uuid,uuid,text)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_closes(e)'),
    ('purpose_erasure_blocks(uuid,uuid,text)',1,$x$(e.status='review' and e.reason='withdrawer_unknown')$x$,
      $x$(e.status='review' and (e.reason='withdrawer_unknown' or (e.reason='merge_check' and e.note is null)))$x$),
    ('purpose_stopped(uuid,text,uuid[],text)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_closes(e)'),
    ('purpose_stopped(uuid,text,uuid[],text)',1,$x$(e.status='review' and e.reason='withdrawer_unknown')$x$,
      $x$(e.status='review' and (e.reason='withdrawer_unknown' or (e.reason='merge_check' and e.note is null)))$x$),
    ('purpose_conversation_stop()',1,'weft.purpose_tree(e.subject_id)','weft.purpose_closes(e)'),
    ('original_matches(weft.private_assets,weft.purpose_erasures)',1,'weft.purpose_tree(e.subject_id)',
      'weft.purpose_closes(e)'),
    -- What the engine erases.
    ('purpose_item_apply(uuid)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_group(e)'),
    ('purpose_collect(uuid)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_group(e)'),
    ('purpose_redact_history(uuid)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_group(e)'),
    ('purpose_residue(uuid)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_group(e)'),
    ('purpose_purge(uuid)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_group(e)'),
    ('open_purpose_erasures()',3,'weft.purpose_tree(e.subject_id)','weft.purpose_group(e)'),
    ('purpose_finish(uuid)',1,'weft.purpose_tree(e.subject_id)','weft.purpose_group(e)'),
    ('forget_lost_numbers()',1,'weft.purpose_tree(person)',
      'coalesce((select weft.purpose_group(e) from weft.purpose_erasures e where e.company_id=new.company_id
        and e.id=new.id),weft.replay_people(person),weft.purpose_tree(person))'),
    ('document_close()',1,'weft.purpose_tree(new.id)','coalesce(weft.replay_people(new.id),weft.purpose_tree(new.id))'),
    ('document_forget(uuid)',1,'weft.document_contact_family(who)',
      'coalesce(weft.replay_people(who),weft.document_contact_family(who))'),
    -- An erasure that an older version left in the queue gets its names when it ends.
    ('purpose_finish(uuid)',1,'review boolean; complete boolean;',
      $x$review boolean; complete boolean; named uuid;
  unnamed boolean:=exists(select from weft.rights_replays r where r.company_id=tenant
    and r.xact=pg_current_xact_id() and r.people is null);$x$),
    -- What the copy itself had queued has no names yet, and its merges could not change meanwhile.
    ('purpose_finish(uuid)',1,'  tree := weft.purpose_group(e);','  tree := weft.purpose_group(e);
  unnamed := unnamed and e.people is not null;'),
    ('purpose_finish(uuid)',1,'when review or not complete then','when review or not complete or unnamed then'),
    ('purpose_finish(uuid)',1,'reason=case when complete then null',
      $x$people=tree,
    reason=case when unnamed then 'merge_check' when complete then null$x$),
    ('purpose_finish(uuid)',1,$x$updated_at=clock_timestamp()
    where company_id=tenant and id=p_erasure;$x$,$x$updated_at=clock_timestamp()
    where company_id=tenant and id=p_erasure;
  for named in select entry from weft.rights_unnamed() where erasure=p_erasure loop
    perform weft.rights_name(named,tree);
  end loop;$x$),
    -- A new erasure follows the merges again. A replay brings the names of its entry.
    ('enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid)',1,'status,declaration_id)','status,declaration_id,people)'),
    ('enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid)',1,$x$'queued',snapshot)$x$,
      $x$'queued',snapshot,weft.replay_people(person))$x$),
    ('enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid)',1,'plugin_name=coalesce(',
      'people=excluded.people, plugin_name=coalesce('),
    -- The shared documents go at once, so their contacts are named at once.
    ('capture_withdrawal()',1,$x$withdrawers uuid[] := '{}';$x$,$x$withdrawers uuid[] := '{}'; gone uuid[];$x$),
    ('capture_withdrawal()',1,'    perform weft.withdraw_evidence(new.id,health);',
      '    gone := weft.withdrawal_people(new.id);
    perform weft.withdraw_evidence(new.id,health);'),
    ('capture_withdrawal()',1,'      perform weft.rights_append(7, snap);
    end if;','      perform weft.rights_append(7, snap);
    end if;
    perform weft.rights_name(weft.rights_last(case when health then 4 else 3 end,new.id),gone);'),
    ('consent_answer(bytea,boolean,text,bytea)',1,'        perform weft.rights_append(7, snap);',
      '        perform weft.rights_append(7, snap);
        perform weft.rights_name(weft.rights_last(6,declaration_id),weft.document_contact_family(r.subject));'),
    ('decide_purpose_erasure(uuid,text,text)',2,'    perform weft.rights_append(7, snap);',
      '    perform weft.rights_append(7, snap);
    perform weft.rights_name((select journal_id from weft.purpose_erasures where company_id=tenant and id=p_id),
      weft.document_contact_family(e.subject_id));'),
    -- After a restore the owner puts the merges right first. Then the same declaration erases again.
    ('decide_purpose_erasure(uuid,text,text)',1,$x$if p_decision='erase' and e.reason='withdrawer_unknown' then$x$,
      $x$if p_decision='erase' and e.reason in ('withdrawer_unknown','merge_check') then$x$),
    ('decide_purpose_erasure(uuid,text,text)',1,'    perform weft.rights_append(8, e.subject_id);
    snap := weft.purpose_snapshot(e.plugin, e.purpose);','    perform weft.rights_append(8, e.subject_id);
    snap := case when e.reason=''merge_check'' then e.declaration_id else weft.purpose_snapshot(e.plugin, e.purpose) end;'),
    ('person_request(uuid,text)',1,'        perform weft.rights_append(5,p_subject);',
      '        perform weft.rights_append(5,p_subject);
        perform weft.rights_name(weft.rights_last(5,p_subject),weft.document_contact_family(p_subject));')
  ) v(name, times, needle, replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    n := (length(body)-length(replace(body,f.needle,'')))/length(f.needle);
    if n<>f.times then raise exception 'Unexpected text in %',f.name; end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;

-- The personal documents follow the same names. Operation 9 names each document that went, but the
-- copy can hold one that the live database lost before, with the removal of its plugin. `exact` is
-- the group of an erasure that is known already.
drop function weft.personal_document_forget(uuid,uuid,text);
create function weft.personal_document_forget(who uuid,p_installation uuid default null,p_purpose text default null,
  exact uuid[] default null) returns void language plpgsql volatile set search_path='' as $$
declare gone uuid; replay boolean:=current_setting('weft.rights_replay',true) is not distinct from 'on';
  people uuid[]:=coalesce(weft.replay_people(who),exact,case when replay then array[who]
    else array(select weft.consent_merge_tree(who))||who end);
begin
  for gone in delete from weft.personal_documents d where d.company_id=weft.require_company()
      and d.contact=any(people)
      and (p_installation is null or (d.installation=p_installation and d.purpose=p_purpose))
      returning d.id loop
    if not replay then perform weft.rights_append(9,gone); end if;
  end loop;
end $$;
revoke all on function weft.personal_document_forget(uuid,uuid,text,uuid[]) from public;

create or replace function weft.personal_document_purpose_end() returns trigger
language plpgsql security definer set search_path='' as $$
declare named jsonb:=to_jsonb(new)->'people';
begin
  if weft.current_company_id()=new.company_id then
    perform weft.personal_document_forget((to_jsonb(new)->>tg_argv[0])::uuid,new.plugin,new.purpose,
      case when jsonb_typeof(named)='array' then array(select jsonb_array_elements_text(named)::uuid) end);
  end if;
  return null;
end $$;

-- One entry of the journal, with the contacts that later entries name for it. Without names the
-- entry reaches its own contact alone, and an erasure waits for the owner to check the merges.
create function weft.replay_right(event uuid, seq bigint, op integer, item uuid, people uuid[]) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); ready boolean:=true;
begin
  perform weft.lock_team(tenant);
  if op in (10,11) then
    insert into weft.person_rights(company_id,id,ordinal,operation,subject_id) values(tenant,event,seq,op,item);
    return true;
  end if;
  insert into weft.rights_replays(company_id,xact,people) values(tenant,pg_current_xact_id(),people);
  ready := weft.replay_right(event,seq,op,item);
  -- A refusal and a decision of the owner erase with entry 7, but the documents went with them.
  if op in (6,8) and people is not null then perform weft.document_forget(item); end if;
  delete from weft.rights_replays where company_id=tenant and xact=pg_current_xact_id();
  return ready;
end $$;
revoke all on function weft.replay_right(uuid,bigint,integer,uuid,uuid[]) from public;
