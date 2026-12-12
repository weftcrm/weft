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

-- Lifecycle facts use the S04 log. Identity metadata survives the installation
-- as an audit body on the same retention schedule as its fact.
create function weft.plugin_audit(
  p_plugin weft.plugins, p_event text, p_person uuid, p_now timestamptz
) returns void
  language plpgsql volatile set search_path = ''
  as $$
  declare
    fact uuid := pg_catalog.gen_random_uuid();
  begin
    insert into weft.audit_facts
      (company_id, id, occurred_at, outcome, actor_kind, actor_name, via,
       action_id, action_version, target_kind, target_id)
    values
      (p_plugin.company_id, fact, p_now, 'succeeded',
       case when p_person is null then 'system' else 'user' end,
       coalesce(p_person::text, 'plugin_retention'),
       case when p_person is null then 'cli' else 'web' end,
       'core.plugin.' || p_event, 1, 'plugin', p_plugin.id);
    insert into weft.audit_content (company_id, fact_id, body, created_at, expires_at)
    values (p_plugin.company_id, fact,
            pg_catalog.jsonb_build_object('id', p_plugin.plugin_id,
              'version', p_plugin.manifest->>'version', 'publisher', p_plugin.manifest->>'publisher'),
            p_now, ((p_now at time zone 'UTC') + interval '12 months') at time zone 'UTC');
  end
  $$;
revoke all on function weft.plugin_audit(weft.plugins, text, uuid, timestamptz) from public;

create function weft.plugin_purge(p_plugin weft.plugins, p_now timestamptz) returns void
  language plpgsql volatile set search_path = ''
  as $$
  begin
    delete from weft.plugins
     where company_id = p_plugin.company_id and id = p_plugin.id
       and state = 'uninstalled_retained' and retain_until < p_now;
    if found then
      perform weft.plugin_audit(p_plugin, 'purged', null, p_now);
    end if;
  end
  $$;
revoke all on function weft.plugin_purge(weft.plugins, timestamptz) from public;

-- The caller of this private transition already holds the team lock. Row locks
-- also serialize against queued intents and the retention sweep.
create function weft.plugin_transition(
  p_operation text, p_plugin_id text, p_manifest jsonb, p_person uuid, p_now timestamptz
) returns text
  language plpgsql volatile set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    plugin weft.plugins%rowtype;
    event text;
  begin
    if p_now is null or not pg_catalog.isfinite(p_now)
       or p_plugin_id is null or pg_catalog.octet_length(p_plugin_id) > 120 then
      return 'invalid';
    end if;
    select p.* into plugin from weft.plugins p
      where p.company_id = company and p.plugin_id = p_plugin_id for update;

    if p_operation = 'install' then
      if plugin.state = 'uninstalled_retained' and plugin.retain_until < p_now then
        perform weft.plugin_purge(plugin, p_now);
        plugin := null;
      end if;
      if plugin.id is null then
        insert into weft.plugins (company_id, plugin_id, manifest, state)
          values (company, p_plugin_id, p_manifest, 'enabled') returning * into plugin;
        event := 'installed';
      elsif plugin.manifest->>'publisher' is distinct from p_manifest->>'publisher' then
        return 'publisher_mismatch';
      elsif plugin.state = 'uninstalled_retained' then
        update weft.plugins set state = 'enabled', retain_until = null, manifest = p_manifest
          where id = plugin.id returning * into plugin;
        event := 'restored';
      elsif plugin.manifest is distinct from p_manifest then
        return 'install_conflict';
      elsif plugin.state = 'enabled' then
        return 'unchanged';
      else
        update weft.plugins set state = 'enabled' where id = plugin.id returning * into plugin;
        event := 'enabled';
      end if;
    elsif p_operation in ('disable', 'uninstall') then
      if plugin.id is null then
        return 'missing';
      elsif plugin.state = 'uninstalled_retained' then
        if p_operation = 'uninstall' then return 'unchanged'; end if;
        return 'invalid_transition';
      elsif p_operation = 'disable' and plugin.state = 'disabled' then
        return 'unchanged';
      end if;
      update weft.plugin_jobs set state = 'cancelled'
        where company_id = company and weft.plugin_jobs.plugin = plugin.id and state = 'queued';
      if p_operation = 'disable' then
        update weft.plugins set state = 'disabled' where id = plugin.id returning * into plugin;
        event := 'disabled';
      else
        update weft.plugins set state = 'uninstalled_retained', retain_until = p_now + interval '720 hours'
          where id = plugin.id returning * into plugin;
        event := 'uninstalled';
      end if;
    else
      return 'invalid';
    end if;
    perform weft.plugin_audit(plugin, event, p_person, p_now);
    return event;
  end
  $$;
revoke all on function weft.plugin_transition(text, text, jsonb, uuid, timestamptz) from public;

-- Only the trusted application connection that runs the S25 validator may
-- submit a card. It still has to prove an open session with the S03 bundle.
create function weft.plugin_install(
  p_session text, p_actor uuid, p_card text, p_now timestamptz
) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid;
    card jsonb;
  begin
    if weft.prove_session(p_session) is distinct from p_actor then
      raise exception 'the session does not match the installer' using errcode = '42501';
    end if;
    person := weft.plugin_manager();
    if p_card is null or pg_catalog.octet_length(p_card) > 131072 then
      return 'invalid';
    end if;
    begin
      card := p_card::jsonb;
    exception when data_exception then
      return 'invalid';
    end;
    -- The wire envelope only. The validator owns the manifest v2 rules.
    if pg_catalog.jsonb_typeof(card) is distinct from 'object'
       or card->'format' is distinct from '2'::jsonb
       or pg_catalog.jsonb_typeof(card->'id') is distinct from 'string'
       or pg_catalog.jsonb_typeof(card->'version') is distinct from 'string'
       or pg_catalog.jsonb_typeof(card->'publisher') is distinct from 'string' then
      return 'invalid';
    end if;
    return weft.plugin_transition('install', card->>'id', card, person, p_now);
  end
  $$;
revoke all on function weft.plugin_install(text, uuid, text, timestamptz) from public;

create function weft.plugin_change(p_operation text, p_plugin_id text, p_now timestamptz)
  returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid := weft.plugin_manager();
  begin
    if p_operation is null or p_operation not in ('disable', 'uninstall') then
      return 'invalid';
    end if;
    return weft.plugin_transition(p_operation, p_plugin_id, null, person, p_now);
  end
  $$;
revoke all on function weft.plugin_change(text, text, timestamptz) from public;

-- Management view. Retained installations whose deadline has passed cannot
-- be restored and need not be shown while a bounded sweep catches up.
create function weft.plugins_for(p_now timestamptz)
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
       where p.state <> 'uninstalled_retained' or p.retain_until >= p_now
       order by p.plugin_id;
  end
  $$;
revoke all on function weft.plugins_for(timestamptz) from public;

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

create function weft.sweep_plugins(p_now timestamptz) returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    plugin weft.plugins%rowtype;
    removed integer := 0;
  begin
    if p_now is null or not pg_catalog.isfinite(p_now) then return 0; end if;
    for plugin in
      select p.* from weft.plugins p
       where p.company_id = weft.require_company()
         and p.state = 'uninstalled_retained' and p.retain_until < p_now
       order by p.retain_until, p.id limit 100 for update skip locked
    loop
      perform weft.plugin_purge(plugin, p_now);
      removed := removed + 1;
    end loop;
    return removed;
  end
  $$;
revoke all on function weft.sweep_plugins(timestamptz) from public;
