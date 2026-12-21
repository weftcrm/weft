-- SPDX-License-Identifier: AGPL-3.0-only
insert into weft_meta.actions (action_id, action_version, target_kind, allow_system,
  keep_days, grant_resource, grant_operation, grant_fields, changes_team)
values ('core.plugin.connector_changed',1,'plugin','{}',365,'plugin','update','{lifecycle}',true);

create table weft.connector_keys (
  company_id uuid not null,
  plugin uuid not null,
  connector text not null,
  id uuid not null unique,
  unique (company_id,id),
  origin text not null check (octet_length(origin) between 1 and 300 and origin like 'https://%'),
  key_id text not null check (key_id ~ '^[0-9a-f]{32}$'),
  sealed bytea not null check (octet_length(sealed) between 29 and 4124),
  primary key (company_id,plugin,connector),
  foreign key (company_id,plugin) references weft.plugins(company_id,id) on delete cascade
);
alter table weft.connector_keys enable row level security;
alter table weft.connector_keys force row level security;
create policy connector_company on weft.connector_keys
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- An uninstall or replacement cannot inherit previously approved credentials.
create function weft.connector_forget() returns trigger
  language plpgsql security definer set search_path='' as $$
declare prior text := pg_catalog.current_setting('weft.company_id',true);
begin
  -- A maintenance update may have no tenant selected. Scope FORCE RLS to
  -- the affected row only, then restore the caller's setting.
  perform pg_catalog.set_config('weft.company_id',old.company_id::text,true);
  delete from weft.connector_keys where company_id=old.company_id and plugin=old.id;
  perform pg_catalog.set_config('weft.company_id',coalesce(prior,''),true);
  return new;
end $$;
revoke all on function weft.connector_forget() from public;
create trigger connector_forget after update on weft.plugins for each row
  when (new.state='uninstalled_retained' or old.manifest is distinct from new.manifest)
  execute function weft.connector_forget();

create function weft.connector_owner() returns uuid
  language plpgsql set search_path='' as $$
declare person uuid;
begin
  perform weft.lock_team(weft.require_company());
  person := weft.require_web_credential();
  if not weft.sales_owner(person) then
    raise exception 'owner required' using errcode='42501';
  end if;
  return person;
end $$;
revoke all on function weft.connector_owner() from public;

create function weft.connector_cards(p_plugin uuid, p_reference uuid)
returns table (installation uuid, card jsonb, connector text, reference uuid, origin text,
               key_id text, sealed bytea, enabled boolean)
language plpgsql security definer set search_path='' as $$
begin
  perform weft.connector_owner();
  return query
    select p.id,p.manifest,d.item->>'id',k.id,k.origin,k.key_id,
           case when k.id=p_reference and p.state='enabled' then k.sealed end,
           p.state='enabled'
    from weft.plugins p
    cross join lateral pg_catalog.jsonb_array_elements(case
      when pg_catalog.jsonb_typeof(p.manifest->'connectors')='array'
        then p.manifest->'connectors' else '[]'::jsonb end) d(item)
    left join weft.connector_keys k on k.company_id=p.company_id and k.plugin=p.id
      and k.connector=d.item->>'id'
    where p.company_id=weft.require_company() and p.state<>'uninstalled_retained'
      and (p_plugin is null or p.id=p_plugin)
      and pg_catalog.octet_length(p.manifest::text)<=131072
      and (p_reference is null or k.id=p_reference)
    for share of p;
end $$;
revoke all on function weft.connector_cards(uuid,uuid) from public;
grant execute on function weft.connector_cards(uuid,uuid) to weft_business;

-- Compare the current reference before changing anything, including on retries.
create function weft.connector_change(p_plugin uuid,p_id text,p_old uuid,p_new uuid,
  p_origin text,p_key text,p_sealed bytea) returns boolean
language plpgsql security definer set search_path='' as $$
declare
  company uuid := weft.require_company();
  person uuid := weft.connector_owner();
  base text;
  operation text;
begin
  if p_new is null then
    operation := 'disconnect';
    delete from weft.connector_keys where company_id=company and plugin=p_plugin
      and connector=p_id and id=p_old;
  else
    select d.item->>'baseUrl' into base from weft.plugins p
      cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'connectors') d(item)
      where p.company_id=company and p.id=p_plugin and p.state='enabled' and d.item->>'id'=p_id
      for share of p;
    if base is null or base not in ('configured-at-install',p_origin) then return false; end if;
    if p_old is null then
      operation := 'connect';
      insert into weft.connector_keys values(company,p_plugin,p_id,p_new,p_origin,p_key,p_sealed)
        on conflict do nothing;
    else
      operation := 'rotate';
      update weft.connector_keys set id=p_new,key_id=p_key,sealed=p_sealed
        where company_id=company and plugin=p_plugin and connector=p_id and id=p_old
          and origin=p_origin and p_new<>p_old;
    end if;
  end if;
  if not found then return false; end if;
  perform weft.plugin_fact(p_plugin,'connector_changed',person,array[operation,p_id]);
  return true;
end $$;
revoke all on function weft.connector_change(uuid,text,uuid,uuid,text,text,bytea) from public;
grant execute on function weft.connector_change(uuid,text,uuid,uuid,text,text,bytea) to weft_business;
