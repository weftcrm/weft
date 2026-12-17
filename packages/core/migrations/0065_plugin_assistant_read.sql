-- SPDX-License-Identifier: AGPL-3.0-only
alter table weft.companies add column grant_generation bigint not null default 0;

-- Account and resource definitions have no tenant column. Keep a private
-- routing index for their triggers, including changes outside a tenant
-- transaction. As in 0052, lift FORCE only for the migrator's initial copy.
create table weft_meta.grant_companies (
  id uuid primary key references weft.companies(id) on delete cascade
);
alter table weft.companies no force row level security;
insert into weft_meta.grant_companies select id from weft.companies;
alter table weft.companies force row level security;

create function weft.track_grant_companies() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into weft_meta.grant_companies select id from added;
  return null;
end $$;
revoke all on function weft.track_grant_companies() from public;
create trigger track_grant_companies after insert on weft.companies
  referencing new table as added for each statement execute function weft.track_grant_companies();

-- A statement can affect many people. Update each tenant once, in UUID
-- order. Restore the caller's context even when a global change fans out.
create function weft.advance_grants() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  prior text := current_setting('weft.company_id', true);
  tenants uuid[];
  tenant uuid;
begin
  if tg_table_schema <> 'weft' then
    if tg_op = 'DELETE' then
      if not exists (select from removed) then return null; end if;
    elsif not exists (select from added) then return null;
    end if;
    if tg_table_name = 'users' and tg_op = 'UPDATE' then
      if not exists (
        select from added a join removed r using (id)
        where (a.deactivated_at,a.two_factor_enabled,a.credential_version)
          is distinct from (r.deactivated_at,r.two_factor_enabled,r.credential_version)
      ) then return null; end if;
    end if;
    tenants := array(select id from weft_meta.grant_companies);
  elsif tg_table_name = 'companies' then
    -- Also terminates the statement triggered by the counter update itself.
    tenants := array(select a.id from added a join removed r using (id)
      where a.assistants_enabled is distinct from r.assistants_enabled);
  elsif tg_op = 'INSERT' then
    tenants := array(select company_id from added);
  elsif tg_op = 'DELETE' then
    tenants := array(select company_id from removed);
  elsif tg_nargs > 0 then
    -- For CRM rows compare only the scope, never ordinary content. These
    -- column lists are fixed by the migration, never supplied by a caller.
    execute format('select array(select company_id from (
      (select company_id,id,%1$s from removed except select company_id,id,%1$s from added)
      union (select company_id,id,%1$s from added except select company_id,id,%1$s from removed)
    ) changed)', tg_argv[0]) into tenants;
  else
    tenants := array(select company_id from removed union select company_id from added);
  end if;
  for tenant in select distinct id from unnest(tenants) id order by id loop
    perform set_config('weft.company_id',tenant::text,true);
    update weft.companies set grant_generation = grant_generation + 1 where id = tenant;
  end loop;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  return null;
end $$;
revoke all on function weft.advance_grants() from public;

do $$
declare
  target text;
  columns text;
begin
  foreach target in array array[
    'weft.roles','weft.role_grants','weft.user_roles','weft.user_sites',
    'weft.record_shares','weft.plugins','weft_auth.users',
    'weft_meta.resources','weft_meta.resource_fields'
  ] loop
    execute format('create trigger grants_insert after insert on %s
      referencing new table as added for each statement execute function weft.advance_grants()',target);
    execute format('create trigger grants_update after update on %s
      referencing old table as removed new table as added for each statement execute function weft.advance_grants()',target);
    execute format('create trigger grants_delete after delete on %s
      referencing old table as removed for each statement execute function weft.advance_grants()',target);
  end loop;
  for target, columns in values
    ('weft.contacts','site_id,assignee,merged_into'), ('weft.records','site_id,assignee'),
    ('weft.deals','contact_id'), ('weft.quotes','contact_id')
  loop
    execute format('create trigger grants_update after update on %s
      referencing old table as removed new table as added for each statement execute function weft.advance_grants(%L)',target,columns);
    execute format('create trigger grants_delete after delete on %s
      referencing old table as removed for each statement execute function weft.advance_grants()',target);
  end loop;
end $$;
create trigger grants_update after update on weft.companies
  referencing old table as removed new table as added for each statement execute function weft.advance_grants();

-- Only the host knows the invocation and the verified package digest. This
-- function supplies the live database half of that binding. One snapshot
-- covers the proof, action, generation and optional contact projection.
create function weft.assistant_plugin_read(
  p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_contact uuid, p_fields text[]
) returns table (
  person uuid, connection uuid, credential_class text, revision uuid, generation bigint, projection jsonb
)
language plpgsql stable security definer set search_path = '' as $$
declare
  proof weft.session_proofs := weft.current_proof();
  card weft.plugins%rowtype;
begin
  if proof.credential is distinct from 'assistant' then return; end if;
  person := weft.require_full_person();
  connection := proof.connection;
  select c.kind into strict credential_class from weft.assistant_connections c where c.id = connection;
  select p.* into card from weft.plugins p where p.id = p_installation and p.manifest = p_manifest
    and p.state = 'enabled' and not p.integrity_failed
    and exists (select from jsonb_array_elements(p.manifest->'actions') a
      where a->>'id' = p_action and a->'version' = to_jsonb(p_version)
        and a->>'risk' = 'read' and a->'effects' = '[]'::jsonb);
  if not found then return; end if;
  revision := card.context_revision;
  select c.grant_generation into strict generation from weft.companies c where c.id = proof.company_id;
  if p_contact is null and p_fields is null then return next; return; end if;

  if not exists (
    select from weft.plugin_context_rights(person,array[card.plugin_id],'core.contact.read@1',p_contact) rights
    where p_fields <@ rights.fields
  ) then return; end if;
  select (case when 'name' = any(p_fields) then jsonb_build_object('name',c.name) else '{}'::jsonb end)
      || (case when 'phone' = any(p_fields) then jsonb_build_object('phone',array(
        select ch.value from weft.contact_channels ch
        where ch.contact_id = c.id and ch.kind = 'phone' order by ch.created_at,ch.id
      )) else '{}'::jsonb end)
    into projection from weft.contacts c
    where c.id = p_contact and weft.grant_covers(person,'contact','read',p_fields,c.id,array[c.site_id],c.assignee);
  if found then return next; end if;
end $$;
revoke all on function weft.assistant_plugin_read(uuid,jsonb,text,integer,uuid,text[]) from public;
grant execute on function weft.assistant_plugin_read(uuid,jsonb,text,integer,uuid,text[]) to weft_assistant;
