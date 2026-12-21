-- SPDX-License-Identifier: AGPL-3.0-only
-- The stable plugin name survives installation changes. Historical entries
-- below the high-water mark keep their original numbers.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields) values
  ('core.plugin.number.assigned',1,'contact','{}',365,'contact','update',array['notes']),
  ('core.plugin.number.initialized',1,'contact','{}',365,'contact','update',array['notes']);

create table weft.plugin_counters (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  unique(company_id,id),
  plugin_id text not null,
  series text not null check (series ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  last_number bigint not null check (last_number between 0 and 9007199254740991),
  primary key(company_id,plugin_id,series)
);
create table weft.plugin_numbers (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  unique(company_id,id),
  plugin_id text not null,
  series text not null,
  number bigint not null check (number between 1 and 9007199254740991),
  request_id uuid not null,
  record_id uuid not null,
  resource text not null,
  record_key text not null,
  actor uuid not null,
  assigned_at timestamptz not null default clock_timestamp(),
  import_session uuid,
  primary key(company_id,plugin_id,series,number),
  unique(company_id,plugin_id,series,request_id),
  unique(company_id,plugin_id,series,record_id),
  foreign key(company_id,plugin_id,series) references weft.plugin_counters
);
alter table weft.plugin_counters enable row level security;
alter table weft.plugin_counters force row level security;
alter table weft.plugin_numbers enable row level security;
alter table weft.plugin_numbers force row level security;
create policy counters_tenant on weft.plugin_counters using(company_id=weft.current_company_id());
create policy numbers_tenant on weft.plugin_numbers using(company_id=weft.current_company_id());

create function weft.allocate_number(card weft.plugins,s text,k uuid,item uuid,r text,rk text,
  historical bigint,sess uuid,linked uuid) returns bigint language plpgsql set search_path='' as $$
declare
  n bigint;
  prior weft.plugin_numbers%rowtype;
  viewer uuid := weft.require_web_credential();
  fact uuid := gen_random_uuid();
  action_name text := case when sess is null then 'core.plugin.number.assigned'
    else 'core.plugin.number.initialized' end;
begin
  if ((card.manifest#>'{data,adds,numberSeries}') ? s) is not true then
    raise exception 'undeclared series' using errcode='42501';
  end if;
  insert into weft.plugin_counters(company_id,plugin_id,series,last_number) values(card.company_id,card.plugin_id,s,0) on conflict do nothing;
  select last_number into strict n from weft.plugin_counters
    where company_id=card.company_id and plugin_id=card.plugin_id and series=s for update;
  select * into prior from weft.plugin_numbers where company_id=card.company_id
    and plugin_id=card.plugin_id and series=s and (request_id=k or record_id=item);
  if found then
    if sess is null and prior.request_id=k and prior.record_id=item then return prior.number; end if;
    return null;
  end if;
  n := coalesce(historical,n+1);
  insert into weft.plugin_numbers(company_id,plugin_id,series,number,request_id,record_id,resource,record_key,actor,import_session)
    values(card.company_id,card.plugin_id,s,n,k,item,r,rk,viewer,sess);
  update weft.plugin_counters set last_number=greatest(last_number,n)
    where company_id=card.company_id and plugin_id=card.plugin_id and series=s;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web',action_name,1,'contact',linked,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web',action_name,1,'contact',linked,
    jsonb_build_object('installation',card.id,'record_id',item,'series',s,'number',n,'resource',r));
  perform weft.close_attempt_row(fact);
  return n;
end $$;
revoke all on function weft.allocate_number(weft.plugins,text,uuid,uuid,text,text,bigint,uuid,uuid) from public;

create function weft.plugin_number(p_token bytea,p_plugin text,p_target uuid,p_series text,
  p_resource text,p_key text,p_request uuid,p_assign boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  card weft.plugins%rowtype;
  item uuid;
  linked uuid := p_target;
  n bigint;
  denied constant jsonb := '{"status":"denied"}';
  answer jsonb;
begin
  -- Reject invalid requests without waiting on the company write lock.
  -- Recheck the live manifest and record context after acquiring it.
  if p_assign then
    if p_request is null or not exists (select from weft.plugins where company_id=tenant
      and plugin_id=p_plugin and state='enabled' and (manifest#>'{data,adds,numberSeries}') ? p_series)
      or (weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is null
      then return denied; end if;
    perform weft.lock_team(tenant);
  end if;
  select * into card from weft.plugins where company_id=tenant and plugin_id=p_plugin and state='enabled' for share;
  if not found or ((card.manifest#>'{data,adds,numberSeries}') ? p_series) is not true
    or (p_assign and p_request is null) then return denied; end if;
  if p_key is null and not p_assign then
    if (weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is null
      then return denied; end if;
    select record_key,resource into p_key,p_resource from weft.plugin_numbers
      where company_id=tenant and plugin_id=p_plugin and series=p_series and request_id=p_request;
    if not found then return denied; end if;
  end if;
  answer := weft.plugin_record_read(p_token,p_plugin,p_target,p_resource,p_key,array['record_key']);
  if answer->>'status'='budget_exceeded' then return answer; end if;
  if answer->>'status' is distinct from 'ok' then return denied; end if;
  if (card.manifest#>'{data,adds,companyRecordTypes}') ? p_resource then
    select id,weft.company_link(viewer,id,p_assign) into item,linked from weft.plugin_company_records where company_id=tenant and plugin=card.id
      and resource=p_resource and record_key=p_key;
  else
    select d.id into item from weft.plugin_data d join weft.contacts c on c.id=d.contact_id
      where d.company_id=tenant and d.plugin=card.id and d.contact_id=p_target and d.resource=p_resource
      and d.record_key=p_key and (not p_assign or weft.grant_covers(viewer,'contact','update',
        array['notes'],p_target,array[c.site_id],c.assignee));
  end if;
  if item is null or linked is null then return denied; end if;
  if p_assign then
    if not exists (select from jsonb_array_elements(card.manifest#>'{data,grants}') g
      where g->>'resource'=p_resource and g->>'op' in ('create','update')) then return denied; end if;
    n := weft.allocate_number(card,p_series,p_request,item,p_resource,p_key,null,null,linked);
  else
    select number into n from weft.plugin_numbers where company_id=tenant and plugin_id=p_plugin
      and series=p_series and record_id=item and (p_request is null or request_id=p_request);
  end if;
  if n is null then return denied; end if;
  return jsonb_build_object('status','ok','number',n);
end $$;
revoke all on function weft.plugin_number(bytea,text,uuid,text,text,text,uuid,boolean) from public;
grant execute on function weft.plugin_number(bytea,text,uuid,text,text,text,uuid,boolean) to weft_business;

-- Preserve the existing import fingerprint and replay semantics.
alter function weft.import_subject_record(uuid,bytea,text,text,text,integer,jsonb) rename to import_subject_base;
revoke all on function weft.import_subject_base(uuid,bytea,text,text,text,integer,jsonb) from weft_business;
create function weft.import_subject_record(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_version integer,p_row jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  result jsonb := weft.import_subject_base($1,$2,$3,$4,$5,$6,$7);
  card weft.plugins%rowtype;
  entry jsonb;
begin
  if result->>'outcome'='applied' and p_row ? 'numbers' then
    if p_row->>'kind'<>'plugin' or jsonb_array_length(p_row->'numbers') not between 1 and 64 then
      raise exception 'invalid numbered import' using errcode='22023';
    end if;
    select * into strict card from weft.plugins where company_id=weft.require_company() and plugin_id=p_row->>'pluginId';
    for entry in select value from jsonb_array_elements(p_row->'numbers') order by value->>'series' loop
      if jsonb_typeof(entry->'number') is distinct from 'number' or (entry->>'number') !~ '^[1-9][0-9]*$'
        then raise exception 'invalid historical number' using errcode='22023'; end if;
      if weft.allocate_number(card,entry->>'series',(entry->>'idempotencyKey')::uuid,
        (result->>'targetId')::uuid,p_row->>'resource',p_row->>'recordKey',(entry->>'number')::bigint,p_session,(p_row->>'contactId')::uuid) is null
        then raise exception 'duplicate numbered import' using errcode='23505'; end if;
    end loop;
  end if;
  return result;
end $$;
revoke all on function weft.import_subject_record(uuid,bytea,text,text,text,integer,jsonb) from public;
grant execute on function weft.import_subject_record(uuid,bytea,text,text,text,integer,jsonb) to weft_business;
