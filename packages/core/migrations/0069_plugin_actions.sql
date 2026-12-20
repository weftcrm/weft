-- SPDX-License-Identifier: AGPL-3.0-only
-- S62: versioned plugin records, byte-bounded paged reads, optimistic concurrency,
-- per-context call budgets, contact-scoped unique keys, and user-attributed
-- audited writes/reverts through the SDK.
--
-- Note: contact-scoped plugin record writes currently require the contact
-- `update` grant on `notes` (until dedicated record-subject grants land).
-- Merged contacts retain their plugin records on the absorbed contact row
-- (hidden while merged, visible again if unmerged).

alter table weft.plugin_data
  add column version integer not null default 1 check (version >= 1),
  add column contact_id uuid,
  add constraint plugin_data_contact_fkey
    foreign key (company_id, contact_id) references weft.contacts (company_id, id) on delete cascade;

-- Replace the tenant-wide unique constraint with separate partial unique
-- indexes so contact-scoped records cannot collide or leak existence across
-- sites, while global (contact_id is null) records keep their S26/S29 uniqueness.
alter table weft.plugin_data
  drop constraint plugin_data_company_id_plugin_resource_record_key_key;

create unique index plugin_data_global_key
  on weft.plugin_data (company_id, plugin, resource, record_key)
  where contact_id is null;

create unique index plugin_data_contact_key
  on weft.plugin_data (company_id, plugin, contact_id, resource, record_key)
  where contact_id is not null;

create index plugin_data_contact_page
  on weft.plugin_data (company_id, plugin, contact_id, resource, record_key)
  where contact_id is not null;

alter table weft.plugin_contexts
  drop constraint plugin_contexts_operation_check,
  add constraint plugin_contexts_operation_check
    check (operation in ('core.contact.read@1', 'core.contact.created@1', 'core.plugin.records@1')),
  add column calls_used integer not null default 0 check (calls_used between 0 and 16);

-- User-attributed contact-scoped plugin record actions.
insert into weft_meta.actions (
  action_id, action_version, target_kind, allow_system, keep_days,
  grant_resource, grant_operation, grant_fields
)
values
  ('core.plugin.record.created', 1, 'contact', '{}', 365, 'contact', 'update', array['notes']),
  ('core.plugin.record.updated', 1, 'contact', '{}', 365, 'contact', 'update', array['notes']),
  ('core.plugin.record.reverted', 1, 'contact', '{}', 365, 'contact', 'update', array['notes']);

-- Keep plugin_data_put scoped to global (contact_id is null) rows and bump
-- version on overwrite so optimistic concurrency is never bypassed.
create or replace function weft.plugin_data_put(
  p_plugin_id text, p_resource text, p_key text, p_label text, p_value jsonb
) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid := weft.plugin_manager();
    installation uuid;
    company uuid := weft.require_company();
  begin
    if p_key is null or p_key !~ '^[a-z0-9][a-z0-9_-]{0,62}$'
       or p_label is null or pg_catalog.octet_length(p_label) not between 1 and 256
       or p_value is null or pg_catalog.pg_column_size(p_value) > 16384 then
      return 'invalid';
    end if;
    select p.id into installation from weft.plugins p
     where p.plugin_id = p_plugin_id and p.state = 'enabled'
       and (p.manifest#>'{data,adds,recordTypes}') operator(pg_catalog.?) p_resource
     for update;
    if installation is null then return 'missing'; end if;
    insert into weft.plugin_data (company_id, plugin, resource, record_key, label, value)
      values (company, installation, p_resource, p_key, p_label, p_value)
      on conflict (company_id, plugin, resource, record_key) where contact_id is null do update
        set label = excluded.label,
            value = excluded.value,
            version = weft.plugin_data.version + 1;
    return 'saved';
  end
  $$;
revoke all on function weft.plugin_data_put(text, text, text, text, jsonb) from public;
grant execute on function weft.plugin_data_put(text, text, text, text, jsonb) to weft_business;

-- Keep plugin_data_get and plugin_search scoped to global (contact_id is null)
-- rows so contact-scoped records are never exposed outside contact visibility
-- and site grants.
create or replace function weft.plugin_data_get(p_plugin_id text, p_resource text, p_key text)
  returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    result jsonb;
  begin
    if not weft.can_manage_plugins(weft.require_full_person()) then
      raise exception 'plugin management right required' using errcode = '42501';
    end if;
    if p_key is null or p_key !~ '^[a-z0-9][a-z0-9_-]{0,62}$' then
      return null;
    end if;
    select d.value into result
      from weft.plugin_data d
      join weft.plugins p on p.id = d.plugin and p.company_id = d.company_id
     where p.plugin_id = p_plugin_id
       and p.state in ('enabled', 'disabled')
       and d.contact_id is null
       and d.resource = p_resource
       and d.record_key = p_key
       and d.company_id = weft.current_company_id();
    return result;
  end
  $$;
revoke all on function weft.plugin_data_get(text, text, text) from public;
grant execute on function weft.plugin_data_get(text, text, text) to weft_business;

create or replace function weft.plugin_search(p_plugin_id text, p_prefix text)
  returns table (resource text, record_key text, label text)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.can_manage_plugins(weft.require_full_person()) then
      raise exception 'plugin management right required' using errcode = '42501';
    end if;
    if p_prefix is null or pg_catalog.octet_length(p_prefix) not between 1 and 256 then return; end if;
    return query
      select d.resource, d.record_key, d.label
        from weft.plugins p
        join weft.plugin_data d on d.company_id = p.company_id and d.plugin = p.id
       where p.plugin_id = p_plugin_id and p.state = 'enabled'
         and d.contact_id is null
         and (p.manifest#>'{data,search}') operator(pg_catalog.?) d.resource
         and pg_catalog.starts_with(pg_catalog.lower(d.label), pg_catalog.lower(p_prefix))
       order by d.resource, d.record_key
       limit 50;
  end
  $$;
revoke all on function weft.plugin_search(text, text) from public;
grant execute on function weft.plugin_search(text, text) to weft_business;

-- Keep S29 event record creation targeting the partial global unique index.
create or replace function weft.plugin_event_create_record(
  p_installation uuid, p_token bytea, p_digest text, p_key uuid,
  p_resource text, p_record_key text, p_label text, p_value jsonb
) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    ctx weft.plugin_event_contexts%rowtype;
    hash bytea;
    previous bytea;
    call_id uuid := pg_catalog.gen_random_uuid();
  begin
    if p_key is null or p_resource is null or pg_catalog.octet_length(p_resource) > 120
       or p_record_key is null or p_record_key !~ '^[a-z0-9][a-z0-9_-]{0,62}$'
       or p_label is null or pg_catalog.octet_length(p_label) not between 1 and 256
       or p_value is null or pg_catalog.jsonb_typeof(p_value) in ('object', 'array')
       or pg_catalog.pg_column_size(p_value) > 16384 then return 'invalid'; end if;
    perform weft.lock_team(company);
    ctx := weft.plugin_event_context_live(p_installation, p_token, p_digest, true);
    if ctx.id is null then return 'context_denied'; end if;
    if not exists (
      select from weft.plugins p
      cross join lateral pg_catalog.jsonb_array_elements(p.manifest#>'{data,grants}') g
      where p.id = ctx.installation and (p.manifest#>'{data,adds,recordTypes}') ? p_resource
        and g->>'resource' = p_resource and g->>'op' = 'create'
        and (g->'fields') ?& array['record_key', 'label', 'value']
    ) then return 'denied'; end if;
    hash := pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.jsonb_build_array(ctx.fact, p_resource, p_record_key, p_label, p_value)::text, 'UTF8'));
    select receipt.input_hash into previous from weft.plugin_write_receipts receipt
      where receipt.installation = ctx.installation and receipt.idempotency_key = p_key;
    if found then
      return case when previous = hash then 'replayed' else 'idempotency_conflict' end;
    end if;
    if (select count(*) from weft.plugin_write_receipts r where r.installation = ctx.installation)
       >= 2048 then return 'receipt_limit'; end if;
    insert into weft.plugin_data (company_id, plugin, resource, record_key, label, value)
    values (company, ctx.installation, p_resource, p_record_key, p_label, p_value)
    on conflict (company_id, plugin, resource, record_key) where contact_id is null do nothing;
    if not found then return 'record_exists'; end if;
    insert into weft.plugin_write_receipts (company_id, installation, idempotency_key, input_hash)
    values (company, ctx.installation, p_key, hash);
    perform weft.open_action_attempt(call_id, 'system', 'plugin_runner', 'cli',
      'core.plugin.data.created', 1, 'plugin', ctx.installation, 'plugin_runner', 30);
    perform weft.write_action_fact(call_id, 'succeeded', 'system', 'plugin_runner', 'cli',
      'core.plugin.data.created', 1, 'plugin', ctx.installation,
      pg_catalog.jsonb_build_object('installation', ctx.installation, 'acting_for_user', null,
        'fact', ctx.fact, 'resource', p_resource, 'record_key', p_record_key));
    perform weft.close_attempt_row(call_id);
    return 'saved';
  end
  $$;
revoke all on function weft.plugin_event_create_record(uuid, bytea, text, uuid, text, text, text, jsonb) from public;
grant execute on function weft.plugin_event_create_record(uuid, bytea, text, uuid, text, text, text, jsonb) to weft_jobs;

create function weft.plugin_record_declared(
  p_card jsonb, p_resource text, p_op text, p_fields text[]
) returns boolean
  language sql stable set search_path = ''
  as $$
    select (p_card#>'{data,adds,recordTypes}') ? p_resource
       and exists (
         select from pg_catalog.jsonb_array_elements(p_card#>'{data,grants}') g
          where g->>'resource' = p_resource
            and g->>'op' = p_op
            and pg_catalog.jsonb_typeof(g->'fields') = 'array'
            and (g->'fields') ?& p_fields
       )
  $$;
revoke all on function weft.plugin_record_declared(jsonb, text, text, text[]) from public;

create function weft.plugin_records_declared(p_card jsonb) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (
      select from pg_catalog.jsonb_array_elements(p_card#>'{data,grants}') g
       where (p_card#>'{data,adds,recordTypes}') ? (g->>'resource')
         and g->>'op' in ('read', 'create', 'update')
         and pg_catalog.jsonb_typeof(g->'fields') = 'array'
    )
  $$;
revoke all on function weft.plugin_records_declared(jsonb) from public;

create function weft.plugin_action_calls_declared(p_card jsonb, p_ref text) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (
      select from pg_catalog.jsonb_array_elements(p_card->'actions') a
       where pg_catalog.jsonb_typeof(a->'calls') = 'array'
         and (a->'calls') ? p_ref
    )
  $$;
revoke all on function weft.plugin_action_calls_declared(jsonb, text) from public;

create or replace function weft.plugin_context_rights(
  p_person uuid, p_chain text[], p_operation text, p_target uuid
) returns table (fields text[], revisions uuid[])
  language plpgsql stable set search_path = ''
  as $$
  declare
    hop text;
    plugin weft.plugins%rowtype;
    contact uuid;
    site uuid;
    assignee uuid;
  begin
    if p_operation in ('core.contact.read@1', 'core.plugin.records@1') then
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
    elsif p_operation = 'core.plugin.records@1' then
      fields := array['records'];
    else
      fields := array(select f from unnest(fields) f where f in ('name', 'phone') order by f);
    end if;

    revisions := '{}';
    foreach hop in array p_chain loop
      select p.* into plugin from weft.plugins p where p.plugin_id = hop and p.state = 'enabled';
      if not found then return; end if;
      revisions := pg_catalog.array_append(revisions, plugin.context_revision);
      if p_operation = 'core.plugin.records@1' then
        if not weft.plugin_records_declared(plugin.manifest) then return; end if;
      else
        fields := array(
          select f from unnest(fields) f
           where case when p_operation = 'core.contact.created@1'
             then weft.plugin_contact_created_declared(plugin.manifest)
             else weft.plugin_contact_read_declared(plugin.manifest, f)
           end
        );
        if pg_catalog.cardinality(fields) = 0 then return; end if;
      end if;
    end loop;
    return next;
  end
  $$;
revoke all on function weft.plugin_context_rights(uuid, text[], text, uuid) from public;

create or replace function weft.plugin_context_issue(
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
       or p_operation is null
       or p_operation not in ('core.contact.read@1', 'core.contact.created@1', 'core.plugin.records@1')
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

create function weft.plugin_runner_records_person(
  p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text
) returns table (installation uuid, publisher text, version text, manifest jsonb)
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    card weft.plugins%rowtype;
    ctx weft.plugin_contexts%rowtype;
  begin
    if p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then return; end if;
    select p.* into card from weft.plugins p
     where p.plugin_id = p_plugin and p.state = 'enabled'
       and p.manifest->>'publisher' = p_publisher and p.manifest->>'version' = p_version
     for share;
    if not found then return; end if;
    ctx := weft.plugin_context_for(p_token, weft.require_full_person(), p_plugin,
      'core.plugin.records@1', p_target, pg_catalog.clock_timestamp());
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then return; end if;
    if ctx.runner_digest is null then
      update weft.plugin_contexts as saved set runner_digest = p_digest
       where saved.id = ctx.id and (saved.runner_digest is null or saved.runner_digest = p_digest)
         and saved.expires_at > pg_catalog.clock_timestamp();
      if not found then return; end if;
    elsif ctx.runner_digest <> p_digest then
      return;
    end if;
    return query select card.id, p_publisher, p_version, card.manifest;
  end
  $$;
revoke all on function weft.plugin_runner_records_person(bytea, text, uuid, text, text, text) from public;
grant execute on function weft.plugin_runner_records_person(bytea, text, uuid, text, text, text) to weft_business;

create function weft.plugin_record_project(p_row weft.plugin_data, p_fields text[]) returns jsonb
  language plpgsql immutable set search_path = ''
  as $$
  declare
    out jsonb := '{}';
  begin
    if 'record_key' = any (p_fields) then
      out := out || pg_catalog.jsonb_build_object('record_key', p_row.record_key);
    end if;
    if 'label' = any (p_fields) then
      out := out || pg_catalog.jsonb_build_object('label', p_row.label);
    end if;
    if 'value' = any (p_fields) then
      out := out || pg_catalog.jsonb_build_object('value', p_row.value);
    end if;
    if 'version' = any (p_fields) then
      out := out || pg_catalog.jsonb_build_object('version', p_row.version);
    end if;
    return out;
  end
  $$;
revoke all on function weft.plugin_record_project(weft.plugin_data, text[]) from public;

-- Paged read bounded both by item limit (1..50) and by 48 KiB JSON byte budget
-- so the encoded RPC response always fits within the 64 KiB broker frame.
create function weft.plugin_record_list(
  p_token bytea, p_plugin text, p_target uuid, p_resource text, p_fields text[],
  p_limit integer, p_after text
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    ctx weft.plugin_contexts%rowtype;
    card weft.plugins%rowtype;
    row_rec weft.plugin_data%rowtype;
    row_json jsonb;
    row_bytes integer;
    total_bytes integer := 128;
    max_page_bytes constant integer := 49152;
    items jsonb := '[]';
    next_cursor text := null;
    last_key text := null;
    seen integer := 0;
    page_limit integer;
  begin
    if p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_resource is null or pg_catalog.octet_length(p_resource) > 120
       or coalesce(pg_catalog.cardinality(p_fields), 0) not between 1 and 4
       or pg_catalog.array_ndims(p_fields) <> 1
       or pg_catalog.array_lower(p_fields, 1) <> 1
       or not (p_fields <@ array['record_key', 'label', 'value', 'version'])
       or (select count(distinct f) from unnest(p_fields) f) <> pg_catalog.cardinality(p_fields)
       or p_limit is null or p_limit not between 1 and 50
       or (p_after is not null and p_after !~ '^[a-z0-9][a-z0-9_-]{0,62}$') then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    ctx := weft.plugin_context_for(
      p_token, person, p_plugin, 'core.plugin.records@1', p_target, pg_catalog.clock_timestamp()
    );
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select p.* into card from weft.plugins p
     where p.plugin_id = p_plugin and p.state = 'enabled';
    if not found or not weft.plugin_record_declared(card.manifest, p_resource, 'read', p_fields) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    update weft.plugin_contexts c
       set calls_used = c.calls_used + 1
     where c.id = ctx.id and c.calls_used < 16 and c.expires_at > pg_catalog.clock_timestamp();
    if not found then
      return pg_catalog.jsonb_build_object('status', 'budget_exceeded');
    end if;
    page_limit := p_limit;
    for row_rec in
      select d.* from weft.plugin_data d
       where d.company_id = company
         and d.plugin = card.id
         and d.contact_id = p_target
         and d.resource = p_resource
         and (p_after is null or d.record_key collate "C" > p_after collate "C")
       order by d.record_key collate "C"
       limit page_limit + 1
    loop
      if seen = page_limit then
        next_cursor := last_key;
        exit;
      end if;
      row_json := weft.plugin_record_project(row_rec, p_fields);
      row_bytes := pg_catalog.octet_length(row_json::text) + 2;
      if seen > 0 and total_bytes + row_bytes > max_page_bytes then
        next_cursor := last_key;
        exit;
      end if;
      items := items || pg_catalog.jsonb_build_array(row_json);
      total_bytes := total_bytes + row_bytes;
      last_key := row_rec.record_key;
      seen := seen + 1;
    end loop;
    return pg_catalog.jsonb_build_object(
      'status', 'ok',
      'items', items,
      'next_cursor', next_cursor
    );
  end
  $$;
revoke all on function weft.plugin_record_list(bytea, text, uuid, text, text[], integer, text) from public;
grant execute on function weft.plugin_record_list(bytea, text, uuid, text, text[], integer, text) to weft_business;

create function weft.plugin_record_read(
  p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text, p_fields text[]
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    ctx weft.plugin_contexts%rowtype;
    card weft.plugins%rowtype;
    row_rec weft.plugin_data%rowtype;
  begin
    if p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_resource is null or pg_catalog.octet_length(p_resource) > 120
       or p_record_key is null or p_record_key !~ '^[a-z0-9][a-z0-9_-]{0,62}$'
       or coalesce(pg_catalog.cardinality(p_fields), 0) not between 1 and 4
       or pg_catalog.array_ndims(p_fields) <> 1
       or pg_catalog.array_lower(p_fields, 1) <> 1
       or not (p_fields <@ array['record_key', 'label', 'value', 'version'])
       or (select count(distinct f) from unnest(p_fields) f) <> pg_catalog.cardinality(p_fields) then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    ctx := weft.plugin_context_for(
      p_token, person, p_plugin, 'core.plugin.records@1', p_target, pg_catalog.clock_timestamp()
    );
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select p.* into card from weft.plugins p
     where p.plugin_id = p_plugin and p.state = 'enabled';
    if not found or not weft.plugin_record_declared(card.manifest, p_resource, 'read', p_fields) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    update weft.plugin_contexts c
       set calls_used = c.calls_used + 1
     where c.id = ctx.id and c.calls_used < 16 and c.expires_at > pg_catalog.clock_timestamp();
    if not found then
      return pg_catalog.jsonb_build_object('status', 'budget_exceeded');
    end if;
    select d.* into row_rec from weft.plugin_data d
     where d.company_id = company
       and d.plugin = card.id
       and d.contact_id = p_target
       and d.resource = p_resource
       and d.record_key = p_record_key;
    if not found then
      return pg_catalog.jsonb_build_object('status', 'missing');
    end if;
    return pg_catalog.jsonb_build_object(
      'status', 'ok',
      'record', weft.plugin_record_project(row_rec, p_fields)
    );
  end
  $$;
revoke all on function weft.plugin_record_read(bytea, text, uuid, text, text, text[]) from public;
grant execute on function weft.plugin_record_read(bytea, text, uuid, text, text, text[]) to weft_business;

create function weft.plugin_record_write(
  p_token bytea, p_plugin text, p_target uuid, p_op text, p_resource text, p_record_key text,
  p_fields jsonb, p_expected_version integer, p_idempotency_key uuid
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    ctx weft.plugin_contexts%rowtype;
    card weft.plugins%rowtype;
    site uuid;
    assignee uuid;
    field_keys text[];
    grant_fields text[];
    existing weft.plugin_data%rowtype;
    next_label text;
    next_value jsonb;
    hash bytea;
    previous_hash bytea;
    call_id uuid := pg_catalog.gen_random_uuid();
  begin
    if p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_op is null or p_op not in ('create', 'update')
       or p_resource is null or pg_catalog.octet_length(p_resource) > 120
       or p_record_key is null or p_record_key !~ '^[a-z0-9][a-z0-9_-]{0,62}$'
       or p_fields is null or pg_catalog.jsonb_typeof(p_fields) <> 'object' then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    field_keys := array(select k from pg_catalog.jsonb_object_keys(p_fields) k order by k);
    if pg_catalog.cardinality(field_keys) < 1 or not (field_keys <@ array['label', 'value']) then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    if p_op = 'create' then
      if not (p_fields ? 'label' and p_fields ? 'value') or p_expected_version is not null then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
      grant_fields := array['record_key', 'label', 'value'];
    else
      if p_expected_version is null or p_expected_version < 1 then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
      grant_fields := field_keys;
    end if;
    if p_fields ? 'label' then
      if pg_catalog.jsonb_typeof(p_fields->'label') <> 'string' then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
      next_label := p_fields->>'label';
      if pg_catalog.octet_length(next_label) not between 1 and 256 then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
    end if;
    if p_fields ? 'value' then
      next_value := p_fields->'value';
      if pg_catalog.pg_column_size(next_value) > 16384 then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
    end if;

    perform weft.lock_team(company);
    ctx := weft.plugin_context_for(
      p_token, person, p_plugin, 'core.plugin.records@1', p_target, pg_catalog.clock_timestamp()
    );
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select c.site_id, c.assignee into site, assignee from weft.contacts c
     where c.id = p_target and c.merged_into is null;
    if not found or not weft.grant_covers(
      person, 'contact', 'update', array['notes'], p_target, array[site], assignee
    ) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select p.* into card from weft.plugins p
     where p.plugin_id = p_plugin and p.state = 'enabled'
     for share;
    if not found or not weft.plugin_record_declared(card.manifest, p_resource, p_op, grant_fields) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    update weft.plugin_contexts c
       set calls_used = c.calls_used + 1
     where c.id = ctx.id and c.calls_used < 16 and c.expires_at > pg_catalog.clock_timestamp();
    if not found then
      return pg_catalog.jsonb_build_object('status', 'budget_exceeded');
    end if;

    if p_idempotency_key is not null then
      hash := pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.jsonb_build_array(
          p_op, p_target, p_resource, p_record_key, p_fields, p_expected_version
        )::text, 'UTF8'
      ));
      select r.input_hash into previous_hash from weft.plugin_write_receipts r
       where r.installation = card.id and r.idempotency_key = p_idempotency_key;
      if found then
        if previous_hash = hash then
          select d.* into existing from weft.plugin_data d
           where d.company_id = company and d.plugin = card.id
             and d.contact_id = p_target and d.resource = p_resource and d.record_key = p_record_key;
          return pg_catalog.jsonb_build_object(
            'status', 'replayed',
            'record_key', p_record_key,
            'version', existing.version
          );
        end if;
        return pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      end if;
      if (select count(*) from weft.plugin_write_receipts r where r.installation = card.id) >= 2048 then
        return pg_catalog.jsonb_build_object('status', 'receipt_limit');
      end if;
    end if;

    if p_op = 'create' then
      insert into weft.plugin_data
        (company_id, plugin, contact_id, resource, record_key, label, value, version)
      values (company, card.id, p_target, p_resource, p_record_key, next_label, next_value, 1)
      on conflict (company_id, plugin, contact_id, resource, record_key)
        where contact_id is not null do nothing;
      if not found then
        return pg_catalog.jsonb_build_object('status', 'record_exists');
      end if;
      if p_idempotency_key is not null then
        insert into weft.plugin_write_receipts (company_id, installation, idempotency_key, input_hash)
        values (company, card.id, p_idempotency_key, hash);
      end if;
      perform weft.open_action_attempt(call_id, 'user', person::text, 'web',
        'core.plugin.record.created', 1, 'contact', p_target, 'plugin_actions', 30);
      perform weft.write_action_fact(call_id, 'succeeded', 'user', person::text, 'web',
        'core.plugin.record.created', 1, 'contact', p_target,
        pg_catalog.jsonb_build_object(
          'installation', card.id,
          'plugin_id', p_plugin,
          'contact_id', p_target,
          'resource', p_resource,
          'record_key', p_record_key,
          'version', 1
        ));
      perform weft.close_attempt_row(call_id);
      return pg_catalog.jsonb_build_object(
        'status', 'saved',
        'record_key', p_record_key,
        'version', 1,
        'fact_id', call_id
      );
    end if;

    select d.* into existing from weft.plugin_data d
     where d.company_id = company
       and d.plugin = card.id
       and d.contact_id = p_target
       and d.resource = p_resource
       and d.record_key = p_record_key
     for update;
    if not found then
      return pg_catalog.jsonb_build_object('status', 'missing');
    end if;
    if existing.version <> p_expected_version then
      return pg_catalog.jsonb_build_object(
        'status', 'version_conflict',
        'current_version', existing.version
      );
    end if;
    update weft.plugin_data d
       set label = coalesce(next_label, d.label),
           value = coalesce(next_value, d.value),
           version = d.version + 1
     where d.id = existing.id;
    if p_idempotency_key is not null then
      insert into weft.plugin_write_receipts (company_id, installation, idempotency_key, input_hash)
      values (company, card.id, p_idempotency_key, hash);
    end if;
    perform weft.open_action_attempt(call_id, 'user', person::text, 'web',
      'core.plugin.record.updated', 1, 'contact', p_target, 'plugin_actions', 30);
    perform weft.write_action_fact(call_id, 'succeeded', 'user', person::text, 'web',
      'core.plugin.record.updated', 1, 'contact', p_target,
      pg_catalog.jsonb_build_object(
        'installation', card.id,
        'plugin_id', p_plugin,
        'contact_id', p_target,
        'resource', p_resource,
        'record_key', p_record_key,
        'previous', pg_catalog.jsonb_build_object(
          'label', existing.label,
          'value', existing.value,
          'version', existing.version
        ),
        'version', existing.version + 1
      ));
    perform weft.close_attempt_row(call_id);
    return pg_catalog.jsonb_build_object(
      'status', 'saved',
      'record_key', p_record_key,
      'version', existing.version + 1,
      'fact_id', call_id
    );
  end
  $$;
revoke all on function weft.plugin_record_write(bytea, text, uuid, text, text, text, jsonb, integer, uuid) from public;
grant execute on function weft.plugin_record_write(bytea, text, uuid, text, text, text, jsonb, integer, uuid) to weft_business;

-- Undo strictly by server-stored audit fact_id. Never accepts caller-supplied
-- previous values; rejects unless the fact is the latest version on the record.
create function weft.plugin_record_undo(
  p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text,
  p_fact_id uuid
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    ctx weft.plugin_contexts%rowtype;
    card weft.plugins%rowtype;
    site uuid;
    assignee uuid;
    existing weft.plugin_data%rowtype;
    fact_body jsonb;
    fact_version integer;
    prev_label text;
    prev_value jsonb;
    call_id uuid := pg_catalog.gen_random_uuid();
  begin
    if p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_resource is null or pg_catalog.octet_length(p_resource) > 120
       or p_record_key is null or p_record_key !~ '^[a-z0-9][a-z0-9_-]{0,62}$'
       or p_fact_id is null then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    perform weft.lock_team(company);
    ctx := weft.plugin_context_for(
      p_token, person, p_plugin, 'core.plugin.records@1', p_target, pg_catalog.clock_timestamp()
    );
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select c.site_id, c.assignee into site, assignee from weft.contacts c
     where c.id = p_target and c.merged_into is null;
    if not found or not weft.grant_covers(
      person, 'contact', 'update', array['notes'], p_target, array[site], assignee
    ) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select p.* into card from weft.plugins p
     where p.plugin_id = p_plugin and p.state = 'enabled'
     for share;
    if not found or not weft.plugin_record_declared(
      card.manifest, p_resource, 'update', array['label', 'value']
    ) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    update weft.plugin_contexts c
       set calls_used = c.calls_used + 1
     where c.id = ctx.id and c.calls_used < 16 and c.expires_at > pg_catalog.clock_timestamp();
    if not found then
      return pg_catalog.jsonb_build_object('status', 'budget_exceeded');
    end if;
    select d.* into existing from weft.plugin_data d
     where d.company_id = company
       and d.plugin = card.id
       and d.contact_id = p_target
       and d.resource = p_resource
       and d.record_key = p_record_key
     for update;
    if not found then
      return pg_catalog.jsonb_build_object('status', 'missing');
    end if;
    select ac.body into fact_body
      from weft.audit_facts f
      join weft.audit_content ac
        on ac.company_id = f.company_id and ac.fact_id = f.id
     where f.company_id = company
       and f.id = p_fact_id
       and f.action_id = 'core.plugin.record.updated'
       and f.action_version = 1
       and f.outcome = 'succeeded'
       and f.target_kind = 'contact'
       and f.target_id = p_target;
    if not found
       or fact_body->>'installation' is distinct from card.id::text
       or fact_body->>'resource' is distinct from p_resource
       or fact_body->>'record_key' is distinct from p_record_key
       or fact_body->'previous' is null
       or pg_catalog.jsonb_typeof(fact_body->'previous') <> 'object'
       or not (fact_body->'previous' ? 'label')
       or not (fact_body->'previous' ? 'value') then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    fact_version := (fact_body->>'version')::integer;
    if existing.version <> fact_version then
      return pg_catalog.jsonb_build_object(
        'status', 'version_conflict',
        'current_version', existing.version
      );
    end if;
    prev_label := fact_body#>>'{previous,label}';
    prev_value := fact_body#>'{previous,value}';
    if prev_label is null or pg_catalog.octet_length(prev_label) not between 1 and 256
       or prev_value is null or pg_catalog.pg_column_size(prev_value) > 16384 then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    update weft.plugin_data d
       set label = prev_label,
           value = prev_value,
           version = d.version + 1
     where d.id = existing.id;
    perform weft.open_action_attempt(call_id, 'user', person::text, 'web',
      'core.plugin.record.reverted', 1, 'contact', p_target, 'plugin_actions', 30);
    perform weft.write_action_fact(call_id, 'succeeded', 'user', person::text, 'web',
      'core.plugin.record.reverted', 1, 'contact', p_target,
      pg_catalog.jsonb_build_object(
        'installation', card.id,
        'plugin_id', p_plugin,
        'contact_id', p_target,
        'resource', p_resource,
        'record_key', p_record_key,
        'reverted_fact_id', p_fact_id,
        'previous', pg_catalog.jsonb_build_object(
          'label', existing.label,
          'value', existing.value,
          'version', existing.version
        ),
        'version', existing.version + 1
      ));
    perform weft.close_attempt_row(call_id);
    return pg_catalog.jsonb_build_object(
      'status', 'reverted',
      'record_key', p_record_key,
      'label', prev_label,
      'value', prev_value,
      'version', existing.version + 1,
      'fact_id', call_id
    );
  end
  $$;
revoke all on function weft.plugin_record_undo(bytea, text, uuid, text, text, uuid) from public;
grant execute on function weft.plugin_record_undo(bytea, text, uuid, text, text, uuid) to weft_business;
