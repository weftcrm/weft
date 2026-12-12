-- SPDX-License-Identifier: AGPL-3.0-only
-- The jobs role supplies only the digest of a core-issued bearer. Each
-- installation has at most one live work item under this engineering runner.
create table weft.plugin_event_contexts (
  company_id uuid not null,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  installation uuid not null,
  token_hash bytea not null check (pg_catalog.octet_length(token_hash) = 32),
  code_digest text not null check (code_digest ~ '^[0-9a-f]{64}$'),
  revision uuid not null,
  enabled_order bigint not null,
  fact uuid not null,
  expires_at timestamptz not null,
  consumed boolean not null default false,
  unique (company_id, id),
  unique (company_id, installation),
  foreign key (company_id, installation) references weft.plugins (company_id, id) on delete cascade
);
alter table weft.plugin_event_contexts enable row level security;
alter table weft.plugin_event_contexts force row level security;
create policy plugin_event_contexts_tenant on weft.plugin_event_contexts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.plugin_contexts add column runner_digest text
  check (runner_digest ~ '^[0-9a-f]{64}$');

create function weft.plugin_runner_person(
  p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text
) returns table (installation uuid, publisher text, version text)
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
      'core.contact.read@1', p_target, pg_catalog.clock_timestamp());
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then return; end if;
    if ctx.runner_digest is null then
      update weft.plugin_contexts as saved set runner_digest = p_digest
       where saved.id = ctx.id and (saved.runner_digest is null or saved.runner_digest = p_digest)
         and saved.expires_at > pg_catalog.clock_timestamp();
      if not found then return; end if;
    elsif ctx.runner_digest <> p_digest then
      return;
    end if;
    return query select card.id, p_publisher, p_version;
  end
  $$;
revoke all on function weft.plugin_runner_person(bytea, text, uuid, text, text, text) from public;
grant execute on function weft.plugin_runner_person(bytea, text, uuid, text, text, text) to weft_business;

create function weft.plugin_event_context_issue(
  p_installation uuid, p_fact uuid, p_token bytea, p_digest text, p_publisher text, p_version text
) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    card weft.plugins%rowtype;
  begin
    if pg_catalog.octet_length(p_token) is distinct from 32
       or p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then return 'denied'; end if;
    select p.* into card from weft.plugins p
      where p.id = p_installation and p.manifest->>'publisher' = p_publisher
        and p.manifest->>'version' = p_version
      for share;
    if not found or not exists (
      select from weft.plugin_event_for(p_fact) e where e.installation_id = card.id
    ) then return 'denied'; end if;
    insert into weft.plugin_event_contexts as c
      (company_id, installation, token_hash, code_digest, revision, enabled_order, fact, expires_at)
    values (card.company_id, card.id, p_token, p_digest, card.context_revision,
            card.event_enabled_order, p_fact, pg_catalog.clock_timestamp() + interval '30 seconds')
    on conflict (company_id, installation) do update
      set token_hash = excluded.token_hash, code_digest = excluded.code_digest,
          revision = excluded.revision, enabled_order = excluded.enabled_order,
          fact = excluded.fact, expires_at = excluded.expires_at, consumed = false
      where c.expires_at <= pg_catalog.clock_timestamp() or c.revision <> excluded.revision;
    return case when found then 'issued' else 'busy' end;
  end
  $$;
revoke all on function weft.plugin_event_context_issue(uuid, uuid, bytea, text, text, text) from public;
grant execute on function weft.plugin_event_context_issue(uuid, uuid, bytea, text, text, text) to weft_jobs;

-- Lock lifecycle before the token. Delivery and the effect share this live
-- check, including the S28 enablement ordinal and subscribed payload.
create function weft.plugin_event_context_live(
  p_installation uuid, p_token bytea, p_digest text, p_consumed boolean
) returns weft.plugin_event_contexts
  language plpgsql volatile set search_path = ''
  as $$
  declare
    card weft.plugins%rowtype;
    ctx weft.plugin_event_contexts%rowtype;
  begin
    if pg_catalog.octet_length(p_token) is distinct from 32 then return null; end if;
    select p.* into card from weft.plugins p
      where p.id = p_installation and p.state = 'enabled' for share;
    if not found then return null; end if;
    select c.* into ctx from weft.plugin_event_contexts c
      where c.installation = card.id and c.token_hash = p_token and c.code_digest = p_digest
        and c.revision = card.context_revision and c.enabled_order = card.event_enabled_order
        and (p_consumed is null or c.consumed = p_consumed)
      for update;
    if not found or not exists (
      select from weft.plugin_event_for(ctx.fact) e where e.installation_id = card.id
    ) or ctx.expires_at <= pg_catalog.clock_timestamp() then return null; end if;
    return ctx;
  end
  $$;
revoke all on function weft.plugin_event_context_live(uuid, bytea, text, boolean) from public;

create function weft.plugin_event_context_check(
  p_installation uuid, p_token bytea, p_digest text
) returns boolean
  language sql volatile security definer set search_path = ''
  as $$
    select (weft.plugin_event_context_live(p_installation, p_token, p_digest, null)).id is not null
  $$;
revoke all on function weft.plugin_event_context_check(uuid, bytea, text) from public;
grant execute on function weft.plugin_event_context_check(uuid, bytea, text) to weft_jobs;

create function weft.plugin_event_context_take(
  p_installation uuid, p_token bytea, p_digest text
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    ctx weft.plugin_event_contexts := weft.plugin_event_context_live(
      p_installation, p_token, p_digest, false);
  begin
    if ctx.id is null then return null; end if;
    update weft.plugin_event_contexts set consumed = true where id = ctx.id;
    return (select e.fields from weft.plugin_event_for(ctx.fact) e
             where e.installation_id = ctx.installation);
  end
  $$;
revoke all on function weft.plugin_event_context_take(uuid, bytea, text) from public;
grant execute on function weft.plugin_event_context_take(uuid, bytea, text) to weft_jobs;

create function weft.plugin_event_context_release(p_installation uuid, p_token bytea) returns void
  language sql volatile security definer set search_path = ''
  as $$
    delete from weft.plugin_event_contexts where installation = p_installation and token_hash = p_token
  $$;
revoke all on function weft.plugin_event_context_release(uuid, bytea) from public;
grant execute on function weft.plugin_event_context_release(uuid, bytea) to weft_jobs;

create table weft.plugin_write_receipts (
  company_id uuid not null,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  installation uuid not null,
  idempotency_key uuid not null,
  input_hash bytea not null check (pg_catalog.octet_length(input_hash) = 32),
  unique (company_id, id),
  unique (company_id, installation, idempotency_key),
  foreign key (company_id, installation) references weft.plugins (company_id, id) on delete cascade
);
alter table weft.plugin_write_receipts enable row level security;
alter table weft.plugin_write_receipts force row level security;
create policy plugin_write_receipts_tenant on weft.plugin_write_receipts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days)
values ('core.plugin.data.created', 1, 'plugin', array['plugin_runner'], 365);

-- The only S29 mutation creates a declared record for the event installation.
-- The receipt, record and S04 fact all commit together. Scalar values keep
-- the grant paths exact. No caller-supplied actor, tenant, clock or effect.
create function weft.plugin_event_create_record(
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
    on conflict (company_id, plugin, resource, record_key) do nothing;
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
