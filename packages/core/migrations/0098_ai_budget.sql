-- SPDX-License-Identifier: AGPL-3.0-only
-- No prompt, response, subject or credential belongs in this ledger.
create table weft.ai_budget (
  company_id uuid primary key references weft.companies(id),
  id uuid generated always as (company_id) stored,
  unique(company_id,id),
  enabled boolean not null,
  ceiling integer not null check (ceiling >= 0 and (not enabled or ceiling > 0)),
  region text not null check (region in ('EU','US')),
  revision uuid not null,
  checked_at timestamptz,
  warning_month date
);
create table weft.ai_changes (
  company_id uuid not null references weft.companies(id),
  id uuid not null, primary key(company_id,id),
  changed_by uuid not null, changed_at timestamptz not null default clock_timestamp(),
  enabled boolean not null, ceiling integer not null, region text not null
);
create table weft.ai_reservations (
  company_id uuid not null references weft.companies(id),
  id uuid not null, primary key(company_id,id),
  period date not null, maximum integer not null check (maximum > 0),
  actual integer check (actual between 0 and maximum),
  revision uuid not null,
  foreign key(company_id,revision) references weft.ai_changes(company_id,id)
);
create index ai_month on weft.ai_reservations(company_id,period);
alter table weft.ai_budget enable row level security;
alter table weft.ai_budget force row level security;
create policy ai_company on weft.ai_budget using (company_id=weft.current_company_id());
alter table weft.ai_changes enable row level security;
alter table weft.ai_changes force row level security;
create policy ai_company on weft.ai_changes using (company_id=weft.current_company_id());
alter table weft.ai_reservations enable row level security;
alter table weft.ai_reservations force row level security;
create policy ai_company on weft.ai_reservations using (company_id=weft.current_company_id());

create function weft.ai_month() returns date language sql volatile set search_path='' as $$
  select date_trunc('month',clock_timestamp() at time zone time_zone)::date
    from weft.companies where id=weft.require_company()
$$;

create function weft.ai_totals(p_month date) returns table(spent bigint,held bigint)
language sql stable set search_path='' as $$
  select coalesce(sum(actual),0),coalesce(sum(maximum) filter(where actual is null),0)
    from weft.ai_reservations where company_id=weft.require_company() and period=p_month
$$;

create function weft.ai_settings() returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare m date; b weft.ai_budget;
begin
  perform weft.automation_owner();
  m := weft.ai_month();
  select * into b from weft.ai_budget where company_id=weft.require_company();
  return (select jsonb_build_object('enabled',coalesce(b.enabled,false),'region',coalesce(b.region,'EU'),
    'ceiling',coalesce(b.ceiling,0),'revision',b.revision,'month',to_char(m,'YYYY-MM'),
    'spent',spent,'held',held,'warning',coalesce(b.warning_month=m and b.enabled and spent+held>=b.ceiling,false))
    from weft.ai_totals(m));
end $$;

create function weft.ai_configure(expected uuid, active boolean, cap integer, destination text, acknowledged boolean)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); viewer uuid := weft.automation_owner();
  prior uuid; next_revision uuid := gen_random_uuid();
begin
  select revision into prior from weft.ai_budget where company_id=tenant for update;
  if prior is distinct from expected or (destination='US' and acknowledged is not true)
    or (destination in ('EU','US') and cap>=0 and (not active or cap>0)) is not true
    or active is null then return false; end if;
  insert into weft.ai_changes(company_id,id,changed_by,enabled,ceiling,region)
    values(tenant,next_revision,viewer,active,cap,destination);
  insert into weft.ai_budget(company_id,enabled,ceiling,region,revision)
    values(tenant,active,cap,destination,next_revision)
    on conflict(company_id) do update set enabled=active,ceiling=cap,region=destination,
      revision=next_revision,checked_at=null,warning_month=null;
  return true;
end $$;

-- Only the trusted worker can admit or settle a metered request. A replay
-- never grants permission to dispatch again, even across a month boundary.
create function weft.ai_reserve(request_id uuid, amount integer, destination text, health boolean)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); b weft.ai_budget; m date;
begin
  select * into b from weft.ai_budget where company_id=tenant for update;
  if not found or not b.enabled or destination is distinct from b.region
    or health is null or (health and destination='US') or (amount>0) is not true then
    return false;
  end if;
  m := weft.ai_month();
  if (select spent+held+amount>b.ceiling from weft.ai_totals(m)) then return false; end if;
  insert into weft.ai_reservations(company_id,id,period,maximum,revision)
    values(tenant,request_id,m,amount,b.revision) on conflict do nothing;
  return found;
end $$;

create function weft.ai_settle(request_id uuid, cost integer) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  update weft.ai_reservations set actual=cost where company_id=weft.require_company()
    and id=request_id and actual is null and cost between 0 and maximum;
  return found;
end $$;

create function weft.ai_check() returns void
language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); m date;
begin
  perform from weft.ai_budget where company_id=tenant and enabled and
    (checked_at is null or checked_at<=clock_timestamp()-interval '6 hours') for update;
  if not found then return; end if;
  m := weft.ai_month();
  update weft.ai_budget set checked_at=clock_timestamp(),
    warning_month=case when spent+held>=ceiling then m end
    from weft.ai_totals(m) where company_id=tenant;
end $$;

revoke all on function weft.ai_month(),weft.ai_totals(date),weft.ai_settings(),
  weft.ai_configure(uuid,boolean,integer,text,boolean),weft.ai_reserve(uuid,integer,text,boolean),
  weft.ai_settle(uuid,integer),weft.ai_check() from public;
grant execute on function weft.ai_settings(),weft.ai_configure(uuid,boolean,integer,text,boolean) to weft_business;
grant execute on function weft.ai_reserve(uuid,integer,text,boolean),weft.ai_settle(uuid,integer),weft.ai_check() to weft_jobs;
