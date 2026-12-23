-- SPDX-License-Identifier: AGPL-3.0-only
-- A company record type of a plugin can name the permission that reads it:
-- "access": "<resource>.<field>" next to the "owner" of 0101. Writing stays with the owner.
insert into weft_meta.resource_fields(resource,field) values('plugin','reserved');
insert into weft_meta.ready_role_grants(role_key,resource,operation,fields,scope)
  values('owner','plugin','read','{reserved}','all');

-- History names the plugin and the types the owner opened.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team,assistant)
values ('core.plugin.access_opened',1,'plugin','{}',365,'plugin','update','{lifecycle}',true,'excluded');

-- What a type of an installation last required. It outlives the rows and the card
-- that declared it, so a type that leaves and returns cannot come back open.
create table weft.plugin_record_levels (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  plugin uuid not null,
  resource text not null,
  level text not null check (level='owner' or level ~ '^[a-z][a-z0-9_]{0,62}[.][a-z][a-z0-9_]{0,62}$'),
  primary key (company_id, plugin, resource),
  unique (company_id, id),
  foreign key (company_id, plugin) references weft.plugins(company_id, id) on delete cascade
);
alter table weft.plugin_record_levels enable row level security;
alter table weft.plugin_record_levels force row level security;
create policy plugin_record_levels_tenant on weft.plugin_record_levels
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The owner's approval of a looser level, for one plugin and one transaction.
create table weft.record_access_accepts (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  plugin_id text not null,
  xact xid8 not null,
  levels jsonb not null check (jsonb_typeof(levels)='object'),
  primary key (company_id, plugin_id, xact),
  unique (company_id, id)
);
alter table weft.record_access_accepts enable row level security;
alter table weft.record_access_accepts force row level security;
create policy record_access_accepts_tenant on weft.record_access_accepts
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The types of a permission a sheet or a prepared document was made from.
alter table weft.plugin_sheets add column reserved_types text[] not null default '{}';
alter table weft.plugin_documents add column reserved_types text[] not null default '{}';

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

create function weft.record_level(card jsonb, resource text) returns text
language sql immutable set search_path='' as $$
  select card->'data'->'companySchemas'->resource->>'access'
$$;
revoke all on function weft.record_level(jsonb,text) from public;

-- 0101 accepted only "owner" here. A permission has the same company scope rule.
create or replace function weft.plugin_card_before_purpose(p_card jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if weft.plugin_card_before_access(p_card) is not true then return false; end if;
  return not exists(select from jsonb_each(p_card#>'{data,companySchemas}') s
    where s.value ? 'access' and (jsonb_typeof(s.value->'access') is distinct from 'string'
      or not (s.value->>'access'='owner'
        or s.value->>'access' ~ '^[a-z][a-z0-9_]{0,62}[.][a-z][a-z0-9_]{0,62}$')
      or not weft.company_only(p_card,s.key)));
exception when data_exception then return false;
end $$;

-- Does this person hold the level, with any session. The owner always does. No permission
-- has the name "owner", so nobody else can hold that level.
create function weft.holds_level(person uuid, level text) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft_auth.users u where u.id=person and u.deactivated_at is null)
    and (exists(select from weft.user_roles ur
        join weft.roles r on r.company_id=ur.company_id and r.id=ur.role_id
        where ur.company_id=weft.require_company() and ur.user_id=person and r.ready_key='owner')
      or weft.grant_covers(person,split_part(level,'.',1),'read',
        array[split_part(level,'.',2)],null,null,null))
$$;
revoke all on function weft.holds_level(uuid,text) from public;

-- Assistants and MCP have no web session, so a level is closed to them.
create function weft.level_open(viewer uuid, level text) returns boolean
language sql stable set search_path='' as $$
  select level is null or weft.record_web_owner(viewer) or (
    exists(select from weft.current_proof() s where s.person=viewer and s.credential='web')
    and weft.holds_level(viewer,level))
$$;
revoke all on function weft.level_open(uuid,text) from public;

create function weft.stored_level(installation uuid, type text) returns text
language sql stable set search_path='' as $$
  select l.level from weft.plugins p join weft.plugin_record_levels l
    on l.company_id=p.company_id and l.plugin=p.id where p.id=installation and l.resource=type
$$;
revoke all on function weft.stored_level(uuid,text) from public;

create or replace function weft.plugin_context_rights(
  p_person uuid,p_chain text[],p_operation text,p_target uuid
) returns table(fields text[],revisions uuid[]) language plpgsql stable set search_path='' as $$
begin
  if p_operation='core.plugin.records@1' and p_target=weft.require_company()
    and not weft.record_web_owner(p_person) and exists(
      select from weft.plugins p where p.plugin_id=any(p_chain) and not exists(
        select from jsonb_array_elements(p.manifest#>'{data,grants}') g
        where weft.company_only(p.manifest,g->>'resource')
          and weft.level_open(p_person,weft.record_level(p.manifest,g->>'resource')))) then return; end if;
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
  return weft.level_open(viewer,weft.record_level(card.manifest,resource_name));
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
        and weft.record_level(p.manifest,p_resource) is not null))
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
        and weft.level_open(p_person,weft.stored_level(d.plugin,d.resource))) then return false; end if;
  return weft.history_visible_before_access($1,$2,$3,$4,$5,$6);
end $$;

-- Installing and updating. The catalogue is a table, so the card's shape cannot check it.
create function weft.check_record_levels() returns trigger language plpgsql set search_path='' as $$
begin
  if exists(select from jsonb_each(case when jsonb_typeof(new.manifest#>'{data,companySchemas}')='object'
      then new.manifest#>'{data,companySchemas}' else '{}' end) s
    where s.value->>'access'<>'owner' and not exists(select from weft_meta.resource_fields f
      where f.resource=split_part(s.value->>'access','.',1) and f.field=split_part(s.value->>'access','.',2)
        and not f.write_only)) then
    raise exception 'unknown record permission' using errcode='WPA02';
  end if;
  return new;
end $$;
revoke all on function weft.check_record_levels() from public;
create trigger check_record_levels before insert or update of manifest on weft.plugins
  for each row execute function weft.check_record_levels();

create function weft.store_record_levels() returns trigger language plpgsql set search_path='' as $$
begin
  insert into weft.plugin_record_levels(company_id,plugin,resource,level)
    select new.company_id,new.id,s.key,s.value->>'access'
      from jsonb_each(case when jsonb_typeof(new.manifest#>'{data,companySchemas}')='object'
        then new.manifest#>'{data,companySchemas}' else '{}' end) s where s.value->>'access' is not null
    on conflict(company_id,plugin,resource) do update set level=excluded.level
      where weft.plugin_record_levels.level<>excluded.level;
  return null;
end $$;
revoke all on function weft.store_record_levels() from public;
create trigger store_record_levels after insert or update of manifest on weft.plugins
  for each row execute function weft.store_record_levels();

-- p_levels is {"<type>": {"from": "<level>", "to": "<permission>"}}, as the refusal names it.
create function weft.accept_record_access(p_plugin text, p_levels jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if not weft.require_erasure_owner() then return false; end if;
  -- An approval lasts one transaction: one of an earlier transaction is spent.
  delete from weft.record_access_accepts where company_id=weft.require_company() and xact<>pg_current_xact_id();
  insert into weft.record_access_accepts(company_id,plugin_id,xact,levels)
    values(weft.require_company(),p_plugin,pg_current_xact_id(),p_levels)
    on conflict(company_id,plugin_id,xact) do update set levels=excluded.levels;
  return true;
end $$;
revoke all on function weft.accept_record_access(text,jsonb) from public;
grant execute on function weft.accept_record_access(text,jsonb) to weft_business;

-- Used once, and only for the exact types and levels the owner read.
create function weft.record_access_spend(company uuid, p_plugin text, needed jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  delete from weft.record_access_accepts a where a.company_id=company
    and a.plugin_id=p_plugin and a.xact=pg_current_xact_id() and a.levels=needed;
  return found;
end $$;
revoke all on function weft.record_access_spend(uuid,text,jsonb) from public;

-- Open, then a permission, then the owner. Going up needs nothing. One way down exists:
-- the owner's level to plugin.reserved, with the owner's approval. Every other change
-- that lets new people read is refused.
create or replace function weft.keep_record_access() returns trigger language plpgsql set search_path='' as $$
declare needed jsonb;
begin
  if exists(select from jsonb_array_elements_text(new.manifest#>'{data,adds,companyRecordTypes}') t
    where (weft.record_level(new.manifest,t) is null
      and (weft.record_level(old.manifest,t) is not null or weft.stored_level(old.id,t) is not null
        or exists(select from weft.plugin_company_records d where d.company_id=old.company_id
          and d.plugin=old.id and d.resource=t and d.owner_only)))
      or (weft.record_level(new.manifest,t)<>'owner'
        and weft.stored_level(old.id,t)<>weft.record_level(new.manifest,t)
        and not (weft.stored_level(old.id,t)='owner'
          and weft.record_level(new.manifest,t)='plugin.reserved'))) then
    raise exception 'record access cannot widen' using errcode='23514';
  end if;
  select jsonb_object_agg(t,jsonb_build_object('from','owner','to','plugin.reserved')) into needed
    from jsonb_array_elements_text(new.manifest#>'{data,adds,companyRecordTypes}') t
    where weft.record_level(new.manifest,t)='plugin.reserved'
      and weft.stored_level(old.id,t)='owner';
  if needed is not null and not weft.record_access_spend(new.company_id,new.plugin_id,needed) then
    raise exception 'access_review' using errcode='WPA01',
      detail=jsonb_build_object('plugin',new.plugin_id,'types',needed)::text;
  end if;
  if needed is not null then
    perform weft.plugin_fact(new.id,'access_opened',weft.require_open_session(),
      weft.plugin_identity(new)||array(select k from jsonb_object_keys(needed) k order by k));
  end if;
  update weft.plugin_company_records d set owner_only=weft.owner_record(new.manifest,d.resource)
    where d.company_id=old.company_id and d.plugin=old.id
      and d.owner_only<>weft.owner_record(new.manifest,d.resource)
      and weft.record_level(new.manifest,d.resource) is not null;
  return new;
end $$;

-- Sheets and documents. A flow is reserved when it reads a type with a permission, in
-- its own catalogue or through the sheets of another flow. "owner" catalogues keep the
-- rule of 0101: there the access of the flow decides.
create function weft.flow_reserved(card jsonb, slot_name text, flow_resource text) returns text[]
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
  select coalesce(array_agg(distinct f.spec->>'catalog' order by f.spec->>'catalog'),'{}') from flows f
    where weft.record_level(card,f.spec->>'catalog')<>'owner'
$$;
revoke all on function weft.flow_reserved(jsonb,text,text) from public;

create function weft.pin_sheet_types() returns trigger language plpgsql set search_path='' as $$
begin
  select weft.flow_reserved(p.manifest,new.target->>'slot',new.resource) into strict new.reserved_types
    from weft.plugins p where p.company_id=new.company_id and p.id=new.plugin;
  return new;
end $$;
revoke all on function weft.pin_sheet_types() from public;
create trigger pin_sheet_types before insert on weft.plugin_sheets
  for each row execute function weft.pin_sheet_types();

-- The types pinned at confirmation, and those the installed card reserves now.
create function weft.sheet_types(s weft.plugin_sheets) returns text[]
language sql stable set search_path='' as $$
  select s.reserved_types||coalesce((select weft.flow_reserved(p.manifest,s.target->>'slot',s.resource)
    from weft.plugins p where p.company_id=s.company_id and p.id=s.plugin),'{}')
$$;
revoke all on function weft.sheet_types(weft.plugin_sheets) from public;

-- A pinned type without a stored level belongs to a purged plugin: only the owner reads it.
create function weft.types_open(viewer uuid, installation uuid, types text[]) returns boolean
language sql stable set search_path='' as $$
  select not exists(select from unnest(types) t
    where weft.level_open(viewer,coalesce(weft.stored_level(installation,t),'owner')) is not true)
$$;
revoke all on function weft.types_open(uuid,uuid,text[]) from public;

create function weft.sheet_open(viewer uuid, s weft.plugin_sheets) returns boolean
language sql stable set search_path='' as $$
  select (s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))
    and weft.types_open(viewer,s.plugin,weft.sheet_types(s))
$$;
revoke all on function weft.sheet_open(uuid,weft.plugin_sheets) from public;

create function weft.pin_document_types() returns trigger language plpgsql set search_path='' as $$
begin
  new.reserved_types:=array(select distinct t from jsonb_array_elements(new.evidence->'bindings') b
    join weft.plugin_sheets h on h.company_id=new.company_id and h.id::text=b->>'sheetId'
    cross join lateral unnest(weft.sheet_types(h)) t order by t);
  return new;
end $$;
revoke all on function weft.pin_document_types() from public;
create trigger pin_document_types before insert on weft.plugin_documents
  for each row execute function weft.pin_document_types();

create or replace function weft.document_readable(viewer uuid,anchor uuid,d weft.plugin_documents)
returns boolean language sql stable set search_path='' as $$
  select not exists(select from unnest(d.participants) x
    where weft.flow_person_ok(viewer,anchor,x) is not true
      or exists(select from unnest(weft.document_contact_family(x)) t where weft.rights_pending(t)))
    and (weft.record_web_owner(viewer) or (not d.owner_only
      and weft.types_open(viewer,(select p.id from weft.plugins p where p.company_id=d.company_id
        and p.plugin_id=d.evidence->>'plugin'),d.reserved_types)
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
        and not exists(select from unnest(weft.sheet_types(f)) t where weft.holds_level(p_share.issuer,
          coalesce(weft.stored_level(f.plugin,t),'owner')) is not true))$a$),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
     $a$  resource_name:=spec->>'resource';$a$,
     $a$  resource_name:=spec->>'resource';
  -- A reserved flow is closed before any state of it can be told apart.
  if weft.types_open(viewer,card.id,weft.flow_reserved(card.manifest,slot_name,resource_name)) is not true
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
