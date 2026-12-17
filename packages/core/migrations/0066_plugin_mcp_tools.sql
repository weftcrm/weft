-- SPDX-License-Identifier: AGPL-3.0-only
-- Discovery binds the candidate to an enabled copy of the exact official card.
create function weft.assistant_plugin_installation(p_manifest jsonb) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare installed uuid;
begin
  if (weft.current_proof()).credential is distinct from 'assistant' then return null; end if;
  perform weft.require_full_person();
  select p.id into installed from weft.plugins p
    where p.company_id = weft.require_company() and p.plugin_id = 'com.weft.vendite'
      and p.state = 'enabled' and not p.integrity_failed and p.manifest = p_manifest;
  return installed;
end $$;
revoke all on function weft.assistant_plugin_installation(jsonb) from public;
grant execute on function weft.assistant_plugin_installation(jsonb) to weft_assistant;

-- Keep the existing quote and order list policies and projection. Bound the
-- rows before returning them. IDs in p_ids intersect the same visible set.
create function weft.assistant_plugin_sales_rows(
  p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_limit integer, p_ids uuid[]
) returns table (id uuid, projection jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare
  bound record;
  scope_company uuid := weft.require_company();
  resource text;
  fields text[];
  read_set jsonb;
begin
  if p_limit is null or p_limit not between 1 and 16 or cardinality(p_ids) > p_limit
    or p_version is distinct from 1 or p_action is null
    or p_action not in ('sales.quotes.list', 'sales.orders.list')
    or p_installation is distinct from weft.assistant_plugin_installation(p_manifest)
    or p_installation is null then return; end if;
  select * into bound from weft.assistant_plugin_read(p_installation,p_manifest,p_action,p_version,null,null);
  if not found then return; end if;
  if p_action = 'sales.quotes.list' then
    resource := 'sales.quote'; fields := array['id','contact_id','title','status'];
  else
    resource := 'sales.order'; fields := array['id','quote_id','contact_id','title','number','revision'];
  end if;
  read_set := jsonb_build_array(jsonb_build_object('resource',resource,'fields',to_jsonb(fields)));
  if not exists (select from jsonb_array_elements(p_manifest->'actions') a
    where a->>'id'=p_action and a->'version'=to_jsonb(p_version) and a->'mcp'->'read' @> read_set)
    or not (p_manifest->'data'->'grants') @> jsonb_build_array(
      jsonb_build_object('resource',resource,'op','read','fields',to_jsonb(fields))) then return; end if;

  if p_action = 'sales.quotes.list' then
    return query select q.id, jsonb_build_object('id',q.id,'contact_id',c.id,'title',q.title,'status',q.status)
      from weft.quotes q join weft.contacts c on c.company_id=q.company_id and c.id=q.contact_id
      where q.company_id=scope_company and c.merged_into is null
        and (p_ids is null or q.id=any(p_ids))
        and weft.grant_covers(bound.person,'quote','read','{title}',q.id,array[c.site_id],c.assignee)
      order by q.number_year,q.number_seq,q.revision,q.id limit p_limit;
  else
    return query select r.id, jsonb_build_object('id',r.id,'quote_id',q.id,'contact_id',c.id,
        'title',q.title,'number',r.number,'revision',r.revision)
      from weft.quotes q join weft.contacts c on c.company_id=q.company_id and c.id=q.contact_id
      cross join lateral (select o.id,o.number,o.revision from weft.order_revisions o
        where o.company_id=q.company_id and o.quote_id=q.id order by o.revision desc limit 1) r
      where q.company_id=scope_company and c.merged_into is null
        and (p_ids is null or r.id=any(p_ids))
        and weft.grant_covers(bound.person,'quote','read','{title,lines}',q.id,array[c.site_id],c.assignee)
      order by q.id limit p_limit;
  end if;
end $$;
revoke all on function weft.assistant_plugin_sales_rows(uuid,jsonb,text,integer,integer,uuid[]) from public;
grant execute on function weft.assistant_plugin_sales_rows(uuid,jsonb,text,integer,integer,uuid[]) to weft_assistant;
