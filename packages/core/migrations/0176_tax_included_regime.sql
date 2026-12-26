-- SPDX-License-Identifier: AGPL-3.0-only
-- An included price says nothing about the rate. Keep a real zero rate in the split branch.
alter table weft.quote_lines drop constraint quote_line_money;
alter table weft.quote_lines add constraint quote_line_money check (
  num_nonnulls(unit_minor,vat_included,category,rate_bps,discount_bps,net_minor,vat_minor,gross_minor)=0
    and list_minor is null
  or num_nonnulls(unit_minor,vat_included,discount_bps,gross_minor)=4
    and unit_minor between 0 and 999999999999 and discount_bps between 0 and 10000
    and (price_id is not null or not checked)
    and (list_minor is null or price_id is not null and not checked and list_minor between 0 and 999999999999)
    and (num_nonnulls(category,rate_bps,net_minor,vat_minor)=4 and rate_bps between 0 and 10000
      and net_minor>=0 and vat_minor>=0 and gross_minor=net_minor+vat_minor
      or num_nonnulls(category,rate_bps,net_minor,vat_minor)=0 and vat_included and gross_minor>=0));

-- The order stores its own JSON. A later addition cannot put a split in that copy either.
alter table weft.quotes add constraint included_snapshot check (
  tax_snapshot->>'mode' is distinct from 'included_only'
  or tax_snapshot->'categories' is not distinct from '[]'::jsonb);
alter table weft.order_revisions add constraint included_document check (
  document#>>'{tax,mode}' is distinct from 'included_only'
  or (tax_snapshot=document->'tax' and tax_snapshot->'categories'='[]'::jsonb
    and not (document @? '$.lines[*].money ? (exists(@.category) || exists(@.rateBps) || exists(@.netMinor) || exists(@.vatMinor))')
    and not (document @? '$.lines[*].money ? (@.type() == "object" && (!exists(@.vatIncluded) || @.vatIncluded != true))')
    and not (document @? '$.totals ? (exists(@.netMinor) || exists(@.vatMinor) || exists(@.rates[*]))')) is true);

-- A complete split on a gross-only quote (or the reverse) would pass the row check alone.
create function weft.line_regime() returns trigger language plpgsql set search_path='' as $$
declare included boolean;
begin
  select coalesce(q.tax_snapshot->>'mode','split')='included_only' into strict included
    from weft.quotes q where q.company_id=new.company_id and q.id=new.quote_id;
  if included <> (new.category is null) then
    raise exception 'line and quote disagree about tax' using errcode='23514';
  end if;
  return new;
end $$;
create trigger line_regime before insert or update on weft.quote_lines
  for each row when (new.unit_minor is not null or new.category is not null) execute function weft.line_regime();
create trigger fact_regime before insert or update on weft.quote_line_facts
  for each row when (new.unit_minor is not null or new.category is not null) execute function weft.line_regime();

-- A file import and a manually entered list follow the same rule. Old lists remain available
-- to drafts frozen under a different regime.
create function weft.list_regime() returns trigger language plpgsql set search_path='' as $$
begin
  if exists(select from weft.tax_regime_selection s join weft.tax_regime_documents d
    using(company_id,plugin_id,regime_id) where s.company_id=new.company_id
      and d.document->>'mode'='included_only') then
    raise exception 'this regime requires prices with taxes included' using errcode='22023';
  end if;
  return new;
end $$;
create trigger list_regime before insert or update of vat_included on weft.price_lists
  for each row when (not new.vat_included) execute function weft.list_regime();
revoke all on function weft.line_regime(),weft.list_regime() from public;

-- Keep the named columns used by earlier hosts. New hosts read mode through to_jsonb for 0175.
drop function weft.tax_regimes();
create or replace function weft.tax_regimes()
 RETURNS TABLE(regime_id text, plugin_id text, mark text, state text, verified boolean, selected boolean, mode text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 set search_path to ''
as $$
  declare
    company pg_catalog.uuid := weft.require_company();
  begin
    perform weft.require_full_person();
    if not weft.catalog_can_read() then return; end if;
    return query
      select d.regime_id, d.plugin_id, d.document->>'mark', p.state,
             (d.document->>'mark' = 'none' or exists (
               select from weft.tax_regime_checks c
                where c.company_id = d.company_id and c.plugin_id = d.plugin_id
             )),
             exists (
               select from weft.tax_regime_selection s
                where s.company_id = d.company_id and s.regime_id = d.regime_id
                  and s.plugin_id = d.plugin_id
             ), coalesce(d.document->>'mode','split')
        from weft.tax_regime_documents d
        join weft.plugins p on p.company_id = d.company_id and p.plugin_id = d.plugin_id
       where d.company_id = company
       order by d.regime_id;
  end
  $$;

revoke all on function weft.tax_regimes() from public;
grant execute on function weft.tax_regimes() to weft_business,weft_assistant;

-- Gross is an independent result. A missing tax is never zero.
drop function weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer,bigint);
create function weft.line_money(p_tax jsonb,p_total_discount integer,p_unit bigint,p_included boolean,
  p_category text,p_discount integer,p_quantity integer,p_less bigint,
  out rate integer,out net bigint,out vat bigint,out gross bigint)
language plpgsql stable set search_path='' as $$
declare amount bigint;
begin
  if p_tax->>'mode'='included_only' then
    if p_included is not true then perform weft.line_refuse('{"problem":"tax_included"}'); end if;
  else
    select (c->>'rate_bps')::integer into rate from jsonb_array_elements(p_tax->'categories') c where c->>'id'=p_category;
    if rate is null or p_included is null then
      raise exception 'a price needs its tax and a category of this quote' using errcode='22023'; end if;
  end if;
  if (p_unit between 0 and 999999999999) is not true or p_less is not null and (p_less<1 or p_discount<>0) then
    raise exception 'invalid price or discount' using errcode='22023'; end if;
  amount:=weft.quote_discount(p_unit*p_quantity,p_discount,p_tax->>'rounding')-coalesce(p_less,0);
  if amount<0 then perform weft.line_refuse('{"problem":"line_discount_over"}'); end if;
  if p_tax->>'rule'='before_tax' then
    amount:=weft.quote_discount(amount,p_total_discount,p_tax->>'rounding');
  end if;
  if rate is null then gross:=amount; return; end if;
  select t.net,t.vat into net,vat from weft.line_tax(amount,p_included,rate) t;
  gross:=net+vat;
end $$;
revoke all on function weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer,bigint) from public;

create or replace function weft.line_offer(p_snap jsonb, p_total_discount integer, p_kind text, p_data jsonb, p_quantity integer, p_category text, p_discount integer, p_language text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 set search_path to ''
as $$
declare price record; verdict jsonb; m record;
begin
  verdict:=weft.line_check(weft.line_rules(p_kind),p_data);
  if verdict ? 'problem' then perform weft.line_refuse(verdict); end if;
  select p.id,p.withdrawn_at,p.amount_minor,l.id as list,l.currency,l.vat_included into price
    from weft.prices p join weft.price_lists l on l.id=p.price_list_id and l.currency=p_snap->>'currency'
    where p.line_kind=p_kind and p.line_item=verdict->'item' order by p.withdrawn_at desc nulls first limit 1;
  if price.id is null then perform weft.line_refuse('{"problem":"price_missing"}'); end if;
  if price.withdrawn_at is not null then perform weft.line_refuse('{"problem":"price_withdrawn"}'); end if;
  if (p_quantity between 1 and 9999 and p_language in ('it','en')) is not true then
    raise exception 'a line needs a quantity and a language' using errcode='22023'; end if;
  m:=weft.line_money(p_snap,p_total_discount,price.amount_minor,price.vat_included,p_category,p_discount,p_quantity,null);
  if m.rate is null then p_category:=null; end if;
  return jsonb_strip_nulls(jsonb_build_object('priceId',price.id,'listId',price.list,'amountMinor',price.amount_minor::text,
    'currency',price.currency,'vatIncluded',price.vat_included,'category',p_category,'rateBps',m.rate,
    'quantity',p_quantity,'discountBps',p_discount,'quoteDiscountBps',p_total_discount,
    'text',verdict#>>array['text',p_language],'netMinor',m.net::text,'vatMinor',m.vat::text,'grossMinor',m.gross::text));
end $$;

-- Extend the functions in place, checking each edit against the shipped definition (as in 0169).
do $patch$
declare change record; source text;
begin
  for change in select * from (values
    ('tax_regime_problem',$x$if keys is distinct from array[
      'categories'$x$,
      $x$if p_document ? 'mode' and (p_document->>'mode' in ('included_only','split')) is not true then
      return 'invalid'; end if;
    if array_remove(keys,'mode') is distinct from array[
      'categories'$x$),
    ('tax_regime_problem',$x$if n < 1 or n > 32 then$x$,
      $x$if (case when p_document->>'mode'='included_only' then n<>0 else n < 1 or n > 32 end) then$x$),
    ('tax_regime_problem',$x$if n < 1 or n > 64 then$x$,
      $x$if (case when p_document->>'mode'='included_only' then n<>0 else n < 1 or n > 64 end) then$x$),
    ('document_tax_snapshot',$x$if categories is null$x$,
      $x$if pack->>'mode'='included_only' then categories:='[]'; end if;
    if categories is null$x$),
    ('document_tax_snapshot',$x$'legalNotes', pack->'legal_notes'
    );$x$,
      $x$'legalNotes', pack->'legal_notes'
    ) || case when pack->>'mode'='included_only' then '{"mode":"included_only"}'::jsonb else '{}'::jsonb end;$x$),
    ('tax_line',$x$or p_category is null or p_category !~$x$,
      $x$or p_category !~$x$),
    ('tax_line',$x$select (r->>'rate_bps')::integer into rate$x$,
      $x$if document->>'mode'='included_only' then
      return query select case when p_vat_included then 'ready' else 'invalid' end,
        null::bigint,null::bigint,case when p_vat_included then p_amount end;
      return;
    end if;
    select (r->>'rate_bps')::integer into rate$x$),
    ('quote_number_fixed',$x$if new.number is distinct$x$,
      $x$if (new.tax_snapshot->>'mode') is distinct from (old.tax_snapshot->>'mode') then
      raise exception 'the quote keeps its tax mode' using errcode='23514'; end if;
    if new.number is distinct$x$),
    ('quote_line_add_base',$x$  m:=weft.line_money$x$,
      $x$  if q.tax_snapshot->>'mode'='included_only' then
    p_category:=null;
    if p_price is null then included:=coalesce(included,true); end if;
  end if;
  m:=weft.line_money$x$),
    ('quote_line_add_checked',$x$kept:=weft.quote_line_insert$x$,
      $x$p_category:=offer->>'category';
  kept:=weft.quote_line_insert$x$),
    ('quote_line_add_base',$x$m.net+m.vat$x$,
      $x$m.gross$x$),
    ('quote_line_price',$x$m.net+m.vat$x$,
      $x$m.gross$x$),
    ('quote_line_discount',$x$m.net+m.vat$x$,
      $x$m.gross$x$),
    ('quote_lines_percent',$x$m.net+m.vat$x$,
      $x$m.gross$x$),
    ('order_amend',$x$m.net+m.vat$x$,
      $x$m.gross$x$),
    ('order_amend',$x$if not weft.quote_kind_key$x$,
      $x$if coalesce(p_doc#>>'{tax,mode}','split')<>coalesce(p_tax->>'mode','split') then
    perform weft.line_refuse('{"problem":"tax_mode"}'); end if;
  if not weft.quote_kind_key$x$),
    ('order_amend',$x$unit:=coalesce(own,unit);$x$,
      $x$unit:=coalesce(own,unit);
    if p_tax->>'mode'='included_only' then
      p_change:=p_change-'category';
      if price is null then included:=coalesce(included,true); end if;
    end if;$x$),
    ('order_amend',$x$jsonb_strip_nulls(jsonb_build_object('discountMinor',less::text));$x$,
      $x$jsonb_strip_nulls(jsonb_build_object('discountMinor',less::text));
    if m.rate is null then money:=jsonb_strip_nulls(money); end if;$x$),
    ('order_store',$x$    return new;$x$,
      $x$    -- A removal or a completion uses no price of the active regime.
    if new.document#>>'{tax,mode}'='included_only' or new.tax_snapshot->>'mode'='included_only' then
      new.tax_snapshot:=new.document->'tax';
    end if;
    return new;$x$),
    ('order_view',$x$then weft.document_tax_snapshot(selected.company_id,pg_catalog.statement_timestamp())->'categories' end$x$,
      $x$then (select snap->'categories' from weft.document_tax_snapshot(selected.company_id,pg_catalog.statement_timestamp()) snap
          where coalesce(snap->>'mode','split')=coalesce(selected.document#>>'{tax,mode}','split')) end$x$),
    ('quote_revise',$x$    rate integer;
    amount bigint;
    net bigint;
    vat bigint;$x$,
      $x$    rate integer; amount bigint; net bigint; vat bigint; gross bigint;$x$),
    ('quote_revise',$x$    -- A company$x$,
      $x$    if found_quote.tax_snapshot->>'mode'='included_only' and snap->>'mode' is distinct from 'included_only' then
      perform weft.line_refuse('{"problem":"tax_mode"}'); end if;
    -- A company$x$),
    ('quote_revise',$x$      net := null;
      vat := null;
      rate := null;
      if line.unit_minor is not null then
        select (c->>'rate_bps')::integer into rate
          from pg_catalog.jsonb_array_elements(snap->'categories') c where c->>'id' = line.category;
        if rate is null then
          raise exception 'a line category is not in the current tax pack' using errcode = '22023';
        end if;
        amount := weft.quote_discount(line.unit_minor * line.quantity, line.discount_bps, snap->>'rounding') - coalesce(line.discount_minor, 0);
        if snap->>'rule' = 'before_tax' then
          amount := weft.quote_discount(amount, discount, snap->>'rounding');
        end if;
        if line.vat_included then
          net := weft.tax_div_half_up(amount * 10000, 10000 + rate);
          vat := amount - net;
        else
          net := amount;
          vat := weft.tax_div_half_up(amount * rate, 10000);
        end if;
      end if;
$x$,
      $x$      net:=null; vat:=null; gross:=null; rate:=null;
      if line.unit_minor is not null then
        if snap->>'mode'='included_only' then line.category:=null; end if;
        select m.rate,m.net,m.vat,m.gross into rate,net,vat,gross from weft.line_money(
          snap,discount,line.unit_minor,line.vat_included,line.category,line.discount_bps,line.quantity,line.discount_minor) m;
      end if;
$x$),
    ('quote_revise',$x$rate integer; amount bigint;$x$,$x$rate integer;$x$),
    ('quote_revise',$x$net, vat, net + vat$x$,
      $x$net, vat, gross$x$),
    ('document_amounts',$x$      select * into net,amount$x$,
      $x$      if p_doc#>>'{tax,mode}'='included_only' then
        lines:=jsonb_set(lines,array[(places[i]-1)::text,'money','grossMinor'],to_jsonb((amounts[i]-parts[i])::text));
        continue;
      end if;
      select * into net,amount$x$),
    ('document_amounts',$x$  select array_agg(g.rate$x$,
      $x$  if p_doc#>>'{tax,mode}'='included_only' then
    select coalesce(sum(v),0),coalesce(sum(v) filter(where applies),0) into gross,amount from (
      select (m->>'grossMinor')::bigint v,coalesce(m->>'rule',rule)='after_tax' applies
        from jsonb_array_elements(lines) l,lateral (select l->'money' m) x) prices;
    if bps>0 then off:=amount-weft.tax_div_half_up(amount*(10000-bps),10000);
    elsif less is not null and rule='after_tax' then off:=less; end if;
    if off>amount then perform weft.line_refuse('{"problem":"discount_over"}'); end if;
    if cut>gross-off then perform weft.line_refuse('{"problem":"rounding_over"}'); end if;
    return p_doc||jsonb_build_object('lines',lines,'totals',jsonb_build_object(
      'grossMinor',gross::text,'payableMinor',(gross-off-cut)::text,'roundingMinor',cut::text,'rates','[]'::jsonb));
  end if;
  select array_agg(g.rate$x$),
    ('person_request',$x$-case when l.discount_minor is null then 'discount_minor' else '' end$x$,
      $x$-case when l.discount_minor is null then 'discount_minor' else '' end
        -case when q.tax_snapshot->>'mode'='included_only' then '{category,rate_bps,net_minor,vat_minor}'::text[] else '{}'::text[] end$x$),
    ('person_request',$x$order by l.position)) from weft.quotes q where q.id=any(quote_ids)$x$,
      $x$order by l.position)) || case when q.tax_snapshot->>'mode'='included_only'
        then '{"mode":"included_only"}'::jsonb else '{}'::jsonb end from weft.quotes q where q.id=any(quote_ids)$x$)
  ) edits(name,old_text,new_text) loop
    select pg_get_functiondef(('weft.'||change.name)::regproc) into source;
    if cardinality(string_to_array(source,change.old_text))<>2 then
      raise exception 'unexpected definition of %: %',change.name,change.old_text; end if;
    execute replace(source,change.old_text,change.new_text);
  end loop;
end $patch$;
