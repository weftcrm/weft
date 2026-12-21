-- SPDX-License-Identifier: AGPL-3.0-only
-- Only the last outcome instant is shared. Never cache a viewer, a name or activity text.
create table weft.call_queue (
  company_id uuid not null references weft.companies,
  id uuid not null,
  cutoff timestamptz,
  primary key(company_id,id)
);
create table weft.call_refresh (
  company_id uuid primary key references weft.companies,
  refreshed date not null,
  id uuid not null default gen_random_uuid(),
  unique(company_id,id)
);
alter table weft.call_queue enable row level security;
alter table weft.call_queue force row level security;
create policy call_queue_company on weft.call_queue using(company_id=weft.current_company_id());
alter table weft.call_refresh enable row level security;
alter table weft.call_refresh force row level security;
create policy call_refresh_company on weft.call_refresh using(company_id=weft.current_company_id());

create function weft.calls_enabled() returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.plugins where company_id=weft.require_company()
    and plugin_id='com.weft.active-customers' and manifest->>'publisher'='weft' and state='enabled')
$$;
revoke all on function weft.calls_enabled() from public;

create index activities_open_calls on weft.activities(company_id,contact_id,scheduled_at,id)
  include(outcome_code) where kind='call';

-- A null cutoff means dirty. Negative infinity means no outcome was found.
-- A dirty marker also wins a race against a concurrent refresh. Cover both
-- ends of a merge, even while disabled, so re-enabling never revives old data.
create function weft.invalidate_call() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.kind='call' or new.kind='call' then
    if weft.current_company_id() is null then return null; end if;
    if weft.calls_enabled() then
      insert into weft.call_queue(company_id,id)
        select distinct weft.require_company(),id from unnest(array[old.contact_id,new.contact_id]) id
        where id is not null order by 2
        on conflict(company_id,id) do update set cutoff=null;
    else
      delete from weft.call_queue where company_id=weft.current_company_id()
        and id in (old.contact_id,new.contact_id);
    end if;
  end if;
  return null;
end $$;
revoke all on function weft.invalidate_call() from public;
create trigger invalidate_call after insert or update or delete on weft.activities
  for each row execute function weft.invalidate_call();

create function weft.refresh_calls_at(utc_now timestamp) returns boolean
language plpgsql set search_path='' as $$
declare
  tenant uuid := weft.require_company();
begin
  if utc_now::time < time '05:20' or not weft.calls_enabled()
     or exists(select from weft.call_refresh where company_id=tenant and refreshed>=utc_now::date)
  then return false; end if;
  insert into weft.call_refresh(company_id,refreshed) values(tenant,utc_now::date)
    on conflict(company_id) do update set refreshed=excluded.refreshed
    where weft.call_refresh.refreshed < excluded.refreshed;
  if not found then return false; end if;
  delete from weft.call_queue where company_id=tenant;
  insert into weft.call_queue(company_id,id,cutoff)
    select tenant,contact_id,coalesce(max(scheduled_at) filter(where outcome_code is not null),'-infinity')
      from weft.activities where company_id=tenant and kind='call'
      group by contact_id order by contact_id
    on conflict do nothing;
  return true;
end $$;
revoke all on function weft.refresh_calls_at(timestamp) from public;

create function weft.refresh_calls() returns boolean
language sql volatile security definer set search_path='' as $$
  select weft.refresh_calls_at(statement_timestamp() at time zone 'UTC')
$$;
revoke all on function weft.refresh_calls() from public;
grant execute on function weft.refresh_calls() to weft_jobs;

create function weft.calls_today(p_offset integer default 0)
returns table(id uuid,name text,scheduled text,day text,today text)
language plpgsql stable security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
  agenda_day date := weft.agenda_today(tenant,viewer,statement_timestamp());
begin
  perform weft.require_web_credential();
  if not weft.calls_enabled() then return; end if;
  return query
    -- Resolve grant bundles once, using the same scope union as the contact directory.
    with read_grants as materialized (
      select b.scope,array_agg(distinct f.field) fields
        from weft.person_bundles(viewer) b cross join lateral unnest(b.fields) f(field)
        where b.resource='contact' and b.operation='read' group by b.scope
    ), candidates as materialized (
      select c.id,c.name,coalesce(s.ready_key,parent.ready_key) as status_key,
        array(select distinct f.field from read_grants g cross join lateral unnest(g.fields) f(field)
          where weft.scope_matches(viewer,g.scope,'contact',c.id,array[c.site_id],c.assignee)) fields
      from weft.contacts c
      left join weft.contact_statuses s on s.company_id=tenant and s.id=c.status_id
      left join weft.contact_statuses parent on parent.company_id=tenant and parent.id=s.parent_id
      where c.company_id=tenant and c.merged_into is null and (
        coalesce(s.ready_key,parent.ready_key)='in_contact'
        or c.id in (select a.contact_id from weft.activities a
          where a.company_id=tenant and a.kind='call' and a.outcome_code is null
            and a.scheduled_local::date<=agenda_day))
    )
    select c.id,c.name,to_char(a.scheduled_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US'),
      a.local_day::text,agenda_day::text
    from candidates c
    left join weft.call_queue q on q.company_id=tenant and q.id=c.id
    -- Apply visibility before LIMIT. Hidden open calls cannot displace a visible
    -- call or suppress the status fallback. Only the outcome cutoff is global.
    left join lateral (
      select x.scheduled_at,x.scheduled_local::date local_day
        from weft.activities x
        where x.company_id=tenant and x.contact_id=c.id and x.kind='call'
          and x.outcome_code is null and x.scheduled_at > coalesce(q.cutoff,(
            select max(o.scheduled_at) from weft.activities o
              where o.company_id=tenant and o.contact_id=c.id
                and o.kind='call' and o.outcome_code is not null),'-infinity')
          and weft.activity_origin_visible(viewer,x)
        order by x.scheduled_at,x.id limit 1
    ) a on true
    where 'name'=any(c.fields) and 'activities'=any(c.fields)
      and (a.local_day<=agenda_day
        or (a.scheduled_at is null and 'status'=any(c.fields) and c.status_key='in_contact'))
    order by case when a.local_day<agenda_day then 0 when a.local_day=agenda_day then 1 else 2 end,
      a.scheduled_at,c.id
    limit 201 offset greatest(0,p_offset);
end $$;
revoke all on function weft.calls_today(integer) from public;
grant execute on function weft.calls_today(integer) to weft_business;
