-- SPDX-License-Identifier: AGPL-3.0-only
-- A discount in the currency of the quote, on a line or on the document, and a rounding that only
-- lowers the total. No row is rewritten: a quote or an order without them keeps its document and
-- its amounts, which are worked out as before.

alter table weft.quote_lines add column discount_minor bigint;
alter table weft.quote_lines add constraint quote_line_discount check (discount_minor is null
  or price_id is not null and unit_minor is not null and discount_bps=0 and discount_minor between 1 and unit_minor*quantity);

-- rounding_minor is what the total was lowered by. Zero says that a later change of the lines
-- removed the rounding, until a person sets the discount of the document again.
-- discount_removed says that a new revision could not keep the discount or the rounding it had.
alter table weft.quotes add column discount_minor bigint, add column rounding_minor bigint,
  add column discount_removed boolean;
alter table weft.quotes add constraint quote_discount_amounts check (
  (discount_minor is null or discount_bps=0 and discount_minor>0) and (rounding_minor is null or rounding_minor>=0));

alter table weft.quote_line_facts add column discount_minor bigint, add column was_discount_bps integer,
  add column was_discount_minor bigint;
alter table weft.quote_line_facts drop constraint quote_line_facts_op;
alter table weft.quote_line_facts add constraint quote_line_facts_op
  check (op in ('added','removed','priced','discounted'));

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  values('core.quote_line.discounted',1,'quote','{}',365,'quote','update','{lines}',true),
    ('core.quote.discounted',1,'quote','{}',365,'quote','update','{lines}',true);

-- The one rule that splits an amount: in proportion to the weights, cut down to the cent, and the
-- cents left over go one each to the largest remainders. Between equal remainders the first weight
-- wins, so the caller gives them in an order that does not depend on how the lines were written.
-- The parts add up to the amount, and none is larger than its weight.
create function weft.split_minor(p_amount bigint,p_weights bigint[]) returns bigint[]
language sql immutable set search_path='' as $$
  select coalesce(array_agg((x.part+(x.place<=p_amount-x.given)::integer)::bigint order by x.i),'{}') from (
    select s.i,s.part,sum(s.part) over() given,row_number() over(order by s.remainder desc,s.i) place from (
      select w.i,coalesce(div(w.v::numeric*p_amount,t.v),0) part,coalesce(mod(w.v::numeric*p_amount,t.v),0) remainder
        from unnest(p_weights) with ordinality w(v,i),(select nullif(sum(v),0) v from unnest(p_weights) v) t) s) x
$$;

-- The document with its totals, when it has a discount in its currency or a rounding. Without them
-- it comes back as it is, and its readers work out the totals as before.
-- after_tax takes the discount from the total with tax. before_tax takes it from the lines, before
-- their tax. The rounding lowers what is left to pay, whatever the rule.
create function weft.document_amounts(p_doc jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  rule text:=p_doc#>>'{tax,rule}'; bps integer:=coalesce((p_doc->>'discountBps')::integer,0);
  less bigint:=(p_doc->>'discountMinor')::bigint; cut bigint:=coalesce((p_doc->>'roundingMinor')::bigint,0);
  lines jsonb:=p_doc->'lines'; places integer[]; amounts bigint[]; rates integer[]; modes integer;
  nets bigint[]; vats bigint[]; shared bigint[]; totals bigint[]; parts bigint[];
  amount bigint; net bigint; gross bigint; off bigint:=0; money jsonb;
begin
  if less is null and cut=0 then return p_doc-'totals'; end if;
  if rule is null or rule='none' then perform weft.line_refuse('{"problem":"discount_rule"}'); end if;
  if less is not null and rule='before_tax' then
    -- Between equal lines the position decides, and the totals are the same either way.
    select array_agg(x.n order by x.rate,x.amount desc,x.n),array_agg(x.amount order by x.rate,x.amount desc,x.n),
        count(distinct x.included) filter(where x.amount>0) into places,amounts,modes from (
      select l.n::integer n,(m->>'rateBps')::integer rate,(m->>'vatIncluded')::boolean included,
          weft.quote_discount((m->>'unitMinor')::bigint*(l.v->>'quantity')::integer,(m->>'discountBps')::integer,
            p_doc#>>'{tax,rounding}')-coalesce((m->>'discountMinor')::bigint,0) amount
        from jsonb_array_elements(lines) with ordinality l(v,n),lateral (select l.v->'money' m) y
        where jsonb_typeof(m)='object' and coalesce(m->>'rule',rule)=rule) x;
    -- The rule takes the discount from the price as the list has it: two kinds of price have no common amount.
    if modes>1 then perform weft.line_refuse('{"problem":"discount_mixed"}'); end if;
    if less>coalesce((select sum(v) from unnest(amounts) v),0) then
      perform weft.line_refuse('{"problem":"discount_over"}'); end if;
    parts:=weft.split_minor(less,amounts);
    for i in 1..cardinality(places) loop
      money:=lines#>array[(places[i]-1)::text,'money'];
      select * into net,amount from weft.line_tax(amounts[i]-parts[i],(money->>'vatIncluded')::boolean,(money->>'rateBps')::integer);
      lines:=jsonb_set(lines,array[(places[i]-1)::text,'money'],money||jsonb_build_object(
        'netMinor',net::text,'vatMinor',amount::text,'grossMinor',(net+amount)::text));
    end loop;
  end if;
  select array_agg(g.rate order by g.rate),array_agg(g.net order by g.rate),array_agg(g.vat order by g.rate),
      array_agg(g.shared order by g.rate),coalesce(sum(g.net+g.vat+g.shared),0) into rates,nets,vats,shared,gross from (
    select x.rate,coalesce(sum(x.net) filter(where not x.final),0)::bigint net,
        coalesce(sum(x.vat) filter(where not x.final),0)::bigint vat,
        coalesce(sum(x.net+x.vat) filter(where x.final),0)::bigint shared from (
      select (m->>'rateBps')::integer rate,(m->>'netMinor')::bigint net,(m->>'vatMinor')::bigint vat,
          coalesce(m->>'rule',rule)='after_tax' and (bps>0 or less is not null and rule='after_tax') final
        from jsonb_array_elements(lines) l,lateral (select l->'money' m) y where jsonb_typeof(m)='object') x
      group by x.rate) g;
  amount:=coalesce((select sum(v) from unnest(shared) v),0);
  if bps>0 then off:=amount-weft.tax_div_half_up(amount*(10000-bps),10000);
  elsif less is not null and rule='after_tax' then off:=less; end if;
  if off>amount then perform weft.line_refuse('{"problem":"discount_over"}'); end if;
  if cut>gross-off then perform weft.line_refuse('{"problem":"rounding_over"}'); end if;
  parts:=weft.split_minor(off,shared);
  for i in 1..coalesce(cardinality(rates),0) loop
    amount:=shared[i]-parts[i]; net:=weft.tax_div_half_up(amount*10000,10000+rates[i]);
    nets[i]:=nets[i]+net; vats[i]:=vats[i]+amount-net; totals[i]:=nets[i]+vats[i];
  end loop;
  parts:=weft.split_minor(cut,totals);
  for i in 1..coalesce(cardinality(rates),0) loop
    -- A rate that the rounding does not touch keeps its exact net and tax.
    continue when parts[i]=0;
    totals[i]:=totals[i]-parts[i]; nets[i]:=weft.tax_div_half_up(totals[i]*10000,10000+rates[i]);
    vats[i]:=totals[i]-nets[i];
  end loop;
  return p_doc||jsonb_build_object('lines',lines,'totals',(select jsonb_build_object(
      'netMinor',coalesce(sum(r.net),0)::text,'vatMinor',coalesce(sum(r.vat),0)::text,'grossMinor',gross::text,
      'payableMinor',(gross-off-cut)::text,'roundingMinor',cut::text,
      'rates',coalesce(jsonb_agg(jsonb_build_object('rateBps',r.rate,'netMinor',r.net::text,'vatMinor',r.vat::text,
        'grossMinor',(r.net+r.vat)::text) order by r.rate),'[]'))
    from unnest(rates,nets,vats) r(rate,net,vat)));
end $$;

create function weft.line_tax(p_amount bigint,p_included boolean,p_rate integer,out net bigint,out vat bigint)
language sql immutable set search_path='' as $$
  select n,case when p_included then p_amount-n else weft.tax_div_half_up(p_amount*p_rate,10000) end
    from (select case when p_included then weft.tax_div_half_up(p_amount*10000,10000+p_rate) else p_amount end n) x
$$;

-- As before, with a discount in the currency on the price times the quantity.
drop function weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer);
create function weft.line_money(p_tax jsonb,p_total_discount integer,p_unit bigint,p_included boolean,
  p_category text,p_discount integer,p_quantity integer,p_less bigint,out rate integer,out net bigint,out vat bigint)
language plpgsql stable set search_path='' as $$
declare amount bigint;
begin
  select (c->>'rate_bps')::integer into rate from jsonb_array_elements(p_tax->'categories') c where c->>'id'=p_category;
  if rate is null or p_included is null or (p_unit between 0 and 999999999999) is not true
    or p_less is not null and (p_less<1 or p_discount<>0) then
    raise exception 'a price needs an amount, its tax and a category of this quote' using errcode='22023';
  end if;
  amount:=weft.quote_discount(p_unit*p_quantity,p_discount,p_tax->>'rounding')-coalesce(p_less,0);
  if amount<0 then perform weft.line_refuse('{"problem":"line_discount_over"}'); end if;
  if p_tax->>'rule'='before_tax' then
    amount:=weft.quote_discount(amount,p_total_discount,p_tax->>'rounding');
  end if;
  select t.net,t.vat into net,vat from weft.line_tax(amount,p_included,rate) t;
end $$;

-- The money of a draft as its document has it, for the functions that change it. It asks no right.
create function weft.quote_amounts(p_quote uuid) returns jsonb language sql stable set search_path='' as $$
  select weft.document_amounts(jsonb_build_object('tax',q.tax_snapshot,'discountBps',q.discount_bps,
    'discountMinor',q.discount_minor::text,'roundingMinor',q.rounding_minor::text,'lines',(
      select coalesce(jsonb_agg(jsonb_build_object('quantity',l.quantity,'money',jsonb_build_object(
        'unitMinor',l.unit_minor::text,'vatIncluded',l.vat_included,'rateBps',l.rate_bps,'discountBps',l.discount_bps,
        'discountMinor',l.discount_minor::text,'netMinor',l.net_minor::text,'vatMinor',l.vat_minor::text,
        'grossMinor',l.gross_minor::text)) order by l.position),'[]')
      from weft.quote_lines l where l.quote_id=q.id and l.unit_minor is not null)))
    from weft.quotes q where q.id=p_quote
$$;
create function weft.quote_payable(p_quote uuid) returns bigint language sql stable set search_path='' as $$
  select coalesce(weft.payment_total(weft.quote_amounts(p_quote)),0)::bigint
$$;

-- Every change of a line passes here. The discount in the currency stays and must still fit. The
-- rounding was for another total, so it goes.
create function weft.quote_lines_amounts() returns trigger
language plpgsql security definer set search_path='' as $$
declare q weft.quotes;
begin
  select * into q from weft.quotes where company_id=coalesce(new.company_id,old.company_id)
    and id=coalesce(new.quote_id,old.quote_id) and status='draft';
  if q.rounding_minor>0 and coalesce(new.gross_minor,0)<>coalesce(old.gross_minor,0) then
    update weft.quotes set rounding_minor=0 where id=q.id;
  end if;
  -- Without this line the discount can take all that is left, and nobody said that it is wanted.
  if q.discount_minor is not null and weft.quote_payable(q.id)=0 and tg_op='DELETE' and old.gross_minor>0 then
    perform weft.line_refuse('{"problem":"discount_whole"}'); end if;
  return null;
end $$;
create trigger quote_lines_amounts after insert or update or delete on weft.quote_lines
  for each row execute function weft.quote_lines_amounts();

-- before_tax keeps the percentage of the document in the amounts of each line.
create function weft.quote_lines_percent(p_quote uuid,p_tax jsonb,p_bps integer) returns void
language sql set search_path='' as $$
  update weft.quote_lines l set net_minor=m.net,vat_minor=m.vat,gross_minor=m.net+m.vat
    from weft.quote_lines x,lateral weft.line_money(p_tax,p_bps,x.unit_minor,x.vat_included,x.category,
      x.discount_bps,x.quantity,x.discount_minor) m
    where p_tax->>'rule'='before_tax' and x.quote_id=p_quote and x.unit_minor is not null and l.id=x.id
$$;

-- The draft of a change of money that only a person makes, on the web, and that the customer does not have yet.
create function weft.quote_open(p_quote uuid) returns weft.quotes
language plpgsql security definer set search_path='' as $$
declare q weft.quotes; c weft.contacts;
begin
  if not weft.quote_sales_on() then raise exception 'sales quotes are not enabled' using errcode='55000'; end if;
  select * into q from weft.quotes where id=p_quote for update;
  select * into c from weft.contacts where id=q.contact_id and merged_into is null;
  if c.id is null or not weft.grant_covers(weft.require_full_person(),'quote','update','{lines}',q.id,array[c.site_id],c.assignee) then
    raise exception 'no bundle changes this quote' using errcode='42501'; end if;
  if weft.quote_with_customer(q) then
    raise exception 'the customer already has this quote' using errcode='P3942'; end if;
  if q.status<>'draft' then raise exception 'only a draft changes' using errcode='22023'; end if;
  return q;
end $$;

-- p_seen_bps and p_seen_minor are the discount that the page showed. The price stays as it is, so a
-- line that a plugin checks takes a discount too, and it is checked again.
create function weft.quote_line_discount(p_call uuid,p_quote uuid,p_line uuid,p_bps integer,p_minor bigint,
  p_seen_bps integer,p_seen_minor bigint,p_zero boolean) returns text[]
language plpgsql security definer set search_path='' as $$
declare company uuid; q weft.quotes; l weft.quote_lines; m record; was bigint; problem jsonb; kept text[];
begin
  if (weft.current_proof()).credential is distinct from 'web' then
    raise exception 'assistant_excluded' using errcode='42501'; end if;
  company:=weft.team_effect(p_call,'core.quote_line.discounted','quote',p_quote);
  q:=weft.quote_open(p_quote);
  select * into l from weft.quote_lines where id=p_line and quote_id=q.id for update;
  if l.unit_minor is null or (l.discount_bps,l.discount_minor) is distinct from (p_seen_bps,p_seen_minor) then
    perform weft.line_refuse('{"problem":"quote_changed"}'); end if;
  if l.price_id is null then raise exception 'a free line has no discount' using errcode='22023'; end if;
  if (p_bps,p_minor) is not distinct from (l.discount_bps,l.discount_minor) then
    raise exception 'the line needs another discount' using errcode='22023'; end if;
  was:=weft.quote_payable(q.id);
  m:=weft.line_money(q.tax_snapshot,q.discount_bps,l.unit_minor,l.vat_included,l.category,p_bps,l.quantity,p_minor);
  update weft.quote_lines set discount_bps=p_bps,discount_minor=p_minor,net_minor=m.net,vat_minor=m.vat,
    gross_minor=m.net+m.vat where id=l.id;
  if l.checked then
    problem:=weft.quote_lines_problem(q.id,true,l.id);
    if problem is not null then perform weft.line_refuse(problem); end if;
  end if;
  if was>0 and p_zero is not true and weft.quote_payable(q.id)=0 then
    perform weft.line_refuse('{"problem":"total_zero"}'); end if;
  insert into weft.quote_line_facts(company_id,id,quote_id,line_id,op,kind,price_id,body,quantity,category,
      discount_bps,discount_minor,unit_minor,list_minor,was_discount_bps,was_discount_minor)
    values(company,p_call,q.id,l.id,'discounted',l.kind,l.price_id,l.body,l.quantity,l.category,
      p_bps,p_minor,l.unit_minor,l.list_minor,l.discount_bps,l.discount_minor);
  kept:=array[l.id::text,l.discount_bps::text,coalesce(l.discount_minor::text,''),p_bps::text,coalesce(p_minor::text,'')];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;

-- The discount of the document and the amount to pay that the person wrote, both together. p_seen is
-- the total that the page showed.
create function weft.quote_discount_set(p_call uuid,p_quote uuid,p_bps integer,p_minor bigint,p_pay bigint,
  p_seen bigint,p_zero boolean) returns text[]
language plpgsql security definer set search_path='' as $$
declare company uuid; q weft.quotes; was bigint; total bigint; cut bigint; kept text[];
begin
  if (weft.current_proof()).credential is distinct from 'web' then
    raise exception 'assistant_excluded' using errcode='42501'; end if;
  company:=weft.team_effect(p_call,'core.quote.discounted','quote',p_quote);
  q:=weft.quote_open(p_quote);
  if (p_bps between 0 and 10000) is not true or p_minor is not null and (p_bps<>0 or p_minor<1) or p_pay<0 then
    raise exception 'invalid document discount' using errcode='22023'; end if;
  if coalesce(q.tax_snapshot->>'rule','none')='none' then perform weft.line_refuse('{"problem":"discount_rule"}'); end if;
  was:=weft.quote_payable(q.id);
  if was is distinct from p_seen then perform weft.line_refuse('{"problem":"quote_changed"}'); end if;
  update weft.quotes set discount_bps=p_bps,discount_minor=p_minor,rounding_minor=null,discount_removed=null where id=q.id;
  if p_bps<>q.discount_bps then perform weft.quote_lines_percent(q.id,q.tax_snapshot,p_bps); end if;
  total:=weft.quote_payable(q.id);
  if p_pay>total then perform weft.line_refuse('{"problem":"rounding_over"}'); end if;
  cut:=nullif(total-p_pay,0);
  if (p_bps,p_minor,cut) is not distinct from (q.discount_bps,q.discount_minor,q.rounding_minor)
    and q.discount_removed is null then
    raise exception 'the quote needs another discount' using errcode='22023'; end if;
  update weft.quotes set rounding_minor=cut where id=q.id and cut is not null;
  total:=total-coalesce(cut,0);
  if was>0 and total=0 and p_zero is not true then perform weft.line_refuse('{"problem":"total_zero"}'); end if;
  perform weft.quote_outdated(company,q.id);
  kept:=array[q.discount_bps::text,coalesce(q.discount_minor::text,''),coalesce(q.rounding_minor::text,''),was::text,
    p_bps::text,coalesce(p_minor::text,''),coalesce(cut::text,''),total::text];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;

-- A new line with a discount in the currency. Without a price it has the one of the list.
create function weft.quote_line_add_less(p_call uuid,p_line uuid,p_quote uuid,p_kind text,p_price uuid,p_body text,
  p_quantity integer,p_category text,p_unit bigint,p_included boolean,p_less bigint) returns text[]
language plpgsql security definer set search_path='' as $$
declare kept text[];
begin
  if (weft.current_proof()).credential is distinct from 'web' then
    raise exception 'assistant_excluded' using errcode='42501'; end if;
  perform weft.require_full_person();
  if p_less is null then raise exception 'the line needs a discount' using errcode='22023'; end if;
  perform weft.quote_open(p_quote);
  kept:=weft.quote_line_add_base(p_call,p_line,p_quote,p_kind,p_price,p_body,p_quantity,p_category,0,p_unit,p_included,p_less);
  if weft.quote_payable(p_quote)=0 and p_less=(select l.unit_minor*l.quantity from weft.quote_lines l where l.id=p_line) then
    perform weft.line_refuse('{"problem":"total_zero"}'); end if;
  return kept;
end $$;

-- A new revision keeps the discount of the document. The rules for discounts and taxes can be other
-- ones now: where it no longer fits, or would take the total to zero, the revision goes on without
-- it, because the quote before can no longer change. The rounding stays only for the same total.
-- Returns what was lost, as quote_discount_set does, for the history.
create function weft.quote_discounts_carry(p_from weft.quotes,p_to uuid) returns text[]
language plpgsql set search_path='' as $$
declare q weft.quotes; was bigint:=weft.quote_payable(p_from.id); total bigint; gone boolean:=false;
begin
  select * into q from weft.quotes where id=p_to;
  if q.tax_snapshot->>'rule'='none' then
    gone:=p_from.discount_bps>0 or p_from.discount_minor is not null or coalesce(p_from.rounding_minor,0)>0;
  else
    begin
      update weft.quotes set discount_minor=p_from.discount_minor where id=p_to and p_from.discount_minor is not null;
      gone:=was>0 and weft.quote_payable(p_to)=0 and (p_from.discount_bps>0 or p_from.discount_minor is not null);
    exception when sqlstate 'P3941' then gone:=true;
    end;
  end if;
  if gone then
    update weft.quotes set discount_bps=0,discount_minor=null,discount_removed=true where id=p_to;
    if q.discount_bps>0 then perform weft.quote_lines_percent(p_to,q.tax_snapshot,0); end if;
  elsif p_from.rounding_minor is not null and q.tax_snapshot->>'rule'<>'none' then
    update weft.quotes set rounding_minor=case when weft.quote_payable(p_to)=was+p_from.rounding_minor
      then p_from.rounding_minor else 0 end where id=p_to;
  end if;
  select * into q from weft.quotes where id=p_to; total:=weft.quote_payable(p_to);
  if not gone and coalesce(q.rounding_minor,0)=coalesce(p_from.rounding_minor,0) then return null; end if;
  return array[p_from.discount_bps::text,coalesce(p_from.discount_minor::text,''),coalesce(p_from.rounding_minor::text,''),was::text,
    q.discount_bps::text,coalesce(q.discount_minor::text,''),coalesce(nullif(q.rounding_minor,0)::text,''),total::text];
end $$;

-- The document of this draft as it would be with these lines at its end. A proposal shows it, and
-- its save compares it.
create function weft.quote_with_lines(p_quote uuid,p_lines jsonb) returns jsonb
language sql stable security definer set search_path='' as $$
  select weft.document_amounts(d-'roundingMinor'||jsonb_build_object('lines',d->'lines'||coalesce((
      select jsonb_agg(jsonb_build_object('quantity',l->'quantity','money',l||jsonb_build_object('unitMinor',l->'amountMinor')))
        from jsonb_array_elements(p_lines) l),'[]')))
    from (select weft.quote_document_for(p_quote) d) x
$$;

-- An order keeps the discount that was signed, over the lines it has now. A change that moves the
-- total removes the rounding.
create function weft.order_amounts(p_prior jsonb,p_next jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare cut bigint:=(p_prior->>'roundingMinor')::bigint; plain jsonb:=weft.document_amounts(p_next-'roundingMinor');
begin
  if (cut>0) is not true then return plain; end if;
  if coalesce(weft.payment_total(plain),0)=weft.payment_total(p_prior)+cut then return weft.document_amounts(p_next); end if;
  return plain||'{"roundingMinor":"0"}';
end $$;

alter function weft.payment_total(jsonb) rename to payment_total_lines;
create function weft.payment_total(doc jsonb) returns numeric language sql immutable set search_path='' as $$
  select case when doc ? 'totals' then (doc#>>'{totals,payableMinor}')::numeric else weft.payment_total_lines(doc) end
$$;

-- The undo of a discount is another discount: the one before.
alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_before_discounts;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
declare x weft.quote_line_facts; q weft.quotes; k jsonb; input jsonb;
begin
  if f.action_id is distinct from 'core.quote_line.discounted' and f.action_id is distinct from 'core.quote.discounted' then
    return weft.history_before_discounts(p_person,f); end if;
  select * into q from weft.quotes where company_id=f.company_id and id=f.target_id;
  if f.outcome<>'succeeded' or f.retain_until<=statement_timestamp() or q.status is distinct from 'draft'
    or weft.quote_with_customer(q) or not weft.quote_sales_on()
    or not (weft.history_record_fields(p_person,'quote',q.id,false) @> '{lines}'::text[]) then return null; end if;
  if f.action_id='core.quote_line.discounted' then
    select a.* into x from weft.quote_line_facts a join weft.quote_lines l on l.id=a.line_id and l.quote_id=a.quote_id
      where a.company_id=f.company_id and a.id=f.id and a.quote_id=q.id and a.op='discounted'
        and (l.discount_bps,l.discount_minor) is not distinct from (a.discount_bps,a.discount_minor);
    if x.id is null then return null; end if;
    input:=jsonb_build_object('lineId',x.line_id,'discountBps',x.was_discount_bps,'discountMinor',x.was_discount_minor::text,
      'seenBps',x.discount_bps,'seenMinor',x.discount_minor::text,'zero',true);
  else
    select c.body->'previous' into k from weft.audit_content c
      where c.company_id=f.company_id and c.fact_id=f.id and c.expires_at>statement_timestamp();
    -- A rounding comes back only to the total it was for.
    -- Closing the notice of a removed rounding or discount changed no amount, so nothing goes back.
    if k is null or (k->>0,k->>1,case k->>2 when '0' then '' else k->>2 end) is not distinct from (k->>4,k->>5,k->>6)
      or (q.discount_bps::text,coalesce(q.discount_minor::text,''),coalesce(q.rounding_minor::text,''))
        is distinct from (k->>4,k->>5,k->>6)
      or k->>2 not in ('','0') and weft.quote_payable(q.id)::text<>k->>7 then return null; end if;
    input:=jsonb_build_object('discountBps',(k->>0)::integer,'discountMinor',nullif(k->>1,''),
      'payMinor',case when k->>2 not in ('','0') then k->>3 end,'seenMinor',weft.quote_payable(q.id)::text,'zero',true);
  end if;
  perform weft.audit_admitted('user',p_person::text,f.action_id,1,'quote',q.id);
  return jsonb_build_object('source',f.action_id||'@1','action',f.action_id||'@1','kind','quote','id',q.id,'input',input);
exception when insufficient_privilege then return null;
end $$;

-- The discount that a person set in this change, with the one before it.
create function weft.history_discount(p_fact uuid,p_action text) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('text',a.body,'currency',q.tax_snapshot->>'currency',
      'from',jsonb_build_object('bps',a.was_discount_bps,'minor',a.was_discount_minor::text),
      'to',jsonb_build_object('bps',a.discount_bps,'minor',a.discount_minor::text))
    from weft.quote_line_facts a join weft.quotes q on q.id=a.quote_id
    where p_action='core.quote_line.discounted' and a.company_id=weft.require_company() and a.id=p_fact and a.op='discounted'
  union all
  select jsonb_build_object('text',null,'currency',q.tax_snapshot->>'currency',
      'from',jsonb_build_object('bps',(k->>0)::integer,'minor',nullif(k->>1,''),'rounding',nullif(nullif(k->>2,''),'0'),'total',k->>3),
      'to',jsonb_build_object('bps',(k->>4)::integer,'minor',nullif(k->>5,''),'rounding',nullif(k->>6,''),'total',k->>7))
    from weft.audit_content c join weft.audit_facts f on f.company_id=c.company_id and f.id=c.fact_id
      join weft.quotes q on q.id=f.target_id,
      -- A revision says it after its own three values, and only when it lost something.
      lateral (select case p_action when 'core.quote.revised' then (c.body->'previous')-0-0-0 else c.body->'previous' end k) y
    where p_action in ('core.quote.discounted','core.quote.revised') and jsonb_array_length(k)=8 and c.company_id=weft.require_company() and c.fact_id=p_fact
      and c.expires_at>statement_timestamp()
$$;

alter function weft.quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean)
  rename to quote_line_add_plain;
do $patch$
declare f record; body text; done text;
begin
  -- The same function with one argument more.
  body:=pg_get_functiondef('weft.quote_line_add_plain(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean)'::regprocedure);
  execute replace(replace(body,'weft.quote_line_add_plain(','weft.quote_line_add_base('),
    'p_included boolean DEFAULT NULL::boolean)','p_included boolean DEFAULT NULL::boolean, p_less bigint DEFAULT NULL::bigint)');
  drop function weft.quote_line_add_plain(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean);
  body:=pg_get_functiondef('weft.quote_line_price(uuid,uuid,uuid,bigint,bigint)'::regprocedure);
  drop function weft.quote_line_price(uuid,uuid,uuid,bigint,bigint);
  execute replace(body,'p_seen bigint)','p_seen bigint, p_zero boolean DEFAULT false)');
  for f in select *,row_number() over() n from (values
    ('quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint)',
      'p_discount,p_quantity);',$x$p_discount,p_quantity,p_less);$x$),
    ('quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint)',
      'or p_included is not null then
      raise exception ''text',$x$or p_included is not null or p_less is not null then
      raise exception 'text$x$),
    ('quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint)',
      'if p_discount is distinct from 0 then raise','if p_discount is distinct from 0 or p_less is not null then raise'),
    ('quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint)',
      'gross_minor=m.net+m.vat,list_minor=listed',$x$gross_minor=m.net+m.vat,list_minor=listed,discount_minor=p_less$x$),
    ('quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint)',
      'unit_minor=unit,list_minor=listed
    where id=p_call',$x$unit_minor=unit,list_minor=listed,discount_minor=p_less
    where id=p_call$x$),
    -- An agent gives no discount, and adds no price where a person set one.
    ('quote_line_add(uuid,uuid,uuid,text,uuid,text,integer,text,integer)','and discount_bps <> 0',
      $x$and (discount_bps <> 0 or coalesce(discount_minor, rounding_minor) is not null)$x$),
    ('order_change_input(jsonb)',$x$or p_change->>'unitMinor' is not null$x$,
      $x$or p_change->>'discountMinor' is not null or p_change->>'unitMinor' is not null$x$),
    ('order_revision_input(uuid,uuid,jsonb)',$x$and (r.document->>'discountBps')::integer is distinct from 0$x$,
      $x$and ((r.document->>'discountBps')::integer is distinct from 0
           or r.document ?| array['discountMinor','roundingMinor'])$x$),
    ('quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)','l.discount_bps,l.quantity);',$x$l.discount_bps,l.quantity,l.discount_minor);$x$),
    ('quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)','discount_bps,unit_minor,list_minor,was_minor',
      $x$discount_bps,discount_minor,unit_minor,list_minor,was_minor$x$),
    ('quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)','l.discount_bps,unit,listed',$x$l.discount_bps,l.discount_minor,unit,listed$x$),
    -- A discount in the currency can take all of a price above zero.
    ('quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)','kept text[];','kept text[]; was bigint;'),
    ('quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)','m:=weft.line_money(',$x$was:=weft.quote_payable(q.id);
  m:=weft.line_money($x$),
    ('quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)','gross_minor=m.net+m.vat where id=l.id;',$x$gross_minor=m.net+m.vat where id=l.id;
  if was>0 and p_zero is not true and weft.quote_payable(q.id)=0 then
    perform weft.line_refuse('{"problem":"total_zero"}'); end if;$x$),
    ('history_before_discounts(uuid,weft.audit_facts)','then x.was_minor::text end)','then x.was_minor::text end,''zero'',true)'),
    ('order_store()','weft.quote_document_for(new.quote_id)',$x$weft.quote_document_for(new.quote_id)-'discountRemoved'$x$),
    ('quote_line_remove(uuid,uuid,uuid)','category, discount_bps, unit_minor, list_minor
',$x$category, discount_bps, unit_minor, list_minor, discount_minor
$x$),
    ('quote_line_remove(uuid,uuid,uuid)','found_line.unit_minor, found_line.list_minor
',$x$found_line.unit_minor, found_line.list_minor, found_line.discount_minor
$x$),
    ('quote_line_guard()','old.category,old.discount_bps)',$x$old.category,old.discount_bps,old.discount_minor)$x$),
    ('quote_line_guard()','new.category,new.discount_bps)',$x$new.category,new.discount_bps,new.discount_minor)$x$),
    ('history_inverse_s36(uuid,weft.audit_facts)','or (current_line.unit_minor,current_line.list_minor) is distinct from (added.unit_minor,added.list_minor)',
      $x$or (current_line.unit_minor,current_line.list_minor,current_line.discount_bps,current_line.discount_minor)
         is distinct from (added.unit_minor,added.list_minor,added.discount_bps,added.discount_minor)$x$),
    ('quote_document_for(uuid)',$x$then pg_catalog.jsonb_build_object(
        'unitMinor'$x$,$x$then pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
        'discountMinor', l.discount_minor::text, 'unitMinor'$x$),
    ('quote_document_for(uuid)',$x$l.gross_minor::text
      ) end$x$,$x$l.gross_minor::text
      )) end$x$),
    ('quote_document_for(uuid)',$x$(select pg_catalog.jsonb_build_object(
      'tax'$x$,$x$(select weft.document_amounts(pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'discountMinor', q.discount_minor::text, 'roundingMinor', q.rounding_minor::text,
      'discountRemoved', q.discount_removed)) || pg_catalog.jsonb_build_object(
      'tax'$x$),
    ('quote_document_for(uuid)',$x$coalesce(lines, '[]'::jsonb)
    )$x$,$x$coalesce(lines, '[]'::jsonb)
    ))$x$),
    ('quote_revise(uuid,uuid,uuid)',$x$line.discount_bps, snap->>'rounding');$x$,
      $x$line.discount_bps, snap->>'rounding') - coalesce(line.discount_minor, 0);$x$),
    ('quote_revise(uuid,uuid,uuid)','gross_minor, list_minor, data',$x$gross_minor, list_minor, discount_minor, data$x$),
    ('quote_revise(uuid,uuid,uuid)','line.list_minor, line.data',$x$line.list_minor, line.discount_minor, line.data$x$),
    ('quote_revise(uuid,uuid,uuid)','perform weft.quote_lines_ready(p_id, true);',
      $x$kept := weft.quote_discounts_carry(found_quote, p_id);
    perform weft.quote_lines_ready(p_id, true);$x$),
    ('quote_revise(uuid,uuid,uuid)','(found_quote.revision + 1)::text];','(found_quote.revision + 1)::text] || kept;'),
    ('order_amend(jsonb,jsonb,jsonb,uuid)',$x$reduction integer:=(p_change->>'discountBps')::integer;$x$,
      $x$reduction integer:=(p_change->>'discountBps')::integer; less bigint:=(p_change->>'discountMinor')::bigint;$x$),
    ('order_amend(jsonb,jsonb,jsonb,uuid)','if reduction<>0 or',$x$if reduction<>0 or less is not null or$x$),
    ('order_amend(jsonb,jsonb,jsonb,uuid)','if reduction<>0 then raise','if reduction<>0 or less is not null then raise'),
    ('order_amend(jsonb,jsonb,jsonb,uuid)','reduction,qty);',$x$reduction,qty,less);$x$),
    ('order_amend(jsonb,jsonb,jsonb,uuid)',$x$'grossMinor',(m.net+m.vat)::text);$x$,
      $x$'grossMinor',(m.net+m.vat)::text)||jsonb_strip_nulls(jsonb_build_object('discountMinor',less::text));$x$),
    ('order_amend(jsonb,jsonb,jsonb,uuid)',$x$return jsonb_set(p_doc,'{lines}',lines-position);$x$,
      $x$return weft.order_amounts(p_doc,jsonb_set(p_doc,'{lines}',lines-position));$x$),
    ('order_amend(jsonb,jsonb,jsonb,uuid)',$x$return jsonb_set(p_doc,'{lines}',lines||$x$,
      $x$return weft.order_amounts(p_doc,jsonb_set(p_doc,'{lines}',lines||$x$),
    ('order_amend(jsonb,jsonb,jsonb,uuid)',$x$'known',k.id is not null,'money',money));$x$,
      $x$'known',k.id is not null,'money',money)));$x$),
    -- The export for the person says each discount.
    ('person_request(uuid,text)',$x$'discountBps',q.discount_bps,'lines',$x$,$x$'discountBps',q.discount_bps,'discountMinor',q.discount_minor::text,
      'roundingMinor',nullif(q.rounding_minor,0)::text,'lines',$x$),
    ('person_request(uuid,text)',$x$price_id,list_minor}'::text[]$x$,$x$price_id,list_minor}'::text[]
        -case when l.discount_minor is null then 'discount_minor' else '' end$x$),
    ('quote_proposal(uuid,uuid,integer,text,jsonb)',$x$'before',before,$x$,
      $x$'before',before,'amounts',case when coalesce(q.discount_minor,q.rounding_minor) is not null then
      jsonb_build_object('before',weft.quote_document_for(p_quote)->'totals','after',weft.quote_with_lines(p_quote,
        (select jsonb_agg(x->'summary') from jsonb_array_elements(shown) x where x ? 'summary'))->'totals') end,$x$),
    ('record_history_for(text,uuid,uuid)',$x$else r.item||jsonb_build_object('price',p.v) end$x$,
      $x$else r.item||jsonb_build_object('price',p.v) end||case when p.d is null then '{}' else jsonb_build_object('discount',p.d) end$x$),
    ('record_history_for(text,uuid,uuid)',$x$r.item->>'action') v
$x$,$x$r.item->>'action') v,weft.history_discount((r.item->>'id')::uuid,r.item->>'action') d
$x$)
  ) v(name,needle,replacement) order by name,n loop
    -- The changes of one function belong together.
    if f.name is distinct from done then
      if done is not null then execute body; end if;
      body:=pg_get_functiondef(('weft.'||f.name)::regprocedure); done:=f.name;
    end if;
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    body:=replace(body,f.needle,f.replacement);
  end loop;
  execute body;
end $patch$;

revoke all on function weft.split_minor(bigint,bigint[]),weft.document_amounts(jsonb),weft.line_tax(bigint,boolean,integer),
  weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer,bigint),weft.quote_amounts(uuid),weft.quote_payable(uuid),
  weft.quote_lines_amounts(),weft.quote_open(uuid),weft.quote_lines_percent(uuid,jsonb,integer),
  weft.quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean),weft.quote_line_discount(uuid,uuid,uuid,integer,bigint,integer,bigint,boolean),
  weft.quote_discount_set(uuid,uuid,integer,bigint,bigint,bigint,boolean),
  weft.quote_line_add_less(uuid,uuid,uuid,text,uuid,text,integer,text,bigint,boolean,bigint),
  weft.quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint),
  weft.quote_discounts_carry(weft.quotes,uuid),weft.quote_with_lines(uuid,jsonb),weft.order_amounts(jsonb,jsonb),
  weft.payment_total(jsonb),weft.history_inverse(uuid,weft.audit_facts),weft.history_discount(uuid,text) from public;
grant execute on function weft.quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean),
  weft.quote_line_discount(uuid,uuid,uuid,integer,bigint,integer,bigint,boolean),
  weft.quote_discount_set(uuid,uuid,integer,bigint,bigint,bigint,boolean),
  weft.quote_line_add_less(uuid,uuid,uuid,text,uuid,text,integer,text,bigint,boolean,bigint),
  weft.quote_with_lines(uuid,jsonb) to weft_business;
