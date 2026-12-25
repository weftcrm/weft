-- SPDX-License-Identifier: AGPL-3.0-only
-- The price of a line that a person sets: a free line, which has a price and no item of the price
-- list, and a price for this customer only on a line of the price list. Lines that exist keep every
-- amount they have.

-- The list price of the moment, beside a price that a person set. So the source of a price is: no
-- price_id, a free line; list_minor, a price for this customer; otherwise the list.
alter table weft.quote_lines add column list_minor bigint;
alter table weft.quote_lines drop constraint quote_line_money;
alter table weft.quote_lines add constraint quote_line_money check (
  num_nonnulls(unit_minor,vat_included,category,rate_bps,discount_bps,net_minor,vat_minor,gross_minor)=0
    and list_minor is null
  or num_nonnulls(unit_minor,vat_included,category,rate_bps,discount_bps,net_minor,vat_minor,gross_minor)=8
    and unit_minor between 0 and 999999999999 and rate_bps between 0 and 10000
    and discount_bps between 0 and 10000 and net_minor>=0 and vat_minor>=0 and gross_minor=net_minor+vat_minor
    and (price_id is not null or not checked)
    -- A plugin checks the line against the list, so its price is always that of the list.
    and (list_minor is null or price_id is not null and not checked
      and list_minor between 0 and 999999999999));

alter table weft.quote_line_facts add column list_minor bigint, add column was_minor bigint,
  add column was_list_minor bigint;
alter table weft.quote_line_facts drop constraint quote_line_facts_op;
alter table weft.quote_line_facts add constraint quote_line_facts_op check (op in ('added','removed','priced'));

-- The same for the line that a revision of an order adds. It stays out of the document, which the
-- print, the plugins and the person of the order read.
alter table weft.order_revisions add column list_minor bigint;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  values('core.quote_line.priced',1,'quote','{}',365,'quote','update','{lines}',true);

-- One line, with the tax rules its quote or order froze.
create function weft.line_money(p_tax jsonb,p_total_discount integer,p_unit bigint,p_included boolean,
  p_category text,p_discount integer,p_quantity integer,out rate integer,out net bigint,out vat bigint)
language plpgsql immutable set search_path='' as $$
declare amount bigint;
begin
  select (c->>'rate_bps')::integer into rate from jsonb_array_elements(p_tax->'categories') c where c->>'id'=p_category;
  if rate is null or p_included is null or (p_unit between 0 and 999999999999) is not true then
    raise exception 'a price needs an amount, its tax and a category of this quote' using errcode='22023';
  end if;
  amount:=weft.quote_discount(p_unit*p_quantity,p_discount,p_tax->>'rounding');
  if p_tax->>'rule'='before_tax' then
    amount:=weft.quote_discount(amount,p_total_discount,p_tax->>'rounding');
  end if;
  net:=case when p_included then weft.tax_div_half_up(amount*10000,10000+rate) else amount end;
  vat:=case when p_included then amount-net else weft.tax_div_half_up(amount*rate,10000) end;
end $$;

-- A free line is read by the customer as it is written: nothing in it may be invisible.
create function weft.line_unseen(p_text text) returns boolean language sql immutable set search_path='' as $$
  select p_text ~ '[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\U0001BCA0-\U0001BCA3\U0001D173-\U0001D17A\U000E0000-\U000E0FFF]'
$$;

drop function weft.quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer);

-- weft.quote_line_add keeps its text and calls this one without a price.
create function weft.quote_line_add_base(p_call uuid,p_line uuid,p_quote uuid,p_kind text,p_price uuid,
  p_body text,p_quantity integer,p_category text,p_discount integer,p_unit bigint default null,p_included boolean default null) returns text[]
language plpgsql security definer set search_path='' as $$
declare kept text[]; q weft.quotes; held boolean:=false; unit bigint; included boolean; listed bigint; m record;
begin
  -- Asked before the new line, because a new line closes the link of the customer.
  if p_unit is not null then
    perform weft.lock_team(weft.require_company());
    select * into q from weft.quotes where id=p_quote for update;
    held:=weft.quote_with_customer(q);
  end if;
  kept:=weft.quote_line_insert(p_call,p_line,p_quote,p_kind,p_price,p_body,p_quantity);
  if held then raise exception 'the customer already has this quote' using errcode='P3942'; end if;
  if p_price is null and p_unit is null then
    if p_category is not null or p_discount is distinct from 0 or p_included is not null then
      raise exception 'text has no tax or discount' using errcode='22023';
    end if;
    return kept;
  end if;
  select * into q from weft.quotes where id=p_quote;
  if p_price is null then
    if weft.line_unseen(p_body) then raise exception 'a free line is plain text' using errcode='22023'; end if;
    if p_discount is distinct from 0 then raise exception 'a free line has no discount' using errcode='22023'; end if;
    unit:=p_unit; included:=p_included;
  else
    if not weft.catalog_can_read() then raise exception 'catalog read required' using errcode='42501'; end if;
    select p.amount_minor,l.vat_included into unit,included
      from weft.prices p join weft.price_lists l on l.company_id=p.company_id and l.id=p.price_list_id
      where p.id=p_price and l.currency=q.tax_snapshot->>'currency';
    if not found or p_included is not null then
      raise exception 'a line of the price list has the currency and the tax of its list' using errcode='22023'; end if;
    if p_unit is not null then listed:=nullif(unit,p_unit); unit:=p_unit; end if;
  end if;
  m:=weft.line_money(q.tax_snapshot,q.discount_bps,unit,included,p_category,p_discount,p_quantity);
  update weft.quote_lines set unit_minor=unit,vat_included=included,category=p_category,rate_bps=m.rate,
    discount_bps=p_discount,net_minor=m.net,vat_minor=m.vat,gross_minor=m.net+m.vat,list_minor=listed
    where id=p_line and quote_id=p_quote;
  update weft.quote_line_facts set category=p_category,discount_bps=p_discount,unit_minor=unit,list_minor=listed
    where id=p_call and line_id=p_line;
  kept:=kept||array[p_category,p_discount::text,unit::text];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;

-- A function of its own, that no assistant may call: an assistant sets no price.
create function weft.quote_line_add_priced(p_call uuid,p_line uuid,p_quote uuid,p_kind text,p_price uuid,p_body text,
  p_quantity integer,p_category text,p_discount integer,p_unit bigint,p_included boolean) returns text[]
language plpgsql security definer set search_path='' as $$
begin
  if (weft.current_proof()).credential is distinct from 'web' then
    raise exception 'assistant_excluded' using errcode='42501'; end if;
  perform weft.require_full_person();
  if p_unit is null then raise exception 'the line needs a price' using errcode='22023'; end if;
  return weft.quote_line_add_base($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11);
end $$;

-- Sets the price of a line, or with no price goes back to the list price that the line keeps.
-- p_seen is the price that the page showed. Who may not read the price list neither goes back to it
-- nor learns that a price is the same: the line stays one for this customer.
create function weft.quote_line_price(p_call uuid,p_quote uuid,p_line uuid,p_unit bigint,p_seen bigint) returns text[]
language plpgsql security definer set search_path='' as $$
declare
  company uuid; reads boolean:=weft.catalog_can_read();
  q weft.quotes; c weft.contacts; l weft.quote_lines; unit bigint; listed bigint; m record; kept text[];
begin
  if (weft.current_proof()).credential is distinct from 'web' then
    raise exception 'assistant_excluded' using errcode='42501'; end if;
  company:=weft.team_effect(p_call,'core.quote_line.priced','quote',p_quote);
  if not weft.quote_sales_on() then raise exception 'sales quotes are not enabled' using errcode='55000'; end if;
  select * into q from weft.quotes where id=p_quote for update;
  select * into c from weft.contacts where id=q.contact_id and merged_into is null;
  if c.id is null or not weft.grant_covers(weft.require_full_person(),'quote','update','{lines}',q.id,array[c.site_id],c.assignee) then
    raise exception 'no bundle changes a line of this quote' using errcode='42501'; end if;
  if p_unit is null and not reads then raise exception 'catalog read required' using errcode='42501'; end if;
  if weft.quote_with_customer(q) then
    raise exception 'the customer already has this quote' using errcode='P3942'; end if;
  select * into l from weft.quote_lines where id=p_line and quote_id=q.id for update;
  if l.id is null or l.unit_minor is distinct from p_seen then
    perform weft.line_refuse('{"problem":"quote_changed"}'); end if;
  if l.checked then
    perform weft.line_refuse(jsonb_build_object('line',l.position,'problem','list_price')); end if;
  listed:=case when l.price_id is not null then coalesce(l.list_minor,l.unit_minor) end;
  unit:=coalesce(p_unit,listed);
  if unit is null or unit=l.unit_minor and (p_unit is not null or l.list_minor is null) then
    raise exception 'the line needs another price' using errcode='22023'; end if;
  if reads then listed:=nullif(listed,unit); end if;
  m:=weft.line_money(q.tax_snapshot,q.discount_bps,unit,l.vat_included,l.category,l.discount_bps,l.quantity);
  update weft.quote_lines set unit_minor=unit,list_minor=listed,rate_bps=m.rate,net_minor=m.net,vat_minor=m.vat,
    gross_minor=m.net+m.vat where id=l.id;
  insert into weft.quote_line_facts(company_id,id,quote_id,line_id,op,kind,price_id,body,quantity,category,
      discount_bps,unit_minor,list_minor,was_minor,was_list_minor)
    values(company,p_call,q.id,l.id,'priced',l.kind,l.price_id,l.body,l.quantity,l.category,
      l.discount_bps,unit,listed,l.unit_minor,l.list_minor);
  kept:=array[l.id::text,l.unit_minor::text,unit::text];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;

-- What only the staff reads of the lines of a quote and of its order: the list price beside a price
-- for this customer, for who may read the price list, and the lines whose price a plugin checks.
create function weft.quote_line_prices(p_quote uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_object_agg(x.line,jsonb_build_object(
      'list',case when weft.catalog_can_read() then x.listed::text end,'own',x.listed is not null,'checked',x.checked)),'{}') from (
    select l.id::text as line,l.list_minor as listed,l.checked from weft.quote_lines_for(p_quote) v
      join weft.quote_lines l on l.id=v.id where l.checked or l.list_minor is not null
    union all
    select r.document#>>'{lines,-1,id}',r.list_minor,false from weft.order_revisions r
      where r.company_id=weft.require_company() and r.quote_id=p_quote and r.list_minor is not null
        and exists(select from weft.quote_lines_for(p_quote))) x
$$;

create or replace function weft.order_amend(p_doc jsonb,p_tax jsonb,p_change jsonb,p_quote uuid) returns jsonb
language plpgsql set search_path='' as $$
declare
  removed uuid:=(p_change->>'remove')::uuid;
  price uuid:=(p_change->>'priceId')::uuid;
  own bigint:=(p_change->>'unitMinor')::bigint;
  kind_key text:=p_change->>'kind';
  k weft.quote_line_kinds%rowtype;
  qty integer:=(p_change->>'quantity')::integer;
  reduction integer:=(p_change->>'discountBps')::integer;
  body text:=btrim(p_change->>'body');
  lines jsonb:=p_doc->'lines';
  position integer; money jsonb; unit bigint; included boolean:=(p_change->>'vatIncluded')::boolean; m record;
begin
  if removed is not null then
    select ordinality::integer-1 into position from jsonb_array_elements(lines) with ordinality l
      where l.value->>'id'=removed::text;
    if not found then raise exception 'unknown order line' using errcode='22023'; end if;
    return jsonb_set(p_doc,'{lines}',lines-position);
  end if;
  if not weft.quote_kind_key(kind_key) or not weft.quote_text(body)
     or qty is null or qty not between 1 and 9999 or reduction is null or reduction not between 0 and 10000 then
    raise exception 'invalid order line' using errcode='22023';
  end if;
  select * into k from weft.quote_line_kinds where key=kind_key;
  if (k.id is not null and not weft.quote_line_kind_live(k.provider,k.publisher,k.key,k.capability,k.capability_version))
     or (price is not null)<>coalesce(k.item_ref='price',false) then
    raise exception 'invalid line kind or price' using errcode='22023';
  end if;
  -- An order is amended by hand, so it takes no checked line and no price of one.
  if k.checked or exists(select from weft.prices p where p.id=price
    and (p.line_kind is not null or p.withdrawn_at is not null)) then
    perform weft.line_refuse('{"problem":"order"}');
  end if;
  if price is null and own is null then
    if reduction<>0 or p_change->>'category' is not null or included is not null then
      raise exception 'text has no discount or tax' using errcode='22023'; end if;
  else
    if price is null then
      if weft.line_unseen(body) then raise exception 'a free line is plain text' using errcode='22023'; end if;
      if reduction<>0 then raise exception 'a free line has no discount' using errcode='22023'; end if;
    else
      if not weft.catalog_can_read() then raise exception 'catalog read required' using errcode='42501'; end if;
      if included is not null then raise exception 'the list says the tax of its prices' using errcode='22023'; end if;
      select p.amount_minor,l.vat_included into unit,included
        from weft.prices p join weft.price_lists l on l.company_id=p.company_id and l.id=p.price_list_id
        where p.id=price and l.currency=p_tax->>'currency';
      if not found then raise exception 'invalid price' using errcode='22023'; end if;
    end if;
    unit:=coalesce(own,unit);
    m:=weft.line_money(p_tax,(p_doc->>'discountBps')::integer,unit,included,p_change->>'category',reduction,qty);
    money:=jsonb_build_object('unitMinor',unit::text,'vatIncluded',included,'rule',p_tax->>'rule',
      'category',p_change->>'category','discountBps',reduction,'rateBps',m.rate,'netMinor',m.net::text,
      'vatMinor',m.vat::text,'grossMinor',(m.net+m.vat)::text);
  end if;
  select coalesce(max((l->>'line_position')::integer),0)+1 into position from jsonb_array_elements(lines) l;
  return jsonb_set(p_doc,'{lines}',lines||jsonb_build_object('id',gen_random_uuid(),
    'line_position',position,'kind',kind_key,'price_id',price,'quote_id',p_quote,'body',body,'printable',body,
    'quantity',qty,'known',k.id is not null,'money',money));
end $$;

-- The undo of a new price is another price: the one before, or the list again for who may read it.
alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_before_prices;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
declare x weft.quote_line_facts; q weft.quotes;
begin
  if f.action_id is distinct from 'core.quote_line.priced' then return weft.history_before_prices(p_person,f); end if;
  select * into q from weft.quotes where company_id=f.company_id and id=f.target_id;
  select a.* into x from weft.quote_line_facts a join weft.quote_lines l on l.id=a.line_id and l.quote_id=a.quote_id
    where a.company_id=f.company_id and a.id=f.id and a.quote_id=q.id and a.op='priced'
      and (l.unit_minor,l.list_minor,l.price_id) is not distinct from (a.unit_minor,a.list_minor,a.price_id);
  if f.outcome<>'succeeded' or f.retain_until<=statement_timestamp() or x.id is null or q.status<>'draft'
    or weft.quote_with_customer(q) or not weft.quote_sales_on()
    or x.price_id is not null and x.was_list_minor is null and not weft.catalog_can_read()
    or not (weft.history_record_fields(p_person,'quote',q.id,false) @> '{lines}'::text[]) then return null; end if;
  perform weft.audit_admitted('user',p_person::text,f.action_id,1,'quote',q.id);
  return jsonb_build_object('source',f.action_id||'@1','action',f.action_id||'@1','kind','quote','id',q.id,
    'input',jsonb_build_object('lineId',x.line_id,'seenMinor',x.unit_minor::text,'unitMinor',
      case when x.price_id is null or x.was_list_minor is not null then x.was_minor::text end));
exception when insufficient_privilege then return null;
end $$;

-- The price that a person set in this change, with the one before it. Who may not read the price
-- list reads that a price was the one of the list, and not how much it was.
create function weft.history_line_price(p_fact uuid,p_action text) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('text',x.body,'currency',x.currency,'from',case when x.reads or not x.was_list then x.was::text end,'fromList',x.was_list,
      'to',case when x.reads or not x.now_list then x.unit::text end,'toList',x.now_list) from (
    select y.*,y.price is not null and y.listed is null now_list,weft.catalog_can_read() reads from (
    select a.body,q.tax_snapshot->>'currency' as currency,a.price_id as price,a.unit_minor as unit,a.list_minor as listed,
        case a.op when 'priced' then a.was_minor else a.list_minor end as was,
        a.price_id is not null and a.was_list_minor is null as was_list
      from weft.quote_line_facts a join weft.quotes q on q.id=a.quote_id
      where a.company_id=weft.require_company() and a.id=p_fact and a.unit_minor is not null
        and (a.op='priced' or a.op='added' and (a.price_id is null or a.list_minor is not null))
    union all
    select l.v->>'body',r.document#>>'{tax,currency}',(l.v->>'price_id')::uuid,(l.v#>>'{money,unitMinor}')::bigint,
        r.list_minor,r.list_minor,l.v->>'price_id' is not null
      from weft.audit_content c join weft.order_revisions r on r.company_id=c.company_id
          and r.id::text=c.body#>>'{previous,0}'
        cross join lateral (select r.document#>'{lines,-1}' v) l
      where p_action='core.order.revised' and c.company_id=weft.require_company() and c.fact_id=p_fact
        and c.expires_at>statement_timestamp() and c.body#>>'{previous,3}'='added'
        and jsonb_typeof(l.v->'money')='object' and (l.v->>'price_id' is null or r.list_minor is not null)) y) x
$$;

do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('quote_revise(uuid,uuid,uuid)','gross_minor, data',$x$gross_minor, list_minor, data$x$),
    ('quote_revise(uuid,uuid,uuid)','net + vat, line.data',$x$net + vat, line.list_minor, line.data$x$),
    ('quote_line_remove(uuid,uuid,uuid)','category, discount_bps, unit_minor',$x$category, discount_bps, unit_minor, list_minor$x$),
    ('quote_line_remove(uuid,uuid,uuid)','found_line.category, found_line.discount_bps, found_line.unit_minor
    )',$x$found_line.category, found_line.discount_bps, found_line.unit_minor, found_line.list_minor
    )$x$),
    -- The undo of an added line removes it only while it is the line that was added.
    ('history_inverse_s36(uuid,weft.audit_facts)','or current_line.quantity is distinct from added.quantity then',
      $x$or current_line.quantity is distinct from added.quantity
       or (current_line.unit_minor,current_line.list_minor) is distinct from (added.unit_minor,added.list_minor) then$x$),
    ('order_change_input(jsonb)',$x$and p_change ? 'discountBps' and p_change->'discountBps' is distinct from '0'::jsonb then$x$,
      $x$and (p_change ? 'discountBps' and p_change->'discountBps' is distinct from '0'::jsonb
       or p_change->>'unitMinor' is not null or p_change->>'vatIncluded' is not null) then$x$),
    ('order_store()','new.number := prior.number;',$x$new.number := prior.number;
      select nullif(p.amount_minor,(new.document->>'unitMinor')::bigint) into new.list_minor from weft.prices p
        where p.id=(new.document->>'priceId')::uuid and new.document->>'unitMinor' is not null and new.document->>'remove' is null;$x$),
    -- The export for the person says the price of a line and not that it was another one.
    ('person_request(uuid,text)',$x$'{company_id,id,quote_id,price_id}'$x$,$x$'{company_id,id,quote_id,price_id,list_minor}'$x$),
    ('record_history_for(text,uuid,uuid)',$x$if result is null or p_kind<>'contact' then return result; end if;$x$,
      $x$if result is not null and p_kind='quote'
      and weft.history_record_fields(weft.require_full_person(),'quote',p_record,false) @> '{lines}'::text[] then
    return jsonb_set(result,'{rows}',(select coalesce(jsonb_agg(case when p.v is null then r.item
        else r.item||jsonb_build_object('price',p.v) end order by r.ord),'[]')
      from jsonb_array_elements(result->'rows') with ordinality r(item,ord)
      left join lateral (select weft.history_line_price((r.item->>'id')::uuid,r.item->>'action') v
        where r.item->>'outcome'='succeeded') p on true));
  end if;
  if result is null or p_kind<>'contact' then return result; end if;$x$)
  ) v(name,needle,replacement) loop
    body:=pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;

revoke all on function weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer),weft.line_unseen(text),
  weft.quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean),
  weft.quote_line_add_priced(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean),
  weft.quote_line_price(uuid,uuid,uuid,bigint,bigint),weft.quote_line_prices(uuid),
  weft.history_inverse(uuid,weft.audit_facts),weft.history_line_price(uuid,text) from public;
grant execute on function weft.quote_line_add_priced(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean),
  weft.quote_line_price(uuid,uuid,uuid,bigint,bigint),weft.quote_line_prices(uuid) to weft_business;
