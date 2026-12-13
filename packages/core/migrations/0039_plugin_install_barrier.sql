-- SPDX-License-Identifier: AGPL-3.0-only
-- Official code plugins must not become enabled while the host barrier refuses.
-- SQL cannot see the report, so install takes an explicit enable flag. The
-- three-argument transition and the one-argument install keep today's enabling
-- behaviour by passing true. A false flag inserts, restores and re-uploads as
-- disabled, and turns an already enabled match off.
create function weft.plugin_transition(
  p_operation text, p_plugin_id text, p_manifest jsonb, p_enable boolean
) returns text language plpgsql volatile set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid;
    plugin weft.plugins%rowtype;
    event text;
    refusal text;
    requested text := case p_operation when 'install' then 'installed' when 'enable' then 'enabled'
                       when 'disable' then 'disabled' when 'uninstall' then 'uninstalled' end;
    next_state text := case when p_enable then 'enabled' else 'disabled' end;
  begin
    if requested is null or p_plugin_id is null or pg_catalog.octet_length(p_plugin_id) > 120
       or (p_operation = 'install' and p_enable is null) then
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
          values (company, p_plugin_id, p_manifest, next_state) returning * into plugin;
        event := 'installed';
      elsif plugin.manifest->>'publisher' is distinct from p_manifest->>'publisher' then
        refusal := 'publisher_mismatch';
      elsif plugin.state = 'uninstalled_retained' then
        update weft.plugins set state = next_state, retain_until = null, manifest = p_manifest
          where id = plugin.id returning * into plugin;
        event := 'restored';
      elsif plugin.manifest is distinct from p_manifest then
        refusal := 'install_conflict';
      elsif plugin.state = 'enabled' and p_enable then
        return 'unchanged';
      elsif plugin.state = 'disabled' and not p_enable then
        return 'unchanged';
      elsif plugin.state = 'enabled' then
        update weft.plugin_jobs set state = 'cancelled'
          where company_id = company and weft.plugin_jobs.plugin = plugin.id and state = 'queued';
        update weft.plugins set state = 'disabled' where id = plugin.id returning * into plugin;
        event := 'disabled';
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
revoke all on function weft.plugin_transition(text, text, jsonb, boolean) from public;

create or replace function weft.plugin_transition(p_operation text, p_plugin_id text, p_manifest jsonb)
  returns text language plpgsql volatile set search_path = ''
  as $$
  begin
    return weft.plugin_transition(p_operation, p_plugin_id, p_manifest, true);
  end
  $$;

create function weft.plugin_install(p_card text, p_enable boolean) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    card jsonb;
  begin
    perform weft.require_full_person();
    if p_card is null or pg_catalog.octet_length(p_card) > 131072 or p_enable is null then
      return 'invalid';
    end if;
    begin
      card := p_card::jsonb;
    exception when data_exception then
      return 'invalid';
    end;
    if not weft.plugin_card_shape(card) then return 'invalid'; end if;
    return weft.plugin_transition('install', card->>'id', card, p_enable);
  end
  $$;
revoke all on function weft.plugin_install(text, boolean) from public;
grant execute on function weft.plugin_install(text, boolean) to weft_business;

create or replace function weft.plugin_install(p_card text) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    return weft.plugin_install(p_card, true);
  end
  $$;
