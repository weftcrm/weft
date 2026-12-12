-- SPDX-License-Identifier: AGPL-3.0-only
-- Refreshed by the migrator from the compiled release. Runtime roles cannot
-- write this allow-list, even when they can report a verdict.
create table weft_meta.official_plugins (
  plugin_id text not null,
  publisher text not null,
  primary key (plugin_id, publisher)
);

alter table weft.plugins add column integrity_failed boolean not null default false;

create function weft.clear_plugin_integrity_failure() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    if new.state = 'enabled' then new.integrity_failed := false; end if;
    return new;
  end
  $$;
revoke all on function weft.clear_plugin_integrity_failure() from public;
create trigger clear_plugin_integrity_failure before update of state on weft.plugins
  for each row execute function weft.clear_plugin_integrity_failure();

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.plugin.integrity_mismatch', 1, 'plugin', array['plugin_integrity'],
        'plugin', 'update', '{lifecycle}', false);

-- Keep the existing lifecycle lock and session proof through verification and
-- its eventual transition. An ordinary denial still enters the S26 writer.
create function weft.plugin_integrity_candidate(p_id text)
  returns table (allowed boolean, manifest jsonb)
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid;
  begin
    perform weft.lock_team(company);
    person := weft.require_full_person();
    if not weft.can_manage_plugins(person) then
      return query select false, null::jsonb;
      return;
    end if;
    return query select true, (
      select p.manifest from weft.plugins p
       where p.company_id = company and p.plugin_id = p_id
         and p.state in ('enabled', 'disabled')
    );
  end
  $$;
revoke all on function weft.plugin_integrity_candidate(text) from public;
grant execute on function weft.plugin_integrity_candidate(text) to weft_business;

create function weft.plugin_integrity_disable(p_id uuid) returns void
  language plpgsql volatile set search_path = ''
  as $$
  begin
    update weft.plugins set state = 'disabled', integrity_failed = true
      where id = p_id and state in ('enabled', 'disabled');
    if found then
      update weft.plugin_jobs set state = 'cancelled'
        where plugin = p_id and state = 'queued';
    end if;
  end
  $$;
revoke all on function weft.plugin_integrity_disable(uuid) from public;

create function weft.plugin_integrity_refuse(p_id text, p_publisher text, p_bad_package boolean) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid := weft.plugin_manager();
    target uuid;
  begin
    if not exists (
      select from weft_meta.official_plugins p where p.plugin_id = p_id and p.publisher = p_publisher
    ) then return 'missing'; end if;
    select p.id into target from weft.plugins p
      where p.plugin_id = p_id and p.manifest->>'publisher' = p_publisher
      for update;
    if p_bad_package is not true then
      perform weft.plugin_fact(coalesce(target, pg_catalog.gen_random_uuid()), 'installed', person, null);
      return 'install_conflict';
    end if;
    if target is not null then perform weft.plugin_integrity_disable(target); end if;
    perform weft.plugin_fact(coalesce(target, pg_catalog.gen_random_uuid()),
                             'integrity_mismatch', person, null);
    return 'integrity_mismatch';
  end
  $$;
revoke all on function weft.plugin_integrity_refuse(text, text, boolean) from public;
grant execute on function weft.plugin_integrity_refuse(text, text, boolean) to weft_business;

create function weft.plugin_integrity_live(p_id text, p_publisher text)
  returns table (manifest jsonb, revision uuid)
  language sql stable security definer set search_path = ''
  as $$
    select p.manifest, p.context_revision from weft.plugins p
     where p.plugin_id = p_id and p.manifest->>'publisher' = p_publisher and p.state = 'enabled'
       and exists (
         select from weft_meta.official_plugins r where r.plugin_id = p_id and r.publisher = p_publisher
       )
  $$;
revoke all on function weft.plugin_integrity_live(text, text) from public;
grant execute on function weft.plugin_integrity_live(text, text) to weft_jobs;

-- A load can be initiated by any viewer or by the dispatcher. Only the
-- trusted host records the verdict, conditional on the enablement it read.
create function weft.plugin_integrity_quarantine(p_id text, p_publisher text, p_revision uuid)
  returns void language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    target uuid;
  begin
    if not exists (
      select from weft_meta.official_plugins p where p.plugin_id = p_id and p.publisher = p_publisher
    ) then return; end if;
    perform weft.lock_team(weft.require_company());
    select p.id into target from weft.plugins p
      where p.plugin_id = p_id and p.manifest->>'publisher' = p_publisher
        and p.context_revision = p_revision and p.state = 'enabled' for update;
    if target is null then return; end if;
    perform weft.plugin_integrity_disable(target);
    perform weft.write_action_fact(pg_catalog.gen_random_uuid(), 'failed', 'system',
      'plugin_integrity', 'cli', 'core.plugin.integrity_mismatch', 1, 'plugin', target, null);
  end
  $$;
revoke all on function weft.plugin_integrity_quarantine(text, text, uuid) from public;
grant execute on function weft.plugin_integrity_quarantine(text, text, uuid)
  to weft_jobs;

create function weft.plugin_integrity_failures() returns setof text
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.can_manage_plugins(weft.require_full_person()) then
      raise exception 'plugin management right required' using errcode = '42501';
    end if;
    return query select p.plugin_id from weft.plugins p
      where p.integrity_failed and p.state = 'disabled';
  end
  $$;
revoke all on function weft.plugin_integrity_failures() from public;
grant execute on function weft.plugin_integrity_failures() to weft_business;
