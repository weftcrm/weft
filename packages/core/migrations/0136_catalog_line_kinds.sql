-- SPDX-License-Identifier: AGPL-3.0-only
-- The page of the price lists names the article of each price in the words of the signed card, and
-- offers the articles that a price can be for. Only the fields that name an article leave here.
create function weft.catalog_line_kinds() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not weft.catalog_can_read() then return '[]'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('key',k.key,'name',r.rules->'name','item',
      (select jsonb_agg(f.value order by f.n) from jsonb_array_elements(r.rules->'fields') with ordinality f(value,n)
        where r.rules->'item' ? (f.value->>'key'))) order by k.key),'[]')
    -- Without rules, because its plugin is off or damaged, a kind has no name and no fields.
    from weft.quote_line_kinds k cross join lateral (select weft.line_rules(k.key) as rules) r where k.checked);
end $$;
revoke all on function weft.catalog_line_kinds() from public;
grant execute on function weft.catalog_line_kinds() to weft_business;
