-- SPDX-License-Identifier: AGPL-3.0-only
-- Serialize the sliding windows across all grants of the same person.
alter table weft.assistant_person_rates add column writes jsonb not null default '[]';
create function weft.assistant_write(p_tool text) returns void
language plpgsql security definer set search_path='' as $$
declare
  p weft.session_proofs := weft.current_proof();
  recent jsonb;
  stamp timestamptz;
  minute_count integer;
  same_count integer;
begin
  if p.credential is distinct from 'assistant' or p.level is distinct from 'write'
     or p_tool is null or length(p_tool)>64 then
    raise exception 'write credential required' using errcode='42501';
  end if;
  perform weft.check_assistant(p);
  insert into weft.assistant_person_rates(company_id,id) values(p.company_id,p.person)
    on conflict do nothing;
  select writes into strict recent from weft.assistant_person_rates
    where company_id=p.company_id and id=p.person for update;
  stamp := clock_timestamp();
  select coalesce(jsonb_agg(v),'[]'),
    count(*) filter(where (v->>0)::timestamptz>stamp-interval '1 minute'),
    count(*) filter(where v->>1=p_tool)
    into recent,minute_count,same_count from jsonb_array_elements(recent) v
    where (v->>0)::timestamptz>stamp-interval '10 minutes';
  if minute_count>=30 then raise exception 'slow_down' using errcode='54000'; end if;
  if same_count>=10 then
    if p_tool='contact.status_set' then raise exception 'use_bulk_tool' using errcode='54000'; end if;
    raise exception 'slow_down' using errcode='54000';
  end if;
  update weft.assistant_person_rates set writes=recent || jsonb_build_array(jsonb_build_array(stamp,p_tool))
    where company_id=p.company_id and id=p.person;
end $$;
revoke all on function weft.assistant_write(text) from public;
grant execute on function weft.assistant_write(text) to weft_assistant;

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
    or (p_tool,p_action) not in (
      ('contact.merge','core.contact.merged'),('contact.unmerge','core.contact.unmerged'),
      ('contact.status_bulk','core.contact.status_changed_many'),
      ('person.roles_set','core.person.roles_set'),('person.sites_set','core.person.sites_set'),
      ('order.create','core.order.created'),('quote.cancel','core.quote.cancelled')
    ) then
    raise exception 'invalid request' using errcode='42501';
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
    select jsonb_object_agg(kind,n) into moved from
      (select kind,count(*) n from weft.contact_merge_moves where merge_id=chosen_merge group by kind) m;
    view_data := view_data || jsonb_build_object('moved',moved);
  else
    plan := weft.review_initial_plan(p_action,p_target,p_input,p_origin);
    if p_action='core.contact.merged' then
      absorbed := (p_input->>'absorbedId')::uuid;
      select jsonb_build_object(
        'channel',(select count(*) from weft.contact_channels c where c.contact_id=absorbed and
          not exists(select from weft.contact_channels o where o.contact_id=p_target and o.kind=c.kind and o.value=c.value)),
        'note',(select count(*) from weft.notes where contact_id=absorbed),
        'activity',(select count(*) from weft.activities where contact_id=absorbed),
        'status_change',(select count(*) from weft.contact_status_changes where contact_id=absorbed),
        'deal',(select count(*) from weft.deals where contact_id=absorbed),
        'quote',(select count(*) from weft.quotes where contact_id=absorbed)
      ) into moved;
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
