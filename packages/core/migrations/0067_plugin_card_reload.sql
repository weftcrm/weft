-- SPDX-License-Identifier: AGPL-3.0-only
-- Fetch the complete declaration from the same snapshot as the existing viewer
-- gate. The host must validate it before exposing a specific surface.
create function weft.plugin_cards_for_reload(p_plugin_id text, p_slot text)
  returns table (plugin_id text, manifest jsonb)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid := weft.require_full_person();
  begin
    if not exists (select from weft.user_roles r where r.user_id = person) then return; end if;
    if p_slot is not null and p_plugin_id is null then
      return query
        select p.plugin_id, p.manifest
          from weft.plugins p
         where p.state = 'enabled'
           -- JSONB adds separator spaces; allow twice the 64 KiB wire limit.
           and pg_catalog.octet_length(p.manifest::text) <= 131072
           and exists (
             select from pg_catalog.jsonb_array_elements(
               case when pg_catalog.jsonb_typeof(p.manifest->'ui') = 'array'
                    then p.manifest->'ui' else '[]'::jsonb end
             ) v(value)
             where v.value->>'slot' = p_slot and v.value ? 'content' and not v.value ? 'lineKind'
           )
         order by p.plugin_id collate "C"
         limit 8;
    elsif p_plugin_id is not null and p_slot is null then
      return query
        select p.plugin_id, p.manifest
          from weft.plugins p
         where p.plugin_id = p_plugin_id and p.state = 'enabled'
           and pg_catalog.octet_length(p.manifest::text) <= 131072;
    end if;
  end
  $$;
revoke all on function weft.plugin_cards_for_reload(text, text) from public;
grant execute on function weft.plugin_cards_for_reload(text, text) to weft_business;
