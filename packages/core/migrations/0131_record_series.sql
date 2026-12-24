-- SPDX-License-Identifier: AGPL-3.0-only
-- records.series reads every record of one contact under one prefix in one snapshot, with the
-- highest number ever used in that numbering. One row below keeps that number for one
-- numbering: the start of a key up to its last separator, before final digits. The row lives
-- as long as a record of the numbering, and forgets a number with the people it came from.
-- Global records and company-only types have no series.
create table weft.plugin_record_runs (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  plugin uuid not null,
  resource text not null,
  -- Keys of a contact type are unique for one contact, the others for the company.
  contact_id uuid,
  scope uuid not null generated always as (coalesce(contact_id,company_id)) stored,
  run text not null,
  last text not null check (last ~ '^[0-9]+$'),
  -- Never leaves the database: it only tells when the last record goes.
  live integer not null check (live>0),
  -- The people of the record that gave the number, only while that record is lost.
  lost uuid[] not null default '{}',
  unique (company_id,id),
  unique (company_id,plugin,resource,scope,run),
  foreign key (company_id,plugin) references weft.plugins(company_id,id) on delete cascade,
  foreign key (company_id,contact_id) references weft.contacts(company_id,id) on delete cascade
);
create index plugin_record_runs_contact on weft.plugin_record_runs(company_id,contact_id) where contact_id is not null;
create index plugin_record_runs_lost on weft.plugin_record_runs(company_id) where lost<>'{}';
alter table weft.plugin_record_runs enable row level security;
alter table weft.plugin_record_runs force row level security;
create policy plugin_record_runs_tenant on weft.plugin_record_runs
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- A prefix is a range of bytes: a key holds only a-z, 0-9, - and _, and { comes after them.
create index plugin_company_records_series
  on weft.plugin_company_records(company_id,plugin,resource,record_key collate "C") where not company_scoped;

create function weft.record_run(record_key text) returns text
language sql immutable set search_path='' as $$ select substring(record_key from '^(.*[_-])[0-9]+$') $$;
revoke all on function weft.record_run(text) from public;

create function weft.keep_record_run() returns trigger language plpgsql set search_path='' as $$
declare name text:=weft.record_run(new.record_key);
begin
  if name is null then return null; end if;
  insert into weft.plugin_record_runs as r (company_id,plugin,resource,contact_id,run,last,live)
    values(new.company_id,new.plugin,new.resource,(to_jsonb(new)->>'contact_id')::uuid,name,
      substr(new.record_key,length(name)+1),1)
    on conflict (company_id,plugin,resource,scope,run) do update set live=r.live+1,
      last=case when excluded.last::numeric>=r.last::numeric then excluded.last else r.last end,
      lost=case when excluded.last::numeric>=r.last::numeric then '{}' else r.lost end;
  return null;
end $$;
revoke all on function weft.keep_record_run() from public;

-- The highest number among the records that remain in one numbering.
create function weft.record_run_remains(r weft.plugin_record_runs) returns text
language sql stable set search_path='' as $$
  select substr(d.record_key,length(r.run)+1) from (
    select record_key from weft.plugin_data where r.contact_id is not null and company_id=r.company_id
      and plugin=r.plugin and contact_id=r.contact_id and resource=r.resource
    union all
    select record_key from weft.plugin_company_records where r.contact_id is null and company_id=r.company_id
      and plugin=r.plugin and resource=r.resource and not company_scoped
      and record_key collate "C">=r.run and record_key collate "C"<r.run||'{'
  ) d where weft.record_run(d.record_key)=r.run
    order by substr(d.record_key,length(r.run)+1)::numeric desc,d.record_key limit 1
$$;
revoke all on function weft.record_run_remains(weft.plugin_record_runs) from public;

-- A record that is lost leaves its number, with the people it came from. An erasure takes the
-- number of its record back to the highest record that remains.
create function weft.forget_record_run() returns trigger language plpgsql set search_path='' as $$
declare name text:=weft.record_run(old.record_key); contact uuid:=(to_jsonb(old)->>'contact_id')::uuid;
  number text; erasing boolean:=weft.purpose_engine_active(); people uuid[]:='{}';
begin
  if name is null then return null; end if;
  number := substr(old.record_key,length(name)+1);
  delete from weft.plugin_record_runs r where r.company_id=old.company_id and r.plugin=old.plugin
    and r.resource=old.resource and r.scope=coalesce(contact,old.company_id) and r.run=name and r.live=1;
  if found then return null; end if;
  if contact is not null then people := array[contact];
  elsif not erasing then
    people := array(select distinct s.subject_id from weft.record_subjects s
      where s.company_id=old.company_id and s.kind='plugin' and s.record_id=old.id);
  end if;
  update weft.plugin_record_runs r set live=r.live-1,
    last=case when erasing and r.last=number then coalesce(weft.record_run_remains(r),r.last) else r.last end,
    lost=case when r.last<>number then r.lost when erasing then '{}' else people end
    where r.company_id=old.company_id and r.plugin=old.plugin and r.resource=old.resource
      and r.scope=coalesce(contact,old.company_id) and r.run=name;
  return null;
end $$;
revoke all on function weft.forget_record_run() from public;

-- A number whose record was lost before its person withdrew or was erased goes too: the
-- numbering starts again from the highest record that remains.
create function weft.forget_lost_numbers() returns trigger language plpgsql set search_path='' as $$
declare erasure jsonb:=to_jsonb(new); person uuid; snap jsonb; found_runs uuid[]; started boolean;
begin
  person := coalesce(erasure->>'subject_id',erasure->>'id')::uuid;
  if tg_table_name='purpose_erasures' then
    select body into snap from weft.purpose_declarations
      where company_id=new.company_id and id=(erasure->>'declaration_id')::uuid;
  end if;
  found_runs := array(select r.id from weft.plugin_record_runs r
    where r.company_id=new.company_id and r.lost<>'{}' and r.lost && weft.purpose_tree(person)
      and (tg_table_name='contacts' or (r.plugin=(erasure->>'plugin')::uuid
        and coalesce(weft.purpose_entry(snap,r.resource)->>'erase','undeclared')<>'none')));
  if cardinality(found_runs)=0 then return null; end if;
  -- The engine reads the records of everybody.
  started := weft.purpose_engine_begin();
  update weft.plugin_record_runs r set last=coalesce(weft.record_run_remains(r),r.last),lost='{}'
    where r.company_id=new.company_id and r.id=any(found_runs);
  perform weft.purpose_engine_end(started);
  return null;
end $$;
revoke all on function weft.forget_lost_numbers() from public;
create trigger forget_lost_numbers after update of status on weft.purpose_erasures
  for each row when (new.status in ('done','review') and old.status<>new.status) execute function weft.forget_lost_numbers();
create trigger forget_lost_numbers after update of erased_at on weft.contacts
  for each row when (old.erased_at is null and new.erased_at is not null) execute function weft.forget_lost_numbers();

create trigger keep_record_run after insert on weft.plugin_data
  for each row when (new.contact_id is not null) execute function weft.keep_record_run();
create trigger forget_record_run after delete on weft.plugin_data
  for each row when (old.contact_id is not null) execute function weft.forget_record_run();
create trigger keep_record_run after insert on weft.plugin_company_records
  for each row when (not new.company_scoped) execute function weft.keep_record_run();
-- Triggers run in the order of their names: this one still finds the people of the record,
-- which company_links removes.
create trigger a_forget_record_run after delete on weft.plugin_company_records
  for each row when (not old.company_scoped) execute function weft.forget_record_run();

-- The numbers start from the records of today. What was lost before cannot be known.
alter table weft.plugin_data no force row level security;
alter table weft.plugin_company_records no force row level security;
alter table weft.plugin_record_runs no force row level security;
insert into weft.plugin_record_runs(company_id,plugin,resource,contact_id,run,last,live)
  select company_id,plugin,resource,contact_id,run,
      (array_agg(substr(record_key,length(run)+1) order by substr(record_key,length(run)+1)::numeric desc))[1],count(*)
    from (select company_id,plugin,resource,contact_id,record_key,weft.record_run(record_key) run
        from weft.plugin_data where contact_id is not null
      union all select company_id,plugin,resource,null,record_key,weft.record_run(record_key)
        from weft.plugin_company_records where not company_scoped) d
    where run is not null group by company_id,plugin,resource,contact_id,run;
alter table weft.plugin_data force row level security;
alter table weft.plugin_company_records force row level security;
alter table weft.plugin_record_runs force row level security;

-- The first checks choose the job and count the call. Then one statement asks every right again
-- and reads the records and the number: every function in it is stable, so all of it belongs to
-- one snapshot, and a right that went away in between gives nothing.
-- A company type starts from the links of the contact, never from the prefix: the records of
-- other people cost nothing. The fences and the setting keep this order with any statistics.
create function weft.plugin_record_series(p_token bytea,p_plugin text,p_target uuid,p_resource text,p_prefix text)
returns jsonb language plpgsql volatile security definer set search_path='' set enable_seqscan=off as $$
declare
  tenant uuid:=weft.require_company();
  viewer uuid:=weft.require_full_person();
  card weft.plugins%rowtype;
  ctx weft.plugin_contexts%rowtype;
  subjects boolean;
  readable text[];
  answer jsonb;
begin
  if (p_prefix ~ '^[a-z0-9][a-z0-9_-]{0,60}[_-]$') is not true then return '{"status":"invalid"}'; end if;
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found or p_target=tenant then return '{"status":"denied"}'; end if;
  subjects := coalesce((card.manifest#>'{data,adds,companyRecordTypes}') ? p_resource,false);
  if subjects then
    viewer := weft.require_web_credential();
    if weft.company_only(card.manifest,p_resource) or not weft.company_access(viewer,p_plugin,p_resource)
      then return '{"status":"denied"}'; end if;
  end if;
  ctx := weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp());
  if ctx.id is null then return '{"status":"denied"}'; end if;
  -- The fields that records.read would give with the key.
  readable := array(select f from unnest(array['record_key','label','value','version']) f
    where case when subjects then weft.company_declared(card.manifest,p_resource,'read',array['record_key',f])
      else weft.plugin_record_declared(card.manifest,p_resource,'read',array['record_key',f]) end);
  if cardinality(readable)=0 then return '{"status":"denied"}'; end if;
  update weft.plugin_contexts set calls_used=calls_used+1
    where id=ctx.id and calls_used<16 and expires_at>clock_timestamp();
  if not found then return '{"status":"budget_exceeded"}'; end if;

  with gate as materialized (
    select (weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is not null
      and viewer=case when subjects then weft.require_web_credential() else weft.require_full_person() end
      and (not subjects or weft.record_type_open(viewer,card,p_resource))
      and not weft.purpose_stopped(card.id,p_resource,array[p_target]) as open
  ), own as materialized (
    select distinct s.record_id from unnest(weft.purpose_tree(p_target)) p(id)
      cross join lateral (select l.record_id,l.kind,l.ended_at from weft.record_subjects l
        where l.company_id=tenant and l.subject_id=p.id offset 0) s
      where subjects and s.kind='plugin' and s.ended_at is null and (select open from gate)
  ), page as materialized (
    select d.* from (
      select d.record_key,d.label,d.value,d.version from weft.plugin_data d
        where not subjects and (select open from gate) and d.company_id=tenant and d.plugin=card.id
          and d.contact_id=p_target and d.resource=p_resource
          and d.record_key collate "C">=p_prefix and d.record_key collate "C"<p_prefix||'{'
      union all
      select d.record_key,d.label,d.value,d.version from own
        cross join lateral (select c.* from weft.plugin_company_records c where c.id=own.record_id offset 0) d
        where d.company_id=tenant and d.plugin=card.id and not d.company_scoped and d.resource=p_resource
          and d.record_key collate "C">=p_prefix and d.record_key collate "C"<p_prefix||'{'
          and weft.company_link(viewer,d.id,false) is not null
          and not weft.purpose_stopped(card.id,p_resource,weft.purpose_subjects(d.id))
    ) d limit 100
  )
  select case when not (select open from gate) then '{"status":"denied"}'
      when count(*)>99 then '{"status":"too_many_records"}' else jsonb_build_object('status','ok',
      'items',coalesce(jsonb_agg((select jsonb_object_agg(key,value) from jsonb_each(to_jsonb(d)) where key=any(readable))
        order by d.record_key collate "C"),'[]'),
      -- Only inside a numbering in which this viewer already reads a record of this contact.
      'highest',(select r.run||r.last from weft.plugin_record_runs r where r.company_id=tenant and r.plugin=card.id
        and r.resource=p_resource and r.scope=case when subjects then tenant else p_target end
        and r.run=p_prefix and exists(select from page o where weft.record_run(o.record_key)=p_prefix))) end
    into answer from page d;
  return answer;
end $$;
revoke all on function weft.plugin_record_series(bytea,text,uuid,text,text) from public;
grant execute on function weft.plugin_record_series(bytea,text,uuid,text,text) to weft_business;

-- Until then a kept number belongs to its people, so their export counts it. The key may name
-- somebody else, so it stays out.
do $migration$
declare definition text:=pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
  needle text:=$find$'purchaseChoices',array($find$;
begin
  if array_length(string_to_array(definition,needle),1)<>2 then raise exception 'missing export point'; end if;
  execute replace(definition,needle,$add$'recordSeries',array(
      select jsonb_build_object('plugin',p.plugin_id,'type',r.resource,'numbers',count(*))
        from weft.plugin_record_runs r join weft.plugins p on p.company_id=r.company_id and p.id=r.plugin
        where r.company_id=tenant and r.lost && visible
        group by p.plugin_id,r.resource order by p.plugin_id,r.resource),
    $add$||needle);
end $migration$;
