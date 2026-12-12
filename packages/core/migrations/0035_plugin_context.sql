-- SPDX-License-Identifier: AGPL-3.0-only
alter table weft.plugins add column context_revision uuid not null default pg_catalog.gen_random_uuid();

-- Returning to an earlier card or state cannot revive a previous token.
create function weft.rotate_plugin_context() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    new.context_revision := pg_catalog.gen_random_uuid();
    return new;
  end
  $$;
revoke all on function weft.rotate_plugin_context() from public;
create trigger rotate_plugin_context before update on weft.plugins
  for each row when (old.state is distinct from new.state or old.manifest is distinct from new.manifest)
  execute function weft.rotate_plugin_context();

-- The host holds the random bearer. PostgreSQL stores and receives only its digest.
create table weft.plugin_contexts (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default pg_catalog.gen_random_uuid(),
  token_hash bytea not null check (pg_catalog.octet_length(token_hash) = 32),
  person uuid not null,
  plugin_chain text[] not null check (pg_catalog.cardinality(plugin_chain) between 1 and 8),
  revisions uuid[] not null,
  operation text not null check (operation in ('core.contact.read@1', 'core.contact.created@1')),
  target uuid not null,
  fields text[] not null,
  expires_at timestamptz not null,
  unique (company_id, token_hash),
  unique (company_id, id)
);
alter table weft.plugin_contexts enable row level security;
alter table weft.plugin_contexts force row level security;
create policy plugin_contexts_tenant on weft.plugin_contexts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Resolve a versioned operation to its current row scope, then intersect exact
-- field names with the declaration of every enabled installation in order.
create function weft.plugin_context_rights(p_person uuid, p_chain text[], p_operation text, p_target uuid)
  returns table (fields text[], revisions uuid[])
  language plpgsql stable set search_path = ''
  as $$
  declare
    hop text;
    plugin weft.plugins%rowtype;
    contact uuid;
    site uuid;
    assignee uuid;
  begin
    if p_operation = 'core.contact.read@1' then
      contact := p_target;
    elsif p_operation = 'core.contact.created@1' then
      select f.target_id into contact from weft.audit_facts f
       where f.id = p_target and f.outcome = 'succeeded' and f.target_kind = 'contact'
         and f.action_id = 'core.contact.created' and f.action_version = 1;
    else
      return;
    end if;
    select c.site_id, c.assignee into site, assignee from weft.contacts c
     where c.id = contact and c.merged_into is null;
    if not found then return; end if;
    fields := weft.visible_fields(p_person, 'contact', contact, array[site], assignee);
    if pg_catalog.cardinality(fields) = 0 then return; end if;
    if p_operation = 'core.contact.created@1' then
      -- S14 exposes a contact's identity to a person who can read that row.
      fields := array['contact_id'];
    else
      fields := array(select f from unnest(fields) f where f in ('name', 'phone') order by f);
    end if;

    revisions := '{}';
    foreach hop in array p_chain loop
      select p.* into plugin from weft.plugins p where p.plugin_id = hop and p.state = 'enabled';
      if not found then return; end if;
      revisions := pg_catalog.array_append(revisions, plugin.context_revision);
      fields := array(
        select f from unnest(fields) f
         where exists (
           select from pg_catalog.jsonb_array_elements(plugin.manifest#>'{data,grants}') g
            where g->>'resource' = 'core.contact' and g->>'op' = 'read'
              and pg_catalog.jsonb_typeof(g->'fields') = 'array' and (g->'fields') ? f
         ) and (p_operation <> 'core.contact.created@1' or exists (
           select from pg_catalog.jsonb_array_elements(plugin.manifest#>'{events,subscribes}') s
            where s->>'id' = 'core.contact.created' and s->'version' = '1'::jsonb
              and (s->'fields') ? f
         ))
      );
      if pg_catalog.cardinality(fields) = 0 then return; end if;
    end loop;
    return next;
  end
  $$;
revoke all on function weft.plugin_context_rights(uuid, text[], text, uuid) from public;

create function weft.plugin_context_for(
  p_hash bytea, p_person uuid, p_plugin text, p_operation text, p_target uuid
) returns weft.plugin_contexts
  language plpgsql stable set search_path = ''
  as $$
  declare
    ctx weft.plugin_contexts%rowtype;
    rights record;
  begin
    if pg_catalog.octet_length(p_hash) is distinct from 32 then return null; end if;
    select c.* into ctx from weft.plugin_contexts c
     where c.token_hash = p_hash and c.person = p_person
       and c.plugin_chain[pg_catalog.cardinality(c.plugin_chain)] = p_plugin
       and c.operation = p_operation and c.target = p_target
       and c.expires_at > pg_catalog.clock_timestamp();
    if not found then return null; end if;
    select * into rights from weft.plugin_context_rights(p_person, ctx.plugin_chain, p_operation, p_target);
    if not found or rights.revisions is distinct from ctx.revisions or not (ctx.fields <@ rights.fields)
       or ctx.expires_at <= pg_catalog.clock_timestamp() then
      return null;
    end if;
    return ctx;
  end
  $$;
revoke all on function weft.plugin_context_for(bytea, uuid, text, text, uuid) from public;

create function weft.plugin_context_issue(
  p_hash bytea, p_plugin text, p_operation text, p_target uuid, p_parent bytea, p_caller text
) returns boolean
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid;
    parent weft.plugin_contexts%rowtype;
    chain text[] := array[p_plugin];
    rights record;
    deadline timestamptz;
  begin
    if pg_catalog.octet_length(p_hash) is distinct from 32
       or p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_operation is null or p_operation not in ('core.contact.read@1', 'core.contact.created@1')
       or p_target is null or (p_parent is null) <> (p_caller is null)
       or pg_catalog.octet_length(p_caller) > 120 then
      return false;
    end if;
    -- Order issuance and the bounded tenant store with S26 changes.
    person := weft.require_full_person();
    perform weft.lock_team(company);
    person := weft.require_full_person();
    deadline := pg_catalog.clock_timestamp() + interval '30 seconds';
    if p_parent is not null then
      parent := weft.plugin_context_for(p_parent, person, p_caller, p_operation, p_target);
      if parent.token_hash is null or pg_catalog.cardinality(parent.plugin_chain) >= 8
         or p_plugin = any (parent.plugin_chain) then
        return false;
      end if;
      chain := pg_catalog.array_append(parent.plugin_chain, p_plugin);
      deadline := least(deadline, parent.expires_at);
    end if;

    select * into rights from weft.plugin_context_rights(person, chain, p_operation, p_target);
    if not found then return false; end if;
    if p_parent is not null then
      rights.fields := array(select f from unnest(rights.fields) f where f = any (parent.fields));
    end if;
    if pg_catalog.cardinality(rights.fields) = 0 then return false; end if;

    delete from weft.plugin_contexts c where c.company_id = company and c.expires_at <= pg_catalog.clock_timestamp();
    if (select count(*) from weft.plugin_contexts c where c.company_id = company) >= 2048
       or deadline <= pg_catalog.clock_timestamp() then
      return false;
    end if;
    insert into weft.plugin_contexts
      (company_id, token_hash, person, plugin_chain, revisions, operation, target, fields, expires_at)
    values (company, p_hash, person, chain, rights.revisions, p_operation, p_target, rights.fields, deadline)
    on conflict do nothing;
    return found;
  end
  $$;
revoke all on function weft.plugin_context_issue(bytea, text, text, uuid, bytea, text) from public;
grant execute on function weft.plugin_context_issue(bytea, text, text, uuid, bytea, text) to weft_business;

create function weft.plugin_context_project(
  p_hash bytea, p_plugin text, p_operation text, p_target uuid, p_fields text[]
) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid := weft.require_full_person();
    ctx weft.plugin_contexts%rowtype;
    result jsonb := '{}';
  begin
    if pg_catalog.octet_length(p_plugin) > 120
       or p_operation is null or p_operation not in ('core.contact.read@1', 'core.contact.created@1') then
      return null;
    end if;
    if p_operation = 'core.contact.read@1' then
      if coalesce(pg_catalog.cardinality(p_fields), 0) not between 1 and 2 then return null; end if;
      if pg_catalog.array_ndims(p_fields) <> 1
         or not (p_fields <@ array['name', 'phone'])
         or (pg_catalog.cardinality(p_fields) = 2 and p_fields[1] = p_fields[2])
         or pg_catalog.array_lower(p_fields, 1) <> 1 then
        return null;
      end if;
    elsif p_fields is not null then
      return null;
    end if;
    ctx := weft.plugin_context_for(p_hash, person, p_plugin, p_operation, p_target);
    if ctx.token_hash is null then return null; end if;
    if p_operation = 'core.contact.created@1' then
      -- The successful S04 fact supplies the event identity and target. Never return audit metadata.
      return (select pg_catalog.jsonb_build_object('contact_id', f.target_id)
                from weft.audit_facts f where f.id = p_target);
    end if;
    if not (p_fields <@ ctx.fields) or not exists (
      select from weft.contacts c where c.id = p_target
       and weft.grant_covers(person, 'contact', 'read', p_fields, c.id, array[c.site_id], c.assignee)
    ) then
      return null;
    end if;
    if 'name' = any (p_fields) then
      result := (select pg_catalog.jsonb_build_object('name', c.name) from weft.contacts c where c.id = p_target);
    end if;
    if 'phone' = any (p_fields) then
      result := result || pg_catalog.jsonb_build_object('phone', array(
        select ch.value from weft.contact_channels ch
         where ch.contact_id = p_target and ch.kind = 'phone' order by ch.created_at, ch.id
      ));
    end if;
    return result;
  end
  $$;
revoke all on function weft.plugin_context_project(bytea, text, text, uuid, text[]) from public;
grant execute on function weft.plugin_context_project(bytea, text, text, uuid, text[]) to weft_business;
