-- SPDX-License-Identifier: AGPL-3.0-only
-- records.series reads every record of one contact under one prefix in one snapshot, with the
-- highest number ever used in that numbering. One row below keeps that number for one
-- numbering: the start of a key up to its last separator, before final digits. The row lives
-- as long as a record of the numbering, so it never says something about a person whose
-- records are gone. Global records and company-only types have no series.
create table weft.plugin_record_runs (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  plugin uuid not null,
  resource text not null,
  -- Keys of a contact type are unique for one contact, the others for the company.
  contact_id uuid,
  run text not null,
  last text not null check (last ~ '^[0-9]+$'),
  -- Never leaves the database: it only tells when the last record goes.
  live integer not null check (live>0),
  unique (company_id,id),
  unique nulls not distinct (company_id,plugin,resource,contact_id,run),
  foreign key (company_id,plugin) references weft.plugins(company_id,id) on delete cascade,
  foreign key (company_id,contact_id) references weft.contacts(company_id,id) on delete cascade
);
create index plugin_record_runs_contact on weft.plugin_record_runs(company_id,contact_id) where contact_id is not null;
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
    on conflict (company_id,plugin,resource,contact_id,run) do update set live=r.live+1,
      last=case when excluded.last::numeric>r.last::numeric then excluded.last else r.last end;
  return null;
end $$;
revoke all on function weft.keep_record_run() from public;

-- A record that is lost leaves its number. An erasure takes it back to the highest record that
-- remains: the number must not go on telling what a person had.
create function weft.forget_record_run() returns trigger language plpgsql set search_path='' as $$
declare name text:=weft.record_run(old.record_key); contact uuid:=(to_jsonb(old)->>'contact_id')::uuid; remains text;
begin
  if name is null then return null; end if;
  delete from weft.plugin_record_runs r where r.company_id=old.company_id and r.plugin=old.plugin
    and r.resource=old.resource and r.contact_id is not distinct from contact and r.run=name and r.live=1;
  if found then return null; end if;
  if weft.purpose_engine_active() then
    select substr(d.record_key,length(name)+1) into remains from (
      select record_key from weft.plugin_data where company_id=old.company_id and plugin=old.plugin
        and resource=old.resource and contact_id=contact
      union all
      select record_key from weft.plugin_company_records where contact is null and company_id=old.company_id
        and plugin=old.plugin and resource=old.resource and not company_scoped
        and record_key collate "C">=name and record_key collate "C"<name||'{'
    ) d where weft.record_run(d.record_key)=name
      order by substr(d.record_key,length(name)+1)::numeric desc limit 1;
  end if;
  update weft.plugin_record_runs r set live=r.live-1,last=coalesce(remains,r.last)
    where r.company_id=old.company_id and r.plugin=old.plugin and r.resource=old.resource
      and r.contact_id is not distinct from contact and r.run=name;
  return null;
end $$;
revoke all on function weft.forget_record_run() from public;

create trigger keep_record_run after insert on weft.plugin_data
  for each row when (new.contact_id is not null) execute function weft.keep_record_run();
create trigger forget_record_run after delete on weft.plugin_data
  for each row when (old.contact_id is not null) execute function weft.forget_record_run();
create trigger keep_record_run after insert on weft.plugin_company_records
  for each row when (not new.company_scoped) execute function weft.keep_record_run();
create trigger forget_record_run after delete on weft.plugin_company_records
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

-- The gate is the one of weft.plugin_record_read, with its functions. Then one statement reads
-- the records, who may see them and the number: every function in it is stable, so all of it
-- belongs to one snapshot. Only records that the viewer reads count for the limit.
create function weft.plugin_record_series(p_token bytea,p_plugin text,p_target uuid,p_resource text,p_prefix text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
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

  with page as materialized (
    select d.* from (
      select d.record_key,d.label,d.value,d.version from weft.plugin_data d
        where not subjects and d.company_id=tenant and d.plugin=card.id and d.contact_id=p_target and d.resource=p_resource
          and d.record_key collate "C">=p_prefix and d.record_key collate "C"<p_prefix||'{'
      union all
      select d.record_key,d.label,d.value,d.version from weft.plugin_company_records d
        where subjects and d.company_id=tenant and d.plugin=card.id and not d.company_scoped and d.resource=p_resource
          and d.record_key collate "C">=p_prefix and d.record_key collate "C"<p_prefix||'{'
          and weft.purpose_subjects(d.id) && (select weft.purpose_tree(p_target))
          and weft.company_link(viewer,d.id,false) is not null
          and not weft.purpose_stopped(card.id,p_resource,weft.purpose_subjects(d.id))
    ) d order by d.record_key collate "C" limit 100
  )
  select case when count(*)>99 then '{"status":"too_many_records"}' else jsonb_build_object('status','ok',
      'items',coalesce(jsonb_agg((select jsonb_object_agg(key,value) from jsonb_each(to_jsonb(d)) where key=any(readable))
        order by d.record_key collate "C"),'[]'),
      -- Only inside a numbering in which this viewer already reads a record of this contact.
      'highest',(select r.run||r.last from weft.plugin_record_runs r where r.company_id=tenant and r.plugin=card.id
        and r.resource=p_resource and r.contact_id is not distinct from case when subjects then null else p_target end
        and r.run=p_prefix and exists(select from page o where weft.record_run(o.record_key)=p_prefix))) end
    into answer from page d;
  if weft.purpose_stopped(card.id,p_resource,array[p_target]) then return '{"status":"denied"}'; end if;
  return answer;
end $$;
revoke all on function weft.plugin_record_series(bytea,text,uuid,text,text) from public;
grant execute on function weft.plugin_record_series(bytea,text,uuid,text,text) to weft_business;
