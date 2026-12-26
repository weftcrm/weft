-- SPDX-License-Identifier: AGPL-3.0-only
-- A signed card names sizes and a group. Only the price list knows the rate.
create table weft.price_surcharges (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  price_list_id uuid not null,
  group_code text not null check (group_code ~ '^[a-z][a-z0-9_]{0,31}$'),
  name text not null check (weft.catalog_name(name) and not weft.line_unseen(name)),
  surcharge_bps integer not null check (surcharge_bps>=0),
  primary key(company_id,price_list_id,group_code),
  unique(company_id,id),
  foreign key(company_id,price_list_id) references weft.price_lists(company_id,id)
);
alter table weft.price_surcharges enable row level security;
alter table weft.price_surcharges force row level security;
create policy price_surcharges_tenant on weft.price_surcharges
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  values('core.catalog.surcharge_set',1,'catalog','{}',365,'catalog','update','{regime}',true);

create function weft.catalog_surcharges()
returns table(price_list_id uuid,group_code text,name text,surcharge_bps integer)
language sql stable security definer set search_path='' as $$
  select s.price_list_id,s.group_code,s.name,s.surcharge_bps from weft.price_surcharges s
    where weft.catalog_can_read() order by s.price_list_id,s.name,s.group_code
$$;

create function weft.catalog_surcharge_set(p_call uuid,p_list uuid,p_group text,p_name text,p_bps integer)
returns text[] language plpgsql security definer set search_path='' as $$
declare company uuid; kept text[];
begin
  if (weft.current_proof()).credential is distinct from 'web' then
    raise exception 'assistant_excluded' using errcode='42501'; end if;
  perform weft.lock_team(weft.require_company());
  if not weft.grant_covers(weft.require_full_person(),'catalog','update','{regime}',p_list,null,null)
    then raise exception 'Sales rules required' using errcode='42501'; end if;
  company:=weft.team_effect(p_call,'core.catalog.surcharge_set','catalog',p_list);
  if (p_group ~ '^[a-z][a-z0-9_]{0,31}$' and weft.catalog_name(p_name) and not weft.line_unseen(p_name)
      and p_bps>=0) is not true or not exists(select from weft.price_lists where id=p_list) then
    raise exception 'invalid surcharge' using errcode='22023'; end if;
  select array[p_group,s.name,s.surcharge_bps::text,p_name,p_bps::text] into kept
    from (select 1) x left join weft.price_surcharges s on s.price_list_id=p_list and s.group_code=p_group;
  insert into weft.price_surcharges(company_id,price_list_id,group_code,name,surcharge_bps)
    values(company,p_list,p_group,p_name,p_bps)
    on conflict(company_id,price_list_id,group_code) do update set name=p_name,surcharge_bps=p_bps;
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;
revoke all on function weft.catalog_surcharges(),weft.catalog_surcharge_set(uuid,uuid,text,text,integer) from public;
grant execute on function weft.catalog_surcharges() to weft_business,weft_assistant;
grant execute on function weft.catalog_surcharge_set(uuid,uuid,text,text,integer) to weft_business;

-- Check the bound before multiplying in bigint. A rate is not a discount and may exceed 100%.
create function weft.custom_unit(p_base bigint,p_bps integer) returns bigint
language plpgsql immutable strict set search_path='' as $$
begin
  if p_base::numeric*(10000::bigint+p_bps)>=9999999999995000 then
    perform weft.line_refuse('{"problem":"price_overflow"}'); end if;
  return weft.tax_div_half_up(p_base*(10000::bigint+p_bps),10000);
end $$;

alter table weft.quote_lines add column base_minor bigint, add column surcharge_bps integer,
  add column surcharge_group text, add column custom_size text,
  add constraint quote_custom_price check (
    num_nonnulls(base_minor,surcharge_bps,surcharge_group,custom_size)=0 or
    num_nonnulls(base_minor,surcharge_bps,surcharge_group,custom_size)=4 and price_id is not null
    and unit_minor is not null and base_minor>=0 and surcharge_bps>=0 and weft.quote_text(custom_size)
    and coalesce(list_minor,unit_minor)=weft.custom_unit(base_minor,surcharge_bps));
alter table weft.quote_line_facts add column base_minor bigint, add column surcharge_bps integer,
  add column surcharge_group text, add column custom_size text;
alter table weft.order_revisions add column base_minor bigint, add column surcharge_bps integer,
  add column surcharge_group text, add column custom_size text;

create function weft.custom_text(p_body text,p_size text,p_language text) returns text
language plpgsql immutable set search_path='' as $$
declare body text:=btrim(p_body)||case p_language when 'it' then ' · misura fuori serie '
  when 'en' then ' · custom size ' end||btrim(p_size);
begin
  if not weft.quote_text(p_body) or not weft.quote_text(p_size) or weft.line_unseen(p_size)
     or p_size !~ '[^[:space:]]' or not weft.quote_text(body) then
    perform weft.line_refuse('{"problem":"size_required"}'); end if;
  return body;
end $$;

-- Check the signed intervals before the general field bounds and the layout of parts.
-- Missing keys and values of the wrong type keep the ordinary field errors.
create function weft.custom_outside(rules jsonb,item jsonb) returns boolean
language sql immutable set search_path='' as $$
  select exists(select from jsonb_each(rules#>'{customSize,baseItem}') f
    where jsonb_typeof(item->f.key)='number' and not exists(
      select from jsonb_array_elements(f.value->'ranges') r
      where item->f.key between r->'min' and r->'max'))
$$;

-- In item order, so the text is independent of jsonb object key order. Round only the lookup key.
create function weft.custom_item(rules jsonb,item jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare field text; rule jsonb; actual integer; standard integer; sizes text[]:='{}'; base jsonb:=item;
begin
  for field in select jsonb_array_elements_text(rules->'item') loop
    rule:=rules#>array['customSize','baseItem',field];
    if rule is null then continue; end if;
    actual:=(item->>field)::integer;
    select min(n::integer) into standard from jsonb_array_elements_text(rule->'ceil') n
      where n::integer>=least(actual,(rule->>'cap')::integer);
    base:=jsonb_set(base,array[field],coalesce(to_jsonb(standard),'null'));
    sizes:=array_append(sizes,actual::text);
  end loop;
  return jsonb_build_object('base',base,'size',array_to_string(sizes,' × '),'group',rules#>>'{customSize,group}');
end $$;

create function weft.custom_rate(p_price uuid,p_group text) returns integer
language plpgsql stable set search_path='' as $$
declare bps integer;
begin
  select s.surcharge_bps into bps from weft.prices p join weft.price_surcharges s
    on s.company_id=p.company_id and s.price_list_id=p.price_list_id
    where p.id=p_price and s.group_code=p_group;
  if not found then perform weft.line_refuse('{"problem":"surcharge_missing"}'); end if;
  return bps;
end $$;
revoke all on function weft.custom_unit(bigint,integer),weft.custom_text(text,text,text),
  weft.custom_outside(jsonb,jsonb),weft.custom_item(jsonb,jsonb),weft.custom_rate(uuid,text) from public;

-- A discount, a completion, a customer price and a verbatim copy keep their original list price.
-- Check new snapshots independently of the caller, including writes outside the web functions.
create function weft.custom_price_guard() returns trigger
language plpgsql security definer set search_path='' as $$
declare origin weft.quote_lines; prior text:=current_setting('weft.company_id',true);
begin
  if new.base_minor is null and (tg_op='INSERT' or old.base_minor is null) then return new; end if;
  perform set_config('weft.company_id',new.company_id::text,true);
  if tg_op='UPDATE' then origin:=old;
  else
    select o.* into origin from weft.quotes q join weft.quote_lines o
      on o.quote_id=q.revision_of and o.position=new.position where q.id=new.quote_id;
    if (origin.body,origin.quantity,origin.unit_minor,origin.list_minor,origin.data)
      is distinct from (new.body,new.quantity,new.unit_minor,new.list_minor,new.data) then origin:=null; end if;
  end if;
  if origin.base_minor is not null then
    if (origin.company_id,origin.kind,origin.price_id,origin.base_minor,origin.surcharge_group,
        origin.surcharge_bps,origin.custom_size,origin.data-'parts',origin.vat_included)
      is distinct from (new.company_id,new.kind,new.price_id,new.base_minor,new.surcharge_group,
        new.surcharge_bps,new.custom_size,new.data-'parts',new.vat_included)
      or not new.checked and new.body is distinct from origin.body then
      perform weft.line_refuse('{"problem":"altered"}'); end if;
  elsif new.base_minor is not null then
    if not exists(select from weft.prices p join weft.price_lists b on b.id=p.price_list_id
        join weft.price_surcharges s on s.price_list_id=b.id and s.group_code=new.surcharge_group
        where p.id=new.price_id and p.withdrawn_at is null and p.amount_minor=new.base_minor
          and b.vat_included=new.vat_included and s.surcharge_bps=new.surcharge_bps)
      or new.checked and exists(select from weft.prices p where p.line_kind=new.kind
        and p.line_item=weft.line_check(weft.line_rules(new.kind),new.data)->'item')
      or not new.checked and (weft.line_unseen(new.custom_size) or new.custom_size !~ '[^[:space:]]'
        or not (right(new.body,length(' · misura fuori serie '||new.custom_size))=' · misura fuori serie '||new.custom_size
          or right(new.body,length(' · custom size '||new.custom_size))=' · custom size '||new.custom_size)) then
      perform weft.line_refuse('{"problem":"altered"}'); end if;
  end if;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  return new;
end $$;
revoke all on function weft.custom_price_guard() from public;
create trigger quote_line_custom before insert or update on weft.quote_lines
  for each row execute function weft.custom_price_guard();

CREATE OR REPLACE FUNCTION weft.line_offer(p_snap jsonb, p_total_discount integer,
  p_kind text, p_data jsonb,
  p_quantity integer,
  p_category text,
  p_discount integer, p_language text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $$
declare price record; rules jsonb:=weft.line_rules(p_kind); verdict jsonb:=weft.line_check(rules,p_data);
  m record; custom jsonb; extra jsonb:='{}'; bps integer; body text;
begin
  if verdict ? 'problem' then perform weft.line_refuse(verdict); end if;
  body:=verdict#>>array['text',p_language];
  if rules ? 'customSize' then
    custom:=weft.custom_item(rules,verdict->'item');
  end if;
  -- A withdrawn exact article still blocks the sale. Never silently substitute another price.
  select p.id,p.withdrawn_at,p.amount_minor,l.id as list,l.currency,l.vat_included,p.line_item into price
    from weft.prices p join weft.price_lists l on l.id=p.price_list_id and l.currency=p_snap->>'currency'
    where p.line_kind=p_kind and p.line_item in (verdict->'item',custom->'base')
    order by (p.line_item=verdict->'item') desc,p.withdrawn_at desc nulls first limit 1;
  if price.id is null then
    perform weft.line_refuse(jsonb_build_object('problem',case when custom is null then 'price_missing'
      else 'standard_missing' end)); end if;
  if price.withdrawn_at is not null then perform weft.line_refuse('{"problem":"price_withdrawn"}'); end if;
  if (p_quantity between 1 and 9999 and p_language in ('it','en')) is not true then
    raise exception 'a line needs a quantity and a language' using errcode='22023'; end if;
  if price.line_item<>verdict->'item' then
    bps:=weft.custom_rate(price.id,custom->>'group');
    extra:=jsonb_build_object('baseMinor',price.amount_minor::text,'surchargeBps',bps,
      'surchargeGroup',custom->>'group','customSize',custom->>'size');
    body:=weft.custom_text(body,custom->>'size',p_language);
    price.amount_minor:=weft.custom_unit(price.amount_minor,bps);
  end if;
  m:=weft.line_money(p_snap,p_total_discount,price.amount_minor,price.vat_included,p_category,p_discount,p_quantity,null);
  if m.rate is null then p_category:=null; end if;
  return extra||jsonb_strip_nulls(jsonb_build_object('priceId',price.id,'listId',price.list,'amountMinor',price.amount_minor::text,
    'currency',price.currency,'vatIncluded',price.vat_included,'category',p_category,'rateBps',m.rate,
    'quantity',p_quantity,'discountBps',p_discount,'quoteDiscountBps',p_total_discount,
    'text',body,'netMinor',m.net::text,'vatMinor',m.vat::text,'grossMinor',m.gross::text));
end $$;

CREATE OR REPLACE FUNCTION weft.quote_lines_problem(p_quote uuid, p_saving boolean DEFAULT false, p_line uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $$
declare l record; cards jsonb:='{}'; verdict jsonb; problem text; custom jsonb;
begin
  for l in select x.*,p.amount_minor,p.line_kind,p.line_item,p.withdrawn_at
      from weft.quotes q join weft.quote_lines x on x.company_id=q.company_id and x.quote_id=q.id and x.checked
      left join weft.prices p on p.company_id=x.company_id and p.id=x.price_id
      where q.id=p_quote and case when p_line is null then q.status='draft' else x.id=p_line end
      order by x.position loop
    if not cards ? l.kind then cards:=cards||jsonb_build_object(l.kind,weft.line_rules(l.kind)); end if;
    verdict:=weft.line_check(cards->l.kind,l.data);
    custom:=null;
    if not verdict ? 'problem' and cards->l.kind ? 'customSize' then
      custom:=weft.custom_item(cards->l.kind,verdict->'item');
    end if;
    problem:=case when l.data is null then 'proposal' when verdict ? 'problem' then verdict->>'problem'
      when l.base_minor is not null and (l.line_kind,l.line_item,l.surcharge_group,l.custom_size)
        is distinct from (l.kind,custom->'base',custom->>'group',custom->>'size') then 'article'
      when l.base_minor is null and (l.line_kind,l.line_item) is distinct from (l.kind,verdict->'item') then 'article'
      when p_line is not null and l.base_minor is null and (l.unit_minor is distinct from l.amount_minor
        or l.body not in (verdict#>>'{text,it}',verdict#>>'{text,en}')) then 'altered'
      when p_line is not null and l.base_minor is not null and
        (l.unit_minor is distinct from weft.custom_unit(l.base_minor,l.surcharge_bps)
        or l.body not in (weft.custom_text(verdict#>>'{text,it}',l.custom_size,'it'),
                          weft.custom_text(verdict#>>'{text,en}',l.custom_size,'en'))) then 'altered'
      when l.waiting is distinct from verdict->'waiting' or exists(select from jsonb_array_elements(l.waiting) w
        where strpos(l.body,w#>>'{text,it}')=0 and strpos(l.body,w#>>'{text,en}')=0) then 'altered'
      when p_line is not null and l.withdrawn_at is not null then 'price_withdrawn'
      when not p_saving and verdict ? 'open' then 'open' end;
    if problem='open' then verdict:=jsonb_build_object('part',nullif(verdict->'open','{}')); end if;
    if problem is not null then
      return verdict-'text'-'item'-'open'-'waiting'-'segments'||jsonb_build_object('problem',problem,'line',l.position);
    end if;
  end loop;
  return null;
end $$;

-- Extend the internal helper only. All the previous entry points still use its defaults.
drop function weft.quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint);
CREATE FUNCTION weft.quote_line_add_base(p_call uuid, p_line uuid, p_quote uuid,
  p_kind text, p_price uuid, p_body text,
  p_quantity integer,
  p_category text,
  p_discount integer, p_unit bigint DEFAULT NULL::bigint,
  p_included boolean DEFAULT NULL::boolean,
  p_less bigint DEFAULT NULL::bigint,
  p_custom jsonb DEFAULT NULL::jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
declare kept text[]; q weft.quotes; held boolean:=false; unit bigint; included boolean; listed bigint; m record;
  base bigint; bps integer; code text:=p_custom->>'group'; actual text:=btrim(p_custom->>'size');
begin
  if p_custom is not null then
    if p_price is null or code is null then perform weft.line_refuse('{"problem":"surcharge_missing"}'); end if;
    p_body:=weft.custom_text(p_body,actual,p_custom->>'language');
  end if;
  -- Asked before the new line, because a new line closes the link of the customer.
  if p_unit is not null then
    perform weft.lock_team(weft.require_company());
    select * into q from weft.quotes where id=p_quote for update;
    held:=weft.quote_with_customer(q);
  end if;
  kept:=weft.quote_line_insert(p_call,p_line,p_quote,p_kind,p_price,p_body,p_quantity);
  if held then raise exception 'the customer already has this quote' using errcode='P3942'; end if;
  if p_price is null and p_unit is null then
    if p_category is not null or p_discount is distinct from 0 or p_included is not null or p_less is not null then
      raise exception 'text has no tax or discount' using errcode='22023';
    end if;
    return kept;
  end if;
  select * into q from weft.quotes where id=p_quote;
  if p_price is null then
    if weft.line_unseen(p_body) then raise exception 'a free line is plain text' using errcode='22023'; end if;
    if p_discount is distinct from 0 or p_less is not null then raise exception 'a free line has no discount' using errcode='22023'; end if;
    unit:=p_unit; included:=p_included;
  else
    if not weft.catalog_can_read() then raise exception 'catalog read required' using errcode='42501'; end if;
    select p.amount_minor,l.vat_included into unit,included
      from weft.prices p join weft.price_lists l on l.company_id=p.company_id and l.id=p.price_list_id
      where p.id=p_price and l.currency=q.tax_snapshot->>'currency';
    if not found or p_included is not null then
      raise exception 'a line of the price list has the currency and the tax of its list' using errcode='22023'; end if;
    if p_custom is not null then
      base:=unit; bps:=weft.custom_rate(p_price,code); unit:=weft.custom_unit(base,bps);
    end if;
    if p_unit is not null then listed:=nullif(unit,p_unit); unit:=p_unit; end if;
  end if;
  if q.tax_snapshot->>'mode'='included_only' then
    p_category:=null;
    if p_price is null then included:=coalesce(included,true); end if;
  end if;
  m:=weft.line_money(q.tax_snapshot,q.discount_bps,unit,included,p_category,p_discount,p_quantity,p_less);
  update weft.quote_lines set unit_minor=unit,vat_included=included,category=p_category,rate_bps=m.rate,
    discount_bps=p_discount,net_minor=m.net,vat_minor=m.vat,gross_minor=m.gross,list_minor=listed,discount_minor=p_less,
    base_minor=base,surcharge_group=code,surcharge_bps=bps,custom_size=actual
    where id=p_line and quote_id=p_quote;
  update weft.quote_line_facts set category=p_category,discount_bps=p_discount,unit_minor=unit,list_minor=listed,discount_minor=p_less,
    base_minor=base,surcharge_group=code,surcharge_bps=bps,custom_size=actual
    where id=p_call and line_id=p_line;
  kept:=kept||array[p_category,p_discount::text,unit::text];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;
revoke all on function weft.quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint,jsonb) from public;

create function weft.quote_line_add_custom(p_call uuid,p_line uuid,p_quote uuid,p_kind text,p_price uuid,
  p_body text,p_quantity integer,p_category text,p_discount integer,p_unit bigint,p_less bigint,p_custom jsonb)
returns text[] language plpgsql security definer set search_path='' as $$
declare kept text[];
begin
  perform weft.require_web_credential();
  perform weft.lock_team(weft.require_company());
  perform weft.quote_open(p_quote);
  if p_custom is null then perform weft.line_refuse('{"problem":"size_required"}'); end if;
  kept:=weft.quote_line_add_base($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,null,$11,$12);
  if p_less is not null and weft.quote_payable(p_quote)=0 and
      p_less=(select l.unit_minor*l.quantity from weft.quote_lines l where l.id=p_line) then
    perform weft.line_refuse('{"problem":"total_zero"}'); end if;
  return kept;
end $$;
revoke all on function weft.quote_line_add_custom(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,bigint,jsonb) from public;
grant execute on function weft.quote_line_add_custom(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,bigint,jsonb) to weft_business;

CREATE OR REPLACE FUNCTION weft.quote_line_prices(p_quote uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $$
  select coalesce(jsonb_object_agg(x.line,jsonb_build_object(
      'list',case when weft.catalog_can_read() then x.listed::text end,'own',x.listed is not null,'checked',x.checked)
      ||case when x.bps is not null and weft.catalog_can_read() then
        jsonb_build_object('surchargeBps',x.bps,'currentBps',x.today) else '{}' end),'{}') from (
    select l.id::text as line,l.list_minor as listed,l.checked,l.surcharge_bps as bps,s.surcharge_bps as today
      from weft.quote_lines_for(p_quote) v join weft.quote_lines l on l.id=v.id
      left join weft.prices p on p.id=l.price_id
      left join weft.price_surcharges s on s.price_list_id=p.price_list_id and s.group_code=l.surcharge_group
      where l.checked or l.list_minor is not null or l.base_minor is not null
    union all
    select r.document#>>'{lines,-1,id}',r.list_minor,false,null,null from weft.order_revisions r
      where r.company_id=weft.require_company() and r.quote_id=p_quote and r.list_minor is not null
        and exists(select from weft.quote_lines_for(p_quote))) x
$$;

-- Keep the post-0176 bodies and their grants. Each edit must match exactly once.
do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('line_check',$x$  it:=rules#>>'{text,it}';$x$,
      $x$  if rules ? 'customSize' and weft.custom_outside(rules,plain) then
    return '{"problem":"size_outside"}'; end if;
  it:=rules#>>'{text,it}';$x$),
    ('catalog_line_kinds','jsonb_agg(f.value order by f.n)',
      $x$jsonb_agg(f.value||jsonb_strip_nulls(jsonb_build_object('ranges',
          r.rules#>array['customSize','baseItem',f.value->>'key','ranges'])) order by f.n)$x$),
    ('price_link','  if exists(select from weft.prices p where p.line_kind=p_kind',
      $x$  if rules ? 'customSize' and weft.custom_outside(rules,p_item) then
    perform weft.line_refuse('{"problem":"size_outside"}'); end if;
  if exists(select from weft.prices p where p.line_kind=p_kind$x$),
    ('quote_line_add_checked',$x$update weft.quote_lines set unit_minor=$x$,
      $x$update weft.quote_lines set base_minor=(offer->>'baseMinor')::bigint,surcharge_bps=(offer->>'surchargeBps')::integer,
    surcharge_group=offer->>'surchargeGroup',custom_size=offer->>'customSize',unit_minor=$x$),
    ('quote_line_add_checked',$x$update weft.quote_line_facts set category=$x$,
      $x$update weft.quote_line_facts set base_minor=(offer->>'baseMinor')::bigint,surcharge_bps=(offer->>'surchargeBps')::integer,
    surcharge_group=offer->>'surchargeGroup',custom_size=offer->>'customSize',category=$x$),
    ('quote_line_guard','o.vat_included,o.data)','o.vat_included,o.data,o.base_minor,o.surcharge_group,o.surcharge_bps,o.custom_size)'),
    ('quote_line_guard','new.vat_included,new.data)','new.vat_included,new.data,new.base_minor,new.surcharge_group,new.surcharge_bps,new.custom_size)'),
    ('quote_line_guard',$x$and (select new.body in (v#>>'{text,it}',v#>>'{text,en}')$x$,
      $x$and (select case when new.base_minor is null then new.body in (v#>>'{text,it}',v#>>'{text,en}')
        else problem->>'problem'='price_withdrawn' end$x$),
    ('quote_revise','discount_minor, data','discount_minor, base_minor, surcharge_bps, surcharge_group, custom_size, data'),
    ('quote_revise','line.discount_minor, line.data','line.discount_minor, line.base_minor, line.surcharge_bps, line.surcharge_group, line.custom_size, line.data'),
    ('quote_line_remove','list_minor, discount_minor','list_minor, discount_minor, base_minor, surcharge_bps, surcharge_group, custom_size'),
    ('quote_line_remove','found_line.list_minor, found_line.discount_minor','found_line.list_minor, found_line.discount_minor,
      found_line.base_minor,found_line.surcharge_bps,found_line.surcharge_group,found_line.custom_size'),
    ('quote_line_discount','was_discount_bps,was_discount_minor)','was_discount_bps,was_discount_minor,base_minor,surcharge_bps,surcharge_group,custom_size)'),
    ('quote_line_discount','l.list_minor,l.discount_bps,l.discount_minor);','l.list_minor,l.discount_bps,l.discount_minor,
      l.base_minor,l.surcharge_bps,l.surcharge_group,l.custom_size);'),
    ('quote_line_price','was_minor,was_list_minor)','was_minor,was_list_minor,base_minor,surcharge_bps,surcharge_group,custom_size)'),
    ('quote_line_price','listed,l.unit_minor,l.list_minor);','listed,l.unit_minor,l.list_minor,l.base_minor,l.surcharge_bps,l.surcharge_group,l.custom_size);'),
    ('person_request',$x$'{company_id,id,quote_id,price_id,list_minor}'::text[]$x$,
      $x$'{company_id,id,quote_id,price_id,list_minor}'::text[]-'{base_minor,surcharge_bps,surcharge_group,custom_size}'::text[]$x$),
    ('order_change_input',$x$and (p_change ? 'discountBps'$x$,$x$and (p_change ? 'custom' or p_change ? 'discountBps'$x$),
    ('order_amend',$x$  if price is null and own is null then$x$,
      $x$  if p_change ? 'custom' then
    if price is null then perform weft.line_refuse('{"problem":"surcharge_missing"}'); end if;
    body:=weft.custom_text(body,p_change#>>'{custom,size}',p_change#>>'{custom,language}');
  end if;
  if price is null and own is null then$x$),
    ('order_amend','    unit:=coalesce(own,unit);',$x$    if p_change ? 'custom' then
      unit:=weft.custom_unit(unit,weft.custom_rate(price,p_change#>>'{custom,group}'));
    end if;
    unit:=coalesce(own,unit);$x$),
    ('order_store','      new.document := coalesce(weft.order_completed',$x$      if new.document ? 'custom' and new.document->>'remove' is null then
        new.surcharge_group:=new.document#>>'{custom,group}';
        new.custom_size:=btrim(new.document#>>'{custom,size}');
        select amount_minor into new.base_minor from weft.prices where id=(new.document->>'priceId')::uuid;
        new.surcharge_bps:=weft.custom_rate((new.document->>'priceId')::uuid,new.surcharge_group);
        new.list_minor:=case when new.document->>'unitMinor' is not null then
          nullif(weft.custom_unit(new.base_minor,new.surcharge_bps),(new.document->>'unitMinor')::bigint) end;
      end if;
      new.document := coalesce(weft.order_completed$x$)
  ) v(name,needle,replacement) loop
    select pg_get_functiondef(p.oid) into strict body from pg_proc p
      where p.pronamespace='weft'::regnamespace and p.proname=f.name;
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
