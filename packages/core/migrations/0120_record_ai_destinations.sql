-- SPDX-License-Identifier: AGPL-3.0-only
-- The record assistant can also answer through the company's own key and
-- through the asking person's own subscription. One click carries one
-- request ID. A repeated ID never creates a second send.
alter table weft.record_ai_events
  add column request uuid,
  add column route text check(route in ('orbio','surplus','direct','personal')),
  add column supplier text check(length(supplier) between 1 and 64);
create unique index record_ai_request on weft.record_ai_events(company_id,person,request)
  where request is not null;

-- The destination a person last used. Only an opaque reference.
create table weft.record_ai_choices (
  company_id uuid not null references weft.companies, id uuid not null default gen_random_uuid(),
  person uuid not null, destination uuid not null,
  changed timestamptz not null default clock_timestamp(),
  primary key(company_id,person), unique(company_id,id)
);
alter table weft.record_ai_choices enable row level security;
alter table weft.record_ai_choices force row level security;
create policy tenant on weft.record_ai_choices using(company_id=weft.current_company_id());

-- The existing policies decide. Orbio and Surplus need an approved card, the
-- company key needs an active key for one of the viewer's roles, and a personal
-- subscription is only ever the viewer's own live account.
create function weft.record_ai_route(viewer uuid,target uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); result jsonb;
begin
  if target is null or weft.record_ai_allowed(viewer) is not true then return null; end if;
  select jsonb_build_object('route',a.connector,'supplier',d->>'provider') into result
    from weft.record_ai_cards(null) a, weft.record_ai_choice(a.reference,null,null) d
    where (d->>'revision')::uuid=target limit 1;
  if result is not null then return result; end if;
  select jsonb_build_object('route','direct','supplier',k.settings->>'id') into result
    from weft.direct_keys k where k.company_id=tenant and k.revision=target
      and k.settings->>'active'='true'
      and exists(select from weft.user_roles r where r.company_id=tenant and r.user_id=viewer
        and (k.settings->'roles') ? r.role_id::text);
  if result is not null then return result; end if;
  select jsonb_build_object('route','personal','supplier',a.provider) into result
    from weft.ai_accounts a where a.company_id=tenant and a.id=target
      and a.person=viewer and a.retry_at is null;
  return result;
end $$;
revoke all on function weft.record_ai_route(uuid,uuid) from public;

create or replace function weft.record_ai(p_contact uuid, op text, data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid; c weft.contacts;
  policy weft.record_ai_policy; stamp text; generation bigint; texts jsonb; can_call boolean;
  event_id uuid; ticket uuid; payload jsonb; expiry timestamptz; target uuid; route jsonb;
begin
  perform weft.lock_team(tenant);
  viewer:=weft.require_web_credential();
  -- A failed attempt can outlive the sender's access. Change only that
  -- person's pending send, without reopening the contact or its payload.
  if op='failed' then
    if coalesce(data->>'outcome','failed') not in ('failed','uncertain','unanswered') then
      return null; end if;
    update weft.record_ai_events set operation=coalesce(data->>'outcome','failed')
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
    (select jsonb_agg(d.id order by d.ordinal) from weft.ai_provider_decisions d where d.company_id=tenant),
    -- Removing or replacing the company key or the person's own account
    -- invalidates any pending authorization.
    (select k.revision::text||(k.settings->>'active') from weft.direct_keys k where k.company_id=tenant),
    (select jsonb_agg(a.id order by a.id) from weft.ai_accounts a
      where a.company_id=tenant and a.person=viewer and a.retry_at is null)));
  if op='view' then
    return jsonb_build_object('stamp',stamp,'canCall',can_call,'texts',
      case when weft.record_ai_allowed(viewer) then texts else '[]'::jsonb end,'kind',c.kind,
      'suggested',(select to_char((clock_timestamp() at time zone coalesce(s.time_zone,b.time_zone))::date+1,'YYYY-MM-DD')||'T10:00'
        from weft.sites s join weft.companies b on b.id=s.company_id where s.id=c.site_id),
      'enabled',weft.record_ai_allowed(viewer),'hours',coalesce(policy.hours,24),
      'choice',(select destination from weft.record_ai_choices where company_id=tenant and person=viewer),
      'personal',case when weft.record_ai_allowed(viewer) then (select coalesce(jsonb_agg(
          jsonb_build_object('id',a.id,'provider',a.provider) order by a.provider),'[]')
        from weft.ai_accounts a where a.company_id=tenant and a.person=viewer and a.retry_at is null)
        else '[]'::jsonb end,
      -- The newest question on this contact. A question without an answer
      -- stays visible as such after a reload. Weft never resends it.
      'pending',(select jsonb_build_object('state',e.operation,'at',e.created) from weft.record_ai_events e
        where e.company_id=tenant and e.person=viewer and e.contact=p_contact
          and e.operation in ('send','failed','uncertain','unanswered','sent')
        order by e.created desc limit 1),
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
  elsif op in ('send','answer','check') then
    if weft.record_ai_allowed(viewer) is not true then return null; end if;
    if op='answer' then
      stamp:=weft.record_ai_answer_scope(viewer,p_contact,policy.id,c.kind,texts,payload->'selected');
      if stamp is null then return null; end if;
    end if;
    target:=(data->>'revision')::uuid;
    route:=weft.record_ai_route(viewer,target);
    if route is null then return null; end if;
    if payload->>'source' is not null and not exists(select from weft.knowledge_staff(null,(payload->>'source')::uuid,null))
      then return null; end if;
    -- Rechecked immediately before transport and before an answer is released.
    if op='check' then return route; end if;
    if op='send' then
      if (data->>'request')::uuid is null then return null; end if;
      if exists(select from weft.record_ai_events e where e.company_id=tenant and e.person=viewer
          and e.request=(data->>'request')::uuid) then return '{"repeat":true}'; end if;
      -- One question at a time per person, across tabs and contacts.
      if exists(select from weft.record_ai_events e where e.company_id=tenant and e.person=viewer
          and e.operation='send' and e.created>clock_timestamp()-interval '3 minutes') then
        return '{"busy":true}'; end if;
      insert into weft.record_ai_choices(company_id,person,destination) values(tenant,viewer,target)
        on conflict(company_id,person) do update set destination=excluded.destination,changed=excluded.changed;
    else
      update weft.record_ai_events e set operation='sent' where e.company_id=tenant and e.person=viewer
        and e.contact=p_contact and e.operation='send' and e.id=(data->>'send')::uuid and e.destination=target;
      if not found then return null; end if;
    end if;
  elsif op is distinct from 'search' then return null;
  end if;
  insert into weft.record_ai_events(company_id,person,contact,operation,destination,fact,request,route,supplier)
    values(tenant,viewer,p_contact,op,target,case when op in ('request','confirm') then (data->>'fact')::uuid end,
      case when op='send' then (data->>'request')::uuid end,route->>'route',left(route->>'supplier',64))
    returning id into event_id;
  if op in ('answer','suggest') then
    expiry:=clock_timestamp()+case when op='suggest' then interval '15 minutes'
      else make_interval(hours=>coalesce(policy.hours,24)) end;
    insert into weft.record_ai_turns values(tenant,event_id,expiry,stamp,payload);
  end if;
  return jsonb_build_object('id',event_id,'expires',expiry,'route',route->>'route','supplier',route->>'supplier');
end $$;
revoke all on function weft.record_ai(uuid,text,jsonb) from public;
grant execute on function weft.record_ai(uuid,text,jsonb) to weft_business;
