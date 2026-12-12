-- SPDX-License-Identifier: AGPL-3.0-only
-- Discover installed declarations for a core slot. Use the same proved-session
-- and lifecycle gate as a lookup by plugin id. This surface returns static UI
-- declarations only, with no plugin data or contact fields.
create function weft.plugin_slot(p_slot text, p_byte_limit integer)
  returns table (plugin_id text, declaration jsonb)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    perform weft.require_full_person();
    return query
      select p.plugin_id, entry.value
      from weft.plugins p
      cross join lateral (
        select v.value
        from pg_catalog.jsonb_array_elements(weft.plugin_declarations(p.plugin_id, 'ui')) v
        where v.value->>'slot' = p_slot and v.value ? 'content' and not v.value ? 'lineKind'
          and pg_catalog.octet_length(v.value::text) <= p_byte_limit
        limit 1
      ) entry
      where p.state = 'enabled'
      order by p.plugin_id collate "C"
      limit 8;
  end
  $$;
revoke all on function weft.plugin_slot(text, integer) from public;
grant execute on function weft.plugin_slot(text, integer) to weft_business;
