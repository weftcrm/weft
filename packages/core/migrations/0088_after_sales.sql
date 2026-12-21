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

-- Resolve live and imported revisions separately. Historical sales can have
-- multiple subjects, so the regular history reader must approve every one.
create function weft.after_access(c weft.contacts, ord uuid, writing boolean)
returns boolean language sql stable set search_path='' as $$
  select c.company_id=weft.require_company() and c.merged_into is null
    and exists(select from weft.plugins where company_id=c.company_id and plugin_id='com.weft.after-sales'
      and manifest->>'publisher'='weft' and state='enabled')
    and (c.site_id=any(weft.person_sites(weft.require_full_person())) or exists(
      select from weft.person_bundles(weft.require_full_person()) b where b.resource='contact'
        and b.operation='read' and b.scope='all' and 'activities'=any(b.fields)))
    and weft.grant_covers(weft.require_full_person(),'contact','read','{name,activities}',c.id,array[c.site_id],c.assignee)
    and (not writing or weft.grant_covers(weft.require_full_person(),'contact','update','{activities}',c.id,array[c.site_id],c.assignee))
    and (ord is null or exists(select from weft.order_revisions r join weft.quotes q
      on q.company_id=r.company_id and q.id=r.quote_id where r.company_id=c.company_id and r.id=ord
        and q.contact_id=c.id and weft.order_for(q.id,r.id) is not null)
      or exists(select from weft.sales_revisions r where r.company_id=c.company_id and r.kind='order'
        and r.id=ord and exists(select from weft.sales_history(ord,c.id))))
$$;
revoke all on function weft.after_access(weft.contacts,uuid,boolean) from public;

create function weft.after_sales_queue() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  viewer uuid := weft.require_web_credential();
  tenant uuid := weft.require_company();
begin
  return jsonb_build_object('cases',coalesce((
    select jsonb_agg(jsonb_build_object('id',a.id,'name',c.name,'site',s.name,'kind',a.kind,
      'number',coalesce(r.number,h.number),'detail',a.detail,'state',a.state,
      'person',weft.person_name_for(viewer,a.assignee),'appointment',a.appointment,
      'zone',coalesce(s.time_zone,t.time_zone),'history',a.history,
      'editable',weft.after_access(c,a.order_id,true))
      order by a.state in ('cancelled','delivered','resolved'),a.appointment,a.id)
    from weft.after_sales a join weft.contacts c on c.company_id=tenant and c.id=a.contact_id and c.site_id=a.site_id
      join weft.sites s on s.company_id=tenant and s.id=a.site_id join weft.companies t on t.id=tenant
      left join weft.order_revisions r on r.company_id=tenant and r.id=a.order_id
      left join weft.sales_revisions h on h.company_id=tenant and h.id=a.order_id
    where a.company_id=tenant and weft.after_access(c,a.order_id,false)),'[]'),
    'choices',coalesce((select jsonb_agg(jsonb_build_object('contact',c.id,'name',c.name,
      'site',s.name,'order',o.id,'number',o.number) order by c.name,o.number)
      from weft.contacts c join weft.sites s on s.id=c.site_id and s.company_id=tenant
      cross join lateral (
        select null::uuid id,null::text number
        union all select id,number from weft.orders_for() where contact_id=c.id
        union all select h.id,h.number from weft.sales_revisions h where h.company_id=tenant
          and h.kind='order' and exists(select from weft.sales_history(h.id,c.id))
      ) o where c.company_id=tenant and weft.after_access(c,null,true)),'[]'),
    'people',coalesce((select jsonb_agg(jsonb_build_object('id',u.id,'name',u.name) order by u.name)
      from weft_auth.users u where weft.import_person_in_company(tenant,u.id,null)
        and weft.activity_assignee_allowed(viewer,u.id) and exists(select from weft.plugins
          where company_id=tenant and plugin_id='com.weft.after-sales' and state='enabled' and manifest->>'publisher'='weft')),'[]'));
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
begin
  perform weft.lock_team(tenant);
  perform weft.disk_admits('upload');
  if op='create' then
    a.id:=gen_random_uuid(); a.company_id:=tenant; a.kind:=p_input->>'kind';
    a.contact_id:=(p_input->>'contact')::uuid; a.order_id:=(p_input->>'order')::uuid;
    a.detail:=p_input->>'detail'; a.history:='[]';
  else
    select * into strict a from weft.after_sales where company_id=tenant and id=(p_input->>'id')::uuid
      and jsonb_array_length(history)=(p_input->>'version')::integer for update;
  end if;
  select * into strict c from weft.contacts where company_id=tenant and id=a.contact_id;
  if op='create' then a.site_id:=c.site_id; end if;
  if a.site_id is distinct from c.site_id or weft.after_access(c,a.order_id,true) is not true then
    raise exception 'case unavailable' using errcode='42501';
  end if;
  if length(reason)>2000 then raise exception 'reason too long'; end if;
  if op='create' then a.state:='open';
  elsif op='reopen' and a.state='resolved' and reason is not null then
    a.state:='open'; a.assignee:=null; a.appointment:=null;
  elsif a.state in ('cancelled','resolved','delivered') then raise exception 'closed case';
  elsif op='cancel' and reason is not null and p_input->'confirmed'='true'::jsonb then a.state:='cancelled';
  elsif op='assign' and a.state='open' then
    a.assignee:=(p_input->>'assignee')::uuid;
    if not (weft.activity_assignee_allowed(viewer,a.assignee)
      and weft.import_person_in_company(tenant,a.assignee,null)
      and (a.site_id=any(weft.person_sites(a.assignee)) or a.assignee=viewer)) then raise exception 'invalid assignee'; end if;
    a.state:='assigned';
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

revoke all on function weft.after_sales_queue(),weft.after_sales_change(jsonb),
  weft.import_after_sales(uuid,bytea,text,text,text,jsonb) from public;
grant execute on function weft.after_sales_queue(),weft.after_sales_change(jsonb),
  weft.import_after_sales(uuid,bytea,text,text,text,jsonb) to weft_business;

-- The personal agenda only needs the link, time and contact name.
create function weft.after_sales_day(p_day date) returns table(id uuid,name text,local_time text)
language plpgsql stable security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  return query select a.id,c.name,to_char(a.appointment at time zone coalesce(s.time_zone,t.time_zone),'HH24:MI')
    from weft.after_sales a join weft.contacts c on c.company_id=tenant and c.id=a.contact_id and c.site_id=a.site_id
      join weft.sites s on s.company_id=tenant and s.id=a.site_id join weft.companies t on t.id=tenant
    where a.company_id=tenant and a.assignee=viewer and a.state='scheduled'
      and (a.appointment at time zone coalesce(s.time_zone,t.time_zone))::date=p_day
      and weft.after_access(c,a.order_id,false) order by a.appointment,a.id;
end $$;
revoke all on function weft.after_sales_day(date) from public;
grant execute on function weft.after_sales_day(date) to weft_business;
