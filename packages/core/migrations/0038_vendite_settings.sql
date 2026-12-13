-- SPDX-License-Identifier: AGPL-3.0-only
-- Read one plugin record while the installation is enabled or disabled.
-- A disable keeps the row. The management bundle is required. An invalid key
-- answers null and does not raise.
create function weft.plugin_data_get(p_plugin_id text, p_resource text, p_key text)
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
       and d.resource = p_resource
       and d.record_key = p_key
       and d.company_id = weft.current_company_id();
    return result;
  end
  $$;
revoke all on function weft.plugin_data_get(text, text, text) from public;
grant execute on function weft.plugin_data_get(text, text, text) to weft_business;
