-- SPDX-License-Identifier: AGPL-3.0-only
-- "access": "plugin.reserved" next to the "owner" of 0101: people with one permission of
-- Weft also read the records of the type, directly and only so. Everywhere else the type
-- is one of the owner's: owner_record answers yes for both, and owner_only is set on both.
insert into weft_meta.resource_fields(resource,field) values('plugin','reserved');
insert into weft_meta.ready_role_grants(role_key,resource,operation,fields,scope)
  values('owner','plugin','read','{reserved}','all');
do $$
declare c uuid; prior text:=current_setting('weft.company_id',true);
begin
  alter table weft.companies no force row level security;
  for c in select id from weft.companies loop
    perform set_config('weft.company_id',c::text,true);
    insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
      select c,id,'plugin','read','{reserved}','all' from weft.roles where company_id=c and ready_key='owner';
  end loop;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  alter table weft.companies force row level security;
end $$;

-- The reserved bundle belongs to no ready role except the owner's, so the owner adds
-- it to a custom role by name.
create or replace function weft.team_templates() returns table(resource text, operation text, fields text[])
language sql stable security definer set search_path = '' as $$
  select distinct g.resource,g.operation,g.fields from weft_meta.ready_role_grants g
  where (g.role_key in ('site_manager','sales','warehouse','read_only')
      or (g.resource='plugin' and g.operation='read' and g.fields='{reserved}'))
    and weft.grant_covers(weft.require_full_person(),'role','create','{name,grants}',null,null,null)
  order by 1,2,3
$$;

-- A record remembers that it was written as reserved. It outlives a card that drops its type.
alter table weft.plugin_company_records add column reserved boolean not null default false
  check (not reserved or owner_only);

create function weft.reserved_record(card jsonb, resource text) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(card->'data'->'companySchemas'->resource->>'access'='plugin.reserved',false)
$$;
revoke all on function weft.reserved_record(jsonb,text) from public;
create or replace function weft.owner_record(card jsonb, resource text) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(card->'data'->'companySchemas'->resource->>'access' in ('owner','plugin.reserved'),false)
$$;

-- A reserved type never feeds a copy. The card may name it only to declare it, to grant its
-- fields and to say what an erasure does: no flow, action, search, event or document.
create or replace function weft.plugin_card_before_purpose(p_card jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if weft.plugin_card_before_access(p_card) is not true then return false; end if;
  return not exists(select from jsonb_each(p_card#>'{data,companySchemas}') s
    where s.value ? 'access' and (s.value->'access' not in ('"owner"','"plugin.reserved"')
      or not weft.company_only(p_card,s.key)
      or (weft.reserved_record(p_card,s.key) and exists(select from jsonb_path_query(
        p_card#-'{data,adds,companyRecordTypes}'#-'{data,companySchemas}'#-'{data,grants}'#-'{data,purposeErasure}',
        'strict $.**') named where named=to_jsonb(s.key)))));
exception when data_exception then return false;
end $$;

create or replace function weft.pin_record_access() returns trigger language plpgsql set search_path='' as $$
begin
  select weft.owner_record(p.manifest,new.resource),weft.reserved_record(p.manifest,new.resource)
    into strict new.owner_only,new.reserved
    from weft.plugins p where p.company_id=new.company_id and p.id=new.plugin;
  return new;
end $$;

-- A type is reserved from its declaration or never. The records remember it after an
-- intervening card omitted the type. The rest is the rule of 0101.
create or replace function weft.keep_record_access() returns trigger language plpgsql set search_path='' as $$
begin
  if exists(select from jsonb_array_elements_text(new.manifest#>'{data,adds,companyRecordTypes}') t
    where ((old.manifest#>'{data,adds,companyRecordTypes}') ? t
        and weft.reserved_record(old.manifest,t)<>weft.reserved_record(new.manifest,t))
      or exists(select from weft.plugin_company_records d where d.company_id=old.company_id
        and d.plugin=old.id and d.resource=t and d.reserved<>weft.reserved_record(new.manifest,t))) then
    raise exception 'reserved record access is fixed' using errcode='23514';
  end if;
  if exists(select from jsonb_array_elements_text(new.manifest#>'{data,adds,companyRecordTypes}') t
    where not weft.owner_record(new.manifest,t) and (weft.owner_record(old.manifest,t)
      or exists(select from weft.plugin_company_records d where d.company_id=old.company_id
        and d.plugin=old.id and d.resource=t and d.owner_only))) then
    raise exception 'record access cannot widen' using errcode='23514';
  end if;
  update weft.plugin_company_records d set owner_only=true
    where d.company_id=old.company_id and d.plugin=old.id and not d.owner_only
      and weft.owner_record(new.manifest,d.resource);
  return new;
end $$;

-- Who reads a company type now. A reserved type needs a working plugin before anything else,
-- for the owner too. The permission needs an active person in a web session and counts for
-- the whole company: such a record has no site and no assignee. A transaction with a
-- repeatable snapshot could miss a permission just removed.
create function weft.record_type_open(viewer uuid, card weft.plugins, resource_name text) returns boolean
language sql stable set search_path='' as $$
  select case
    when not weft.owner_record(card.manifest,resource_name) then true
    when not weft.reserved_record(card.manifest,resource_name) then weft.record_web_owner(viewer)
    else card.state='enabled' and not card.integrity_failed and (weft.record_web_owner(viewer)
      or (current_setting('transaction_isolation')='read committed'
        and exists(select from weft.current_proof() s join weft_auth.users u on u.id=s.person
          where s.person=viewer and s.credential='web' and u.deactivated_at is null)
        and weft.grant_covers(viewer,'plugin','read','{reserved}',null,null,null))) end
$$;
revoke all on function weft.record_type_open(uuid,weft.plugins,text) from public;

create or replace function weft.plugin_context_rights(
  p_person uuid,p_chain text[],p_operation text,p_target uuid
) returns table(fields text[],revisions uuid[]) language plpgsql stable set search_path='' as $$
begin
  if p_operation='core.plugin.records@1' and p_target=weft.require_company()
    and not weft.record_web_owner(p_person) and exists(
      select from weft.plugins p where p.plugin_id=any(p_chain) and not exists(
        select from jsonb_array_elements(p.manifest#>'{data,grants}') g
        where weft.company_only(p.manifest,g->>'resource')
          and weft.record_type_open(p_person,p,g->>'resource'))) then return; end if;
  return query select * from weft.plugin_context_before_access($1,$2,$3,$4);
end $$;

create or replace function weft.company_access(viewer uuid,plugin_name text,resource_name text)
returns boolean language plpgsql volatile set search_path='' as $$
declare
  card weft.plugins%rowtype;
begin
  select * into card from weft.plugins p where p.company_id=weft.require_company()
    and p.plugin_id=plugin_name and p.state='enabled' for share;
  if not found then return false; end if;
  return weft.record_type_open(viewer,card,resource_name);
end $$;

-- The permission reads. Writing a reserved type stays with the owner.
create or replace function weft.company_record_before_purpose(
  p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,p_key text,
  p_read text[],p_fields jsonb,p_version integer,p_receipt uuid
) returns jsonb language plpgsql set search_path='' as $$
declare viewer uuid;
begin
  if p_op <> 'read' then perform weft.lock_team(weft.require_company()); end if;
  viewer := weft.require_web_credential();
  if not weft.company_access(viewer,p_plugin,p_resource)
    or (p_op is distinct from 'read' and not weft.record_web_owner(viewer) and exists(
      select from weft.plugins p where p.company_id=weft.require_company() and p.plugin_id=p_plugin
        and weft.reserved_record(p.manifest,p_resource)))
    then return '{"status":"denied"}'; end if;
  return weft.company_record_before_access($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);
end $$;
