-- SPDX-License-Identifier: AGPL-3.0-only
-- A company record type of a plugin can be read with one permission of Weft:
-- "access": "plugin.reserved" next to the "owner" of 0101. Writing stays with the owner.
insert into weft_meta.resource_fields(resource,field) values('plugin','reserved');
insert into weft_meta.ready_role_grants(role_key,resource,operation,fields,scope)
  values('owner','plugin','read','{reserved}','all');

-- History names the plugin and the types the owner opened.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team,assistant)
values ('core.plugin.access_opened',1,'plugin','{}',365,'plugin','update','{lifecycle}',true,'excluded');

-- What a type of an installation last required, and whether the permission ever was that
-- level. It outlives the rows, the card that declared it and the installation: the copies
-- made from the type outlive them too.
create table weft.plugin_record_levels (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  plugin uuid not null,
  resource text not null,
  level text not null check (level in ('owner','plugin.reserved')),
  reserved boolean not null default false,
  primary key (company_id, plugin, resource),
  unique (company_id, id)
);
alter table weft.plugin_record_levels enable row level security;
alter table weft.plugin_record_levels force row level security;
create policy plugin_record_levels_tenant on weft.plugin_record_levels
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The owner's approval of one update, for one transaction. The review holds the plugin, the
-- installation and its revision, the digest of the package, the operation and the types.
create table weft.record_access_accepts (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  person uuid not null,
  xact xid8 not null,
  review jsonb not null check (jsonb_typeof(review)='object'),
  primary key (company_id, xact),
  unique (company_id, id)
);
alter table weft.record_access_accepts enable row level security;
alter table weft.record_access_accepts force row level security;
create policy record_access_accepts_tenant on weft.record_access_accepts
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The company types a sheet, a prepared document or a supplier link was made from,
-- whatever their level was at that moment. Null means unknown: only the owner reads it.
alter table weft.plugin_sheets add column company_types text[];
alter table weft.plugin_documents add column company_types text[], add column types_plugin uuid;
alter table weft.quote_shares add column company_types text[], add column types_plugin uuid,
  add column owner_only boolean not null default false;

-- The backfill adds a fact about a row. It is no change of the row.
alter table weft.plugin_sheets disable trigger user;
alter table weft.plugin_documents disable trigger user;
do $$
declare c uuid; prior text:=current_setting('weft.company_id',true);
begin
  alter table weft.companies no force row level security;
  for c in select id from weft.companies loop
    perform set_config('weft.company_id',c::text,true);
    insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
      select c,id,'plugin','read','{reserved}','all' from weft.roles where company_id=c and ready_key='owner';
    insert into weft.plugin_record_levels(company_id,plugin,resource,level)
      select c,p.id,s.key,'owner' from weft.plugins p
        cross join lateral jsonb_each(case when jsonb_typeof(p.manifest#>'{data,companySchemas}')='object'
          then p.manifest#>'{data,companySchemas}' else '{}' end) s
        where p.company_id=c and s.value->>'access'='owner'
      union select c,d.plugin,d.resource,'owner' from weft.plugin_company_records d
        where d.company_id=c and d.owner_only;
    -- Rows of before did not keep their types. They take every company type of their
    -- plugin that is still visible: in the card, in the version kept for a restore, in the
    -- records and in the levels. Without the plugin nothing is known and they stay null.
    with known as (
      select p.id,p.plugin_id,array(
        select jsonb_array_elements_text(case when jsonb_typeof(m#>'{data,adds,companyRecordTypes}')='array'
            then m#>'{data,adds,companyRecordTypes}' else '[]' end)
          from (values(p.manifest),((select k.previous_package->'manifest' from weft.private_plugin_packages k
            where k.company_id=c and k.plugin=p.id))) v(m)
        union select d.resource from weft.plugin_company_records d where d.company_id=c and d.plugin=p.id
        union select l.resource from weft.plugin_record_levels l where l.company_id=c and l.plugin=p.id
        order by 1) types
      from weft.plugins p where p.company_id=c
    ), sheets as (
      update weft.plugin_sheets s set company_types=k.types from known k
        where s.company_id=c and k.id=s.plugin returning s.id
    ), documents as (
      update weft.plugin_documents d set types_plugin=k.id,company_types=k.types from known k
        where d.company_id=c and d.evidence->'bindings'<>'[]' and k.id=coalesce((select h.plugin from weft.plugin_sheets h
            join jsonb_array_elements(d.evidence->'bindings') b on h.id::text=b->>'sheetId'
            where h.company_id=c limit 1),
          (select n.id from known n where n.plugin_id=d.evidence->>'plugin')) returning d.id
    )
    update weft.quote_shares q set types_plugin=h.plugin,company_types=(select k.types from known k where k.id=h.plugin),
        owner_only=h.target->>'access' is not distinct from 'owner'
      from weft.plugin_sheets h where q.company_id=c and q.line_id is not null and h.company_id=c
        and h.target->>'quote'=q.quote_id::text and h.target->>'line'=q.line_id::text
        and h.generation=q.generation and h.id=(select n.id from weft.plugin_sheets n where n.company_id=c
          and n.target->>'quote'=q.quote_id::text and n.target->>'line'=q.line_id::text
          and n.generation=q.generation order by (n.target->>'access' is not distinct from 'owner') desc,n.created_at desc limit 1);
    -- An order without technical sheets was made from no company type: that is known.
    update weft.plugin_documents set company_types='{}' where company_id=c and evidence->'bindings'='[]';
  end loop;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  alter table weft.companies force row level security;
end $$;
alter table weft.plugin_sheets enable trigger user;
alter table weft.plugin_documents enable trigger user;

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

create function weft.record_level(card jsonb, resource text) returns text
language sql immutable set search_path='' as $$
  select card->'data'->'companySchemas'->resource->>'access'
$$;
revoke all on function weft.record_level(jsonb,text) from public;

-- 0101 accepted only "owner" here. The permission has the same company scope rule.
create or replace function weft.plugin_card_before_purpose(p_card jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if weft.plugin_card_before_access(p_card) is not true then return false; end if;
  return not exists(select from jsonb_each(p_card#>'{data,companySchemas}') s
    where s.value ? 'access' and (s.value->'access' not in ('"owner"','"plugin.reserved"')
      or not weft.company_only(p_card,s.key)));
exception when data_exception then return false;
end $$;

-- Does this person hold the level, with any session. The owner always does. The permission
-- counts for the whole company: a company record has no site and no assignee.
create function weft.holds_level(person uuid, level text) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft_auth.users u where u.id=person and u.deactivated_at is null)
    and (exists(select from weft.user_roles ur
        join weft.roles r on r.company_id=ur.company_id and r.id=ur.role_id
        where ur.company_id=weft.require_company() and ur.user_id=person and r.ready_key='owner')
      or (level='plugin.reserved' and weft.grant_covers(person,'plugin','read','{reserved}',null,null,null)))
$$;
revoke all on function weft.holds_level(uuid,text) from public;

-- Assistants and MCP have no web session, so a level is closed to them. A transaction with
-- a repeatable snapshot would not see a permission that was just removed: it reads nothing.
create function weft.level_open(viewer uuid, level text) returns boolean
language sql stable set search_path='' as $$
  select level is null or (current_setting('transaction_isolation')='read committed'
    and (weft.record_web_owner(viewer) or (
      exists(select from weft.current_proof() s where s.person=viewer and s.credential='web')
      and weft.holds_level(viewer,level))))
$$;
revoke all on function weft.level_open(uuid,text) from public;

create function weft.stored_level(installation uuid, type text) returns text
language sql stable set search_path='' as $$
  select l.level from weft.plugin_record_levels l where l.plugin=installation and l.resource=type
$$;
revoke all on function weft.stored_level(uuid,text) from public;

-- The one rule for a company type and everything made from it.
-- 1. A type without a level is open.
-- 2. The owner reads always, also after the plugin is disabled, failed its integrity check
--    or was removed: a company must be able to read its own signed documents.
-- 3. Everybody else needs the level and a plugin that works now.
create function weft.type_open(viewer uuid, installation uuid, type text) returns boolean
language sql stable set search_path='' as $$
  select weft.level_open(viewer,weft.stored_level(installation,type))
    and (weft.stored_level(installation,type) is null or weft.record_web_owner(viewer)
      or exists(select from weft.plugins p where p.id=installation and p.state='enabled' and not p.integrity_failed))
$$;
revoke all on function weft.type_open(uuid,uuid,text) from public;

-- The same rule for a copy, from the types it keeps. A type that was always the owner's adds
-- nothing here: 0101 leaves that choice to the access of the flow, which the sheet keeps too.
create function weft.types_open(viewer uuid, installation uuid, types text[]) returns boolean
language sql stable set search_path='' as $$
  select case when types is null then weft.record_web_owner(viewer)
    else not exists(select from weft.plugin_record_levels l where l.plugin=installation
      and l.resource=any(types) and l.reserved and weft.type_open(viewer,installation,l.resource) is not true) end
$$;
revoke all on function weft.types_open(uuid,uuid,text[]) from public;

-- The same rule for a person without a session: the issuer of a link. The link itself
-- already needs a plugin that works.
create function weft.types_permitted(person uuid, installation uuid, types text[]) returns boolean
language sql stable set search_path='' as $$
  select case when types is null then weft.holds_level(person,'owner')
    else not exists(select from weft.plugin_record_levels l where l.plugin=installation
      and l.resource=any(types) and l.reserved and weft.holds_level(person,l.level) is not true) end
$$;
revoke all on function weft.types_permitted(uuid,uuid,text[]) from public;

create or replace function weft.plugin_context_rights(
  p_person uuid,p_chain text[],p_operation text,p_target uuid
) returns table(fields text[],revisions uuid[]) language plpgsql stable set search_path='' as $$
begin
  if p_operation='core.plugin.records@1' and p_target=weft.require_company()
    and not weft.record_web_owner(p_person) and exists(
      select from weft.plugins p where p.plugin_id=any(p_chain) and not exists(
        select from jsonb_array_elements(p.manifest#>'{data,grants}') g
        where weft.company_only(p.manifest,g->>'resource')
          and weft.type_open(p_person,p.id,g->>'resource'))) then return; end if;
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
  return weft.type_open(viewer,card.id,resource_name);
end $$;

-- The permission reads. Every write of a type with a level stays with the owner.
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
        and weft.stored_level(p.id,p_resource) is not null))
    then return '{"status":"denied"}'; end if;
  return weft.company_record_before_access($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);
end $$;

create or replace function weft.history_fact_visible(p_person uuid,p_kind text,p_anchor uuid,p_fields text[],
  f weft.audit_facts,p_actor_search boolean default false)
returns boolean language plpgsql stable set search_path='' as $$
begin
  if f.action_id in ('core.plugin.company_record.created','core.plugin.company_record.updated')
    and not exists(select from weft.audit_content a join weft.plugin_company_records d
      on d.company_id=a.company_id and d.id=(a.body->>'record_id')::uuid
      where a.company_id=f.company_id and a.fact_id=f.id
        and (not d.owner_only or weft.record_web_owner(p_person))
        and weft.type_open(p_person,d.plugin,d.resource)) then return false; end if;
  -- The fact of a confirmed sheet follows the sheet.
  if f.action_id='core.plugin.record.created' and exists(select from weft.audit_content a
      join weft.plugin_sheets s on s.company_id=a.company_id and s.id=(a.body->>'record_id')::uuid
      where a.company_id=f.company_id and a.fact_id=f.id and weft.sheet_open(p_person,s) is not true)
    then return false; end if;
  return weft.history_visible_before_access($1,$2,$3,$4,$5,$6);
end $$;

-- Installing and updating.
create function weft.store_record_levels() returns trigger language plpgsql set search_path='' as $$
begin
  insert into weft.plugin_record_levels(company_id,plugin,resource,level,reserved)
    select new.company_id,new.id,s.key,s.value->>'access',s.value->>'access'='plugin.reserved'
      from jsonb_each(case when jsonb_typeof(new.manifest#>'{data,companySchemas}')='object'
        then new.manifest#>'{data,companySchemas}' else '{}' end) s where s.value->>'access' is not null
    on conflict(company_id,plugin,resource) do update set level=excluded.level,
        reserved=weft.plugin_record_levels.reserved or excluded.reserved
      where weft.plugin_record_levels.level<>excluded.level;
  return null;
end $$;
revoke all on function weft.store_record_levels() from public;
create trigger store_record_levels after insert or update of manifest on weft.plugins
  for each row execute function weft.store_record_levels();

-- p_review is the refusal the owner read, whole. The team lock comes first, and the change
-- of the manifest runs under the same lock.
create function weft.accept_record_access(p_review jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  if not weft.require_erasure_owner() then return false; end if;
  -- An approval lasts one transaction: one of an earlier transaction is spent.
  delete from weft.record_access_accepts where company_id=weft.require_company() and xact<>pg_current_xact_id();
  insert into weft.record_access_accepts(company_id,person,xact,review)
    values(weft.require_company(),weft.require_open_session(),pg_current_xact_id(),p_review)
    on conflict(company_id,xact) do update set review=excluded.review;
  return true;
end $$;
revoke all on function weft.accept_record_access(jsonb) from public;
grant execute on function weft.accept_record_access(jsonb) to weft_business;

-- Used once, by the same person and only for exactly what that person read.
create function weft.record_access_spend(company uuid, needed jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  delete from weft.record_access_accepts a where a.company_id=company
    and a.person=weft.require_open_session() and a.xact=pg_current_xact_id() and a.review=needed;
  return found;
end $$;
revoke all on function weft.record_access_spend(uuid,jsonb) from public;

-- The acceptance of a weaker erasure (0124) wrote its row before the team lock.
create or replace function weft.accept_weaker_erasure(p_plugin text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  if not weft.require_erasure_owner() then return false; end if;
  -- An acceptance lasts one transaction: one of an earlier transaction is spent.
  delete from weft.purpose_weaker_accepts where company_id=weft.require_company() and xact<>pg_current_xact_id();
  insert into weft.purpose_weaker_accepts(company_id,plugin_id,xact)
    values(weft.require_company(),p_plugin,pg_current_xact_id()) on conflict do nothing;
  return true;
end $$;

-- Open, then the permission, then the owner. Going up needs nothing. One way down exists:
-- from the owner to the permission, by an update that the owner approved. A restore and a
-- new installation of a removed plugin never go down.
create or replace function weft.keep_record_access() returns trigger language plpgsql set search_path='' as $$
declare types jsonb; review jsonb;
begin
  if exists(select from jsonb_array_elements_text(new.manifest#>'{data,adds,companyRecordTypes}') t
    where weft.record_level(new.manifest,t) is null
      and (weft.record_level(old.manifest,t) is not null or weft.stored_level(old.id,t) is not null
        or exists(select from weft.plugin_company_records d where d.company_id=old.company_id
          and d.plugin=old.id and d.resource=t and d.owner_only))) then
    raise exception 'record access cannot widen' using errcode='23514';
  end if;
  select jsonb_object_agg(t,jsonb_build_object('from','owner','to','plugin.reserved')) into types
    from jsonb_array_elements_text(new.manifest#>'{data,adds,companyRecordTypes}') t
    where weft.record_level(new.manifest,t)='plugin.reserved'
      and weft.stored_level(old.id,t)='owner';
  if types is not null then
    -- weft.plugin_upgrade writes the package before the card, under the team lock. Only an
    -- update leaves the version it replaced as the previous one: a restore leaves none.
    select jsonb_build_object('plugin',new.plugin_id,'installation',old.id,'revision',old.context_revision,
        'digest',k.package_digest,'operation','update','types',types) into review
      from weft.private_plugin_packages k where k.company_id=new.company_id and k.plugin=new.id
        and k.manifest=new.manifest and k.previous_package->'manifest'=old.manifest;
    if review is null then raise exception 'record access cannot widen' using errcode='23514'; end if;
    if not weft.record_access_spend(new.company_id,review) then
      raise exception 'access_review' using errcode='WPA01',detail=review::text;
    end if;
    perform weft.plugin_fact(new.id,'access_opened',weft.require_open_session(),
      weft.plugin_identity(new)||array(select k from jsonb_object_keys(types) k order by k));
  end if;
  update weft.plugin_company_records d set owner_only=weft.owner_record(new.manifest,d.resource)
    where d.company_id=old.company_id and d.plugin=old.id
      and d.owner_only<>weft.owner_record(new.manifest,d.resource)
      and weft.record_level(new.manifest,d.resource) is not null;
  return new;
end $$;

-- Sheets, documents and links. The company types a flow reads: its own, and those of the
-- flows whose sheets it reads.
create function weft.flow_types(card jsonb, slot_name text, flow_resource text) returns text[]
language sql immutable set search_path='' as $$
  with recursive flows(spec) as (
    select v#>'{content,flow}' from jsonb_array_elements(card->'ui') v
      where v->>'slot'=slot_name and v#>>'{content,flow,resource}' is not distinct from flow_resource
        and v#>'{content,flow}' is not null
    union
    select v#>'{content,flow}' from flows f
      cross join lateral jsonb_array_elements(f.spec->'blocks') b
      join lateral jsonb_array_elements(card->'ui') v
        on v->>'slot'=b#>>'{from,slot}' and not v ? 'lineKind'
      where b->>'component'='sheet' and v#>'{content,flow}' is not null
  )
  select coalesce(array_agg(distinct t order by t),'{}') from flows f
    cross join lateral unnest(array[f.spec->>'catalog',f.spec->>'source']) t where t is not null
$$;
revoke all on function weft.flow_types(jsonb,text,text) from public;

-- A sheet also takes the types of the sheets it was made from: its earlier versions and
-- the confirmed sheets it reads. The present card may no longer name those types.
create function weft.pin_sheet_types() returns trigger language plpgsql set search_path='' as $$
declare types text[]; origin record;
begin
  select weft.flow_types(p.manifest,new.target->>'slot',new.resource) into strict types
    from weft.plugins p where p.company_id=new.company_id and p.id=new.plugin;
  for origin in select h.company_types from weft.plugin_sheets h
    where h.company_id=new.company_id and h.plugin=new.plugin
      and ((h.resource=new.resource and h.subject_id=new.subject_id and h.target=new.target)
        or h.id::text in (select new.payload->'values'->>(b->>'name')
          from jsonb_array_elements(new.payload#>'{template,blocks}') b where b->>'component'='sheet')) loop
    if origin.company_types is null then new.company_types:=null; return new; end if;
    types:=types||origin.company_types;
  end loop;
  new.company_types:=array(select distinct t from unnest(types) t order by t);
  return new;
end $$;
revoke all on function weft.pin_sheet_types() from public;
create trigger pin_sheet_types before insert on weft.plugin_sheets
  for each row execute function weft.pin_sheet_types();

create function weft.sheet_open(viewer uuid, s weft.plugin_sheets) returns boolean
language sql stable set search_path='' as $$
  select (s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))
    and weft.types_open(viewer,s.plugin,s.company_types)
$$;
revoke all on function weft.sheet_open(uuid,weft.plugin_sheets) from public;

create function weft.pin_document_types() returns trigger language plpgsql set search_path='' as $$
begin
  select h.plugin,case when bool_and(h.company_types is not null)
      then array(select distinct t from weft.plugin_sheets o cross join lateral unnest(o.company_types) t
        where o.company_id=new.company_id and o.id::text in
          (select b->>'sheetId' from jsonb_array_elements(new.evidence->'bindings') b) order by t) end
    into new.types_plugin,new.company_types
    from weft.plugin_sheets h where h.company_id=new.company_id and h.id::text in
      (select b->>'sheetId' from jsonb_array_elements(new.evidence->'bindings') b) group by h.plugin;
  -- An order without technical sheets was made from no company type.
  if new.evidence->'bindings'='[]' then new.company_types:='{}'; end if;
  return new;
end $$;
revoke all on function weft.pin_document_types() from public;
create trigger pin_document_types before insert on weft.plugin_documents
  for each row execute function weft.pin_document_types();

-- The file of a supplier link stays with the contact after the prepared document is gone.
create function weft.pin_share_types() returns trigger language plpgsql set search_path='' as $$
begin
  select h.plugin,h.company_types,h.target->>'access' is not distinct from 'owner'
    into new.types_plugin,new.company_types,new.owner_only
    from weft.plugin_sheets h where h.company_id=new.company_id and h.purchase_current
      and h.target->>'quote'=new.quote_id::text and h.target->>'line'=new.line_id::text;
  new.owner_only:=coalesce(new.owner_only,true);
  return new;
end $$;
revoke all on function weft.pin_share_types() from public;
create trigger pin_share_types before insert on weft.quote_shares
  for each row when (new.line_id is not null) execute function weft.pin_share_types();

-- What a reader may know about a link and its file. A link without a line is the quote.
create function weft.share_open(viewer uuid, s weft.quote_shares) returns boolean
language sql stable set search_path='' as $$
  select s.line_id is null or ((not s.owner_only or weft.record_web_owner(viewer))
    and weft.types_open(viewer,s.types_plugin,s.company_types))
$$;
revoke all on function weft.share_open(uuid,weft.quote_shares) from public;

create or replace function weft.document_readable(viewer uuid,anchor uuid,d weft.plugin_documents)
returns boolean language sql stable set search_path='' as $$
  select not exists(select from unnest(d.participants) x
    where weft.flow_person_ok(viewer,anchor,x) is not true
      or exists(select from unnest(weft.document_contact_family(x)) t where weft.rights_pending(t)))
    and (weft.record_web_owner(viewer) or (not d.owner_only
      and weft.types_open(viewer,d.types_plugin,d.company_types)
      and not exists(
      select from jsonb_array_elements(d.evidence->'bindings') b join weft.plugin_sheets h
        on h.company_id=d.company_id and h.target->>'quote'=d.quote_id::text
          and (h.id::text=b->>'sheetId' or (h.purchase_current and h.target->>'line'=b->>'lineId'))
      where not weft.sheet_open(viewer,h))))
$$;

-- The readers of sheets take the same check in place of the owner's.
do $patch$
declare
  body text; item record; before text;
begin
  for item in select * from (values
    ('weft.sheet_archive(uuid,uuid)',
     $a$(s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))$a$,
     $a$weft.sheet_open(viewer,s)$a$),
    ('weft.flow_source_before_purpose(uuid,weft.plugins,uuid,jsonb,uuid)',
     $a$(s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))$a$,
     $a$weft.sheet_open(viewer,s)$a$),
    ('weft.document_context(uuid,weft.quotes,jsonb)',
     $a$(s.target->>'access'='owner' and not weft.record_web_owner(viewer))$a$,
     $a$not weft.sheet_open(viewer,s)$a$),
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
     $a$and f.generation::text=config->>'generation')$a$,
     $a$and f.generation::text=config->>'generation' and weft.sheet_open(viewer,f))$a$),
    -- A link has no session of its own: its issuer must still hold the level.
    ('weft.quote_share_live(weft.quote_shares)',
     $a$where u.company_id=q.company_id and u.user_id=p_share.issuer and r.ready_key='owner')))$a$,
     $a$where u.company_id=q.company_id and u.user_id=p_share.issuer and r.ready_key='owner'))
        and weft.types_permitted(p_share.issuer,p_share.types_plugin,p_share.company_types))$a$),
    -- What the page says about documents and links follows its reader. weft.document_bound
    -- itself stays: it is what refuses to share a file with a plugin sheet.
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
     $a$'bound',weft.document_bound(q.id),$a$,
     $a$'bound',exists(select from weft.plugin_sheets f where f.company_id=tenant
        and f.target->>'slot'='sales.quote.line' and f.target->>'quote'=q.id::text and weft.sheet_open(viewer,f)),$a$),
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
     $a$and weft.quote_letter_can_write(viewer,q.id) and weft.quote_share_live(s)))$a$,
     $a$and weft.quote_letter_can_write(viewer,q.id) and weft.share_open(viewer,s) and weft.quote_share_live(s)))$a$),
    ('weft.quote_share_for(uuid)',
     $a$quote_id = q.id and revoked_at is null;$a$,
     $a$quote_id = q.id and revoked_at is null and weft.share_open(person,quote_shares);$a$),
    ('weft.asset_visible(uuid)',
     $a$ if weft.original_waits(p_asset) or weft.original_kept(p_asset) then return false; end if;$a$,
     $a$ if weft.original_waits(p_asset) or weft.original_kept(p_asset) then return false; end if;
 if exists(select from weft.quote_shares s where s.company_id=weft.require_company() and s.asset_id=p_asset
   and weft.share_open(viewer,s) is not true) then return false; end if;$a$),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
     $a$  resource_name:=spec->>'resource';$a$,
     $a$  resource_name:=spec->>'resource';
  -- A reserved flow is closed before any state of it can be told apart.
  if weft.types_open(viewer,card.id,weft.flow_types(card.manifest,slot_name,resource_name)) is not true
    then return denied; end if;$a$),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
     $a$    -- In a people flow the subject's linked records need the subject's own consent.$a$,
     $a$    -- A sheet keeps what it was made from, also after the card stopped asking for it.
    if current_sheet.id is not null and weft.sheet_open(viewer,current_sheet) is not true then return denied; end if;
    -- In a people flow the subject's linked records need the subject's own consent.$a$),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
     $a$      and s.target=scope_key order by s.version desc limit 32) x;$a$,
     $a$      and s.target=scope_key and weft.sheet_open(viewer,s) order by s.version desc limit 32) x;$a$)
  ) as v(routine,marker,replacement) loop
    before:=pg_get_functiondef(item.routine::regprocedure);
    if (length(before)-length(replace(before,item.marker,'')))/length(item.marker)<>1 then
      raise exception 'missing sheet reader %',item.routine; end if;
    execute replace(before,item.marker,item.replacement);
  end loop;
end $patch$;
