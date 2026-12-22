-- SPDX-License-Identifier: AGPL-3.0-only
-- Old rows have no evidence of an unchanged call. Even a change followed by
-- a restoration permanently invalidates the original inverse.
alter table weft.activities add column pristine_call boolean not null default false;
create function weft.mark_call() returns trigger language plpgsql set search_path='' as $$
begin
  new.pristine_call := tg_op='INSERT' and new.kind='call';
  return new;
end $$;
revoke all on function weft.mark_call() from public;
create trigger mark_call before insert or update on weft.activities
  for each row execute function weft.mark_call();

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
 grant_resource,grant_operation,grant_fields,changes_team,assistant)
 values('core.contact.call_cancelled',1,'contact','{}',null,'contact','update','{activities}',true,'exposed');

alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_before_calls;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
begin
  if f.action_id is distinct from 'core.contact.activity_added' then
    return weft.history_before_calls(p_person,f);
  end if;
  if f.outcome<>'succeeded' or f.action_version<>1 or f.confirmation is not null or
     not exists(select from weft.activities a join weft.contacts c on c.id=a.contact_id
       where a.id=f.id and a.company_id=f.company_id and a.contact_id=f.target_id
       and a.kind='call' and a.pristine_call and weft.activity_live(a)
       and a.outcome_code is null and a.receipt_id is null and c.merged_into is null
       and c.erased_at is null and c.site_id=any(weft.person_sites(p_person))
       and 'activities'=any(weft.visible_fields(p_person,'contact',c.id,array[c.site_id],c.assignee))
       and weft.subjects_visible(p_person,'activity',a.id,true)) then return null; end if;
  perform weft.audit_admitted('user',p_person::text,'core.contact.call_cancelled',1,'contact',f.target_id);
  return jsonb_build_object('source','core.contact.activity_added@1','action','core.contact.call_cancelled@1',
    'kind','contact','id',f.target_id,'input',jsonb_build_object('fact',f.id));
exception when insufficient_privilege then return null;
end $$;
revoke all on function weft.history_inverse(uuid,weft.audit_facts) from public;

create function weft.cancel_unchanged_call(p_call uuid,p_contact uuid,p_fact uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform weft.prepare_history_undo(p_call,'contact',p_contact,p_fact);
  perform weft.team_effect(p_call,'core.contact.call_cancelled','contact',p_contact);
  update weft.activities set calendar_cancelled=true
    where id=p_fact and contact_id=p_contact and kind='call' and pristine_call;
  if not found then raise exception 'stale call' using errcode='42501'; end if;
end $$;
revoke all on function weft.cancel_unchanged_call(uuid,uuid,uuid) from public;
grant execute on function weft.cancel_unchanged_call(uuid,uuid,uuid) to weft_business,weft_assistant;

create table weft.record_ai_policy (
  company_id uuid not null references weft.companies, id uuid not null default gen_random_uuid(),
  seq bigint generated always as identity primary key, unique(company_id,id),
  author uuid not null, changed timestamptz not null default clock_timestamp(),
  roles uuid[] not null, hours integer not null check(hours between 1 and 720)
);
create table weft.record_ai_events (
  company_id uuid references weft.companies, id uuid default gen_random_uuid(),
  primary key(company_id,id), person uuid not null, contact uuid not null,
  created timestamptz not null default clock_timestamp(), operation text not null,
  destination uuid, fact uuid, consumed boolean not null default false
);
create index record_ai_history on weft.record_ai_events(company_id,person,contact,created desc);
create table weft.record_ai_turns (
  company_id uuid, id uuid, primary key(company_id,id),
  foreign key(company_id,id) references weft.record_ai_events(company_id,id),
  expires timestamptz not null, scope text not null, content jsonb not null
);
create index record_ai_expiry on weft.record_ai_turns(company_id,expires);
alter table weft.record_ai_policy enable row level security;
alter table weft.record_ai_policy force row level security;
create policy tenant on weft.record_ai_policy using(company_id=weft.current_company_id());
alter table weft.record_ai_events enable row level security;
alter table weft.record_ai_events force row level security;
create policy tenant on weft.record_ai_events using(company_id=weft.current_company_id());
alter table weft.record_ai_turns enable row level security;
alter table weft.record_ai_turns force row level security;
create policy tenant on weft.record_ai_turns using(company_id=weft.current_company_id());

alter function weft.sweep_assistants() rename to sweep_before_record_ai;
revoke all on function weft.sweep_before_record_ai() from weft_jobs;
create function weft.sweep_assistants() returns integer language plpgsql security definer set search_path='' as $$
begin
  delete from weft.record_ai_turns where company_id=weft.require_company() and expires<=clock_timestamp();
  delete from weft.record_ai_events e
    where e.company_id=weft.require_company() and e.fact is null
      and e.created < statement_timestamp()-make_interval(hours=>coalesce((
        select hours from weft.record_ai_policy where company_id=weft.require_company() order by seq desc limit 1),24))
      and not exists(select from weft.record_ai_turns t where t.company_id=e.company_id and t.id=e.id);
  return weft.sweep_before_record_ai();
end $$;
revoke all on function weft.sweep_assistants() from public;
grant execute on function weft.sweep_assistants() to weft_jobs;

create function weft.clear_record_ai() returns trigger language plpgsql security definer set search_path='' as $$
begin
  delete from weft.record_ai_turns t using weft.record_ai_events e
    where t.company_id=new.company_id and e.company_id=t.company_id and e.id=t.id and e.contact=new.id;
  return new;
end $$;
revoke all on function weft.clear_record_ai() from public;
create trigger clear_record_ai after update of erased_at,merged_into on weft.contacts
 for each row when (new.erased_at is not null or new.merged_into is not null) execute function weft.clear_record_ai();

create function weft.record_ai_settings(change jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare viewer uuid:=weft.connector_owner(); tenant uuid:=weft.require_company();
  settings weft.record_ai_policy; selected uuid[];
begin
  select * into settings from weft.record_ai_policy where company_id=tenant order by seq desc limit 1;
  if change is not null then
    selected:=array(select value::uuid from jsonb_array_elements_text(change->'roles'));
    if settings.id is distinct from (change->>'revision')::uuid or
      cardinality(selected)<>(select count(*) from weft.roles where company_id=tenant and id=any(selected))
      then return null; end if;
    insert into weft.record_ai_policy(company_id,author,roles,hours)
      values(tenant,viewer,selected,(change->>'hours')::int) returning * into settings;
    delete from weft.record_ai_turns where company_id=tenant;
  end if;
  return jsonb_build_object('revision',settings.id,'roles',coalesce(settings.roles,'{}'),'hours',coalesce(settings.hours,24));
end $$;

create function weft.record_ai_allowed(viewer uuid) returns boolean language sql stable set search_path='' as $$
  select weft.sales_owner(viewer) or exists(select from weft.user_roles r
    join (select roles from weft.record_ai_policy where company_id=weft.require_company() order by seq desc limit 1) p
    on r.role_id=any(p.roles) where r.company_id=weft.require_company() and r.user_id=viewer)
$$;
revoke all on function weft.record_ai_allowed(uuid) from public;

-- Delegated inference can resolve only active, approved AI connectors. It
-- cannot enumerate the vault, rotate a key or approve a provider.
create function weft.record_ai_cards(p_reference uuid)
returns table (installation uuid, card jsonb, connector text, reference uuid, origin text,
               key_id text, sealed bytea, enabled boolean)
language plpgsql security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  if weft.record_ai_allowed(weft.require_web_credential()) is not true then return; end if;
  return query select p.id,p.manifest,k.connector,k.id,k.origin,k.key_id,
    case when k.id=p_reference then k.sealed end,true
    from weft.plugins p join weft.connector_keys k on k.plugin=p.id and k.company_id=p.company_id
    where p.company_id=weft.require_company() and p.state='enabled'
      and (p_reference is null or k.id=p_reference)
      and (p.manifest->>'id',k.connector) in (('com.weft.orbio','orbio'),('com.weft.surplus','surplus'))
      and (select d.supplier is not null and case when k.connector='surplus'
          then d.terms::jsonb->>'status'='active' else true end
        from weft.ai_provider_decisions d where d.company_id=p.company_id
        and d.credential=k.id order by d.ordinal desc limit 1)
    for share of p;
end $$;

create function weft.record_ai_choice(ref uuid,expected uuid,version text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); d weft.ai_provider_decisions; kind text;
begin
  select connector into kind from weft.record_ai_cards(ref) where reference=ref;
  if not found then return null; end if;
  select * into strict d from weft.ai_provider_decisions where company_id=tenant and credential=ref order by ordinal desc limit 1;
  if version is not null then
    -- Only fail closed. Never accept a model or terms change on this path.
    if d.id is distinct from expected then return null; end if;
    if kind='surplus' then
      if (version::jsonb->>'status' in ('prices','suspended')) is not true then return null; end if;
      version:=(d.terms::jsonb || jsonb_build_object('status',version::jsonb->>'status',
        'received',left(version::jsonb->>'received',128)))::text;
      insert into weft.ai_provider_decisions(company_id,credential,terms,supplier,model)
        values(tenant,ref,version,d.supplier,d.model);
    end if;
    return null;
  end if;
  return jsonb_build_object('revision',d.id,'terms',d.terms,'provider',d.supplier,'id',d.model);
end $$;

-- Preserve adapter-reported usage without exposing owner settings or allowing
-- arbitrary revisions to be updated through the delegated path.
create function weft.record_ai_tokens(revision uuid,inbound integer,outbound integer)
returns void language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
begin
  if not exists(select from weft.record_ai_events e
      where e.company_id=tenant and e.person=viewer and e.operation='send' and e.destination=revision)
    or not exists(select from weft.record_ai_cards(null) a where a.connector='orbio'
      and (weft.record_ai_choice(a.reference,null,null)->>'revision')::uuid=revision)
    then return; end if;
  insert into weft.ai_provider_usage(company_id,id,input_count,output_count)
    values(tenant,revision,inbound,outbound)
    on conflict(company_id,id) do update set input_count=inbound,output_count=outbound;
end $$;
revoke all on function weft.record_ai_tokens(uuid,integer,integer) from public;
grant execute on function weft.record_ai_tokens(uuid,integer,integer) to weft_business;

-- Answers follow their own inputs, independent of unrelated team edits.
-- A lost or modified quotation must not be redisclosed with the old answer.
create function weft.record_ai_answer_scope(viewer uuid,contact uuid,policy uuid,kind text,texts jsonb,selected jsonb)
returns text language sql immutable set search_path='' as $$
  select case when count(item)=jsonb_array_length(selected)
    then weft.history_digest(jsonb_build_array(viewer,contact,policy,kind,jsonb_agg(item order by pos))) end
  from jsonb_array_elements_text(selected) with ordinality ids(id,pos)
  join jsonb_array_elements(texts) available(item) on item->>'id'=ids.id
$$;
revoke all on function weft.record_ai_answer_scope(uuid,uuid,uuid,text,jsonb,jsonb) from public;

-- One web credential, one current contact and its live projection. Only
-- single-subject, ordinary texts can be individually selected for export.
create function weft.record_ai(p_contact uuid, op text, data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid; c weft.contacts;
  policy weft.record_ai_policy; stamp text; generation bigint; texts jsonb; can_call boolean;
  event_id uuid; ticket uuid; payload jsonb; expiry timestamptz; destination uuid;
begin
  perform weft.lock_team(tenant);
  viewer:=weft.require_web_credential();
  -- A failed attempt can outlive the sender's access. Change only that
  -- person's pending send, without reopening the contact or its payload.
  if op='failed' then
    update weft.record_ai_events set operation='failed'
      where company_id=tenant and person=viewer and contact=p_contact
        and operation='send' and id=(data->>'id')::uuid;
    return jsonb_build_object('recorded',found);
  end if;
  select * into c from weft.contacts where id=p_contact and company_id=tenant
    and merged_into is null and erased_at is null and site_id=any(weft.person_sites(viewer));
  if not found or not exists(select from weft.contact_for(p_contact)) then return null; end if;
  select * into policy from weft.record_ai_policy where company_id=tenant order by seq desc limit 1;
  select grant_generation into generation from weft.companies where id=tenant;
  can_call:='activities'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
    and weft.grant_covers(viewer,'contact','update','{activities}',c.id,array[c.site_id],c.assignee);
  -- Keep the recent picker bounded, but retain live quotations used by
  -- the conversation when newer messages push them outside that window.
  with recent_answers as (
    select t.content->'selected' as selected
    from weft.record_ai_events e join weft.record_ai_turns t using(company_id,id)
    where e.company_id=tenant and e.person=viewer and e.contact=p_contact
      and e.operation='answer' and t.expires>statement_timestamp()
    order by e.created desc limit 10
  ), quoted as (
    select jsonb_array_elements_text(selected) as id from recent_answers
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'text',s.body,'kind',s.kind) order by s.id),'[]') into texts
    from (
      (select n.id,n.body,'note' kind,row_number() over(order by n.created_at desc,n.id) as pos from weft.contact_notes_for(p_contact) n
        where not exists(select from weft.record_subjects rs where rs.kind='note' and rs.record_id=n.id
          and (rs.subject_id<>p_contact or rs.label not in ('operational','private','restricted') or rs.ended_at is not null))
      )
      union all
      (select m.id,m.body,case when m.origin='transcript' then 'transcript' else 'message' end,
         row_number() over(order by m.sent_at desc,m.id) as pos
       from weft.conversation_threads t join weft.conversation_messages m on t.id=m.thread_id and t.company_id=m.company_id
       where t.company_id=tenant and t.contact_id=p_contact and weft.conversations_enabled()
         and weft.conversation_thread_visible(viewer,t) and weft.conversation_message_visible(viewer,p_contact,m.id)
         and m.label in ('operational','private','restricted')
         and not exists(select from weft.record_subjects rs where rs.kind='conversation_message' and rs.record_id=m.id
          and (rs.subject_id<>p_contact or rs.label not in ('operational','private','restricted') or rs.ended_at is not null))
      )
    ) s where s.pos<=20 or s.id::text in (select id from quoted);
  stamp:=weft.history_digest(jsonb_build_array(viewer,p_contact,c.site_id,c.assignee,c.status_id,(select xmin::text from weft.contacts where id=p_contact),
    -- A committed direct request consumes this revision across all tabs.
    (select count(*) from weft.record_ai_events e where e.company_id=tenant
      and e.person=viewer and e.contact=p_contact and e.operation='request' and e.fact is not null),
    generation,policy.id,can_call,texts,(select coalesce(s.time_zone,b.time_zone) from weft.sites s
      join weft.companies b on b.id=s.company_id where s.id=c.site_id),
    (select jsonb_agg(d.id order by d.ordinal) from weft.ai_provider_decisions d where d.company_id=tenant)));
  if op='view' then
    return jsonb_build_object('stamp',stamp,'canCall',can_call,'texts',
      case when weft.record_ai_allowed(viewer) then texts else '[]'::jsonb end,'kind',c.kind,
      'suggested',(select to_char((clock_timestamp() at time zone coalesce(s.time_zone,b.time_zone))::date+1,'YYYY-MM-DD')||'T10:00'
        from weft.sites s join weft.companies b on b.id=s.company_id where s.id=c.site_id),
      'enabled',weft.record_ai_allowed(viewer),'hours',coalesce(policy.hours,24),
      'turns',(select coalesce(jsonb_agg(item),'[]') from (
        select case when e.operation='suggest' and t.scope<>stamp
          then jsonb_build_object('id',e.id,'operation','stale','content',null,'expires',t.expires)
          else jsonb_build_object('id',e.id,'operation',e.operation,'content',t.content,'expires',t.expires) end item
        from weft.record_ai_events e join weft.record_ai_turns t using(company_id,id)
        where e.company_id=tenant and e.person=viewer and e.contact=p_contact and not e.consumed
          and t.expires>clock_timestamp()
          and (e.operation='suggest' or (e.operation='answer' and weft.record_ai_allowed(viewer)
            and t.scope=weft.record_ai_answer_scope(viewer,p_contact,policy.id,c.kind,texts,t.content->'selected')))
          and (t.content->>'source' is null or exists(select from weft.knowledge_staff(null,(t.content->>'source')::uuid,null)))
        order by e.created desc limit 10) recent));
  end if;
  if op='confirm' then
    ticket:=(data->>'id')::uuid;
    select t.content into payload from weft.record_ai_events e join weft.record_ai_turns t using(company_id,id)
      where e.company_id=tenant and e.id=ticket and e.person=viewer and e.contact=p_contact
      and e.operation='suggest' and not e.consumed and t.expires>clock_timestamp() and t.scope=stamp;
    if payload is null or payload is distinct from data->'values' then return null; end if;
  else
    if stamp is distinct from data->>'stamp' then return null; end if;
    payload:=data->'values';
  end if;
  if op in ('request','suggest','confirm') then
    if can_call is not true or (payload->>'title' in ('Follow-up call','Chiamata di verifica')) is not true
      or weft.activity_wall_time(payload->>'time') is null then return null; end if;
    if op='confirm' then
      update weft.record_ai_events set consumed=true where company_id=tenant and id=ticket and not consumed;
      if not found then return null; end if;
    end if;
    if op<>'suggest' then
      perform weft.contact_add_activity((data->>'fact')::uuid,p_contact,'call',payload->>'title',payload->>'time',null);
    end if;
  elsif op in ('send','answer') then
    if weft.record_ai_allowed(viewer) is not true then return null; end if;
    if op='answer' then
      stamp:=weft.record_ai_answer_scope(viewer,p_contact,policy.id,c.kind,texts,payload->'selected');
      if stamp is null then return null; end if;
    end if;
    destination:=(data->>'revision')::uuid;
    if destination is null or not exists(select from weft.record_ai_cards(null) a
       where (weft.record_ai_choice(a.reference,null,null)->>'revision')::uuid=destination) then return null; end if;
    if payload->>'source' is not null and not exists(select from weft.knowledge_staff(null,(payload->>'source')::uuid,null))
      then return null; end if;
  elsif op is distinct from 'search' then return null;
  end if;
  insert into weft.record_ai_events(company_id,person,contact,operation,destination,fact)
    values(tenant,viewer,p_contact,op,destination,case when op in ('request','confirm') then (data->>'fact')::uuid end) returning id into event_id;
  if op in ('answer','suggest') then
    expiry:=clock_timestamp()+case when op='suggest' then interval '15 minutes'
      else make_interval(hours=>coalesce(policy.hours,24)) end;
    insert into weft.record_ai_turns values(tenant,event_id,expiry,stamp,payload);
  end if;
  return jsonb_build_object('id',event_id,'expires',expiry);
end $$;
revoke all on function weft.record_ai(uuid,text,jsonb),weft.record_ai_settings(jsonb),
  weft.record_ai_cards(uuid),weft.record_ai_choice(uuid,uuid,text) from public;
grant execute on function weft.record_ai(uuid,text,jsonb),weft.record_ai_settings(jsonb),
  weft.record_ai_cards(uuid),weft.record_ai_choice(uuid,uuid,text) to weft_business;

-- Preserve all masking and page boundaries from record history. Label only
-- admitted calls linked to the same contact in the action transaction.
create unique index record_ai_fact on weft.record_ai_events(company_id,fact) where fact is not null;
alter function weft.record_history_for(text,uuid,uuid) rename to record_history_before_record_ai;
revoke all on function weft.record_history_before_record_ai(text,uuid,uuid) from weft_business,weft_assistant;
create function weft.record_history_for(p_kind text,p_record uuid,p_after uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb:=weft.record_history_before_record_ai(p_kind,p_record,p_after);
begin
  if result is null or p_kind<>'contact' then return result; end if;
  return jsonb_set(result,'{rows}',(
    select coalesce(jsonb_agg(case when e.fact is null then r.item
      else r.item || jsonb_build_object('assistantLabel','Weft') end order by r.ord),'[]')
    from jsonb_array_elements(result->'rows') with ordinality r(item,ord)
    left join weft.record_ai_events e on e.company_id=weft.require_company() and e.contact=p_record
      and e.operation in ('request','confirm') and e.fact=(r.item->>'id')::uuid));
end $$;
revoke all on function weft.record_history_for(text,uuid,uuid) from public;
grant execute on function weft.record_history_for(text,uuid,uuid) to weft_business,weft_assistant;
