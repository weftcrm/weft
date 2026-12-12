-- SPDX-License-Identifier: AGPL-3.0-only
alter table weft.plugins add column context_revision uuid not null default pg_catalog.gen_random_uuid();

-- Contact creation and plugin lifecycle transitions hold the same tenant team
-- lock through commit. An ordinal orders them without trusting a wall clock.
create sequence weft.plugin_event_order;
-- Existing enabled cards qualify for new facts. Earlier facts have no ordinal.
alter table weft.plugins
  add column event_enabled_order bigint default 0,
  add column event_enabled_xact xid8;
alter table weft.plugins alter column event_enabled_order drop default;
alter table weft.audit_facts
  add column plugin_event_order bigint,
  add column plugin_event_xact xid8;

create function weft.mark_plugin_event_order() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    new.plugin_event_order := pg_catalog.nextval('weft.plugin_event_order');
    new.plugin_event_xact := pg_catalog.pg_current_xact_id();
    return new;
  end
  $$;
revoke all on function weft.mark_plugin_event_order() from public;
create trigger mark_plugin_event_order before insert on weft.audit_facts
  for each row when (new.outcome = 'succeeded' and new.target_kind = 'contact'
    and new.action_id = 'core.contact.created' and new.action_version = 1)
  execute function weft.mark_plugin_event_order();

-- The host holds the random bearer. PostgreSQL stores and receives only its digest.
create table weft.plugin_contexts (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default pg_catalog.gen_random_uuid(),
  token_hash bytea not null check (pg_catalog.octet_length(token_hash) = 32),
  person uuid not null,
  session_id uuid not null,
  slot integer not null check (slot between 1 and 2048),
  plugin_chain text[] not null check (pg_catalog.cardinality(plugin_chain) between 1 and 8),
  revisions uuid[] not null,
  operation text not null check (operation in ('core.contact.read@1', 'core.contact.created@1')),
  target uuid not null,
  fields text[] not null,
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  unique (company_id, slot),
  unique (company_id, token_hash),
  unique (company_id, id)
);
alter table weft.plugin_contexts enable row level security;
alter table weft.plugin_contexts force row level security;
create policy plugin_contexts_tenant on weft.plugin_contexts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create index plugin_contexts_person on weft.plugin_contexts (company_id, person, expires_at);
create index plugin_contexts_expiry on weft.plugin_contexts (company_id, expires_at, id);

-- Returning to an earlier card or state cannot revive a previous token.
create function weft.rotate_plugin_context() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    if tg_op = 'INSERT' or old.state <> new.state then
      if new.state = 'enabled' then
        new.event_enabled_order := pg_catalog.nextval('weft.plugin_event_order');
        new.event_enabled_xact := pg_catalog.pg_current_xact_id();
      else
        new.event_enabled_order := null;
        new.event_enabled_xact := null;
      end if;
    end if;
    if tg_op = 'UPDATE' then
      if new.state = 'uninstalled_retained' and old.state <> new.state then
        delete from weft.plugin_contexts c
         where c.company_id = old.company_id and old.plugin_id = any (c.plugin_chain);
      end if;
      new.context_revision := pg_catalog.gen_random_uuid();
    end if;
    return new;
  end
  $$;
revoke all on function weft.rotate_plugin_context() from public;
create trigger mark_plugin_enabled before insert on weft.plugins
  for each row execute function weft.rotate_plugin_context();
create trigger rotate_plugin_context before update on weft.plugins
  for each row when (old.state is distinct from new.state or old.manifest is distinct from new.manifest)
  execute function weft.rotate_plugin_context();

-- Consult the proof already bound to this transaction, never a caller's session ID.
create function weft.plugin_context_session() returns uuid
  language sql stable set search_path = ''
  as $$
    select p.session_id from weft.session_proofs p
     where p.xact = pg_catalog.pg_current_xact_id_if_assigned()
  $$;
revoke all on function weft.plugin_context_session() from public;

create function weft.plugin_contact_created_target(p_fact uuid) returns uuid
  language sql stable set search_path = ''
  as $$
    select f.target_id from weft.audit_facts f
      join weft.contacts c on c.company_id = f.company_id and c.id = f.target_id
     where f.id = p_fact and f.outcome = 'succeeded' and f.target_kind = 'contact'
       and f.action_id = 'core.contact.created' and f.action_version = 1 and c.merged_into is null
  $$;
revoke all on function weft.plugin_contact_created_target(uuid) from public;

create function weft.plugin_contact_read_declared(p_card jsonb, p_field text) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (
      select from pg_catalog.jsonb_array_elements(p_card#>'{data,grants}') g
       where g->>'resource' = 'core.contact' and g->>'op' = 'read'
         and pg_catalog.jsonb_typeof(g->'fields') = 'array' and (g->'fields') ? p_field
    )
  $$;
revoke all on function weft.plugin_contact_read_declared(jsonb, text) from public;

create function weft.plugin_contact_created_declared(p_card jsonb) returns boolean
  language sql stable set search_path = ''
  as $$
    select weft.plugin_contact_read_declared(p_card, 'contact_id') and exists (
      select from pg_catalog.jsonb_array_elements(p_card#>'{events,subscribes}') s
       where s->>'id' = 'core.contact.created' and s->'version' = '1'::jsonb
         and (s->'fields') ? 'contact_id'
    )
  $$;
revoke all on function weft.plugin_contact_created_declared(jsonb) from public;

-- Dispatcher projection uses each enabled installation as the principal.
-- The fact and cards are read in one snapshot, with no person or caller payload.
create function weft.plugin_event_for(p_fact uuid)
  returns table (installation_id uuid, plugin_id text, fields jsonb)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    contact uuid := weft.plugin_contact_created_target(p_fact);
  begin
    if contact is null then return; end if;
    return query
      select p.id, p.plugin_id, pg_catalog.jsonb_build_object('contact_id', contact)
        from weft.plugins p join weft.audit_facts f on f.company_id = p.company_id and f.id = p_fact
       where p.company_id = company and p.state = 'enabled'
         and p.event_enabled_order < f.plugin_event_order
         and p.event_enabled_xact is distinct from f.plugin_event_xact
         and weft.plugin_contact_created_declared(p.manifest)
       order by p.plugin_id collate "C";
  end
  $$;
revoke all on function weft.plugin_event_for(uuid) from public;
grant execute on function weft.plugin_event_for(uuid) to weft_jobs;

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
      contact := weft.plugin_contact_created_target(p_target);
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
         where case when p_operation = 'core.contact.created@1'
           then weft.plugin_contact_created_declared(plugin.manifest)
           else weft.plugin_contact_read_declared(plugin.manifest, f)
         end
      );
      if pg_catalog.cardinality(fields) = 0 then return; end if;
    end loop;
    return next;
  end
  $$;
revoke all on function weft.plugin_context_rights(uuid, text[], text, uuid) from public;

create function weft.plugin_context_for(
  p_hash bytea, p_person uuid, p_plugin text, p_operation text, p_target uuid, p_now timestamptz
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
       and c.session_id = weft.plugin_context_session()
       and c.plugin_chain[pg_catalog.cardinality(c.plugin_chain)] = p_plugin
       and c.operation = p_operation and c.target = p_target
       and c.expires_at > p_now;
    if not found then return null; end if;
    select * into rights from weft.plugin_context_rights(p_person, ctx.plugin_chain, p_operation, p_target);
    if not found or rights.revisions is distinct from ctx.revisions or not (ctx.fields <@ rights.fields) then
      return null;
    end if;
    return ctx;
  end
  $$;
revoke all on function weft.plugin_context_for(bytea, uuid, text, text, uuid, timestamptz) from public;

create function weft.plugin_context_issue(
  p_hash bytea, p_plugin text, p_operation text, p_target uuid, p_parent bytea, p_caller text,
  p_publisher text default null
) returns boolean
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    actor_id uuid := weft.require_full_person();
    proved_session uuid := weft.plugin_context_session();
    issued timestamptz := pg_catalog.clock_timestamp();
    parent weft.plugin_contexts%rowtype;
    chain text[] := array[p_plugin];
    rights record;
    deadline timestamptz := issued + interval '30 seconds';
    candidate record;
    contended boolean := false;
  begin
    if pg_catalog.octet_length(p_hash) is distinct from 32
       or p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_operation is null or p_operation not in ('core.contact.read@1', 'core.contact.created@1')
       or p_target is null or (p_parent is null) <> (p_caller is null)
       or pg_catalog.octet_length(p_caller) > 120 or pg_catalog.octet_length(p_publisher) > 63 then
      return false;
    end if;
    -- Count only live rows for this person. Contending calls fail closed
    -- without waiting or entering the team lock.
    if not pg_catalog.pg_try_advisory_xact_lock(
      pg_catalog.hashtextextended('weft.plugin-person:' || company::text || ':' || actor_id::text, 0)
    ) then
      raise exception 'plugin context issuance contended' using errcode = '55P03';
    end if;
    if (select count(*) from weft.plugin_contexts c
        where c.company_id = company and c.person = actor_id and c.expires_at > issued) >= 32 then
      return false;
    end if;
    if p_parent is not null then
      parent := weft.plugin_context_for(p_parent, actor_id, p_caller, p_operation, p_target, issued);
      if parent.token_hash is null or pg_catalog.cardinality(parent.plugin_chain) >= 8
         or p_plugin = any (parent.plugin_chain) then
        return false;
      end if;
      chain := pg_catalog.array_append(parent.plugin_chain, p_plugin);
      deadline := least(deadline, parent.expires_at);
    end if;

    -- Order issuance with uninstall's row cleanup, without waiting behind
    -- lifecycle changes. Projection still checks all revisions on every use.
    perform p.id from weft.plugins p where p.plugin_id = any (chain)
      order by p.plugin_id collate "C" for share nowait;
    if p_publisher is not null and not exists (
      select from weft.plugins p where p.plugin_id = p_plugin and p.manifest->>'publisher' = p_publisher
    ) then return false; end if;
    select * into rights from weft.plugin_context_rights(actor_id, chain, p_operation, p_target);
    if not found then return false; end if;
    if p_parent is not null then
      rights.fields := array(select f from unnest(rights.fields) f where f = any (parent.fields));
    end if;
    if pg_catalog.cardinality(rights.fields) = 0 then return false; end if;

    -- Unique bounded slots provide an exact tenant cap. Skip contended
    -- slots so issuance for one person does not lock the entire tenant.
    for candidate in
      select n as slot, c.id from pg_catalog.generate_series(1, 2048) n
        left join weft.plugin_contexts c on c.company_id = company and c.slot = n
       where c.id is null or c.expires_at <= issued order by n
    loop
      if deadline <= pg_catalog.clock_timestamp() then return false; end if;
      if not pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended('weft.plugin-slot:' || company::text || ':' || candidate.slot::text, 0)
      ) then
        contended := true;
        continue;
      end if;
      if candidate.id is not null then
        delete from weft.plugin_contexts c where c.id = (
          select expired.id from weft.plugin_contexts expired
           where expired.id = candidate.id and expired.expires_at <= issued for update skip locked
        );
        if not found then
          contended := true;
          continue;
        end if;
      end if;
      insert into weft.plugin_contexts
        (company_id, token_hash, person, session_id, slot, plugin_chain, revisions, operation, target,
         fields, issued_at, expires_at)
      values (company, p_hash, actor_id, proved_session, candidate.slot, chain, rights.revisions,
              p_operation, p_target, rights.fields, issued, deadline)
      on conflict do nothing;
      if found then return true; end if;
      contended := true;
    end loop;
    if contended then
      raise exception 'plugin context issuance contended' using errcode = '55P03';
    end if;
    return false;
  end
  $$;
revoke all on function weft.plugin_context_issue(bytea, text, text, uuid, bytea, text, text) from public;
grant execute on function weft.plugin_context_issue(bytea, text, text, uuid, bytea, text, text) to weft_business;

create function weft.plugin_context_release(p_hash bytea) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    actor_id uuid := weft.require_full_person();
  begin
    if pg_catalog.octet_length(p_hash) is distinct from 32 then return; end if;
    delete from weft.plugin_contexts c
     where c.token_hash = p_hash and c.person = actor_id and c.session_id = weft.plugin_context_session();
  end
  $$;
revoke all on function weft.plugin_context_release(bytea) from public;
grant execute on function weft.plugin_context_release(bytea) to weft_business;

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
    ctx := weft.plugin_context_for(p_hash, person, p_plugin, p_operation, p_target, pg_catalog.clock_timestamp());
    if ctx.token_hash is null or ctx.expires_at <= pg_catalog.clock_timestamp() then return null; end if;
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

-- Preserve S27's slot signature. The demo also needs the installed publisher.
create function weft.plugin_slot_cards(p_slot text, p_byte_limit integer)
  returns table (plugin_id text, publisher text, declaration jsonb)
  language sql stable security definer set search_path = ''
  as $$
    select s.plugin_id, p.manifest->>'publisher', s.declaration
      from weft.plugin_slot(p_slot, p_byte_limit) s join weft.plugins p on p.plugin_id = s.plugin_id
     order by s.plugin_id collate "C"
  $$;
revoke all on function weft.plugin_slot_cards(text, integer) from public;
grant execute on function weft.plugin_slot_cards(text, integer) to weft_business;

create or replace function weft.sweep_plugins() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    plugin weft.plugins%rowtype;
    removed integer := 0;
  begin
    -- Work and retain already call this entry point. Keep its installation count.
    with expired as materialized (
      select c.id from weft.plugin_contexts c
       where c.company_id = weft.require_company()
         and c.expires_at <= pg_catalog.statement_timestamp()
       order by c.expires_at, c.id limit 100 for update skip locked
    )
    delete from weft.plugin_contexts c using expired where c.id = expired.id;
    for plugin in
      select p.* from weft.plugins p
       where p.company_id = weft.require_company()
         and p.state = 'uninstalled_retained' and p.retain_until < pg_catalog.statement_timestamp()
       order by p.retain_until, p.id limit 100 for update skip locked
    loop
      perform weft.plugin_purge(plugin, null);
      removed := removed + 1;
    end loop;
    return removed;
  end
  $$;
revoke all on function weft.sweep_plugins() from public;
