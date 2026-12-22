-- SPDX-License-Identifier: AGPL-3.0-only
alter table weft.plugin_company_records add column owner_only boolean not null default false
  check (not owner_only or company_scoped);

create function weft.owner_record(card jsonb, resource text) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(card->'data'->'companySchemas'->resource->>'access'='owner',false)
$$;
revoke all on function weft.owner_record(jsonb,text) from public;

alter function weft.plugin_card_shape(jsonb) rename to plugin_card_before_access;
create function weft.plugin_card_shape(p_card jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if weft.plugin_card_before_access(p_card) is not true then return false; end if;
  return not exists(select from jsonb_each(p_card#>'{data,companySchemas}') s
    where s.value ? 'access' and (s.value->'access' is distinct from '"owner"'::jsonb
      or not weft.company_only(p_card,s.key)));
exception when data_exception then return false;
end $$;
revoke all on function weft.plugin_card_shape(jsonb) from public;

-- Both interactive writes and imports hold the installation lock during insertion.
create function weft.pin_record_access() returns trigger language plpgsql set search_path='' as $$
begin
  select weft.owner_record(p.manifest,new.resource) into strict new.owner_only
    from weft.plugins p where p.company_id=new.company_id and p.id=new.plugin;
  return new;
end $$;
revoke all on function weft.pin_record_access() from public;
create trigger pin_record_access before insert on weft.plugin_company_records
  for each row execute function weft.pin_record_access();

-- Retained rows still constrain a later restore after an intervening card omitted the type.
create function weft.keep_record_access() returns trigger language plpgsql set search_path='' as $$
begin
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
revoke all on function weft.keep_record_access() from public;
create trigger keep_record_access before update of manifest on weft.plugins
  for each row execute function weft.keep_record_access();

create function weft.record_web_owner(viewer uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.current_proof() s
    join weft_auth.users u on u.id=s.person and u.deactivated_at is null
    join weft.user_roles ur on ur.company_id=s.company_id and ur.user_id=u.id
    join weft.roles r on r.company_id=ur.company_id and r.id=ur.role_id
    where s.person=viewer and s.credential='web' and r.ready_key='owner')
$$;
revoke all on function weft.record_web_owner(uuid) from public;

-- Mixed cards can still issue a context for their unrestricted resources.
alter function weft.plugin_context_rights(uuid,text[],text,uuid) rename to plugin_context_before_access;
create function weft.plugin_context_rights(
  p_person uuid,p_chain text[],p_operation text,p_target uuid
) returns table(fields text[],revisions uuid[]) language plpgsql stable set search_path='' as $$
begin
  if p_operation='core.plugin.records@1' and p_target=weft.require_company()
    and not weft.record_web_owner(p_person) and exists(
      select from weft.plugins p where p.plugin_id=any(p_chain) and not exists(
        select from jsonb_array_elements(p.manifest#>'{data,grants}') g
        where weft.company_only(p.manifest,g->>'resource')
          and not weft.owner_record(p.manifest,g->>'resource'))) then return; end if;
  return query select * from weft.plugin_context_before_access($1,$2,$3,$4);
end $$;
revoke all on function weft.plugin_context_rights(uuid,text[],text,uuid) from public;

-- Serialize admission with changes of manifest. Deny before uniqueness, versions or pagination.
create function weft.company_access(viewer uuid,plugin_name text,resource_name text)
returns boolean language plpgsql volatile set search_path='' as $$
declare
  card weft.plugins%rowtype;
begin
  select * into card from weft.plugins p where p.company_id=weft.require_company()
    and p.plugin_id=plugin_name and p.state='enabled' for share;
  if not found then return false; end if;
  return not weft.owner_record(card.manifest,resource_name) or weft.record_web_owner(viewer);
end $$;
revoke all on function weft.company_access(uuid,text,text) from public;

alter function weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)
  rename to company_record_before_access;
create function weft.company_record(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_key text,p_read text[],p_fields jsonb,p_version integer,p_receipt uuid) returns jsonb
language plpgsql volatile set search_path='' as $$
begin
  if p_op <> 'read' then perform weft.lock_team(weft.require_company()); end if;
  if not weft.company_access(weft.require_web_credential(),p_plugin,p_resource)
    then return '{"status":"denied"}'; end if;
  return weft.company_record_before_access($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);
end $$;
revoke all on function weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid) from public;

alter function weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text)
  rename to plugin_record_list_before_access;
revoke all on function weft.plugin_record_list_before_access(bytea,text,uuid,text,text[],integer,text)
  from public,weft_business;
create function weft.plugin_record_list(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_fields text[],p_limit integer,p_after text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  if p_target=weft.require_company() and not weft.company_access(weft.require_full_person(),p_plugin,p_resource)
    then return '{"status":"denied"}'; end if;
  return weft.plugin_record_list_before_access($1,$2,$3,$4,$5,$6,$7);
end $$;
revoke all on function weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text) from public;
grant execute on function weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text) to weft_business;

-- A company fact targets its author. Resolve its record before history and actor-search pagination.
alter function weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)
  rename to history_visible_before_access;
create function weft.history_fact_visible(
  p_person uuid,p_kind text,p_anchor uuid,p_fields text[],f weft.audit_facts,p_actor_search boolean default false
) returns boolean language plpgsql stable set search_path='' as $$
begin
  if f.action_id in ('core.plugin.company_record.created','core.plugin.company_record.updated')
    and not exists(select from weft.audit_content a join weft.plugin_company_records d
      on d.company_id=a.company_id and d.id=(a.body->>'record_id')::uuid
      where a.company_id=f.company_id and a.fact_id=f.id
        and (not d.owner_only or weft.record_web_owner(p_person))) then return false; end if;
  return weft.history_visible_before_access($1,$2,$3,$4,$5,$6);
end $$;
revoke all on function weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean) from public;
