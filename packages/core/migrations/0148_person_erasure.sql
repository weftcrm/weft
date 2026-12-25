-- SPDX-License-Identifier: AGPL-3.0-only
-- The erasure of a whole person takes the records of the plugins too. The request queues one
-- erasure of the purpose engine for each plugin that holds data of the person, with the purpose
-- '*': every purpose at once. When nothing waits any more, the last links go and the person is
-- erased, with every contact merged into them, all or none.

-- The contacts of the person that this transaction erases as one.
alter table weft.purpose_runs add column people uuid[];
-- Only a reminder for the owner: nothing is erased on that day by itself.
alter table weft.purpose_erasure_items add column remind_on date;
-- When the owner kept a whole erasure with a written reason. Null for the decisions of before.
alter table weft.purpose_erasures add column decided_at timestamptz;

create function weft.erasing_people(who uuid) returns uuid[]
language sql stable set search_path='' as $$
  select coalesce(
    (select r.people from weft.purpose_runs r where r.company_id=weft.current_company_id()
      and r.xact=pg_current_xact_id_if_assigned() and who=any(r.people)),
    (select p from weft.replay_people(who) p where who=any(p)), array[who])
$$;
revoke all on function weft.erasing_people(uuid) from public;

create or replace function weft.rights_shared(p_subject uuid,k text,item uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.record_subjects s where s.company_id=weft.require_company()
    and s.kind=k and s.record_id=item
    and (s.ended_at is not null or not s.subject_id=any(weft.erasing_people(p_subject))))
$$;

create function weft.purpose_is(mine text, theirs text) returns boolean
language sql immutable set search_path='' as $$ select mine='*' or mine=theirs $$;
revoke all on function weft.purpose_is(text,text) from public;

-- One declaration for a type that several purposes declare: the one that erases more. Null, so
-- that the owner decides, when they do not agree on whose the data is.
create function weft.whole_entry(entries jsonb) returns jsonb
language sql immutable set search_path='' as $$
  with e as (select value v from jsonb_array_elements($1)),
    p as (select distinct x v from e cross join lateral jsonb_array_elements(coalesce(e.v->'parts','[]')) x),
    whose as (select distinct x.v->'owner' o, x.v->'person' p
      from (select v from e where v->>'erase'='record' union all select v from p) x)
  select case
    when exists(select from e where v->>'erase'='record') then
      case when (select count(*) from whose)=1 then (select v from e where v->>'erase'='record' limit 1) end
    when (select count(*) from p)=(select count(distinct v->>'path') from p) then
      (select v from e limit 1)||jsonb_build_object('parts',(select jsonb_agg(v order by v->>'path') from p)) end
$$;
revoke all on function weft.whole_entry(jsonb) from public;

-- What the card says for every purpose together. A type that no purpose erases stays out: a
-- record of it that belongs to the person waits for the owner.
create function weft.whole_snapshot(installation uuid) returns uuid
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); card jsonb; body jsonb; item uuid;
begin
  select manifest into card from weft.plugins where company_id=tenant and id=installation;
  card := coalesce(card,'{}');
  body := weft.purpose_snapshot_body(card,installation,'*')||jsonb_build_object('whole',true,
    'records',(select coalesce(jsonb_agg(x.entry order by x.entry->>'resource'),'[]') from (
      select weft.whole_entry(jsonb_agg(r order by r->>'purpose')) entry
        from jsonb_array_elements(coalesce(card#>'{data,purposeErasure,records}','[]')) r
        where r->>'erase'<>'none' group by r->>'resource') x where x.entry is not null),
    'evidence',case when card#>'{data,consentEvidence}' is not null then jsonb_build_object(
      'proof',card#>'{data,consentEvidence,proof}','state',card#>'{data,consentEvidence,state}',
      'fields',card#>'{data,consentEvidence,fields}') end);
  item := weft.purpose_declaration_id(body);
  insert into weft.purpose_declarations(company_id,id,body) values(tenant,item,body) on conflict do nothing;
  return item;
end $$;
revoke all on function weft.whole_snapshot(uuid) from public;

-- Everything the plugins hold of these contacts: by a link, open or ended, by an owner of a
-- value, or by a value that names them.
create function weft.person_records(people uuid[])
returns table(plugin uuid, kind text, record_id uuid, resource text, record_key text)
language sql stable set search_path='' as $$
  with linked as materialized (select s.record_id from weft.record_subjects s
    where s.company_id=weft.require_company() and s.kind='plugin' and s.subject_id=any($1))
  select d.plugin,'record',d.id,d.resource,d.record_key from weft.plugin_data d
    where d.company_id=weft.require_company() and (d.contact_id=any($1) or d.id in (select l.record_id from linked l)
      or exists(select from unnest($1) p where strpos(d.value::text,p::text)>0))
  union all select d.plugin,'company',d.id,d.resource,d.record_key from weft.plugin_company_records d
    where d.company_id=weft.require_company() and not d.company_scoped and (d.id in (select l.record_id from linked l)
      or exists(select from unnest($1) p where strpos(d.value::text,p::text)>0))
  union all select s.plugin,'sheet',s.id,s.resource,null from weft.plugin_sheets s
    where s.company_id=weft.require_company() and (s.subject_id=any($1) or s.id in (select l.record_id from linked l)
      or exists(select from weft.plugin_sheet_owners o where o.company_id=s.company_id and o.sheet=s.id
        and o.subject_id=any($1)))
  union all select r.installation,'automation',r.id,r.resource,null from weft.automation_rules r
    where r.company_id=weft.require_company() and r.contact_id=any($1)
  union all select distinct coalesce(a.history_plugin,st.plugin),'original',a.id,null,null from weft.private_assets a
    join weft.record_subjects s on s.company_id=a.company_id and s.kind='asset' and s.record_id=a.id
      and s.subject_id=any($1)
    left join lateral (select c.plugin from jsonb_each(coalesce(a.bindings,'{}')) b
      join weft.plugin_company_records c on c.company_id=a.company_id and c.id::text=b.value->>'state' limit 1) st on true
    where a.company_id=weft.require_company() and a.purpose='consent' and coalesce(a.history_plugin,st.plugin) is not null
$$;
revoke all on function weft.person_records(uuid[]) from public;

-- The plugins with data of the person that no erasure of the whole person has seen yet.
create function weft.person_left(people uuid[]) returns uuid[]
language sql stable set search_path='' as $$
  select array(select distinct r.plugin from weft.person_records($1) r
    where not exists(select from weft.purpose_erasure_items i
      join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
      where i.company_id=weft.require_company() and i.record_id=r.record_id and i.kind=r.kind
        and e.purpose='*' and e.subject_id=any($1)) order by 1)
$$;
revoke all on function weft.person_left(uuid[]) from public;

-- What the owner keeps with a written reason, and its link, outlive the person. The journal does
-- not hold that decision, so in a replay the item waits for the owner again, and stays as well.
create function weft.rights_kept(who uuid, item uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.purpose_erasure_items i
    join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
    where i.company_id=weft.require_company() and i.record_id=$2 and e.purpose='*'
      and e.subject_id=any(weft.erasing_people($1))
      and ((i.outcome='kept' and i.note is not null) or (i.outcome='review' and exists(
        select from weft.rights_replays r where r.company_id=i.company_id and r.xact=pg_current_xact_id_if_assigned()))))
$$;
revoke all on function weft.rights_kept(uuid,uuid) from public;

-- A record of other people alone, whose value names the erased person: only a part that the card
-- gives to that person is theirs.
create function weft.item_entry(e weft.purpose_erasures, entry jsonb, people uuid[], tree uuid[]) returns jsonb
language sql immutable set search_path='' as $$
  select case when (e).purpose<>'*' or coalesce(cardinality(people),0)=0 or people && tree then entry
    when entry->>'erase'='record' and (entry ? 'owner' or entry ? 'person') then entry
    else jsonb_build_object('erase','parts','parts',(select coalesce(jsonb_agg(p),'[]')
      from jsonb_array_elements(coalesce(entry->'parts','[]')) p where p ? 'owner' or p ? 'person')) end
$$;
revoke all on function weft.item_entry(weft.purpose_erasures,jsonb,uuid[],uuid[]) from public;

-- Nothing of this item is the person's. An erasure of the whole person remembers that it looked.
create function weft.purpose_item_other(p_item uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  update weft.purpose_erasure_items i set outcome='erased',reason=null,resource=null,record_key=null,
      updated_at=clock_timestamp()
    from weft.purpose_erasures e where i.company_id=tenant and i.id=p_item
      and e.company_id=tenant and e.id=i.erasure_id and e.purpose='*';
  if not found then delete from weft.purpose_erasure_items where company_id=tenant and id=p_item; end if;
end $$;
revoke all on function weft.purpose_item_other(uuid) from public;

create function weft.without_people(v text, people uuid[]) returns text
language plpgsql immutable set search_path='' as $$
declare who uuid;
begin
  foreach who in array people loop
    v := replace(v,who::text,'00000000-0000-0000-0000-000000000000');
  end loop;
  return v;
end $$;
revoke all on function weft.without_people(text,uuid[]) from public;

-- The last links, for the items that the engine has finished: what remains is not the person's.
create function weft.person_unlink(people uuid[]) returns void
language plpgsql set search_path='' as $$
#variable_conflict use_variable
declare tenant uuid:=weft.require_company(); r record; others uuid[]; names text[];
begin
  names := array(select lower(name) from weft.contacts where company_id=tenant and id=any(people) and name<>'—');
  delete from weft.consent_receipts c where c.company_id=tenant and c.subject=any(people)
    and not weft.rights_kept(c.subject,c.state) and not weft.rights_kept(c.subject,c.proof);
  for r in select distinct i.kind,i.record_id id from weft.purpose_erasure_items i
      join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
      where i.company_id=tenant and e.purpose='*' and e.subject_id=any(people) and i.outcome='erased'
        and i.kind in ('record','company','sheet') loop
    others := array(select x from unnest(weft.purpose_subjects(r.id)
      ||array(select s.subject_id from weft.plugin_sheets s where s.company_id=tenant and s.id=r.id)) x
      where x<>all(people) order by x);
    if r.kind='sheet' and cardinality(others)=0 then
      delete from weft.plugin_sheets where company_id=tenant and id=r.id;
    elsif r.kind='sheet' then
      update weft.plugin_sheet_owners set subject_id=gen_random_uuid(),evidence_id=null
        where company_id=tenant and sheet=r.id and subject_id=any(people);
      update weft.plugin_sheets s set payload=weft.without_people(s.payload::text,people)::jsonb,
          target=weft.without_people(s.target::text,people)::jsonb where s.company_id=tenant and s.id=r.id;
      -- The sheet goes on as one of a person who remains, after the versions that they have.
      update weft.plugin_sheets s set subject_id=others[1],version=1+coalesce((select max(o.version)
          from weft.plugin_sheets o where o.company_id=tenant and o.plugin=s.plugin and o.resource=s.resource
            and o.subject_id=others[1] and o.target=s.target),0)
        where s.company_id=tenant and s.id=r.id and s.subject_id=any(people);
    else
      if r.kind='record' then
        update weft.plugin_data d set contact_id=case when d.contact_id=any(people) then null else d.contact_id end,
            record_key=case when weft.without_people(d.record_key,people)<>d.record_key
                or (d.contact_id=any(people) and exists(select from weft.plugin_data o where o.company_id=tenant
                  and o.plugin=d.plugin and o.resource=d.resource and o.record_key=d.record_key and o.contact_id is null))
              then gen_random_uuid()::text else d.record_key end,
            label=case when cardinality(others)=0 or exists(select from unnest(names) n where strpos(lower(d.label),n)>0)
              then '—' else d.label end,
            value=weft.without_people(d.value::text,people)::jsonb,version=d.version+1
          where d.company_id=tenant and d.id=r.id;
      else
        update weft.plugin_company_records d set
            record_key=case when weft.without_people(d.record_key,people)<>d.record_key
              then gen_random_uuid()::text else d.record_key end,
            label=case when cardinality(others)=0 or exists(select from unnest(names) n where strpos(lower(d.label),n)>0)
              then '—' else d.label end,
            value=weft.without_people(d.value::text,people)::jsonb,version=d.version+1
          where d.company_id=tenant and d.id=r.id;
      end if;
      update weft.plugin_numbers set record_key='—' where company_id=tenant and record_id=r.id
        and weft.without_people(record_key,people)<>record_key;
    end if;
    delete from weft.record_subjects where company_id=tenant and kind='plugin' and record_id=r.id
      and subject_id=any(people);
  end loop;
end $$;
revoke all on function weft.person_unlink(uuid[]) from public;

-- An assigned number stays used, but it forgets the key of the record that an erasure removed.
create function weft.forget_number_key() returns trigger language plpgsql set search_path='' as $$
begin
  if weft.purpose_engine_active() then
    update weft.plugin_numbers set record_key='—' where company_id=old.company_id and record_id=old.id;
  end if;
  return null;
end $$;
revoke all on function weft.forget_number_key() from public;
create trigger forget_number_key after delete on weft.plugin_data
  for each row execute function weft.forget_number_key();
create trigger forget_number_key after delete on weft.plugin_company_records
  for each row execute function weft.forget_number_key();

-- What only the owner can clear, before any data of a plugin goes.
create function weft.person_blocked(people uuid[]) returns boolean
language sql stable set search_path='' as $$
  select exists(select from unnest($1) p(id) cross join lateral unnest(weft.rights_modules(p.id)) m
      where m not in ('plugin','automation','asset','purpose'))
    or exists(select from weft.consent_receipts where company_id=weft.require_company()
      and responder=any($1) and not subject=any($1))
    or exists(select from weft.purpose_holds h
      join weft.purpose_erasure_items i on i.company_id=h.company_id and i.id=h.item_id
      join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
      where h.company_id=weft.require_company() and e.subject_id=any($1) and e.purpose<>'*')
    -- An original of a consent goes through the engine. Any other shared original does not.
    or exists(select from weft.record_subjects s
      left join weft.private_assets a on a.company_id=s.company_id and a.id=s.record_id
      where s.company_id=weft.require_company() and s.kind='asset' and s.subject_id=any($1)
        and weft.rights_shared(s.subject_id,'asset',s.record_id) and a.purpose is distinct from 'consent')
    or exists(select from weft.conversation_attachments x
      join weft.conversation_messages m on m.company_id=x.company_id and m.id=x.message_id
      join weft.conversation_threads t on t.company_id=m.company_id and t.id=m.thread_id
      join weft.record_subjects s on s.company_id=x.company_id and s.record_id=x.id and s.kind='asset'
      where x.company_id=weft.require_company()
        and coalesce(s.subject_id=any($1),false)<>coalesce(t.contact_id=any($1),false))
$$;
revoke all on function weft.person_blocked(uuid[]) from public;

-- The erasure of one contact, by the owner or by the job that ends what the owner asked.
create function weft.person_trace(who uuid, by_owner boolean) returns void
language plpgsql set search_path='' as $$
declare fact uuid:=gen_random_uuid();
begin
  if by_owner then perform weft.rights_trace(who,'erased'); return; end if;
  perform weft.open_action_attempt(fact,'system','purpose_erasures','cli','core.contact.data_erased',1,'contact',who,'rights',30);
  perform weft.write_action_fact(fact,'succeeded','system','purpose_erasures','cli','core.contact.data_erased',1,'contact',who,null);
  perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.person_trace(uuid,boolean) from public;
update weft_meta.actions set allow_system=array['purpose_erasures'] where action_id='core.contact.data_erased';

-- Goes as far as it can: 'erased', 'running' while the job has records to pass, or 'waiting' for
-- the owner.
create function weft.person_erase_run(root uuid, by_owner boolean) returns text
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); tree uuid[]; started boolean; installation uuid; snap uuid; who uuid;
  outcome text:='waiting';
begin
  perform weft.lock_team(tenant);
  tree := weft.purpose_tree(root);
  started := weft.purpose_engine_begin();
  update weft.purpose_runs set people=tree where company_id=tenant and xact=pg_current_xact_id();
  if not weft.person_blocked(tree) then
    foreach installation in array weft.person_left(tree) loop
      -- The request comes before the first erasure: entry 8 never follows an unrelated withdrawal.
      if not weft.rights_pending(root) then
        perform weft.rights_append(5,root);
        perform weft.rights_name(weft.rights_last(5,root),tree);
      end if;
      perform weft.rights_append(8,root);
      snap := weft.whole_snapshot(installation);
      perform weft.enqueue_purpose_erasure(root,installation,'*','owner',weft.rights_last(8,root),snap);
      perform weft.rights_append(7,snap);
    end loop;
    if by_owner then perform weft.purpose_sweep(100); end if;
    if exists(select from weft.purpose_erasures where company_id=tenant and subject_id=root and purpose='*'
        and status in ('queued','running')) then outcome := 'running';
    elsif not exists(select from weft.purpose_erasures where company_id=tenant and subject_id=root and purpose='*'
        and status<>'done') then
      begin
        perform weft.person_unlink(tree);
        if exists(select from unnest(tree) t(id) where cardinality(weft.rights_modules(t.id))>0) then
          raise exception 'something remains' using errcode='WPB01';
        end if;
        outcome := 'erased';
      exception when sqlstate 'WPB01' then null;
      end;
    end if;
  end if;
  if outcome='erased' then
    -- The deepest contact first: a contact cannot change after the one that took it is erased.
    for who in with recursive down(id,depth) as (select root,0 union all select c.id,d.depth+1
        from down d join weft.contacts c on c.company_id=tenant and c.merged_into=d.id)
        select d.id from down d join weft.contacts c on c.company_id=tenant and c.id=d.id
          where c.erased_at is null order by d.depth desc,d.id loop
      perform weft.rights_append(1,who);
      if cardinality(tree)>1 then perform weft.rights_name(weft.rights_last(1,who),tree); end if;
      if not weft.erase_subject(who) then raise exception 'review required'; end if;
      -- The owner acts on the contact that remained. The ones merged into it follow.
      perform weft.person_trace(who,by_owner and who=root);
    end loop;
  end if;
  update weft.purpose_runs set people=null where company_id=tenant and xact=pg_current_xact_id();
  perform weft.purpose_engine_end(started);
  return outcome;
end $$;
revoke all on function weft.person_erase_run(uuid,boolean) from public;

-- After a decision of the owner, or from the job: ends a request whose items are all settled,
-- for the contacts that the owner confirmed. What an erased person had left goes with its links.
create function weft.person_erase_resume(root uuid, by_owner boolean) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); tree uuid[]:=weft.purpose_tree(root); started boolean;
begin
  if weft.rights_pending(root) then
    return not exists(select from weft.purpose_erasures where company_id=tenant and subject_id=root and purpose='*'
        and (status<>'done' or people is distinct from tree))
      and weft.person_erase_run(root,by_owner)='erased';
  end if;
  if exists(select from weft.contacts where company_id=tenant and id=root and erased_at is not null) then
    started := weft.purpose_engine_begin();
    update weft.purpose_runs set people=tree where company_id=tenant and xact=pg_current_xact_id();
    perform weft.person_unlink(tree);
    delete from weft.purpose_erasure_items i using weft.purpose_erasures e where i.company_id=tenant
      and e.company_id=tenant and e.id=i.erasure_id and e.subject_id=root and i.outcome='erased';
    delete from weft.purpose_erasures e where e.company_id=tenant and e.subject_id=root and e.status='done'
      and not exists(select from weft.purpose_erasure_items i where i.company_id=tenant and i.erasure_id=e.id);
    update weft.purpose_runs set people=null where company_id=tenant and xact=pg_current_xact_id();
    perform weft.purpose_engine_end(started);
  end if;
  return false;
end $$;
revoke all on function weft.person_erase_resume(uuid,boolean) from public;

create or replace function weft.sweep_purpose_erasures() returns integer
language plpgsql security definer set search_path='' as $$
declare n integer; root uuid;
begin
  n := weft.purpose_sweep(100)+weft.name_past_erasures();
  for root in select e.subject_id from weft.purpose_erasures e where e.company_id=weft.require_company()
      and e.purpose='*' group by 1 having bool_and(e.status='done') loop
    if weft.rights_pending(root) and weft.person_erase_resume(root,false) then n := n+1; end if;
  end loop;
  return n;
end $$;

create or replace function weft.erase_subject(p_subject uuid) returns boolean
language plpgsql set search_path='' as $$
declare started boolean; result boolean;
begin
  started := weft.purpose_engine_begin();
  perform weft.person_unlink(weft.erasing_people(p_subject));
  result := weft.erase_subject_before_purpose(p_subject);
  -- The notices of a contact that was given or taken (0144, 0146) name who had it.
  if result then
    delete from weft.notifications where company_id=weft.require_company() and subject_id=p_subject
      and kind in ('contact_received','contact_lost','contact_taken','contact_taken_team');
  end if;
  perform weft.purpose_engine_end(started);
  return result;
end $$;

do $patch$
declare f record; body text; n integer;
begin
  for f in select * from (values
    -- Every purpose at once.
    ('purpose_erasure_blocks(uuid,uuid,text)',1,'e.purpose=$3','weft.purpose_is(e.purpose,$3)'),
    ('purpose_stopped(uuid,text,uuid[],text)',1,'e.purpose=p_purpose','weft.purpose_is(e.purpose,p_purpose)'),
    ('sheet_closed_fields(uuid)',1,$x$e.purpose=coalesce(s.target->>'purpose', e.purpose)$x$,
      $x$weft.purpose_is(e.purpose,coalesce(s.target->>'purpose', e.purpose))$x$),
    ('sheet_value_whose(uuid,uuid[],text)',1,'c.purposes[1]=$3','weft.purpose_is($3,c.purposes[1])'),
    ('purpose_sheet_close(uuid,uuid[],text)',1,'o.purpose=p_purpose','weft.purpose_is(p_purpose,o.purpose)'),
    ('purpose_residue(uuid)',1,'o.purpose=e.purpose','weft.purpose_is(e.purpose,o.purpose)'),
    ('purpose_finish(uuid)',1,'and purpose=e.purpose and','and weft.purpose_is(e.purpose,purpose) and'),
    -- The receipts of a whole person go with the last links: until then one can be what the owner decides about.
    ('queue_uncertain_originals()',1,'a.consent_purpose=new.purpose','weft.purpose_is(new.purpose,a.consent_purpose)'),
    ('original_waits(uuid)',1,'e.purpose=a.consent_purpose','weft.purpose_is(e.purpose,a.consent_purpose)'),
    ('receipt_cut(weft.plugin_company_records,jsonb,uuid[],jsonb,text)',1,
      $x$st.value->>(evidence#>>'{fields,purpose}')=p_purpose$x$,
      $x$weft.purpose_is(p_purpose,st.value->>(evidence#>>'{fields,purpose}'))$x$),
    ('receipt_cut(weft.plugin_company_records,jsonb,uuid[],jsonb,text)',1,$x$ticket.body->>'purpose'=p_purpose$x$,
      $x$ticket.body->>'purpose'=st.value->>(evidence#>>'{fields,purpose}')$x$),
    ('personal_document_forget(uuid,uuid,text,uuid[])',1,'d.purpose=p_purpose','weft.purpose_is(p_purpose,d.purpose)'),
    -- The items decide, not the purposes that the card completes.
    ('purpose_snapshot_complete(jsonb)',1,'  if snap is null or',
      $x$  if snap->'whole'='true'::jsonb then return true; end if;
  if snap is null or$x$),
    ('purpose_collect(uuid)',1,$x$  state_res := snap#>>'{evidence,state}';$x$,$x$  if e.purpose='*' then
    insert into weft.purpose_erasure_items as i (company_id,erasure_id,kind,record_id,resource,record_key,outcome)
      select tenant,p_erasure,r.kind,r.record_id,r.resource,r.record_key,'pending'
        from weft.person_records(tree) r where r.plugin=e.plugin
      on conflict (company_id,erasure_id,kind,record_id) do update set outcome='pending',
        resource=excluded.resource,record_key=excluded.record_key,updated_at=clock_timestamp() where i.outcome='erased';
    -- What the owner had kept after a withdrawal keeps its written reason.
    update weft.purpose_erasure_items i set outcome='kept',note=k.note,decided_by=k.decided_by,decided_at=k.decided_at
      from weft.purpose_erasure_items k join weft.purpose_erasures p on p.company_id=k.company_id and p.id=k.erasure_id
      where i.company_id=tenant and i.erasure_id=p_erasure and i.outcome='pending' and k.company_id=tenant
        and k.kind=i.kind and k.record_id=i.record_id and k.outcome='kept' and k.note is not null
        and p.id<>e.id and p.subject_id=any(tree);
    return;
  end if;
  state_res := snap#>>'{evidence,state}';$x$),
    -- A proof is verified through its state, so the states go last.
    ('purpose_sweep(integer)',1,'order by kind, id limit','order by coalesce(kind=''company'' and resource=(
        select d.body#>>''{evidence,state}'' from weft.purpose_erasures e join weft.purpose_declarations d
          on d.company_id=e.company_id and d.id=e.declaration_id where e.company_id=tenant and e.id=job),false), kind, id limit'),
    ('purpose_item_apply(uuid)',1,'weft.purpose_entry(snap,d.resource), tree',
      'weft.item_entry(e, weft.purpose_entry(snap,d.resource), people, tree), tree'),
    ('purpose_item_apply(uuid)',1,'weft.purpose_entry(snap,c.resource), tree',
      'weft.item_entry(e, weft.purpose_entry(snap,c.resource), people, tree), tree'),
    -- The record of a withdrawal stays after an erasure of one purpose, not after the person.
    ('purpose_item_apply(uuid)',1,$x$if c.resource=snap#>>'{evidence,state}' then$x$,
      $x$if e.purpose='*' and cardinality(weft.purpose_subjects(c.id))>0 and weft.purpose_subjects(c.id)<@tree
        and (c.resource=snap#>>'{evidence,state}'
          or exists(select from unnest(tree) t where weft.own_consent_record(t,c.id)))
        and not exists(select from weft.consent_receipts r where r.company_id=tenant and c.id in (r.state,r.proof)
          and not r.responder=any(tree)) then
      -- The consent that a person gave alone for themselves goes with them, whatever the card says.
      -- One that somebody else gave for them waits for the owner, with its proof.
      delete from weft.plugin_company_records where company_id=tenant and id=c.id;
      perform weft.purpose_item_done(p_item,'erased',null);
      return;
    end if;
    if e.purpose<>'*' and c.resource=snap#>>'{evidence,state}' then$x$),
    -- An uncertain original of this person alone goes with them, as it did.
    ('purpose_item_apply(uuid)',1,'id=item.record_id and owner_uncertain)',$x$id=item.record_id and owner_uncertain)
        and not (e.purpose='*' and not exists(select from weft.record_subjects where company_id=tenant and kind='asset'
          and record_id=item.record_id and not subject_id=any(tree)))$x$),
    ('purpose_item_apply(uuid)',1,'      delete from weft.purpose_erasure_items where company_id=tenant and id=p_item;
      return;',$x$      -- A sheet of the person alone goes whole at the end, so its type must say so first.
      if e.purpose='*' and plain is null and s.subject_id=any(tree) and weft.purpose_subjects(s.id)<@tree then
        perform weft.purpose_item_done(p_item,'review','undeclared');
      else perform weft.purpose_item_other(p_item); end if;
      return;$x$),
    ('purpose_apply_value(uuid,text,uuid,jsonb,jsonb,uuid[])',2,
      'delete from weft.purpose_erasure_items where company_id=tenant and id=p_item;',
      'perform weft.purpose_item_other(p_item);'),
    ('purpose_redact_history(uuid)',1,$x$outcome in ('erased','review')$x$,$x$outcome in ('erased','review') and resource is not null$x$),
    ('purpose_purge(uuid)',1,'and cardinality(path)=0);',$x$and cardinality(path)=0)
    or (item.reason='undeclared' and exists(select from weft.purpose_erasures x
      where x.company_id=tenant and x.id=item.erasure_id and x.purpose='*'));$x$),
    -- A kept record outlives its person, and the owner can still erase it.
    ('guard_erased()',1,$x$  if tg_table_name='contacts' then$x$,
      $x$  if tg_table_name='plugin_data' and weft.purpose_engine_active() then return new; end if;
  if tg_table_name='contacts' then$x$),
    -- What holds the erasure, for a person of several contacts and with records that the owner keeps.
    ('rights_modules(uuid)',1,'where merged_into=$1 or (id=$1 and merged_into is not null)',
      'where (merged_into=$1 and not id=any(weft.erasing_people($1)))
      or (id=$1 and not merged_into=any(weft.erasing_people($1)))'),
    ('rights_modules(uuid)',1,'where s.subject_id=$1
      and (s.kind',$x$where s.subject_id=$1
      and not (s.kind in ('plugin','asset') and weft.rights_kept($1,s.record_id))
      and (s.kind$x$),
    ('rights_modules(uuid)',1,'and not weft.own_consent_record($1,state)',
      'and not weft.own_consent_record($1,state) and not weft.rights_kept($1,state)'),
    ('rights_modules(uuid)',1,'from weft.plugin_data where contact_id=$1',
      'from weft.plugin_data where contact_id=$1 and not weft.rights_kept($1,id)'),
    ('rights_modules(uuid)',1,'from weft.automation_rules where contact_id=$1',
      'from weft.automation_rules where contact_id=$1 and not weft.rights_kept($1,id)'),
    ('rights_modules(uuid)',1,'      where e.subject_id=$1','      where e.subject_id=$1 and not weft.rights_kept($1,h.record_id)'),
    ('erase_subject_before_purpose(uuid)',2,$x$select record_id from weft.record_subjects where kind='asset' and subject_id=p_subject$x$,
      $x$select record_id from weft.record_subjects where kind='asset' and subject_id=p_subject
      and not weft.rights_kept(p_subject,record_id)$x$),
    -- A relation that the erasure of the other person has emptied is done.
    ('erase_subject_before_purpose(uuid)',1,'where company_id=tenant and p_subject in(first_id,second_id)',
      'where company_id=tenant and p_subject in(first_id,second_id) and type is not null'),
    ('erase_subject_before_purpose(uuid)',1,'and d.id in (r.proof,r.state)',
      'and d.id in (r.proof,r.state) and not weft.rights_kept(p_subject,d.id)'),
    ('erase_subject_before_purpose(uuid)',1,'delete from weft.record_subjects where company_id=tenant and subject_id=p_subject;',
      $x$delete from weft.record_subjects where company_id=tenant and subject_id=p_subject
        and not (kind in ('plugin','asset') and weft.rights_kept(p_subject,record_id));$x$),
    ('erase_subject_before_purpose(uuid)',1,'delete from weft.purpose_erasures where company_id=tenant and subject_id=p_subject;',
      $x$delete from weft.purpose_erasures e where e.company_id=tenant and e.subject_id=p_subject
    and not exists(select from weft.purpose_erasure_items i where i.company_id=tenant and i.erasure_id=e.id
      and e.purpose='*' and weft.rights_kept(p_subject,i.record_id));
  delete from weft.purpose_erasure_items i using weft.purpose_erasures e where i.company_id=tenant
    and e.company_id=tenant and e.id=i.erasure_id and e.subject_id=p_subject and i.outcome='erased';$x$),
    -- The request of the owner: 'erase:3' confirms the three contacts of one person.
    ('person_request(uuid,text)',1,'declare tenant uuid:=weft.require_company();',
      $x$declare contacts integer:=coalesce(substring(op from '^(?:erase|resolve):([1-9][0-9]{0,5})$')::integer,1);
  tree uuid[]:=weft.purpose_tree(p_subject); state text:='waiting'; earlier boolean;
  tenant uuid:=weft.require_company();$x$),
    ('person_request(uuid,text)',1,$x$  if op<>'check' then$x$,$x$  if op ~ '^(erase|resolve):[1-9][0-9]{0,5}$' then op := split_part(op,':',1); end if;
  if op<>'check' then$x$),
    ('person_request(uuid,text)',1,$x$jsonb_build_object('calendarCopies',weft.rights_calendar_copies(p_subject))$x$,
      $x$jsonb_build_object('contacts',cardinality(tree),
    'calendarCopies',(select sum(weft.rights_calendar_copies(t)) from unnest(tree) t))$x$),
    ('person_request(uuid,text)',1,'    perform weft.file_lock_quota(tenant,p_subject);
    perform from weft.contacts where id=p_subject for update;',
      '    tree := weft.purpose_tree(p_subject);
    perform weft.file_lock_quota(tenant,t) from unnest(tree) t;
    perform from weft.contacts c where c.id=any(tree) order by c.id for update;'),
    ('person_request(uuid,text)',1,'where s.subject_id=p_subject and (r.assignee','where s.subject_id=any(tree) and (r.assignee'),
    ('person_request(uuid,text)',1,'    copies:=weft.rights_calendar_copies(p_subject);',
      '    copies:=(select sum(weft.rights_calendar_copies(t)) from unnest(tree) t);'),
    ('person_request(uuid,text)',1,$x$    if (review and op='erase') or cardinality(weft.rights_modules(p_subject))>0 then
      if not review then
        perform weft.rights_append(5,p_subject);
        perform weft.rights_name(weft.rights_last(5,p_subject),weft.document_contact_family(p_subject));
        perform weft.rights_trace(p_subject,'held');
      end if;
      perform weft.hold_subject(p_subject);
      return jsonb_build_object('review',true,'calendarCopies',copies);
    end if;
    review:=exists(select from weft.conversation_messages m where m.company_id=tenant
      and m.thread_id=any(weft.web_covers(array[p_subject])) and weft.web_prior(m.id));
    perform weft.rights_append(1,p_subject);
    if not weft.erase_subject(p_subject) then raise exception 'review required'; end if;
    perform weft.rights_trace(p_subject,'erased');
    return jsonb_build_object('review',review,'calendarCopies',copies);$x$,$x$    earlier:=exists(select from weft.conversation_messages m where m.company_id=tenant
      and m.thread_id=any(weft.web_covers(tree)) and weft.web_prior(m.id));
    -- The owner confirms every contact of the person, and can see the site of each.
    if (op='resolve' or not review) and cardinality(tree)=contacts and not exists(select from weft.contacts c
        where c.company_id=tenant and c.id=any(tree) and not c.site_id=any(weft.person_sites(viewer))) then
      state:=weft.person_erase_run(p_subject,true);
    end if;
    if state='erased' then return jsonb_build_object('review',earlier,'calendarCopies',copies); end if;
    if not review then
      if not weft.rights_pending(p_subject) then
        perform weft.rights_append(5,p_subject);
        perform weft.rights_name(weft.rights_last(5,p_subject),weft.document_contact_family(p_subject));
      end if;
      perform weft.rights_trace(p_subject,'held');
    end if;
    perform weft.hold_subject(t) from unnest(tree) t;
    return jsonb_build_object('review',true,'calendarCopies',copies)
      ||case when state='running' then '{"progress":true}'::jsonb else '{}'::jsonb end;$x$),
    ('open_purpose_erasures()',1,$x$'reason',i.reason,$x$,$x$'reason',i.reason,'resource',i.resource,'remind',i.remind_on,
        'decided',case when i.note is not null then jsonb_build_object('at',i.decided_at,
          'by',(select u.name from weft_auth.users u where u.id=i.decided_by)) end,$x$),
    ('decide_purpose_erasure(uuid,text,text)',1,'note=btrim(p_note), decided_by=viewer,',
      'note=btrim(p_note), decided_by=viewer, decided_at=clock_timestamp(),'),
    ('decide_purpose_item(uuid,text,text)',1,$x$and i.outcome='review' for update$x$,$x$and (i.outcome='review'
      or (p_decision='erase' and i.outcome='kept' and i.note is not null and exists(select from weft.purpose_erasures x
        where x.company_id=tenant and x.id=i.erasure_id and x.purpose='*' and x.status in ('done','review')))) for update$x$),
    ('decide_purpose_item(uuid,text,text)',1,$x$if e.status<>'review' or not$x$,$x$if (e.status<>'review' and item.outcome<>'kept') or not$x$),
    ('decide_purpose_item(uuid,text,text)',1,'  retry := ',$x$  if item.outcome='kept' then
    update weft.purpose_erasures set status='review' where company_id=tenant and id=e.id;
  end if;
  retry := not (e.purpose='*' and item.reason is not distinct from 'undeclared') and $x$),
    ('decide_purpose_item(uuid,text,text)',1,'    perform weft.purpose_item_run(p_item);',$x$    perform weft.purpose_item_run(p_item);
    if item.outcome='kept' and exists(select from weft.purpose_erasure_items
        where company_id=tenant and id=p_item and outcome='review') then
      perform weft.purpose_purge(p_item);
      update weft.purpose_erasure_items set outcome='erased' where company_id=tenant and id=p_item;
    end if;$x$),
    -- Data that waits for the owner outlives the retention of its plugin. It must not stop the
    -- sweep of the others either.
    ('sweep_plugin_installations()',1,$x$and p.retain_until < pg_catalog.statement_timestamp()$x$,
      $x$and p.retain_until < pg_catalog.statement_timestamp()
         and not exists(select from weft.purpose_erasures e where e.company_id=p.company_id and e.plugin=p.id
           and e.status<>'done')$x$),
    ('decide_purpose_item(uuid,text,text)',1,'  perform weft.purpose_engine_end(started);',$x$  perform weft.purpose_engine_end(started);
  if e.purpose='*' then perform weft.person_erase_resume(e.subject_id,true); end if;$x$)
  ) v(name, times, needle, replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    n := (length(body)-length(replace(body,f.needle,'')))/length(f.needle);
    if n<>f.times then raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;

-- Who kept a whole erasure with a written reason, and when. The name stays when that person is
-- no longer active. The result has one more column, so the function is made again.
do $decided$
declare body text:=pg_get_functiondef('weft.open_purpose_erasures()'::regprocedure); needle text; replacement text;
begin
  foreach needle in array array['withdrawal uuid)','then e.journal_id end'] loop
    replacement := case needle when 'withdrawal uuid)' then 'withdrawal uuid, decided jsonb)'
      else $x$then e.journal_id end,
    case when e.note is not null then jsonb_build_object('at',e.decided_at,
      'by',(select u.name from weft_auth.users u where u.id=e.decided_by)) end$x$ end;
    if (length(body)-length(replace(body,needle,'')))/length(needle)<>1 then
      raise exception 'Unexpected text in open_purpose_erasures(): %',needle; end if;
    body := replace(body,needle,replacement);
  end loop;
  drop function weft.open_purpose_erasures();
  execute body;
end $decided$;
revoke all on function weft.open_purpose_erasures() from public;
grant execute on function weft.open_purpose_erasures() to weft_business;

-- The day on which the owner wants to look again at what they kept.
create function weft.remind_purpose_item(p_item uuid, p_on date) returns boolean
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.import_require_owner();
begin
  perform weft.lock_team(tenant);
  update weft.purpose_erasure_items i set remind_on=p_on from weft.purpose_erasures e
    where i.company_id=tenant and i.id=p_item and i.outcome='kept' and i.note is not null
      and e.company_id=tenant and e.id=i.erasure_id and weft.purpose_owner_scope(viewer,e.subject_id);
  return found;
end $$;
revoke all on function weft.remind_purpose_item(uuid,date) from public;
grant execute on function weft.remind_purpose_item(uuid,date) to weft_business;

-- The owner sees how many contacts the person has, and what holds any of them.
drop function weft.open_rights();
create function weft.open_rights()
returns table(subject_id uuid,modules text[],erasure boolean,calendar_copies integer,contacts integer)
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  perform weft.import_require_owner();
  -- Operation 4 is also the durable review request for any inseparable
  -- original left by withdrawal. It never authorizes whole-person erasure.
  return query select c.id,
    case when p.pending then array(select distinct m from unnest(p.tree) t(id)
      cross join lateral unnest(weft.rights_modules(t.id)) m where m<>'merge' order by 1) else array['asset'] end,
    p.pending,(select sum(weft.rights_calendar_copies(t))::integer from unnest(p.tree) t),cardinality(p.tree)
    from weft.contacts c cross join lateral (
      select weft.rights_pending(c.id) pending,weft.purpose_tree(c.id) tree) p
    where c.company_id=weft.require_company() and c.assignee=viewer and c.site_id=any(weft.person_sites(viewer))
      and c.merged_into is null and (p.pending or exists(
        select from weft.record_subjects s join weft.private_assets a on a.id=s.record_id and a.company_id=s.company_id
        join weft.person_rights j on j.company_id=a.company_id and j.operation=4
          and j.subject_id::text=a.bindings->s.subject_id::text->>'state'
        where s.kind='asset' and s.subject_id=c.id and c.erased_at is null
          and weft.rights_shared(c.id,'asset',a.id))) order by c.id;
end $$;
revoke all on function weft.open_rights() from public;
grant execute on function weft.open_rights() to weft_business;
