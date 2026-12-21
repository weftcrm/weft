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
  enabled boolean not null, ceiling integer not null, region text not null,
  provider_id text, acknowledged boolean not null,
  check ((region='EU' and provider_id is null and not acknowledged) or
         (region='US' and provider_id is not null and acknowledged))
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
    'provider',(select provider_id from weft.ai_changes where company_id=b.company_id and id=b.revision),
    'ceiling',coalesce(b.ceiling,0),'revision',b.revision,'month',to_char(m,'YYYY-MM'),
    'spent',spent,'held',held,'warning',coalesce(b.warning_month=m and b.enabled and spent+held>=b.ceiling,false))
    from weft.ai_totals(m));
end $$;

create function weft.ai_configure(expected uuid, active boolean, cap integer, destination text, acknowledged boolean, provider text)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); viewer uuid := weft.automation_owner();
  prior uuid; next_revision uuid := gen_random_uuid();
begin
  select revision into prior from weft.ai_budget where company_id=tenant for update;
  if prior is distinct from expected or (destination='US' and (acknowledged is not true
    or (provider collate "C" ~ '^[a-z0-9][a-z0-9_-]{0,62}$') is not true))
    or (destination in ('EU','US') and cap>=0 and (not active or cap>0)) is not true
    or active is null then return false; end if;
  insert into weft.ai_changes(company_id,id,changed_by,enabled,ceiling,region,provider_id,acknowledged)
    values(tenant,next_revision,viewer,active,cap,destination,
      case when destination='US' then provider end,destination='US' and acknowledged);
  insert into weft.ai_budget(company_id,enabled,ceiling,region,revision)
    values(tenant,active,cap,destination,next_revision)
    on conflict(company_id) do update set enabled=active,ceiling=cap,region=destination,
      revision=next_revision,checked_at=null,warning_month=null;
  return true;
end $$;

-- Only the trusted worker can admit or settle a metered request. A replay
-- never grants permission to dispatch again, even across a month boundary.
create function weft.ai_reserve(request_id uuid, amount integer, destination text, health boolean, provider text default null)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); b weft.ai_budget; m date;
begin
  select * into b from weft.ai_budget where company_id=tenant for update;
  if not found or not b.enabled or destination is distinct from b.region
    or health is null or (destination='US' and (health or not exists(
      select from weft.ai_changes c where c.company_id=tenant and c.id=b.revision
        and c.acknowledged and c.provider_id=provider))) or (amount>0) is not true then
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

-- Bell retention must not erase the fact that a threshold was already announced.
create table weft.ai_alerts (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(), unique(company_id,id),
  period date not null, ceiling integer not null,
  primary key(company_id,period,ceiling)
);
alter table weft.ai_alerts enable row level security;
alter table weft.ai_alerts force row level security;
create policy ai_company on weft.ai_alerts using (company_id=weft.current_company_id());

alter table weft.notifications drop constraint notifications_kind,
  add constraint notifications_kind check(kind in
    ('task_assigned','assistant_confirmation','assistant_reuse','assistant_connected','ai_limit'));

alter function weft.notification_visible(uuid,weft.notifications) rename to notification_visible_before_ai;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path='' as $$
  select case when p_notification.kind='ai_limit' then
    p_person=p_notification.recipient and weft.conversation_owner(p_person)
    else weft.notification_visible_before_ai(p_person,p_notification) end
$$;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;

alter function weft.notification_view(uuid,weft.notifications) rename to notification_view_before_ai;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path='' as $$
  select case when p_notification.kind='ai_limit' then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
      'createdAt',p_notification.created_at,'read',p_notification.read_at is not null)
    else weft.notification_view_before_ai(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;

create function weft.ai_check() returns void
language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); m date; cap integer; event_id uuid; person uuid;
begin
  perform from weft.ai_budget where company_id=tenant and enabled and
    (checked_at is null or checked_at<=clock_timestamp()-interval '6 hours') for update;
  if not found then return; end if;
  m := weft.ai_month();
  update weft.ai_budget set checked_at=clock_timestamp(),
    warning_month=case when spent+held>=ceiling then m end
    from weft.ai_totals(m) where company_id=tenant
    returning case when warning_month=m then ceiling end into cap;
  if cap is null then return; end if;
  insert into weft.ai_alerts(company_id,period,ceiling) values(tenant,m,cap)
    on conflict do nothing returning id into event_id;
  if not found then return; end if;
  for person in select u.id from weft_auth.users u
    where u.deactivated_at is null and weft.conversation_owner(u.id) order by u.id
  loop
    perform weft.notification_person_lock(tenant,person);
    insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
      values(tenant,gen_random_uuid(),person,'ai_limit',event_id,true,false);
    delete from weft.notifications where company_id=tenant and id in (
      select n.id from weft.notifications n where n.company_id=tenant and n.recipient=person
      order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
  end loop;
end $$;

revoke all on function weft.ai_month(),weft.ai_totals(date),weft.ai_settings(),
  weft.ai_configure(uuid,boolean,integer,text,boolean,text),weft.ai_reserve(uuid,integer,text,boolean,text),
  weft.ai_settle(uuid,integer),weft.ai_check() from public;
grant execute on function weft.ai_settings(),weft.ai_configure(uuid,boolean,integer,text,boolean,text) to weft_business;
grant execute on function weft.ai_reserve(uuid,integer,text,boolean,text),weft.ai_settle(uuid,integer),weft.ai_check() to weft_jobs;
