-- SPDX-License-Identifier: AGPL-3.0-only
-- The owner sets the lead time for future orders only. Null means off.
alter table weft.companies add column delivery_days integer check (delivery_days between 1 and 365);

insert into weft_meta.actions
  (action_id,action_version,target_kind,allow_system,keep_days,grant_resource,grant_operation,grant_fields,changes_team)
values ('core.catalog.delivery_days_changed',1,'catalog','{}',365,'catalog','update','{regime}',true);

-- No row for a non-owner, one row with a nullable setting for the owner.
create function weft.delivery_days() returns table(days integer)
language sql stable security definer set search_path='' as $$
  select delivery_days from weft.companies where id=weft.require_company()
    and weft.record_web_owner(weft.require_web_credential()) and weft.quote_rule(null) is not null
$$;
revoke all on function weft.delivery_days() from public;
grant execute on function weft.delivery_days() to weft_business;

create function weft.delivery_days_change(p_call uuid,p_days integer) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.team_effect(p_call,'core.catalog.delivery_days_changed','catalog',weft.require_company());
  prior integer;
  kept text[];
begin
  if not weft.record_web_owner(weft.require_web_credential()) or weft.quote_rule(null) is null then
    raise exception 'owner required' using errcode='42501';
  end if;
  if not weft.quote_sales_on() then raise exception 'Sales is off' using errcode='55000'; end if;
  select delivery_days into prior from weft.companies where id=tenant for update;
  update weft.companies set delivery_days=p_days where id=tenant;
  kept := array[coalesce(prior::text,''),coalesce(p_days::text,'')];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;
revoke all on function weft.delivery_days_change(uuid,integer) from public;
grant execute on function weft.delivery_days_change(uuid,integer) to weft_business;

-- Keep the promise with the revision, outside the signed document.
create table weft.order_delivery (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  revision_id uuid not null,
  days integer not null check (days between 1 and 365),
  ready_on date,
  due_on date generated always as (ready_on + days) stored,
  unique (company_id,id),
  unique (company_id,revision_id),
  foreign key (company_id,revision_id) references weft.order_revisions(company_id,id)
);
alter table weft.order_delivery enable row level security;
alter table weft.order_delivery force row level security;
create policy tenant on weft.order_delivery using (company_id=weft.current_company_id())
  with check (company_id=weft.current_company_id());
create trigger orders_fixed before update or delete or truncate on weft.order_delivery
  for each statement execute function weft.order_fixed();

-- AFTER makes the new lines and any completion visible to production_waits.
create function weft.order_delivery_store() returns trigger language plpgsql set search_path='' as $$
declare lead_days integer; started date;
begin
  if new.revision=1 then
    select delivery_days into lead_days from weft.companies where id=new.company_id;
  else
    select d.days,d.ready_on into lead_days,started from weft.order_revisions r
      join weft.order_delivery d on d.company_id=r.company_id and d.revision_id=r.id
      where r.company_id=new.company_id and r.quote_id=new.quote_id and r.revision=new.revision-1;
  end if;
  if lead_days is null then return new; end if;
  if weft.production_waits(new.quote_id) then started:=null;
  elsif started is null then started:=weft.tax_company_date(new.created_at);
  end if;
  insert into weft.order_delivery(company_id,revision_id,days,ready_on)
    values(new.company_id,new.id,lead_days,started);
  return new;
end $$;
revoke all on function weft.order_delivery_store() from public;
create trigger order_delivery_store after insert on weft.order_revisions
  for each row execute function weft.order_delivery_store();

-- Only the revision already admitted by the order reader can carry a promise.
do $patch$
declare
  body text:=pg_get_functiondef('weft.order_view(uuid,uuid)'::regprocedure);
  needle text:=$x$'document',selected.document)$x$;
begin
  if array_length(string_to_array(body,needle),1) is distinct from 2 then
    raise exception 'unexpected order view';
  end if;
  execute replace(body,needle,needle||$x$ || coalesce((
    select jsonb_build_object('delivery',jsonb_build_object('days',d.days,'readyOn',d.ready_on,'dueOn',d.due_on))
      from weft.order_delivery d where d.company_id=selected.company_id and d.revision_id=selected.id
        and not weft.order_cancelled(p_quote)
  ),'{}'::jsonb)$x$);
end $patch$;
