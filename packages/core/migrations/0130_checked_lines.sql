-- SPDX-License-Identifier: AGPL-3.0-only
-- A plugin may declare the lines it allows as data in its signed card. The database checks
-- every such line it saves, whoever writes it, and runs no plugin code. The price comes from
-- the price list: a price may name one article of one line kind, and may be withdrawn.
alter table weft.quote_line_kinds add column checked boolean not null default false;
-- "checked" is written with the line. A kind declared later changes no line that exists.
alter table weft.quote_lines add column checked boolean not null default false, add column data jsonb,
  add constraint quote_lines_data check (data is null or (checked and jsonb_typeof(data)='object'
    and octet_length(data::text)<=4096));
alter table weft.prices add column withdrawn_at timestamptz,
  add column line_kind text, add column line_item jsonb,
  add constraint prices_line check ((line_kind is null)=(line_item is null));
create unique index prices_line_item on weft.prices(company_id,line_kind,line_item)
  where line_kind is not null and withdrawn_at is null;

-- The reason travels as JSON in the detail: problem, line position, part and field names.
create function weft.line_refuse(p_problem jsonb) returns void language plpgsql set search_path='' as $$
begin
  raise exception 'quote line refused' using errcode='P3941', detail=p_problem::text;
end $$;
revoke all on function weft.line_refuse(jsonb) from public;

-- The rules now: the plugin of the kind must be on, intact and signed. The card is read once:
-- the inner row holds it in memory for the comparison and for the rules.
create function weft.line_rules(p_kind text) returns jsonb language plpgsql stable set search_path='' as $$
declare found_card record;
begin
  select c.state,c.integrity_failed,c.card=g.manifest as signed,(select e->'check'
      from jsonb_array_elements(c.card#>'{data,adds,lineKinds}') e where e->>'key'=p_kind) as rules
    into found_card
    from (select p.company_id,p.id,p.state,p.integrity_failed,p.manifest||'{}' as card,k.publisher
      from weft.quote_line_kinds k join weft.plugins p on p.company_id=k.company_id and p.plugin_id=k.provider
      where k.key=p_kind and k.checked offset 0) c
    left join weft.private_plugin_packages g on g.company_id=c.company_id and g.plugin=c.id
    where c.card->>'publisher'=c.publisher;
  return case when found_card.integrity_failed then '{"problem":"plugin_damaged"}'
    when found_card.state is distinct from 'enabled' then '{"problem":"plugin_off"}'
    when found_card.signed is not true then '{"problem":"plugin_damaged"}'
    else coalesce(found_card.rules,'{"problem":"plugin_changed"}') end;
end $$;
revoke all on function weft.line_rules(text) from public;

create function weft.line_value(p_field jsonb,p_value jsonb) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(case
    when p_field ? 'values' then jsonb_typeof(p_value)='string' and p_field->'values' ? (p_value#>>'{}')
    when jsonb_typeof(p_value)='number' and p_value#>>'{}' ~ '^[0-9]{1,7}$'
      then (p_value#>>'{}')::integer between (p_field->>'min')::integer and (p_field->>'max')::integer
  end,false)
$$;
revoke all on function weft.line_value(jsonb,jsonb) from public;

-- True or false, and null when nothing is against the row but a field it names is missing.
create function weft.line_match(p_when jsonb,p_data jsonb) returns boolean
language sql immutable set search_path='' as $$
  select case when bool_or(not fits) then false when bool_or(fits is null) then null else true end
    from (select case when not p_data ? w.key then null
      when w.value ? 'in' then w.value->'in' ? (p_data->>w.key)
      else (p_data->>w.key)::integer between (w.value->>'min')::integer and (w.value->>'max')::integer
    end as fits from jsonb_each(p_when) w) tested
$$;
revoke all on function weft.line_match(jsonb,jsonb) from public;

-- The one form of a line's text: what a save keeps, what the rules write, what is compared.
create function weft.quote_line_text(p_text text) returns text
language plpgsql immutable set search_path='' as $$ begin return btrim(p_text); end $$;
revoke all on function weft.quote_line_text(text) from public;

-- {"problem",...} or {"item","text"[,"open"]}. "open" names the first part to complete.
create function weft.line_check(rules jsonb,p_data jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  plain jsonb:=p_data-'parts'; spec jsonb:=rules->'parts'; units jsonb:='[{}]';
  f jsonb; v jsonb; unit jsonb; label jsonb; layout jsonb; whole jsonb; pending jsonb;
  it text; en text; bits_it text[]; bits_en text[];
  gone boolean; is_open boolean; allowed boolean; partial boolean;
begin
  if rules ? 'problem' then return rules; end if;
  if jsonb_typeof(p_data) is distinct from 'object' or (p_data ? 'parts')<>(rules ? 'parts')
    or plain-array(select x->>'key' from jsonb_array_elements(rules->'fields') x)<>'{}'
    then return '{"problem":"field"}'; end if;
  it:=rules#>>'{text,it}'; en:=rules#>>'{text,en}';
  for f in select value from jsonb_array_elements(rules->'fields') loop
    v:=plain->(f->>'key');
    if v is null then return jsonb_build_object('problem','incomplete','field',f->'name'); end if;
    if not weft.line_value(f,v) then return jsonb_build_object('problem','value','field',f->'name'); end if;
    it:=replace(it,'{'||(f->>'key')||'}',coalesce(f#>>array['values',v#>>'{}','it'],v#>>'{}'));
    en:=replace(en,'{'||(f->>'key')||'}',coalesce(f#>>array['values',v#>>'{}','en'],v#>>'{}'));
  end loop;
  if spec is not null then
    if jsonb_typeof(p_data->'parts')<>'array' or exists(select from jsonb_array_elements(p_data->'parts') x
      where jsonb_typeof(x)<>'object') then return '{"problem":"parts"}'; end if;
    select l into layout from jsonb_array_elements(spec->'layouts') l
      where weft.line_match(l->'when',plain)
        and jsonb_array_length(l->'parts')=jsonb_array_length(p_data->'parts')
        and l->'parts' <@ jsonb_path_query_array(p_data,'$.parts[*].part') limit 1;
    if layout is null then return '{"problem":"parts"}'; end if;
    select jsonb_agg(x.value order by n.ordinality) into units
      from jsonb_array_elements_text(layout->'parts') with ordinality n
      join jsonb_array_elements(p_data->'parts') x on x.value->>'part'=n.value;
  end if;
  for unit in select value from jsonb_array_elements(units) loop
    label:=spec->'names'->(unit->>'part'); unit:=unit-'part'; whole:=plain||unit;
    bits_it:='{}'; bits_en:='{}';
    if unit-array(select x->>'key' from jsonb_array_elements(spec->'fields') x)<>'{}'
      then return jsonb_build_object('problem','field','part',label); end if;
    for f in select value from jsonb_array_elements(spec->'fields') loop
      v:=unit->(f->>'key');
      if v is null then continue; end if;
      if not weft.line_value(f,v) then
        return jsonb_build_object('problem','value','part',label,'field',f->'name'); end if;
      bits_it:=bits_it||coalesce(f#>>array['values',v#>>'{}','it'],v#>>'{}');
      bits_en:=bits_en||coalesce(f#>>array['values',v#>>'{}','en'],v#>>'{}');
    end loop;
    -- A withdrawn row wins. A part holds exactly the fields its row names, or it is another row.
    select bool_or(hit and state='withdrawn'),bool_or(hit and exact and state='open'),
        bool_or(hit and exact and state='allowed'),bool_or(hit is null and exact and state<>'withdrawn')
      into gone,is_open,allowed,partial
      from (select coalesce(r->>'is','allowed') as state,weft.line_match(r->'when',whole) as hit,
          unit-array(select jsonb_object_keys(r->'when'))='{}' as exact
        from jsonb_array_elements(rules->'rows') r) tested;
    if gone then return jsonb_build_object('problem','withdrawn','part',label); end if;
    if is_open then pending:=coalesce(pending,label,'{}');
    elsif allowed is not true then
      if partial is not true then return jsonb_build_object('problem','combination','part',label); end if;
      return jsonb_build_object('problem','incomplete','part',label,'field',(select x->'name'
        from jsonb_array_elements(spec->'fields') with ordinality o(x,n)
        where not unit ? (x->>'key') order by n limit 1));
    end if;
    if label is not null then
      it:=it||'; '||(label->>'it')||': '||array_to_string(bits_it,' · ');
      en:=en||'; '||(label->>'en')||': '||array_to_string(bits_en,' · ');
    end if;
  end loop;
  return jsonb_build_object('text',
      jsonb_build_object('it',weft.quote_line_text(it),'en',weft.quote_line_text(en)),
    'item',(select jsonb_object_agg(k,plain->k) from jsonb_array_elements_text(rules->'item') k))
    ||case when pending is null then '{}' else jsonb_build_object('open',pending) end;
end $$;
revoke all on function weft.line_check(jsonb,jsonb) from public;

-- The only judge of the lines of a quote: the first problem, or null. Every way to revise,
-- accept, sign or send asks it, so the answer is the same. It reads one card for each kind,
-- and none for a quote without checked lines. An accepted quote is not judged again.
-- p_line: the line just written, which must also hold the text and the amount of today.
create function weft.quote_lines_problem(p_quote uuid,p_saving boolean default false,p_line uuid default null)
returns jsonb language plpgsql stable set search_path='' as $$
declare l record; cards jsonb:='{}'; verdict jsonb; problem text;
begin
  for l in select x.kind,x.data,x.position,x.body,x.unit_minor,p.amount_minor,p.line_kind,p.line_item,p.withdrawn_at
      from weft.quotes q join weft.quote_lines x on x.company_id=q.company_id and x.quote_id=q.id and x.checked
      left join weft.prices p on p.company_id=x.company_id and p.id=x.price_id
      where q.id=p_quote and case when p_line is null then q.status='draft' else x.id=p_line end
      order by x.position loop
    if not cards ? l.kind then cards:=cards||jsonb_build_object(l.kind,weft.line_rules(l.kind)); end if;
    verdict:=weft.line_check(cards->l.kind,l.data);
    problem:=case when l.data is null then 'proposal' when verdict ? 'problem' then verdict->>'problem'
      when (l.line_kind,l.line_item) is distinct from (l.kind,verdict->'item') then 'article'
      when p_line is not null and (l.unit_minor is distinct from l.amount_minor
        or l.body not in (verdict#>>'{text,it}',verdict#>>'{text,en}')) then 'altered'
      when p_line is not null and l.withdrawn_at is not null then 'price_withdrawn'
      when not p_saving and verdict ? 'open' then 'open' end;
    if problem='open' then verdict:=jsonb_build_object('part',nullif(verdict->'open','{}')); end if;
    if problem is not null then
      return verdict-'text'-'item'-'open'||jsonb_build_object('problem',problem,'line',l.position);
    end if;
  end loop;
  return null;
end $$;
revoke all on function weft.quote_lines_problem(uuid,boolean,uuid) from public;

-- Says whether a line is checked, once, when it is written: one read for an ordinary line.
-- A new line of a checked kind must carry its data. A new line of another kind may not borrow
-- a price that is withdrawn or names an article. A line that exists stays what it was, also
-- when a revision copies it.
create function weft.quote_line_class() returns trigger language plpgsql security definer set search_path='' as $$
declare kind_checked boolean; tied boolean; gone boolean; origin weft.quote_lines;
  prior text:=current_setting('weft.company_id',true); outside boolean:=prior is distinct from new.company_id::text;
begin
  -- The reads below see one company: that of the line, whoever writes it.
  if outside then perform set_config('weft.company_id',new.company_id::text,true); end if;
  select k.checked,p.line_kind is not null,p.withdrawn_at is not null into kind_checked,tied,gone
    from (select) one left join weft.quote_line_kinds k on k.company_id=new.company_id and k.key=new.kind
    left join weft.prices p on p.company_id=new.company_id and p.id=new.price_id;
  new.checked:=coalesce(kind_checked,false);
  if new.data is null and (new.checked or tied or gone) then
    if tg_op='UPDATE' then origin:=old;
    else select o.* into origin from weft.quotes q join weft.quote_lines o on o.company_id=q.company_id
      and o.quote_id=q.revision_of and o.position=new.position where q.company_id=new.company_id and q.id=new.quote_id; end if;
    if not origin.checked and (origin.kind,origin.price_id) is not distinct from (new.kind,new.price_id)
      and (tg_op='UPDATE' or (origin.body,origin.quantity,origin.unit_minor)
        is not distinct from (new.body,new.quantity,new.unit_minor)) then
      new.checked:=false;
    else
      perform weft.line_refuse(jsonb_build_object('line',new.position,
        'problem',case when new.checked or tied then 'proposal' else 'price_withdrawn' end));
    end if;
  end if;
  if outside then perform set_config('weft.company_id',coalesce(prior,''),true); end if;
  return new;
end $$;
revoke all on function weft.quote_line_class() from public;
create trigger quote_line_class before insert or update of kind,price_id,data,checked on weft.quote_lines
  for each row execute function weft.quote_line_class();

-- A checked line at the end of the statement or of the transaction, for every writer. An exact
-- copy of the line before the revision keeps its price and its text: quote_revise judges all
-- copies together, and every later step judges them again.
create function weft.quote_line_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare problem jsonb; prior text:=current_setting('weft.company_id',true);
begin
  perform set_config('weft.company_id',new.company_id::text,true);
  -- An older version of the row, or a line removed since: the last version has its own event.
  if exists(select from weft.quote_lines l where l.id=new.id and l is not distinct from new)
    and not exists(select from weft.quotes q join weft.quote_lines o on o.quote_id=q.revision_of
      and o.position=new.position where q.id=new.quote_id
        and (o.kind,o.price_id,o.body,o.quantity,o.unit_minor,o.vat_included,o.data) is not distinct from
          (new.kind,new.price_id,new.body,new.quantity,new.unit_minor,new.vat_included,new.data)) then
    problem:=weft.quote_lines_problem(new.quote_id,true,new.id);
    if problem is not null then perform weft.line_refuse(problem); end if;
  end if;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  return null;
end $$;
revoke all on function weft.quote_line_guard() from public;
create constraint trigger quote_line_guard after insert or update on weft.quote_lines
  deferrable initially deferred for each row when (new.checked) execute function weft.quote_line_guard();

create function weft.quote_lines_ready(p_quote uuid,p_saving boolean default false) returns void
language plpgsql stable set search_path='' as $$
declare problem jsonb:=weft.quote_lines_problem(p_quote,p_saving);
begin
  if problem is not null then perform weft.line_refuse(problem); end if;
end $$;
revoke all on function weft.quote_lines_ready(uuid,boolean) from public;

create function weft.quote_accept_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare prior text:=current_setting('weft.company_id',true);
begin
  perform set_config('weft.company_id',new.company_id::text,true);
  perform weft.quote_lines_ready(new.id);
  perform set_config('weft.company_id',coalesce(prior,''),true);
  return new;
end $$;
revoke all on function weft.quote_accept_guard() from public;
create trigger quote_accept_guard before update of status on weft.quotes for each row
  when (new.status='accepted' and old.status is distinct from new.status) execute function weft.quote_accept_guard();

-- The summary of a line before it is saved: article, price, tax, discounts, text and totals. The
-- caller names the article and never a price. The page shows it, the save makes it again.
create function weft.quote_line_offer(p_quote uuid,p_kind text,p_data jsonb,p_quantity integer,
  p_category text,p_discount integer,p_language text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare person uuid:=weft.require_web_credential(); q record; price record; verdict jsonb; rate integer;
  amount bigint; net bigint; vat bigint;
begin
  select x.tax_snapshot as snap,x.discount_bps as discount into q from weft.quotes x
    join weft.contacts c on c.id=x.contact_id and c.merged_into is null where x.id=p_quote
      and weft.grant_covers(person,'quote','update','{lines}',x.id,array[c.site_id],c.assignee);
  if not found or not weft.catalog_can_read() then
    raise exception 'no bundle adds a line with a price to this quote' using errcode='42501'; end if;
  verdict:=weft.line_check(weft.line_rules(p_kind),p_data);
  if verdict ? 'problem' then perform weft.line_refuse(verdict); end if;
  select p.id,p.withdrawn_at,p.amount_minor,l.id as list,l.currency,l.vat_included into price
    from weft.prices p join weft.price_lists l on l.id=p.price_list_id and l.currency=q.snap->>'currency'
    where p.line_kind=p_kind and p.line_item=verdict->'item' order by p.withdrawn_at desc nulls first limit 1;
  if price.id is null then perform weft.line_refuse('{"problem":"price_missing"}'); end if;
  if price.withdrawn_at is not null then perform weft.line_refuse('{"problem":"price_withdrawn"}'); end if;
  rate:=(select c->>'rate_bps' from jsonb_array_elements(q.snap->'categories') c where c->>'id'=p_category);
  if rate is null or (p_quantity between 1 and 9999 and p_language in ('it','en')) is not true then
    raise exception 'a line needs a category of its quote, a quantity and a language' using errcode='22023'; end if;
  amount:=weft.quote_discount(price.amount_minor*p_quantity,p_discount,q.snap->>'rounding');
  if q.snap->>'rule'='before_tax' then amount:=weft.quote_discount(amount,q.discount,q.snap->>'rounding'); end if;
  net:=case when price.vat_included then weft.tax_div_half_up(amount*10000,10000+rate) else amount end;
  vat:=case when price.vat_included then amount-net else weft.tax_div_half_up(amount*rate,10000) end;
  return jsonb_build_object('priceId',price.id,'listId',price.list,'amountMinor',price.amount_minor::text,
    'currency',price.currency,'vatIncluded',price.vat_included,'category',p_category,'rateBps',rate,
    'quantity',p_quantity,'discountBps',p_discount,'quoteDiscountBps',q.discount,
    'text',verdict#>>array['text',p_language],'netMinor',net::text,'vatMinor',vat::text,'grossMinor',(net+vat)::text);
end $$;
revoke all on function weft.quote_line_offer(uuid,text,jsonb,integer,text,integer,text) from public;
grant execute on function weft.quote_line_offer(uuid,text,jsonb,integer,text,integer,text) to weft_business;

-- The only way in for a checked line: a person in the web. Under the locks the summary is made again
-- and must be p_seen in every part. It stops a change between view and save, and proves no look.
create function weft.quote_line_add_checked(p_call uuid,p_line uuid,p_quote uuid,p_kind text,p_data jsonb,
  p_quantity integer,p_category text,p_discount integer,p_language text,p_seen jsonb) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare offer jsonb; kept text[];
begin
  perform weft.lock_team(weft.require_company());
  perform from weft.quotes q where q.id=p_quote for update;
  offer:=weft.quote_line_offer(p_quote,p_kind,p_data,p_quantity,p_category,p_discount,p_language);
  if offer is distinct from p_seen then
    perform weft.line_refuse(jsonb_build_object('problem','summary_changed','summary',offer)); end if;
  kept:=weft.quote_line_insert(p_call,p_line,p_quote,p_kind,(offer->>'priceId')::uuid,offer->>'text',p_quantity,p_data)
    ||array[p_category,p_discount::text,offer->>'amountMinor'];
  update weft.quote_lines set unit_minor=(offer->>'amountMinor')::bigint,vat_included=(offer->>'vatIncluded')::boolean,
    category=p_category,rate_bps=(offer->>'rateBps')::integer,discount_bps=p_discount,net_minor=(offer->>'netMinor')::bigint,
    vat_minor=(offer->>'vatMinor')::bigint,gross_minor=(offer->>'grossMinor')::bigint where id=p_line and quote_id=p_quote;
  update weft.quote_line_facts set category=p_category,discount_bps=p_discount,unit_minor=(offer->>'amountMinor')::bigint
    where id=p_call and line_id=p_line;
  update weft.team_effects set previous=kept where id=p_call;
  set constraints weft.quote_line_guard immediate;
  set constraints weft.quote_line_guard deferred;
  return kept;
end $$;
revoke all on function weft.quote_line_add_checked(uuid,uuid,uuid,text,jsonb,integer,text,integer,text,jsonb) from public;
grant execute on function weft.quote_line_add_checked(uuid,uuid,uuid,text,jsonb,integer,text,integer,text,jsonb) to weft_business;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.catalog.price_linked',1,'catalog','{}',365,'catalog','delete','{amount}',true),
       ('core.catalog.price_withdrawn',1,'catalog','{}',365,'catalog','delete','{amount}',true);

create function weft.price_owned(p_price uuid) returns weft.prices
language plpgsql volatile set search_path='' as $$
declare price weft.prices;
begin
  if not weft.grant_covers(weft.require_web_credential(),'catalog','delete','{amount}',p_price,null,null) then
    raise exception 'no bundle withdraws a price' using errcode='42501';
  end if;
  select * into price from weft.prices p where p.id=p_price for update;
  if not found then raise exception 'the price does not exist' using errcode='22023'; end if;
  return price;
end $$;
revoke all on function weft.price_owned(uuid) from public;

-- The link never moves: the lines already offered name this price for this article.
create function weft.price_link(p_call uuid,p_price uuid,p_kind text,p_item jsonb) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.team_effect(p_call,'core.catalog.price_linked','catalog',p_price);
  price weft.prices:=weft.price_owned(p_price); rules jsonb:=weft.line_rules(p_kind); kept text[];
begin
  if rules ? 'problem' then perform weft.line_refuse(rules); end if;
  if jsonb_typeof(p_item) is distinct from 'object' or price.line_kind is not null or price.withdrawn_at is not null
    or p_item-array(select jsonb_array_elements_text(rules->'item'))<>'{}'
    or exists(select from jsonb_array_elements(rules->'fields') f
      where rules->'item' ? (f->>'key') and not weft.line_value(f,p_item->(f->>'key'))) then
    raise exception 'a price names one article once' using errcode='22023';
  end if;
  if exists(select from weft.prices p where p.line_kind=p_kind and p.line_item=p_item and p.withdrawn_at is null) then
    perform weft.line_refuse('{"problem":"price_taken"}');
  end if;
  update weft.prices set line_kind=p_kind,line_item=p_item where id=price.id;
  kept:=array[p_kind,p_item::text];
  update weft.team_effects e set previous=kept where e.id=p_call and e.company_id=company;
  return kept;
end $$;
revoke all on function weft.price_link(uuid,uuid,text,jsonb) from public;
grant execute on function weft.price_link(uuid,uuid,text,jsonb) to weft_business;

create function weft.price_withdraw(p_call uuid,p_price uuid) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.team_effect(p_call,'core.catalog.price_withdrawn','catalog',p_price);
  price weft.prices:=weft.price_owned(p_price); kept text[]:=array[price.amount_minor::text];
begin
  if price.withdrawn_at is not null then raise exception 'the price is withdrawn' using errcode='22023'; end if;
  update weft.prices set withdrawn_at=clock_timestamp() where id=price.id;
  update weft.team_effects e set previous=kept where e.id=p_call and e.company_id=company;
  return kept;
end $$;
revoke all on function weft.price_withdraw(uuid,uuid) from public;
grant execute on function weft.price_withdraw(uuid,uuid) to weft_business;

drop function weft.catalog_prices();
create function weft.catalog_prices() returns table(id uuid,price_list_id uuid,variant_id uuid,amount_minor bigint,
  withdrawn boolean,line_kind text,line_item jsonb)
language plpgsql stable security definer set search_path='' as $$
begin
  if not weft.catalog_can_read() then return; end if;
  return query select p.id,p.price_list_id,p.variant_id,p.amount_minor,p.withdrawn_at is not null,p.line_kind,p.line_item
    from weft.prices p order by p.price_list_id,p.variant_id;
end $$;
revoke all on function weft.catalog_prices() from public;
grant execute on function weft.catalog_prices() to weft_business,weft_assistant;

do $patch$
declare r record; src text;
begin
  for r in select * from (values
    -- A checked kind belongs to a plugin that needs Sales and does not replace it.
    ('quote_line_kind_live(text,text,text,text,text)','and p.manifest #>> array[''providesCapabilities'', p_capability] = p_version','',1),
    ('quote_line_kind_live(text,text,text,text,text)','and k->>''version'' = p_version','and k->>''version'' = p_version
              and (p.manifest #>> array[''providesCapabilities'', p_capability] = p_version
                or (k ? ''check'' and p.manifest->''requiresCapabilities'' ? p_capability))',2),
    ('quote_line_kinds_seed(uuid)','if provided is null or provided is distinct from kind_version then',
      'if not (kind ? ''check'' and coalesce(plugin.manifest->''requiresCapabilities'' ? kind_capability,false))
         and provided is distinct from kind_version then',3),
    -- Lines already written were checked or were not. An update cannot change that.
    ('quote_line_kinds_seed(uuid)','raise exception ''this line kind belongs to another plugin'' using errcode = ''22023'';
        end if;','raise exception ''this line kind belongs to another plugin'' using errcode = ''22023'';
        end if;
        if found.checked is distinct from (kind ? ''check'') then
          raise exception ''the check of a line kind is fixed'' using errcode = ''22023'';
        end if;',4),
    ('quote_line_kinds_seed(uuid)','capability_version, printable,
        item_ref
      )','capability_version, printable,
        item_ref, checked
      )',5),
    ('quote_line_kinds_seed(uuid)','kind_printable, kind_item
      );','kind_printable, kind_item, kind ? ''check''
      );',6),
    -- The form for a line written by hand never offers a checked kind.
    ('quote_line_kinds_for()','where weft.quote_line_kind_live(','where not k.checked and weft.quote_line_kind_live(',7),
    -- The data travels with the insert, so a line of a checked kind is never free, not even for
    -- a moment. Its plugin is judged with its rules, not here a second time.
    ('quote_line_insert(uuid,uuid,uuid,text,uuid,text,integer)','p_quantity integer)','p_quantity integer, p_data jsonb DEFAULT NULL)',7.1),
    ('quote_line_insert(uuid,uuid,uuid,text,uuid,text,integer,jsonb)','if not weft.quote_line_kind_live(','if not found_kind.checked and not weft.quote_line_kind_live(',7.2),
    ('quote_line_insert(uuid,uuid,uuid,text,uuid,text,integer,jsonb)','kept_body := btrim(p_body)','kept_body := weft.quote_line_text(p_body)',7.3),
    ('quote_line_insert(uuid,uuid,uuid,text,uuid,text,integer,jsonb)','position, kind, price_id, body, quantity)
    values (company, p_line, found_quote.id, next_position, p_kind, p_price, kept_body, p_quantity)','position, kind, price_id, body, quantity, data)
    values (company, p_line, found_quote.id, next_position, p_kind, p_price, kept_body, p_quantity, p_data)',7.4),
    ('quote_revise(uuid,uuid,uuid)','net_minor, vat_minor, gross_minor
      )','net_minor, vat_minor, gross_minor, data
      )',9),
    ('quote_revise(uuid,uuid,uuid)','net, vat, net + vat
      );
    end loop;','net, vat, net + vat, line.data
      );
    end loop;
    perform weft.quote_lines_ready(p_id, true);',10),
    ('quote_require_totals(uuid,jsonb)','using errcode = ''P3901'';
    end if;','using errcode = ''P3901'';
    end if;
    perform weft.quote_lines_ready(p_quote);',11),
    ('quote_sign_problem(uuid,uuid,integer,uuid,uuid)','    return ''totals'';
  end if;','    return ''totals'';
  end if;
  if weft.quote_lines_problem(q.id) is not null then return ''lines''; end if;',12),
    ('quote_share_source(uuid)','  select count(*) into missing','  perform weft.quote_lines_ready(q.id);
  select count(*) into missing',13),
    ('quote_share_live(weft.quote_shares)','  if weft.rights_pending(q.contact_id) then return false; end if;','  if weft.rights_pending(q.contact_id) then return false; end if;
  if weft.quote_lines_problem(q.id) is not null then return false; end if;',15),
    -- Under the lock, before the link of today is replaced.
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)','  select * into previous from weft.quote_shares','  perform weft.quote_lines_ready(q.id);
  select * into previous from weft.quote_shares',15.5),
    ('order_amend(jsonb,jsonb,jsonb,uuid)','      if price is not null then
        if not','      -- An order is amended by hand, so it takes no checked line and no price of one.
      if k.checked or exists(select from weft.prices p where p.id=price
        and (p.line_kind is not null or p.withdrawn_at is not null)) then
        perform weft.line_refuse(''{"problem":"order"}'');
      end if;
      if price is not null then
        if not',16),
    -- Setting an amount puts a withdrawn price back on sale: the right to withdraw it is needed.
    ('catalog_price_set(uuid,uuid,uuid,bigint)','    insert into weft.prices (','    perform weft.price_owned(pr.id) from weft.prices pr
      where pr.price_list_id = p_list and pr.variant_id = p_variant and pr.withdrawn_at is not null;
    if found and exists (select from weft.prices pr join weft.prices o on o.line_kind = pr.line_kind
      and o.line_item = pr.line_item and o.withdrawn_at is null and o.id <> pr.id
      where pr.price_list_id = p_list and pr.variant_id = p_variant) then
      perform weft.line_refuse(''{"problem":"price_taken"}'');
    end if;
    insert into weft.prices (',17),
    ('catalog_price_set(uuid,uuid,uuid,bigint)','set amount_minor = excluded.amount_minor','set amount_minor = excluded.amount_minor, withdrawn_at = null',18)
  ) changes(signature,needle,replacement,step) order by step loop
    src:=pg_get_functiondef(('weft.'||r.signature)::regprocedure);
    if strpos(src,r.needle)=0 then raise exception 'Missing boundary % in %',r.step,r.signature; end if;
    execute replace(src,r.needle,r.replacement);
  end loop;
end $patch$;
drop function weft.quote_line_insert(uuid,uuid,uuid,text,uuid,text,integer);
revoke all on function weft.quote_line_insert(uuid,uuid,uuid,text,uuid,text,integer,jsonb) from public;
