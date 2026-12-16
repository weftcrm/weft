-- SPDX-License-Identifier: AGPL-3.0-only
-- Serialize the sliding windows across all grants of the same person.
alter table weft.assistant_person_rates add column writes jsonb not null default '[]';
create function weft.assistant_write(p_tool text,p_record uuid default null,p_fact uuid default null) returns void
language plpgsql security definer set search_path='' as $$
declare
  p weft.session_proofs := weft.current_proof();
  recent jsonb;
  stamp timestamptz;
  minute_count integer;
  same_count integer;
  bucket text := p_tool;
begin
  if p.credential is distinct from 'assistant' or p.level is distinct from 'write'
     or p_tool is null or length(p_tool)>64 then
    raise exception 'write credential required' using errcode='42501';
  end if;
  perform weft.check_assistant(p);
  if p_tool='contact.mark_customer' then
    bucket := 'contact.status_set';
  elsif p_tool='history.undo' then
    bucket := case split_part(weft.history_undo_target('contact',p_record,p_fact)->>'action','@',1)
      when 'core.contact.status_changed' then 'contact.status_set'
      when 'core.contact.became_customer' then 'contact.status_set'
      when 'core.contact.phone_changed' then 'contact.phone_change'
      when 'core.contact.relation_changed' then 'contact.relation_set'
      when 'core.contact.task_changed' then 'contact.task_change'
      when 'core.contact.custom_value_changed' then 'contact.custom_set'
      when 'core.contact.private_custom_value_changed' then 'contact.private_custom_set'
      when 'core.contact.file_restored' then 'contact.file_restore'
      else p_tool end;
  end if;
  insert into weft.assistant_person_rates(company_id,id) values(p.company_id,p.person)
    on conflict do nothing;
  select writes into strict recent from weft.assistant_person_rates
    where company_id=p.company_id and id=p.person for update;
  stamp := clock_timestamp();
  select coalesce(jsonb_agg(v),'[]'),
    count(*) filter(where (v->>0)::timestamptz>stamp-interval '1 minute'),
    count(*) filter(where v->>1=bucket)
    into recent,minute_count,same_count from jsonb_array_elements(recent) v
    where (v->>0)::timestamptz>stamp-interval '10 minutes';
  if minute_count>=30 then raise exception 'slow_down' using errcode='54000'; end if;
  if same_count>=10 then
    if bucket='contact.status_set' then raise exception 'use_bulk_tool' using errcode='54000'; end if;
    raise exception 'slow_down' using errcode='54000';
  end if;
  update weft.assistant_person_rates set writes=recent || jsonb_build_array(jsonb_build_array(stamp,bucket))
    where company_id=p.company_id and id=p.person;
end $$;
revoke all on function weft.assistant_write(text,uuid,uuid) from public;
grant execute on function weft.assistant_write(text,uuid,uuid) to weft_assistant;

-- Store only digests of the caller's key and arguments. A key can be
-- claimed before its invitation is inserted in the same transaction.
create table weft.assistant_request_keys (
  id uuid not null default gen_random_uuid(),
  company_id uuid not null,
  unique(company_id,id),
  connection uuid not null,
  tool text not null,
  identity text not null,
  digest text not null,
  confirmation uuid unique,
  reusable_after timestamptz,
  primary key(company_id,connection,tool,identity),
  foreign key(company_id,confirmation) references weft.assistant_confirmations(company_id,id) on delete cascade
);
alter table weft.assistant_request_keys enable row level security;
alter table weft.assistant_request_keys force row level security;
create policy tenant on weft.assistant_request_keys using(company_id=weft.current_company_id());
create index request_expiration on weft.assistant_request_keys(company_id,reusable_after);

create function weft.release_request_key() returns trigger
language plpgsql set search_path='' as $$
begin
  update weft.assistant_request_keys set reusable_after=new.ended_at+interval '10 minutes'
    where confirmation=new.id;
  return new;
end $$;
revoke all on function weft.release_request_key() from public;
create trigger release_request_key after update of state on weft.assistant_confirmations
  for each row when (new.ended_at is not null) execute function weft.release_request_key();

alter function weft.sweep_assistants() rename to sweep_assistant_grants;
create function weft.sweep_assistants() returns integer
language plpgsql security definer set search_path='' as $$
declare n integer := weft.sweep_assistant_grants();
begin
  delete from weft.assistant_request_keys where confirmation in
    (select confirmation from weft.assistant_request_keys where reusable_after<=clock_timestamp()
     order by reusable_after limit 500 for update skip locked);
  return n;
end $$;
revoke all on function weft.sweep_assistants() from public;
revoke all on function weft.sweep_assistant_grants() from weft_jobs;
grant execute on function weft.sweep_assistants() to weft_jobs;

create function weft.confirmation_result(p_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  p weft.session_proofs := weft.current_proof();
  r weft.assistant_confirmations;
begin
  if p.credential is distinct from 'assistant' then
    raise exception 'missing proof' using errcode='42501';
  end if;
  perform weft.check_assistant(p);
  select * into r from weft.assistant_confirmations where id=p_id and connection=p.connection;
  if not found then raise exception 'confirmation unavailable' using errcode='42501'; end if;
  return jsonb_build_object('confirmation',r.id,'expires',r.expires_at,'status',
    case when r.state='pending' and r.expires_at<=clock_timestamp()
           or r.state='approved' and r.approved_until<=clock_timestamp() then 'expired'
    else r.state end,'outcome',r.outcome);
end $$;
revoke all on function weft.confirmation_result(uuid) from public;
grant execute on function weft.confirmation_result(uuid) to weft_assistant;

-- The request entry point owns deduplication and admission for every invitation.
revoke execute on function weft.request_confirmation(text,uuid,jsonb) from weft_assistant;
create table weft_meta.assistant_reviews (
  tool text primary key,
  action_id text unique not null,
  action_version integer not null default 1,
  foreign key (action_id,action_version) references weft_meta.actions
);
insert into weft_meta.assistant_reviews(tool,action_id) values
  ('contact.merge','core.contact.merged'),('contact.unmerge','core.contact.unmerged'),
  ('contact.status_bulk','core.contact.status_changed_many'),
  ('person.roles_set','core.person.roles_set'),('person.sites_set','core.person.sites_set');

create function weft.assistant_request(p_tool text,p_action text,p_target uuid,p_input jsonb,p_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  p weft.session_proofs := weft.current_proof();
  args text := weft.review_digest(jsonb_build_array(p_action,p_target,p_input));
  ident text := case when p_key is null then 'args:'||args else 'key:'||weft.review_digest(to_jsonb(p_key)) end;
  existing weft.assistant_request_keys;
  request uuid;
begin
  if p.credential is distinct from 'assistant' or p.level is distinct from 'write'
    or p_tool is null or p_action is null or length(p_key) not between 1 and 64
    or not exists(select from weft_meta.assistant_reviews where tool=p_tool and action_id=p_action) then
    raise exception 'invalid request' using errcode='42501';
  end if;
  -- Retries can read a live reservation without serializing unrelated changes.
  -- Recheck under the team lock on misses, including concurrent first requests.
  select * into existing from weft.assistant_request_keys
    where company_id=p.company_id and connection=p.connection and tool=p_tool and identity=ident
      and (reusable_after is null or reusable_after>clock_timestamp());
  if found then
    perform weft.check_assistant(p);
    if existing.digest<>args then raise exception 'request_key_conflict' using errcode='22023'; end if;
    return weft.confirmation_result(existing.confirmation);
  end if;
  perform weft.lock_team(p.company_id);
  perform from weft.assistant_connections where id=p.connection for share;
  perform weft.check_assistant(p);
  loop
    insert into weft.assistant_request_keys(company_id,connection,tool,identity,digest)
      values(p.company_id,p.connection,p_tool,ident,args) on conflict do nothing returning * into existing;
    exit when found;
    select * into existing from weft.assistant_request_keys
      where company_id=p.company_id and connection=p.connection and tool=p_tool and identity=ident for update;
    exit when found;
  end loop;
  if existing.confirmation is not null and
     (existing.reusable_after is null or existing.reusable_after>clock_timestamp()) then
    if existing.digest<>args then raise exception 'request_key_conflict' using errcode='22023'; end if;
    return weft.confirmation_result(existing.confirmation);
  end if;
  perform weft.assistant_write(p_tool);
  request := weft.request_confirmation(p_action,p_target,p_input);
  update weft.assistant_request_keys set confirmation=request,digest=args,reusable_after=null
    where company_id=p.company_id and connection=p.connection and tool=p_tool and identity=ident;
  return weft.confirmation_result(request);
end $$;
revoke all on function weft.assistant_request(text,text,uuid,jsonb,text) from public;
grant execute on function weft.assistant_request(text,text,uuid,jsonb,text) to weft_assistant;

-- Enumerate only records visible on the current contact. An activity may
-- have a different original contact with a narrower set of read grants.
create function weft.review_moves(p_contact uuid,p_survivor uuid,p_merge uuid) returns jsonb
language sql stable set search_path='' as $$
  with visible(kind,row_id) as (
    select 'channel',c.id from weft.contact_channels_for(p_contact) c
      where p_merge is not null or not exists (
        select from weft.contact_channels o
        where o.contact_id=p_survivor and o.kind=c.kind and o.value=c.value)
    union all select 'note',id from weft.contact_notes_for(p_contact)
    union all select 'status_change',id from weft.contact_status_changes_for(p_contact)
    union all select 'deal',id from weft.deals_for(p_contact)
    union all select 'quote',id from weft.quotes_for(p_contact)
    union all select 'activity',a.id from weft.activities a join weft.contacts c on c.id=a.contact_id
      where c.id=p_contact and 'activities'=any(weft.visible_fields(
        weft.require_full_person(),'contact',c.id,array[c.site_id],c.assignee))
      and weft.activity_origin_visible(weft.require_full_person(),a)
  )
  select coalesce(jsonb_object_agg(kind,n),'{}') from (
    select v.kind,count(*) n from visible v
    where p_merge is null or exists(select from weft.contact_merge_moves m
      where m.merge_id=p_merge and m.kind=v.kind and m.row_id=v.row_id)
    group by v.kind
  ) counts
$$;
revoke all on function weft.review_moves(uuid,uuid,uuid) from public;

-- Build the display and the typed writer arguments together. Recompute
-- both at decision and at the first effect under the existing team lock.
alter function weft.review_plan(text,uuid,jsonb,uuid) rename to review_initial_plan;
create function weft.review_plan(p_action text,p_target uuid,p_input jsonb,p_origin uuid)
returns jsonb language plpgsql set search_path='' set timezone='UTC' as $$
declare
  viewer uuid := weft.require_full_person();
  ids uuid[];
  old_ids uuid[];
  field text;
  member record;
  choices jsonb;
  view_data jsonb;
  revision jsonb;
  args jsonb;
  plan jsonb;
  absorbed uuid;
  chosen_merge uuid;
  moved jsonb;
begin
  if p_action in ('core.person.roles_set','core.person.sites_set') then
    if viewer=p_target then raise exception 'self_change_web_only' using errcode='42501'; end if;
    ids := array(select jsonb_array_elements_text(p_input->'ids')::uuid);
    if cardinality(ids)>100 or cardinality(weft.id_set(ids))<>cardinality(ids)
       or p_input is distinct from jsonb_build_object('ids',ids) then
      raise exception 'invalid selection' using errcode='22023';
    end if;
    select * into strict member from weft.team_members() where id=p_target;
    if p_action='core.person.roles_set' then
      field := 'roles';
      old_ids := member.role_ids;
      select coalesce(jsonb_agg(to_jsonb(r) order by r.id),'[]') into choices
        from weft.roles_for() r where r.id=any(ids || old_ids);
    else
      field := 'sites';
      old_ids := member.site_ids;
      select coalesce(jsonb_agg(to_jsonb(s) order by s.id),'[]') into choices
        from weft.sites_for() s where s.id=any(ids || old_ids);
    end if;
    if member.name is null or old_ids is null or
      jsonb_array_length(choices)<>cardinality(weft.id_set(ids || old_ids)) then
      raise exception 'selection unavailable' using errcode='42501';
    end if;
    args := jsonb_build_object(field,ids);
    view_data := jsonb_build_object('contacts','[]'::jsonb,'member',member.name,
      'before',coalesce((select jsonb_agg(c) from jsonb_array_elements(choices) c
        where (c->>'id')::uuid=any(old_ids)),'[]'),
      'after',coalesce((select jsonb_agg(c) from jsonb_array_elements(choices) c
        where (c->>'id')::uuid=any(ids)),'[]'));
    revision := to_jsonb(old_ids);
  elsif p_action='core.contact.unmerged' then
    absorbed := (p_input->>'absorbedId')::uuid;
    perform from weft.contacts where id in (p_target,absorbed) order by id for update;
    chosen_merge := (weft.contact_undo_permitted(viewer,p_target,absorbed)).id;
    if chosen_merge is null or p_input is distinct from jsonb_build_object('absorbedId',absorbed) then
      raise exception 'merge unavailable' using errcode='42501';
    end if;
    args := jsonb_build_object('absorbed',absorbed);
    select jsonb_build_object('contacts',jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,
        'status',jsonb_build_object('label',s.label,'readyKey',s.ready_key)) order by c.id=p_target desc)),
      jsonb_build_array(chosen_merge,jsonb_agg(to_jsonb(c) order by c.id))
      into view_data,revision from weft.contacts c join weft.contact_statuses s on s.id=c.status_id
      where c.id in (p_target,absorbed);
    moved := weft.review_moves(p_target,p_target,chosen_merge);
    view_data := view_data || jsonb_build_object('moved',moved);
  else
    plan := weft.review_initial_plan(p_action,p_target,p_input,p_origin);
    if p_action='core.contact.merged' then
      absorbed := (p_input->>'absorbedId')::uuid;
      moved := weft.review_moves(absorbed,p_target,null);
      plan := jsonb_set(plan,'{snapshot,view,moved}',moved);
    end if;
    return plan;
  end if;
  return jsonb_build_object('steps',jsonb_build_array(weft.review_step(null,p_action,p_target,args)),
    'input',p_input,'snapshot',jsonb_build_object(
      'label',(select label from weft.assistant_connections where id=p_origin and level='write'),
      'view',view_data || jsonb_build_object('action',p_action,'target',p_target,
        'destination',null,'timeZone',(select time_zone from weft.companies where id=weft.require_company())),
      'revision',weft.review_digest(revision)));
end $$;
revoke all on function weft.review_plan(text,uuid,jsonb,uuid) from public;

-- Enrich only the rows whose actor the existing history projection discloses.
alter function weft.record_history_for(text,uuid,uuid) rename to record_history_without_decisions;
revoke all on function weft.record_history_without_decisions(text,uuid,uuid) from weft_business,weft_assistant;
create function weft.record_history_for(p_kind text,p_record uuid,p_after uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  base jsonb := weft.record_history_without_decisions(p_kind,p_record,p_after);
begin
  if base is null then return null; end if;
  return jsonb_set(base,'{rows}',(
    select coalesce(jsonb_agg(e.row || case when r.decided_at is not null
      and e.row->>'actorName' is not null and e.row ? 'assistantLabel'
      then jsonb_build_object('confirmedAt',r.decided_at) else '{}'::jsonb end order by e.n),'[]')
    from jsonb_array_elements(base->'rows') with ordinality e(row,n)
    left join weft.audit_facts a on a.company_id=weft.require_company()
      and a.id=(e.row->>'id')::uuid and a.credential='assistant_confirmed'
    left join weft.assistant_confirmations r on r.company_id=a.company_id
      and r.id=a.confirmation and r.connection=a.connection and r.decision='approved'
  ));
end $$;
revoke all on function weft.record_history_for(text,uuid,uuid) from public;
grant execute on function weft.record_history_for(text,uuid,uuid) to weft_business,weft_assistant;
