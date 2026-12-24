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

-- Somebody else may change a price between the look of a person and their press. The transaction that
-- saves asks here first, under the lock that every change of the catalogue takes: the price is still
-- the one that the person saw, or there is still none when p_amount is null.
create function weft.price_seen(p_price uuid,p_list uuid,p_variant uuid,p_amount bigint,p_withdrawn boolean,p_kind text)
returns void language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.require_web_credential();
  perform weft.lock_team(weft.require_company());
  perform from weft.prices p where (p.id=p_price or p.price_list_id=p_list and p.variant_id=p_variant)
    and (p_amount is null or p.amount_minor=p_amount and (p.withdrawn_at is not null)=p_withdrawn
      and p.line_kind is not distinct from p_kind);
  if found=(p_amount is null) then perform weft.line_refuse('{"problem":"price_changed"}'); end if;
end $$;
revoke all on function weft.price_seen(uuid,uuid,uuid,bigint,boolean,text) from public;
grant execute on function weft.price_seen(uuid,uuid,uuid,bigint,boolean,text) to weft_business;
