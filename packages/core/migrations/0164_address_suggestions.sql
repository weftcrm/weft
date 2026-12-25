-- SPDX-License-Identifier: AGPL-3.0-only
-- Address suggestions while a person writes the address of a contact (com.weft.google-address).
-- Off until the owner accepts, for the key in use, that the text of the field goes outside. The
-- database decides who may ask and how often. It keeps no text, no suggestion and no place.

create table weft.address_settings (
  company_id uuid primary key references weft.companies(id),
  -- The key that the owner accepted. Another key has another id, so the acceptance ends with it.
  id uuid not null,
  notice text not null check (char_length(notice) between 1 and 64),
  accepted_by uuid not null,
  accepted_at timestamptz not null default now(),
  problem text check (problem in ('refused','quota')),
  problem_at timestamptz,
  unique (company_id,id),
  check ((problem is null)=(problem_at is null))
);

-- One row for each request, for a day: who asked and for which address being written.
create table weft.address_calls (
  company_id uuid not null references weft.companies(id),
  id bigint generated always as identity,
  person uuid not null,
  session uuid not null,
  choice boolean not null,
  called_at timestamptz not null default clock_timestamp(),
  primary key (company_id,id)
);
create index address_calls_person on weft.address_calls(company_id,person,called_at);

create table weft.address_months (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  month date not null,
  calls integer not null default 0 check (calls>=0),
  primary key (company_id,month),
  unique (company_id,id)
);

alter table weft.address_settings enable row level security;
alter table weft.address_settings force row level security;
create policy address_company on weft.address_settings
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());
alter table weft.address_calls enable row level security;
alter table weft.address_calls force row level security;
create policy address_company on weft.address_calls
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());
alter table weft.address_months enable row level security;
alter table weft.address_months force row level security;
create policy address_company on weft.address_months
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- Google starts its month at midnight on the Pacific coast.
create function weft.address_month() returns date language sql volatile set search_path='' as $$
  select date_trunc('month',clock_timestamp() at time zone 'America/Los_Angeles')::date
$$;

-- The key of the plugin while it is on, whether the owner accepted or not.
create function weft.address_key() returns weft.connector_keys language sql stable set search_path='' as $$
  select k from weft.plugins p join weft.connector_keys k on k.company_id=p.company_id and k.plugin=p.id
    where p.company_id=weft.require_company() and p.plugin_id='com.weft.google-address'
      and p.manifest->>'publisher'='weft' and p.state='enabled' and k.connector='google_places'
$$;

-- Who may write the address: of this contact, or of a new one in a shop of theirs.
create function weft.address_writer(p_person uuid,p_contact uuid) returns boolean
language sql stable set search_path='' as $$
  select case when p_contact is null
    then exists(select from weft.contact_sites_for() s
      where weft.grant_covers(p_person,'contact','create','{name,address}',null,array[s.id],p_person))
    else exists(select from weft.contacts c where c.company_id=weft.require_company() and c.id=p_contact
      and 'address'=any(weft.contact_details_open(p_person,c))) end
$$;

-- One request to the provider, counted before it leaves, with the sealed key. Without the team
-- lock: a suggestion never waits for a save, and no save waits for it.
create function weft.address_ticket(p_notice text,p_contact uuid,p_session uuid,p_choice boolean)
returns table(answer text,installation uuid,reference uuid,origin text,key_id text,sealed bytea,troubled boolean)
language plpgsql security definer set search_path='' as $$
declare
  company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  k weft.connector_keys; s weft.address_settings; this date:=weft.address_month(); used integer; mine record;
begin
  if p_session is null or p_choice is null then raise exception 'invalid request' using errcode='22023'; end if;
  if not weft.address_writer(viewer,p_contact) then
    raise exception 'the person does not write this address' using errcode='42501';
  end if;
  k:=weft.address_key();
  select * into s from weft.address_settings x where x.company_id=company and x.id=k.id and x.notice=p_notice;
  if not found then return query select 'off',null::uuid,null::uuid,null::text,null::text,null::bytea,false; return; end if;
  -- The row of the month makes the requests wait for each other, so no two pass the same limit.
  insert into weft.address_months(company_id,month) values(company,this) on conflict do nothing;
  select m.calls into used from weft.address_months m where m.company_id=company and m.month=this for update;
  delete from weft.address_months m where m.company_id=company and m.month<this;
  delete from weft.address_calls c where c.company_id=company and c.called_at<clock_timestamp()-interval '1 day';
  select count(*) today,count(*) filter(where c.called_at>clock_timestamp()-interval '1 minute') lately,
      count(*) filter(where c.session=p_session and not c.choice) searches,
      count(*) filter(where c.session=p_session and c.choice) choices into mine
    from weft.address_calls c where c.company_id=company and c.person=viewer;
  answer:=case when used>=9000 then 'month' when mine.today>=300 then 'day' when mine.lately>=30 then 'minute'
    when mine.choices>0 or not p_choice and mine.searches>=12 or p_choice and mine.searches=0 then 'session' else 'ok' end;
  if answer='ok' then
    insert into weft.address_calls(company_id,person,session,choice) values(company,viewer,p_session,p_choice);
    update weft.address_months m set calls=m.calls+1 where m.company_id=company and m.month=this;
    installation:=k.plugin; reference:=k.id; origin:=k.origin; key_id:=k.key_id; sealed:=k.sealed;
  end if;
  troubled:=s.problem is not null;
  return next;
end $$;

-- What the owner should know of the last answer, or that it works again.
create function weft.address_problem(p_reference uuid,p_problem text) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform weft.require_web_credential();
  update weft.address_settings set problem=p_problem,problem_at=case when p_problem is not null then clock_timestamp() end
    where company_id=weft.require_company() and id=p_reference and problem is distinct from p_problem;
end $$;

-- Whether the forms suggest, and for the owner how it goes. Null while the plugin is not on.
create function weft.address_view(p_notice text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  k weft.connector_keys:=weft.address_key(); s weft.address_settings; plugin uuid;
begin
  select p.id into plugin from weft.plugins p where p.company_id=company and p.plugin_id='com.weft.google-address'
    and p.manifest->>'publisher'='weft' and p.state='enabled';
  if plugin is null then return null; end if;
  select * into s from weft.address_settings x where x.company_id=company and x.id=k.id and x.notice=p_notice;
  return jsonb_build_object('on',s.company_id is not null,'owner',case when weft.sales_owner(viewer) then
    jsonb_build_object('installation',plugin,'reference',k.id,
      'by',(select u.name from weft_auth.users u where u.id=s.accepted_by),'at',s.accepted_at,
      'used',coalesce((select m.calls from weft.address_months m where m.company_id=company and m.month=weft.address_month()),0),
      'limit',9000,'problem',s.problem,'problemAt',s.problem_at) end);
end $$;

-- The owner accepts for one key, or takes it back. The count of the month stays.
create function weft.address_switch(p_reference uuid,p_notice text) returns boolean
language plpgsql security definer set search_path='' as $$
declare company uuid:=weft.require_company(); person uuid:=weft.connector_owner(); k weft.connector_keys:=weft.address_key(); plugin uuid;
begin
  if p_notice is null then
    delete from weft.address_settings where company_id=company;
    if not found then return false; end if;
    delete from weft.address_calls where company_id=company;
    select p.id into plugin from weft.plugins p where p.company_id=company and p.plugin_id='com.weft.google-address';
    if plugin is not null then perform weft.plugin_fact(plugin,'connector_changed',person,array['withdraw','google_places']); end if;
    return true;
  end if;
  if (k.id=p_reference) is not true then return false; end if;
  insert into weft.address_settings(company_id,id,notice,accepted_by) values(company,k.id,p_notice,person)
    on conflict(company_id) do update set id=excluded.id,notice=excluded.notice,accepted_by=excluded.accepted_by,
      accepted_at=now(),problem=null,problem_at=null;
  perform weft.plugin_fact(k.plugin,'connector_changed',person,array['accept','google_places']);
  return true;
end $$;

revoke all on function weft.address_month(),weft.address_key(),weft.address_writer(uuid,uuid),
  weft.address_ticket(text,uuid,uuid,boolean),weft.address_problem(uuid,text),weft.address_view(text),
  weft.address_switch(uuid,text) from public;
grant execute on function weft.address_ticket(text,uuid,uuid,boolean),weft.address_problem(uuid,text),
  weft.address_view(text),weft.address_switch(uuid,text) to weft_business;
