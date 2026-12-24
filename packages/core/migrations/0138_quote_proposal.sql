-- SPDX-License-Identifier: AGPL-3.0-only
-- A plugin screen proposes lines for a quote. One page of Weft shows them with the summary that a
-- save would write, also before the quote exists, and one save writes the quote and its lines.

-- What a line costs in a quote with this tax and this discount: the only place that works it out.
create function weft.line_offer(p_snap jsonb,p_total_discount integer,p_kind text,p_data jsonb,p_quantity integer,
  p_category text,p_discount integer,p_language text) returns jsonb
language plpgsql stable set search_path='' as $$
declare price record; verdict jsonb; rate integer; amount bigint; net bigint; vat bigint;
begin
  verdict:=weft.line_check(weft.line_rules(p_kind),p_data);
  if verdict ? 'problem' then perform weft.line_refuse(verdict); end if;
  select p.id,p.withdrawn_at,p.amount_minor,l.id as list,l.currency,l.vat_included into price
    from weft.prices p join weft.price_lists l on l.id=p.price_list_id and l.currency=p_snap->>'currency'
    where p.line_kind=p_kind and p.line_item=verdict->'item' order by p.withdrawn_at desc nulls first limit 1;
  if price.id is null then perform weft.line_refuse('{"problem":"price_missing"}'); end if;
  if price.withdrawn_at is not null then perform weft.line_refuse('{"problem":"price_withdrawn"}'); end if;
  rate:=(select c->>'rate_bps' from jsonb_array_elements(p_snap->'categories') c where c->>'id'=p_category);
  if rate is null or (p_quantity between 1 and 9999 and p_language in ('it','en')) is not true then
    raise exception 'a line needs a category of its quote, a quantity and a language' using errcode='22023'; end if;
  amount:=weft.quote_discount(price.amount_minor*p_quantity,p_discount,p_snap->>'rounding');
  if p_snap->>'rule'='before_tax' then amount:=weft.quote_discount(amount,p_total_discount,p_snap->>'rounding'); end if;
  net:=case when price.vat_included then weft.tax_div_half_up(amount*10000,10000+rate) else amount end;
  vat:=case when price.vat_included then amount-net else weft.tax_div_half_up(amount*rate,10000) end;
  return jsonb_build_object('priceId',price.id,'listId',price.list,'amountMinor',price.amount_minor::text,
    'currency',price.currency,'vatIncluded',price.vat_included,'category',p_category,'rateBps',rate,
    'quantity',p_quantity,'discountBps',p_discount,'quoteDiscountBps',p_total_discount,
    'text',verdict#>>array['text',p_language],'netMinor',net::text,'vatMinor',vat::text,'grossMinor',(net+vat)::text);
end $$;
revoke all on function weft.line_offer(jsonb,integer,text,jsonb,integer,text,integer,text) from public;

create or replace function weft.quote_line_offer(p_quote uuid,p_kind text,p_data jsonb,p_quantity integer,
  p_category text,p_discount integer,p_language text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare person uuid:=weft.require_web_credential(); q record;
begin
  select x.tax_snapshot as snap,x.discount_bps as discount into q from weft.quotes x
    join weft.contacts c on c.id=x.contact_id and c.merged_into is null where x.id=p_quote
      and weft.grant_covers(person,'quote','update','{lines}',x.id,array[c.site_id],c.assignee);
  if not found or not weft.catalog_can_read() then
    raise exception 'no bundle adds a line with a price to this quote' using errcode='42501'; end if;
  return weft.line_offer(q.snap,q.discount,p_kind,p_data,p_quantity,p_category,p_discount,p_language);
end $$;

-- The choices of a line with the names of the card. A value outside the card is left out, so no
-- text of the proposal ever comes back.
create function weft.line_choices(rules jsonb,p_data jsonb) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('part',rules#>array['parts','names',u.value->>'part'],
      'name',f.value->'name','value',coalesce(f.value#>array['values',v.x#>>'{}'],
        jsonb_build_object('it',v.x#>>'{}','en',v.x#>>'{}'))) order by u.n,f.n),'[]')
    from (select p_data as value,0 as n,rules->'fields' as fields union all
      select x.value,x.n,rules#>'{parts,fields}' from jsonb_array_elements(case
        when jsonb_typeof(p_data->'parts')='array' then p_data->'parts' else '[]' end) with ordinality x(value,n)) u
    cross join lateral jsonb_array_elements(u.fields) with ordinality f(value,n)
    cross join lateral (select u.value->(f.value->>'key') as x) v
    where weft.line_value(f.value,v.x)
$$;
revoke all on function weft.line_choices(jsonb,jsonb) from public;

-- A quote that the customer already has: a link that opens, a letter that left or may have left, a
-- signature that has started, or an order.
create function weft.quote_with_customer(q weft.quotes) returns boolean
language sql stable set search_path='' as $$
  select q.status='accepted'
    or exists(select from weft.quote_shares s where s.company_id=q.company_id and s.quote_id=q.id and weft.quote_share_live(s))
    or exists(select from weft.quote_letters l where l.company_id=q.company_id and l.quote_id=q.id
      and l.send_state in ('sending','sent','uncertain'))
    or exists(select from weft.quote_signing_requests r where r.company_id=q.company_id and r.quote_id=q.id
      and r.state='open' and r.expires_at>clock_timestamp())
$$;
revoke all on function weft.quote_with_customer(weft.quotes) from public;

-- Up to eight proposed lines for a contact, as a save would write them now: in a new quote, or in
-- one of its drafts. Each line has its summary or the reason of its refusal. With a draft come its
-- lines of now, for the total of the whole quote. `drafts` are the ones that can take the lines.
-- Saves nothing.
create function weft.quote_proposal(p_contact uuid,p_quote uuid,p_discount integer,p_language text,p_lines jsonb)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare person uuid:=weft.require_web_credential(); snap jsonb; total integer:=p_discount; allowed boolean;
  q weft.quotes; before jsonb; l jsonb; rules jsonb; verdict jsonb; offer jsonb; shown jsonb:='[]'; reason text;
begin
  if not weft.quote_sales_on() then raise exception 'sales quotes are not enabled' using errcode='55000'; end if;
  select weft.catalog_can_read() and weft.grant_covers(person,'quote','update','{lines}',p_quote,array[c.site_id],c.assignee)
      and (p_quote is not null or weft.may_create_quote(c.id)) into allowed
    from weft.contacts c where c.id=p_contact and c.merged_into is null;
  if allowed is not true then
    raise exception 'no bundle quotes for this contact' using errcode='42501'; end if;
  if p_quote is null then
    snap:=weft.document_tax_snapshot(weft.require_company(),clock_timestamp());
    if snap is null then raise exception 'a ready tax regime is required' using errcode='P3601'; end if;
    if total<>0 and snap->>'rule'='none' then
      raise exception 'invalid document discount' using errcode='22023'; end if;
  else
    select x.* into q from weft.quotes x where x.id=p_quote and x.contact_id=p_contact;
    if weft.quote_with_customer(q) then raise exception 'the customer already has this quote' using errcode='P3942'; end if;
    if q.status is distinct from 'draft' then
      raise exception 'no draft of this contact' using errcode='42501'; end if;
    snap:=q.tax_snapshot; total:=q.discount_bps; before:=weft.quote_document_for(p_quote)->'lines';
  end if;
  if (jsonb_array_length(p_lines) between 1 and 8) is not true then
    raise exception 'a proposal has one to eight lines' using errcode='22023'; end if;
  for l in select value from jsonb_array_elements(p_lines) loop
    rules:=weft.line_rules(l->>'kind'); verdict:=weft.line_check(rules,l->'data');
    begin
      offer:=weft.line_offer(snap,total,l->>'kind',l->'data',(l->>'quantity')::integer,
        -- The first category of the quote, until the person chooses one that it has.
        (select c.value->>'id' from jsonb_array_elements(snap->'categories') with ordinality c
          order by c.value->>'id' is not distinct from l->>'category' desc,c.ordinality limit 1),
        (l->>'discountBps')::integer,p_language);
      offer:=jsonb_build_object('summary',offer,'open',verdict ? 'open',
        'list',(select p.name from weft.price_lists p where p.id=(offer->>'listId')::uuid));
    exception when sqlstate 'P3941' then
      get stacked diagnostics reason=pg_exception_detail; offer:=jsonb_build_object('refusal',reason::jsonb);
    end;
    shown:=shown||jsonb_build_array(offer||jsonb_build_object('name',rules->'name','choices',weft.line_choices(rules,l->'data')));
  end loop;
  return jsonb_build_object('tax',snap,'discountBps',total,'lines',shown,'before',before,'drafts',
    (select coalesce(jsonb_agg(x.id),'[]') from weft.quotes x
      where x.contact_id=p_contact and x.status='draft' and not weft.quote_with_customer(x)));
end $$;
revoke all on function weft.quote_proposal(uuid,uuid,integer,text,jsonb) from public;
grant execute on function weft.quote_proposal(uuid,uuid,integer,text,jsonb) to weft_business;

-- A proposal is saved once in the company. The identifier of its first line comes from the proposal
-- alone, and the fact of that line stays when somebody deletes the line. Null when it is not saved
-- yet. The quote is null for a person who may not read it.
create index quote_line_facts_line_idx on weft.quote_line_facts (company_id, line_id);
create function weft.quote_proposal_place(p_line uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare home record;
begin
  perform weft.require_web_credential();
  select q.id,q.contact_id into home from weft.quote_line_facts f join weft.quotes q on q.id=f.quote_id
    where f.line_id=p_line limit 1;
  if home.id is null then return null; end if;
  return jsonb_build_object('quote',(select jsonb_build_object('id',q.id,'number',q.number,'revision',q.revision,
    'title',q.title) from weft.quotes_for(home.contact_id) q where q.id=home.id));
end $$;
revoke all on function weft.quote_proposal_place(uuid) from public;
grant execute on function weft.quote_proposal_place(uuid) to weft_business;

-- The first step of a save, under the locks of the lines that follow. The answer is the quote before
-- them: the caller works out the total with the proposed lines and compares it with the one shown.
create function weft.quote_proposal_start(p_quote uuid,p_contact uuid,p_line uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare q weft.quotes;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(weft.require_company());
  select x.* into q from weft.quotes x where x.id=p_quote and x.contact_id=p_contact for update;
  if q.id is null then raise exception 'no quote of this contact' using errcode='42501'; end if;
  if weft.quote_proposal_place(p_line) is not null then
    raise exception 'this proposal is saved already' using errcode='23505'; end if;
  if weft.quote_with_customer(q) then raise exception 'the customer already has this quote' using errcode='P3942'; end if;
  return weft.quote_document_for(p_quote);
end $$;
revoke all on function weft.quote_proposal_start(uuid,uuid,uuid) from public;
grant execute on function weft.quote_proposal_start(uuid,uuid,uuid) to weft_business;
