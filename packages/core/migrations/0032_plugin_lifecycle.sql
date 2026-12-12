-- SPDX-License-Identifier: AGPL-3.0-only
-- The accepted S25 card owns its declarations, data and scheduled intents.
-- Only this module changes the lifecycle. A purge drops the entire installation.
create table weft.plugins (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default pg_catalog.gen_random_uuid(),
  plugin_id text not null,
  manifest jsonb not null,
  state text not null,
  retain_until timestamptz,
  unique (company_id, id),
  unique (company_id, plugin_id),
  check (state in ('enabled', 'disabled', 'uninstalled_retained')),
  check ((state = 'uninstalled_retained') = (retain_until is not null)),
  check (manifest->>'id' is not distinct from plugin_id)
);
create index plugins_retention on weft.plugins (company_id, retain_until, id)
  where state = 'uninstalled_retained';

create table weft.plugin_data (
  company_id uuid not null,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  plugin uuid not null,
  resource text not null,
  record_key text not null,
  label text not null check (pg_catalog.octet_length(label) between 1 and 256),
  value jsonb not null check (pg_catalog.pg_column_size(value) <= 16384),
  unique (company_id, id),
  unique (company_id, plugin, resource, record_key),
  foreign key (company_id, plugin) references weft.plugins (company_id, id) on delete cascade
);

create table weft.plugin_jobs (
  company_id uuid not null,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  plugin uuid not null,
  job_key text not null,
  state text not null default 'queued' check (state in ('queued', 'cancelled')),
  unique (company_id, id),
  foreign key (company_id, plugin) references weft.plugins (company_id, id) on delete cascade
);
create index plugin_jobs_installation on weft.plugin_jobs (company_id, plugin);
create unique index plugin_jobs_pending on weft.plugin_jobs (company_id, plugin, job_key)
  where state = 'queued';

alter table weft.plugins enable row level security;
alter table weft.plugins force row level security;
create policy plugins_tenant on weft.plugins
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.plugin_data enable row level security;
alter table weft.plugin_data force row level security;
create policy plugin_data_tenant on weft.plugin_data
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.plugin_jobs enable row level security;
alter table weft.plugin_jobs force row level security;
create policy plugin_jobs_tenant on weft.plugin_jobs
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

insert into weft_meta.resources (resource) values ('plugin');
insert into weft_meta.resource_fields (resource, field) values ('plugin', 'lifecycle');
insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values ('owner', 'plugin', 'update', '{lifecycle}', 'all');

-- Backfill the ready bundle for databases with an existing owner role.
do $$
declare
  previous text := pg_catalog.current_setting('weft.company_id', true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::text, true);
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
      select company, r.id, 'plugin', 'update', '{lifecycle}', 'all'
        from weft.roles r where r.company_id = company and r.ready_key = 'owner';
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(previous, ''), true);
  alter table weft.companies force row level security;
end
$$;

create function weft.can_manage_plugins(p_person uuid) returns boolean
  language sql stable set search_path = ''
  as $$
    select weft.grant_covers(p_person, 'plugin', 'update', '{lifecycle}',
                             weft.require_company(), null, null)
  $$;
revoke all on function weft.can_manage_plugins(uuid) from public;

-- Lifecycle facts remain visible to the audit search after purge.
create or replace function weft.history_search_fields(p_person uuid, p_kind text, p_id uuid)
  returns text[] language sql stable set search_path = ''
  as $$
    select case
      when p_kind = 'plugin' then
        case when weft.can_manage_plugins(p_person) then array['lifecycle'] else '{}' end
      when p_kind in ('contact','contact_status','record','record_type','company_theme')
        then weft.history_record_fields(p_person,p_kind,p_id,true)
      when p_kind in ('user','site','role','company','audit_search','contact_custom_type')
        then (select weft.visible_fields(p_person,p_kind,p_id,s.sites,s.assignee)
              from weft.record_scope(p_kind,p_id) s)
      else '{}'
    end
  $$;

create function weft.plugin_manager() returns uuid
  language plpgsql volatile set search_path = ''
  as $$
  declare
    person uuid;
  begin
    perform weft.lock_team(weft.require_company());
    person := weft.require_open_session();
    if not weft.can_manage_plugins(person) then
      raise exception 'plugin management right required' using errcode = '42501';
    end if;
    return person;
  end
  $$;
revoke all on function weft.plugin_manager() from public;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
select 'core.plugin.' || event, 1, 'plugin',
       case when event = 'purged' then array['plugin_retention'] else '{}' end,
       365, 'plugin', 'update', '{lifecycle}', true
  from unnest(array['installed','enabled','disabled','uninstalled','restored','purged']) event;

-- The lifecycle chooses its action under the installation lock. Successful
-- calls use S04 admission, the S23 team-effect receipt and the S04 writer.
-- A proved person's refused request opens a failure-only attempt here. No
-- caller can open such an attempt or supply an actor, body, outcome or time.
create function weft.plugin_fact(p_target uuid, p_event text, p_person uuid, p_identity text[])
  returns void language plpgsql volatile set search_path = ''
  as $$
  declare
    call_id uuid := pg_catalog.gen_random_uuid();
    action text := 'core.plugin.' || p_event;
    actor_kind text := case when p_person is null then 'system' else 'user' end;
    actor_name text := coalesce(p_person::text, 'plugin_retention');
    via text := case when p_person is null then 'cli' else 'web' end;
    attempt weft.action_attempts%rowtype;
    outcome text := case when p_identity is null then 'failed' else 'succeeded' end;
  begin
    if p_identity is null then
      if p_person is null or p_person is distinct from weft.require_open_session() then
        raise exception 'a plugin refusal needs the proved person' using errcode = '42501';
      end if;
      perform weft.audit_registered(actor_kind, actor_name, action, 1, 'plugin', p_target);
      insert into weft.action_attempts
        (company_id, id, actor_kind, actor_name, via, action_id, action_version,
         target_kind, target_id, state, lease_owner, lease_expires_at)
      values (weft.require_company(), call_id, actor_kind, actor_name, via, action, 1,
              'plugin', p_target, 'pending', 'plugin_lifecycle', pg_catalog.clock_timestamp());
    else
      perform weft.open_action_attempt(call_id, actor_kind, actor_name, via, action, 1,
                                       'plugin', p_target, 'plugin_lifecycle', 60);
      if p_person is null then
        select a.* into strict attempt from weft.action_attempts a where a.id = call_id;
        perform weft.team_effect_begin(attempt);
      else
        perform weft.team_effect(call_id, action, 'plugin', p_target);
      end if;
      update weft.team_effects set previous = p_identity where id = call_id;
    end if;
    perform weft.write_action_fact(call_id, outcome, actor_kind, actor_name, via,
                                  action, 1, 'plugin', p_target,
                                  case when p_identity is not null then
                                    pg_catalog.jsonb_build_object('previous', p_identity)
                                  end);
    perform weft.close_attempt_row(call_id);
  end
  $$;
revoke all on function weft.plugin_fact(uuid, text, uuid, text[]) from public;

create function weft.plugin_identity(p_plugin weft.plugins) returns text[]
  language sql stable set search_path = ''
  as $$
    select array[p_plugin.plugin_id, p_plugin.manifest->>'version', p_plugin.manifest->>'publisher']
  $$;
revoke all on function weft.plugin_identity(weft.plugins) from public;

create function weft.plugin_purge(p_plugin weft.plugins, p_person uuid) returns void
  language plpgsql volatile set search_path = ''
  as $$
  begin
    delete from weft.plugins
     where company_id = p_plugin.company_id and id = p_plugin.id
       and state = 'uninstalled_retained' and retain_until < pg_catalog.statement_timestamp();
    if found then
      perform weft.plugin_fact(p_plugin.id, 'purged', p_person, weft.plugin_identity(p_plugin));
    end if;
  end
  $$;
revoke all on function weft.plugin_purge(weft.plugins, uuid) from public;

-- Defensive storage profile for the normalized projections consumed by the
-- host. S25 handles JSON parsing, semantic rules and stable manifest issues.
create function weft.plugin_card_shape(p_card jsonb) returns boolean
  language plpgsql immutable set search_path = ''
  as $$
  declare
    entries jsonb;
    entry jsonb;
    spec record;
    field text;
  begin
    if pg_catalog.jsonb_typeof(p_card) is distinct from 'object'
       or p_card->'format' is distinct from '2'::jsonb
       or pg_catalog.jsonb_typeof(p_card->'id') is distinct from 'string'
       or pg_catalog.octet_length(p_card->>'id') > 120
       or p_card->>'id' !~ '^[a-z]{2,63}(\.[a-z]([a-z0-9]|-(?=[a-z0-9])){0,62}){2,}$'
       or pg_catalog.jsonb_typeof(p_card->'version') is distinct from 'string'
       or p_card->>'version' !~ '^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$'
       or pg_catalog.jsonb_typeof(p_card->'publisher') is distinct from 'string'
       or p_card->>'publisher' !~ '^[a-z][a-z0-9-]{0,62}$'
       or pg_catalog.jsonb_typeof(p_card->'events') is distinct from 'object'
       or pg_catalog.jsonb_typeof(p_card->'data') is distinct from 'object'
       or pg_catalog.jsonb_typeof(p_card#>'{data,adds}') is distinct from 'object' then
      return false;
    end if;
    for spec in
      select * from (values
        ('{ui}', '{kind,slot,view}', '{}', '{}'),
        ('{actions}', '{id,risk}', '{effects,calls}', '{version}'),
        ('{jobs}', '{id,schedule,timezone,misfire}', '{}', '{}'),
        ('{events,emits}', '{id}', '{fields}', '{version}'),
        ('{events,subscribes}', '{id}', '{fields}', '{version}'),
        ('{data,grants}', '{resource,op}', '{}', '{}'),
        ('{data,search}', null, '{}', '{}'),
        ('{data,adds,recordTypes}', null, '{}', '{}'),
        ('{data,adds,lineKinds}', '{key,schema}', '{}', '{}')
      ) as s(path, strings, arrays, numbers)
    loop
      entries := p_card #> spec.path::text[];
      if pg_catalog.jsonb_typeof(entries) is distinct from 'array' then return false; end if;
      for entry in select pg_catalog.jsonb_array_elements(entries) loop
        if spec.strings is null then
          if pg_catalog.jsonb_typeof(entry) <> 'string' then return false; end if;
          continue;
        end if;
        if pg_catalog.jsonb_typeof(entry) <> 'object' then return false; end if;
        foreach field in array spec.strings::text[] loop
          if pg_catalog.jsonb_typeof(entry->field) is distinct from 'string' then return false; end if;
        end loop;
        foreach field in array spec.numbers::text[] loop
          if pg_catalog.jsonb_typeof(entry->field) is distinct from 'number'
             or entry->>field !~ '^[1-9][0-9]{0,9}$' then return false; end if;
          if (entry->>field)::numeric > 2147483647 then return false; end if;
        end loop;
        if spec.path = '{ui}' and (entry->>'kind' <> 'declarative'
           or (entry ? 'lineKind' and pg_catalog.jsonb_typeof(entry->'lineKind') <> 'string')) then
          return false;
        end if;
        if spec.path = '{data,adds,lineKinds}' and entry ? 'printable'
           and pg_catalog.jsonb_typeof(entry->'printable') <> 'boolean' then return false; end if;
        if spec.path = '{data,grants}' then
          if entry ? 'fields' then spec.arrays := '{fields}';
          elsif entry->>'scope' is distinct from 'own_plugin' then return false;
          else spec.arrays := '{}';
          end if;
        end if;
        foreach field in array spec.arrays::text[] loop
          if pg_catalog.jsonb_typeof(entry->field) is distinct from 'array' then return false; end if;
          if exists (select from pg_catalog.jsonb_array_elements(entry->field) e
                      where pg_catalog.jsonb_typeof(e) <> 'string') then return false; end if;
        end loop;
      end loop;
    end loop;
    return true;
  end
  $$;
revoke all on function weft.plugin_card_shape(jsonb) from public;

-- The team lock orders management changes and role revocation. The row lock
-- also orders job insertion and the retention worker.
create function weft.plugin_transition(p_operation text, p_plugin_id text, p_manifest jsonb)
  returns text language plpgsql volatile set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid;
    plugin weft.plugins%rowtype;
    event text;
    refusal text;
    requested text := case p_operation when 'install' then 'installed' when 'enable' then 'enabled'
                       when 'disable' then 'disabled' when 'uninstall' then 'uninstalled' end;
  begin
    if requested is null or p_plugin_id is null or pg_catalog.octet_length(p_plugin_id) > 120 then
      return 'invalid';
    end if;
    perform weft.lock_team(company);
    person := weft.require_open_session();
    if not weft.can_manage_plugins(person) then
      perform weft.plugin_fact(pg_catalog.gen_random_uuid(), requested, person, null);
      return 'denied';
    end if;
    select p.* into plugin from weft.plugins p
      where p.company_id = company and p.plugin_id = p_plugin_id for update;

    if p_operation = 'install' then
      if plugin.state = 'uninstalled_retained' and plugin.retain_until < pg_catalog.statement_timestamp() then
        perform weft.plugin_purge(plugin, person);
        plugin := null;
      end if;
      if plugin.id is null then
        insert into weft.plugins (company_id, plugin_id, manifest, state)
          values (company, p_plugin_id, p_manifest, 'enabled') returning * into plugin;
        event := 'installed';
      elsif plugin.manifest->>'publisher' is distinct from p_manifest->>'publisher' then
        refusal := 'publisher_mismatch';
      elsif plugin.state = 'uninstalled_retained' then
        update weft.plugins set state = 'enabled', retain_until = null, manifest = p_manifest
          where id = plugin.id returning * into plugin;
        event := 'restored';
      elsif plugin.manifest is distinct from p_manifest then
        refusal := 'install_conflict';
      elsif plugin.state = 'enabled' then
        return 'unchanged';
      else
        update weft.plugins set state = 'enabled' where id = plugin.id returning * into plugin;
        event := 'enabled';
      end if;
    elsif plugin.id is null then
      refusal := 'missing';
    elsif plugin.state = 'uninstalled_retained' then
      if p_operation = 'uninstall' then return 'unchanged'; end if;
      refusal := 'invalid_transition';
    elsif p_operation = 'enable' then
      if plugin.state = 'enabled' then return 'unchanged'; end if;
      update weft.plugins set state = 'enabled' where id = plugin.id returning * into plugin;
      event := 'enabled';
    elsif p_operation = 'disable' and plugin.state = 'disabled' then
      return 'unchanged';
    else
      update weft.plugin_jobs set state = 'cancelled'
        where company_id = company and weft.plugin_jobs.plugin = plugin.id and state = 'queued';
      if p_operation = 'disable' then
        update weft.plugins set state = 'disabled' where id = plugin.id returning * into plugin;
        event := 'disabled';
      else
        update weft.plugins set state = 'uninstalled_retained',
            retain_until = pg_catalog.statement_timestamp() + interval '720 hours'
          where id = plugin.id returning * into plugin;
        event := 'uninstalled';
      end if;
    end if;
    if refusal is not null then
      perform weft.plugin_fact(coalesce(plugin.id, pg_catalog.gen_random_uuid()), requested, person, null);
      return refusal;
    end if;
    perform weft.plugin_fact(plugin.id, event, person, weft.plugin_identity(plugin));
    return event;
  end
  $$;
revoke all on function weft.plugin_transition(text, text, jsonb) from public;

create function weft.plugin_install(p_card text) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    card jsonb;
  begin
    perform weft.require_full_person();
    if p_card is null or pg_catalog.octet_length(p_card) > 131072 then return 'invalid'; end if;
    begin
      card := p_card::jsonb;
    exception when data_exception then
      return 'invalid';
    end;
    if not weft.plugin_card_shape(card) then return 'invalid'; end if;
    return weft.plugin_transition('install', card->>'id', card);
  end
  $$;
revoke all on function weft.plugin_install(text) from public;

create function weft.plugin_change(p_operation text, p_plugin_id text) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    if p_operation is null or p_operation not in ('enable', 'disable', 'uninstall') then
      return 'invalid';
    end if;
    return weft.plugin_transition(p_operation, p_plugin_id, null);
  end
  $$;
revoke all on function weft.plugin_change(text, text) from public;

-- Management view. Retained installations whose deadline has passed cannot
-- be restored and need not be shown while a bounded sweep catches up.
create function weft.plugins_for()
  returns table (plugin_id text, version text, publisher text, state text, retain_until timestamptz)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.can_manage_plugins(weft.require_full_person()) then
      raise exception 'plugin management right required' using errcode = '42501';
    end if;
    return query
      select p.plugin_id, p.manifest->>'version', p.manifest->>'publisher', p.state, p.retain_until
        from weft.plugins p
       where p.state <> 'uninstalled_retained' or p.retain_until >= pg_catalog.statement_timestamp()
       order by p.plugin_id;
  end
  $$;
revoke all on function weft.plugins_for() from public;

-- Shared gate for declarations. Plugins add neither views nor routines to
-- the business schema. Every consumer asks for its own projection.
create function weft.plugin_declarations(p_plugin_id text, p_surface text) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid := weft.require_full_person();
    result jsonb;
  begin
    if not exists (select from weft.user_roles r where r.user_id = person) then
      return null;
    end if;
    select case p_surface
      when 'ui' then p.manifest->'ui'
      when 'actions' then p.manifest->'actions'
      when 'jobs' then p.manifest->'jobs'
      when 'search' then p.manifest#>'{data,search}'
      when 'events' then p.manifest->'events'
    end into result
    from weft.plugins p where p.plugin_id = p_plugin_id and p.state = 'enabled';
    return result;
  end
  $$;
revoke all on function weft.plugin_declarations(text, text) from public;

-- The management API stores data for a type the active card declares. This
-- narrow store never reads core CRM records or grants a plugin access.
create function weft.plugin_data_put(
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
      on conflict (company_id, plugin, resource, record_key) do update
        set label = excluded.label, value = excluded.value;
    return 'saved';
  end
  $$;
revoke all on function weft.plugin_data_put(text, text, text, text, jsonb) from public;

create function weft.plugin_search(p_plugin_id text, p_prefix text)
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
         and (p.manifest#>'{data,search}') operator(pg_catalog.?) d.resource
         and pg_catalog.starts_with(pg_catalog.lower(d.label), pg_catalog.lower(p_prefix))
       order by d.resource, d.record_key
       limit 50;
  end
  $$;
revoke all on function weft.plugin_search(text, text) from public;

-- Jobs are declarative intents with no handler in S26. The enqueue and
-- deactivate paths lock the same installation, including just-queued intents.
create function weft.plugin_job_queue(p_plugin_id text, p_job_key text) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    plugin weft.plugins%rowtype;
  begin
    select p.* into plugin from weft.plugins p where p.plugin_id = p_plugin_id for update;
    if plugin.state is distinct from 'enabled'
       or not coalesce((plugin.manifest->'jobs') operator(pg_catalog.@>)
                 pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('id', p_job_key)), false) then
      return 'missing';
    end if;
    insert into weft.plugin_jobs (company_id, plugin, job_key)
      values (plugin.company_id, plugin.id, p_job_key) on conflict do nothing;
    if found then return 'queued'; end if;
    return 'unchanged';
  end
  $$;
revoke all on function weft.plugin_job_queue(text, text) from public;

create function weft.sweep_plugins() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    plugin weft.plugins%rowtype;
    removed integer := 0;
  begin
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
