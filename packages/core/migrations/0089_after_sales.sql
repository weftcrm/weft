-- SPDX-License-Identifier: AGPL-3.0-only
create table weft.after_sales (
  company_id uuid not null references weft.companies,
  id uuid primary key default gen_random_uuid(),
  unique(company_id,id),
  contact_id uuid not null,
  site_id uuid not null,
  order_id uuid,
  kind text not null check(kind in ('delivery','ticket')),
  detail text not null check(length(btrim(detail)) between 1 and 2000),
  state text not null check(state in ('open','assigned','scheduled','resolved','delivered','cancelled')),
  assignee uuid references weft_auth.users,
  appointment timestamptz,
  history jsonb not null,
  foreign key(company_id,contact_id) references weft.contacts(company_id,id),
  foreign key(company_id,site_id) references weft.sites(company_id,id),
  check(kind='ticket' or order_id is not null),
  check(state<>'resolved' or kind='ticket'),
  check(state<>'delivered' or kind='delivery'),
  check(state not in ('assigned','scheduled') or assignee is not null),
  check(state<>'scheduled' or appointment is not null),
  check(isfinite(appointment))
);
alter table weft.after_sales enable row level security;
alter table weft.after_sales force row level security;
create policy after_sales_company on weft.after_sales using(company_id=weft.current_company_id());

create index after_sales_day_idx on weft.after_sales(company_id,assignee,state,appointment);
create index after_sales_contact_idx on weft.after_sales(company_id,contact_id);

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields) values
  ('core.plugin.after_sales.created',1,'contact','{}',365,'contact','update',array['activities']),
  ('core.plugin.after_sales.changed',1,'contact','{}',365,'contact','update',array['activities']);

-- Retention and restore keep cases. Only the final deletion removes them.
create function weft.after_sales_purge() returns trigger language plpgsql set search_path='' as $$
begin
  if old.plugin_id='com.weft.after-sales' and old.manifest->>'publisher'='weft' then
    delete from weft.after_sales where company_id=old.company_id;
    delete from weft.import_records where company_id=old.company_id and target_kind='after_sales';
  end if;
  return old;
end $$;
revoke all on function weft.after_sales_purge() from public;
create trigger after_sales_purge after delete on weft.plugins for each row execute function weft.after_sales_purge();

-- Keep the source link so undoing a merge also restores the case.
create function weft.after_contact(original uuid) returns uuid language sql stable set search_path='' as $$
  with recursive chain as (
    select id,merged_into from weft.contacts where company_id=weft.require_company() and id=original
    union
    select c.id,c.merged_into from chain join weft.contacts c on c.id=chain.merged_into
      where c.company_id=weft.require_company()
  ) select id from chain where merged_into is null
$$;
revoke all on function weft.after_contact(uuid) from public;

-- Check the named reader, including prospective assignees. Mirror the
-- live order reader and the all-subject checks of sales_history.
create function weft.after_access(reader uuid,c weft.contacts,ord uuid,writing boolean,site uuid)
returns boolean language sql stable set search_path='' as $$
  select c.company_id=weft.require_company() and c.merged_into is null
    and exists(select from weft.plugins where company_id=c.company_id and plugin_id='com.weft.after-sales'
      and manifest->>'publisher'='weft' and state='enabled')
    and (array[site,c.site_id] <@ weft.person_sites(reader) or exists(
      select from weft.person_bundles(reader) b where b.resource='contact'
        and b.operation='read' and b.scope='all' and 'activities'=any(b.fields)))
    and weft.grant_covers(reader,'contact','read','{name,activities}',c.id,array[c.site_id],c.assignee)
    and (not writing or weft.grant_covers(reader,'contact','update','{activities}',c.id,array[c.site_id],c.assignee))
    and (ord is null or exists(select from weft.order_revisions r join weft.quotes q
      on q.company_id=r.company_id and q.id=r.quote_id where r.company_id=c.company_id and r.id=ord
        and q.contact_id=c.id and q.status='accepted'
        and weft.grant_covers(reader,'quote','read','{title,lines}',q.id,array[c.site_id],c.assignee))
      or exists(select from weft.sales_revisions r where r.company_id=c.company_id and r.kind='order'
        and r.id=ord and r.payload->>'purpose'='operational' and weft.subjects_visible(reader,'sales_revision',ord)
        and (with recursive chain as (
          select x.id,x.merged_into,x.assignee,x.site_id from weft.record_subjects s
            join weft.contacts x on x.company_id=s.company_id and x.id=s.subject_id
            where s.company_id=c.company_id and s.kind='sales_revision' and s.record_id=ord
          union
          select x.id,x.merged_into,x.assignee,x.site_id from chain
            join weft.contacts x on x.company_id=c.company_id and x.id=chain.merged_into
        ) select bool_or(id=c.id) and bool_and((site_id=any(weft.person_sites(reader))
          and weft.grant_covers(reader,'quote','read','{title,lines}',ord,array[site_id],assignee)) is true) from chain)))
$$;
revoke all on function weft.after_access(uuid,weft.contacts,uuid,boolean,uuid) from public;

create function weft.after_sales_queue(p_closed boolean,p_offset integer,p_search text,p_choice_offset integer,p_focus uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  viewer uuid := weft.require_web_credential();
  tenant uuid := weft.require_company();
  cases jsonb;
  choices jsonb := '[]';
begin
  with page as materialized (
    select a,c,s.name site,coalesce(s.time_zone,t.time_zone) zone
    from weft.after_sales a join weft.contacts c on c.company_id=tenant and c.id=weft.after_contact(a.contact_id)
      join weft.sites s on s.company_id=tenant and s.id=a.site_id join weft.companies t on t.id=tenant
    where a.company_id=tenant and (p_focus is null or a.id=p_focus)
      and (a.state in ('cancelled','delivered','resolved'))=p_closed
      and weft.after_access(viewer,c,a.order_id,false,a.site_id)
    order by a.appointment,a.id limit 26 offset greatest(0,p_offset)
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',(a).id,'name',(c).name,'site',site,'kind',(a).kind,
    'number',coalesce(r.number,h.number),'detail',(a).detail,'state',(a).state,
    'person',weft.person_name_for(viewer,(a).assignee),'appointment',(a).appointment,'zone',zone,
    'history',(select jsonb_agg(jsonb_build_object('author',weft.person_name_for(viewer,(e->>'author')::uuid),
      'assignee',weft.person_name_for(viewer,(e->>'assignee')::uuid),'at',e->'at','state',e->'state',
      'reason',e->'reason','appointment',e->'appointment') order by n)
      from jsonb_array_elements((a).history) with ordinality as events(e,n)),
    'people',coalesce((select jsonb_agg(jsonb_build_object('id',u.id,'name',u.name) order by u.name,u.id)
      from weft_auth.users u where weft.import_person_in_company(tenant,u.id,null)
        and weft.activity_assignee_allowed(viewer,u.id) and weft.after_access(u.id,c,(a).order_id,false,(a).site_id)
        and weft.after_access(viewer,c,(a).order_id,true,(a).site_id)
        and (a).state in ('open','assigned','scheduled')),'[]'),
    'editable',weft.after_access(viewer,c,(a).order_id,true,(a).site_id))
    order by (a).appointment,(a).id),'[]') into cases
  from page left join weft.order_revisions r on r.company_id=tenant and r.id=(a).order_id
    left join weft.sales_revisions h on h.company_id=tenant and h.id=(a).order_id;

  -- No picker work on queue reads. Only join real order/contact pairs.
  if nullif(btrim(p_search),'') is not null then
    with candidates as materialized (
      select id contact,null::uuid ord,null::text number from weft.contacts where company_id=tenant and merged_into is null
      union all select contact_id,id,number from weft.orders_for()
      union all select distinct weft.after_contact(s.subject_id),h.id,h.number
        from weft.record_subjects s join weft.sales_revisions h on h.company_id=s.company_id and h.id=s.record_id
        where s.company_id=tenant and s.kind='sales_revision' and h.kind='order'
    ), matches as (
      select c.id contact,c.name,s.name site,o.ord as "order",o.number
      from candidates o join weft.contacts c on c.company_id=tenant and c.id=o.contact
        join weft.sites s on s.company_id=tenant and s.id=c.site_id
      where (strpos(lower(c.name),lower(btrim(p_search)))>0 or strpos(lower(o.number),lower(btrim(p_search)))>0)
        and weft.after_access(viewer,c,o.ord,true,c.site_id)
      order by c.name,c.id,o.number nulls first,o.ord limit 51 offset greatest(0,p_choice_offset)
    ) select coalesce(jsonb_agg(matches order by name,contact,number nulls first,"order"),'[]') into choices from matches;
  end if;
  return jsonb_build_object('cases',cases,'choices',choices);
end $$;

create function weft.after_sales_change(p_input jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  a weft.after_sales%rowtype;
  c weft.contacts%rowtype;
  op text := p_input->>'op';
  reason text := nullif(btrim(p_input->>'reason'),'');
  zone text;
  fact uuid := gen_random_uuid();
  action_name text := case when op='create' then 'core.plugin.after_sales.created' else 'core.plugin.after_sales.changed' end;
begin
  perform weft.lock_team(tenant);
  if op='create' then
    a.id:=gen_random_uuid(); a.company_id:=tenant; a.kind:=p_input->>'kind';
    a.contact_id:=(p_input->>'contact')::uuid; a.order_id:=(p_input->>'order')::uuid;
    a.detail:=p_input->>'detail'; a.history:='[]';
  else
    select * into strict a from weft.after_sales where company_id=tenant and id=(p_input->>'id')::uuid
      for update;
  end if;
  select * into strict c from weft.contacts where company_id=tenant and id=case when op='create' then a.contact_id else weft.after_contact(a.contact_id) end;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web',action_name,1,'contact',c.id,'plugin_actions',30);
  begin
  perform weft.disk_admits('upload');
  if op is distinct from 'create' and jsonb_array_length(a.history) is distinct from (p_input->>'version')::integer
    then raise exception 'stale version'; end if;
  if op='create' then a.site_id:=c.site_id; end if;
  if weft.after_access(viewer,c,a.order_id,true,a.site_id) is not true then
    raise exception 'case unavailable' using errcode='42501';
  end if;
  if length(reason)>2000 then raise exception 'reason too long'; end if;
  if op='create' then a.state:='open';
  elsif op='reopen' and a.state='resolved' and reason is not null then
    a.state:='open'; a.assignee:=null; a.appointment:=null;
  elsif a.state in ('cancelled','resolved','delivered') then raise exception 'closed case';
  elsif op='cancel' and reason is not null and p_input->'confirmed'='true'::jsonb then a.state:='cancelled';
  elsif op='assign' and a.state in ('open','assigned','scheduled') then
    a.assignee:=(p_input->>'assignee')::uuid;
    if not (weft.activity_assignee_allowed(viewer,a.assignee)
      and weft.import_person_in_company(tenant,a.assignee,null)
      and weft.after_access(a.assignee,c,a.order_id,false,a.site_id)) is true then raise exception 'invalid assignee'; end if;
    if a.state='open' then a.state:='assigned'; end if;
  elsif op='schedule' and a.state in ('assigned','scheduled') then
    select coalesce(s.time_zone,t.time_zone) into strict zone from weft.sites s
      join weft.companies t on t.id=s.company_id where s.id=a.site_id;
    a.appointment:=weft.activity_instant(weft.activity_wall_time(p_input->>'local'),zone);
    a.state:='scheduled';
  elsif op='unschedule' and a.state='scheduled' then a.state:='assigned'; a.appointment:=null;
  elsif op='resolve' and a.kind='ticket' and a.state in ('assigned','scheduled') and reason is not null then a.state:='resolved';
  elsif op='deliver' and a.kind='delivery' and a.state='scheduled' then a.state:='delivered';
  else raise exception 'invalid transition'; end if;
  a.history:=a.history || jsonb_build_array(jsonb_build_object('state',a.state,'author',viewer,
    'at',clock_timestamp(),'reason',reason,'assignee',a.assignee,'appointment',a.appointment));
  if op='create' then insert into weft.after_sales select a.*;
  else update weft.after_sales set state=a.state,history=a.history,appointment=a.appointment,
    assignee=a.assignee where company_id=tenant and id=a.id; end if;
  exception when raise_exception or insufficient_privilege or data_exception or integrity_constraint_violation then
    perform weft.write_action_fact(fact,'failed','user',viewer::text,'web',action_name,1,'contact',c.id,null);
    perform weft.close_attempt_row(fact);
    return null;
  end;
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web',action_name,1,'contact',c.id,
    jsonb_build_object('case',a.id,'operation',op,'state',a.state,'version',jsonb_array_length(a.history)));
  perform weft.close_attempt_row(fact);
  return a.id;
end $$;

-- Insert-only snapshots preserve the source timeline without replaying live actions.
create function weft.import_after_sales(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_row jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  item uuid := gen_random_uuid();
  receipt uuid;
  contact uuid := (p_row->>'contact')::uuid;
  site uuid := (p_row->>'site')::uuid;
  ord uuid := (p_row->>'order')::uuid;
  events jsonb := p_row->'history';
  event jsonb;
  instant timestamptz;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess:=weft.import_require_open_session(p_session,p_token_hash,'after_sales',p_batch_key);
  if p_batch_key is null or sess.adapter_version<>1 or not exists(select from weft.plugins
    where company_id=tenant and plugin_id='com.weft.after-sales' and manifest->>'publisher'='weft' and state='enabled')
    then raise exception 'unavailable import'; end if;
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind='after_sales' and prior.fingerprint=digest and prior.transform_version=1 then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id);
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
  if not exists(select from weft.contacts where company_id=tenant and id=contact and site_id=site and merged_into is null)
    or (ord is not null and not exists(select from weft.sales_revisions h join weft.record_subjects s
      on s.company_id=h.company_id and s.record_id=h.id and s.kind='sales_revision'
      where h.company_id=tenant and h.kind='order' and h.id=ord and s.subject_id=contact)
      and not exists(select from weft.order_revisions r join weft.quotes q on q.company_id=tenant and q.id=r.quote_id
        where r.company_id=tenant and r.id=ord and q.contact_id=contact))
    or coalesce(jsonb_array_length(events),0)=0 then raise exception 'invalid case'; end if;
  for event in select value from jsonb_array_elements(events) loop
    if (weft.import_person_in_company(tenant,(event->>'author')::uuid,null)
        and isfinite((event->>'at')::timestamptz) and (instant is null or instant<=(event->>'at')::timestamptz)
        and event->>'state' in ('open','assigned','scheduled','delivered','resolved','cancelled')
        and (event->>'assignee' is null or weft.import_person_in_company(tenant,(event->>'assignee')::uuid,null))
        and (event->>'appointment' is null or isfinite((event->>'appointment')::timestamptz))) is not true
      then raise exception 'invalid history'; end if;
    instant:=(event->>'at')::timestamptz;
  end loop;
  perform weft.disk_admits('upload');
  insert into weft.after_sales(company_id,id,contact_id,site_id,order_id,kind,detail,state,assignee,appointment,history)
    values(tenant,item,contact,site,ord,p_row->>'kind',p_row->>'detail',event->>'state',
      (event->>'assignee')::uuid,(event->>'appointment')::timestamptz,events);
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,1,digest,'after_sales',item,
      'applied',sess.batch_key,(events->0->>'author')::uuid,(events->0->>'at')::timestamptz) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
end $$;

revoke all on function weft.after_sales_queue(boolean,integer,text,integer,uuid),weft.after_sales_change(jsonb),
  weft.import_after_sales(uuid,bytea,text,text,text,jsonb) from public;
grant execute on function weft.after_sales_queue(boolean,integer,text,integer,uuid),weft.after_sales_change(jsonb),
  weft.import_after_sales(uuid,bytea,text,text,text,jsonb) to weft_business;

-- The personal agenda only needs the link, time and contact name.
create function weft.after_sales_day(p_day date) returns table(id uuid,name text,local_time text)
language plpgsql stable security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  return query select a.id,c.name,to_char(a.appointment at time zone coalesce(s.time_zone,t.time_zone),'HH24:MI')
    from weft.after_sales a join weft.contacts c on c.company_id=tenant and c.id=weft.after_contact(a.contact_id)
      join weft.sites s on s.company_id=tenant and s.id=a.site_id join weft.companies t on t.id=tenant
    where a.company_id=tenant and a.assignee=viewer and a.state='scheduled'
      and (a.appointment at time zone coalesce(s.time_zone,t.time_zone))::date=p_day
      and weft.after_access(viewer,c,a.order_id,false,a.site_id) order by a.appointment,a.id;
end $$;
revoke all on function weft.after_sales_day(date) from public;
grant execute on function weft.after_sales_day(date) to weft_business;
