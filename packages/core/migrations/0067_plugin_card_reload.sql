-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep oversized cards in the result but never send their payload to the host.
-- The size flag distinguishes a withheld payload from a malformed JSON value.
create function weft.plugin_cards_for_reload(p_plugin_id text, p_slot text, p_known_slots text[])
  returns table (plugin_id text, manifest jsonb, too_large boolean)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid := weft.require_full_person();
  begin
    if p_slot is null and p_plugin_id is null then
      -- Reuse the manager-only gate and retention policy of the settings list.
      return query
        select p.plugin_id, case when size.bytes <= 131072 then p.manifest end, size.bytes > 131072
          from weft.plugins_for() listed join weft.plugins p on p.plugin_id = listed.plugin_id
          cross join lateral (select pg_catalog.octet_length(p.manifest::text) as bytes) size;
      return;
    end if;

    if not exists (select from weft.user_roles r where r.user_id = person) then return; end if;
    if p_slot is not null and p_plugin_id is null then
      return query
        with candidates as (
          select p.plugin_id, case when size.bytes <= 131072 then p.manifest end as manifest,
                 size.bytes > 131072 as too_large,
                 -- Diagnostics must not consume the existing eight view candidates.
                 row_number() over (partition by routing.visible order by p.plugin_id collate "C") as n
            from weft.plugins p
            cross join lateral (select pg_catalog.octet_length(p.manifest::text) as bytes) size
            cross join lateral (
              select coalesce(bool_or(v.value->>'slot' = p_slot and v.value ? 'content'
                                      and not v.value ? 'lineKind'), false) as visible,
                     bool_or(v.value->>'slot' = p_slot
                             or not coalesce((v.value->>'slot') = any(p_known_slots), false)) as inspect
                from pg_catalog.jsonb_array_elements(
                  case when size.bytes <= 131072 and pg_catalog.jsonb_typeof(p.manifest->'ui') = 'array'
                       then p.manifest->'ui' else '[]'::jsonb end
                ) v(value)
            ) routing
           where p.state = 'enabled'
             and (size.bytes > 131072 or routing.inspect
                  or pg_catalog.jsonb_typeof(p.manifest->'ui') <> 'array')
        )
        select c.plugin_id, c.manifest, c.too_large
          from candidates c where c.n <= 8 order by c.plugin_id collate "C";
    elsif p_plugin_id is not null and p_slot is null then
      return query
        select p.plugin_id, case when size.bytes <= 131072 then p.manifest end, size.bytes > 131072
          from weft.plugins p
          cross join lateral (select pg_catalog.octet_length(p.manifest::text) as bytes) size
         where p.plugin_id = p_plugin_id and p.state = 'enabled';
    end if;
  end
  $$;
revoke all on function weft.plugin_cards_for_reload(text, text, text[]) from public;
grant execute on function weft.plugin_cards_for_reload(text, text, text[]) to weft_business;
