-- SPDX-License-Identifier: AGPL-3.0-only
-- A plugin may declare the lines it allows as data in its signed card. The database checks
-- every such line it saves, whoever writes it, and runs no plugin code. The price comes from
-- the price list: a price may name one article of one line kind, and may be withdrawn.
alter table weft.quote_line_kinds add column checked boolean not null default false;
alter table weft.quote_lines add column data jsonb,
  add constraint quote_lines_data check (data is null or (jsonb_typeof(data)='object'
    and octet_length(data::text)<=4096 and unit_minor is not null));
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

-- The rules now: the plugin of the kind must be on, intact and signed.
create function weft.line_rules(p_kind text) returns jsonb language plpgsql stable set search_path='' as $$
declare card weft.plugins; rules jsonb;
begin
  select p.* into card from weft.plugins p join weft.quote_line_kinds k
    on k.key=p_kind and k.checked and p.plugin_id=k.provider and p.manifest->>'publisher'=k.publisher;
  if card.integrity_failed then return '{"problem":"plugin_damaged"}'; end if;
  if card.id is null or card.state<>'enabled' then return '{"problem":"plugin_off"}'; end if;
  if not exists(select from weft.private_plugin_packages g where g.company_id=card.company_id
    and g.plugin=card.id and g.manifest=card.manifest) then return '{"problem":"plugin_damaged"}'; end if;
  select e->'check' into rules from jsonb_array_elements(card.manifest#>'{data,adds,lineKinds}') e
    where e->>'key'=p_kind;
  return coalesce(rules,'{"problem":"plugin_changed"}');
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

-- {"problem",...} or {"item","text"[,"open"]}. "open" names the first part to complete.
create function weft.line_check(p_kind text,p_data jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  rules jsonb:=weft.line_rules(p_kind);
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
  return jsonb_build_object('text',jsonb_build_object('it',it,'en',en),
    'item',(select jsonb_agg(plain->k order by n) from jsonb_array_elements_text(rules->'item') with ordinality i(k,n)))
    ||case when pending is null then '{}' else jsonb_build_object('open',pending) end;
end $$;
revoke all on function weft.line_check(text,jsonb) from public;

-- The rule for a saved line, at the end of the statement or of the transaction and for every
-- writer. Lines of other kinds only may not borrow a price that is withdrawn or names an
-- article. A revision copies its lines: those keep the price they were offered at.
create function weft.quote_line_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare l weft.quote_lines; price weft.prices; verdict jsonb; copied boolean; controlled boolean;
  problem text; prior text:=current_setting('weft.company_id',true);
begin
  perform set_config('weft.company_id',new.company_id::text,true);
  select * into l from weft.quote_lines x where x.id=new.id;
  -- An older version of the row, or a line removed since: the last version has its own event.
  if l is distinct from new then
    perform set_config('weft.company_id',coalesce(prior,''),true);
    return null;
  end if;
  select * into price from weft.prices p where p.id=l.price_id;
  controlled:=l.data is not null or exists(select from weft.quote_line_kinds k where k.key=l.kind and k.checked);
  if controlled or price.line_kind is not null or price.withdrawn_at is not null then
    copied:=exists(select from weft.quotes q join weft.quote_lines o on o.quote_id=q.revision_of
      and o.position=l.position where q.id=l.quote_id
        and (o.kind,o.price_id,o.body,o.quantity,o.unit_minor,o.data)
          is not distinct from (l.kind,l.price_id,l.body,l.quantity,l.unit_minor,l.data));
    if controlled then
      if l.data is null then verdict:='{"problem":"proposal"}';
      else verdict:=weft.line_check(l.kind,l.data); end if;
      problem:=verdict->>'problem';
      if problem is null and ((price.line_kind,price.line_item) is distinct from (l.kind,verdict->'item')
        or not copied and (l.unit_minor is distinct from price.amount_minor
          or l.body not in (verdict#>>'{text,it}',verdict#>>'{text,en}'))) then problem:='altered'; end if;
    elsif price.line_kind is not null and not copied then problem:='proposal';
    end if;
    if problem is null and price.withdrawn_at is not null and not copied then problem:='price_withdrawn'; end if;
    if problem is not null then
      perform weft.line_refuse(coalesce(verdict,'{}')-'text'-'item'
        ||jsonb_build_object('problem',problem,'line',l.position));
    end if;
  end if;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  return null;
end $$;
revoke all on function weft.quote_line_guard() from public;
create constraint trigger quote_line_guard after insert or update on weft.quote_lines
  deferrable initially deferred for each row execute function weft.quote_line_guard();

-- Lines that keep a draft from being accepted, signed or sent. A quote without checked lines
-- never reaches a plugin, and an accepted quote is not judged again.
create function weft.quote_lines_problem(p_quote uuid) returns jsonb
language plpgsql stable set search_path='' as $$
declare l weft.quote_lines; verdict jsonb;
begin
  if not exists(select from weft.quotes q where q.id=p_quote and q.status='draft') then return null; end if;
  for l in select x.* from weft.quote_lines x where x.quote_id=p_quote and (x.data is not null
    or exists(select from weft.quote_line_kinds k where k.key=x.kind and k.checked)) order by x.position loop
    verdict:=weft.line_check(l.kind,l.data);
    if verdict ? 'open' then verdict:=jsonb_build_object('problem','open','part',nullif(verdict->'open','{}')); end if;
    if verdict ? 'problem' then return verdict||jsonb_build_object('line',l.position); end if;
  end loop;
  return null;
end $$;
revoke all on function weft.quote_lines_problem(uuid) from public;

create function weft.quote_lines_ready(p_quote uuid) returns void language plpgsql stable set search_path='' as $$
declare problem jsonb:=weft.quote_lines_problem(p_quote);
begin
  if problem is not null then perform weft.line_refuse(problem); end if;
end $$;
revoke all on function weft.quote_lines_ready(uuid) from public;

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

-- The only way in for a checked line: a person in the web. The caller names the article and
-- the price that person saw. The server finds the price and writes the text.
create function weft.quote_line_add_checked(p_call uuid,p_line uuid,p_quote uuid,p_kind text,p_data jsonb,
  p_quantity integer,p_category text,p_discount integer,p_seen bigint,p_language text) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare verdict jsonb; price weft.prices; problem text; kept text[];
begin
  perform weft.require_web_credential();
  perform weft.lock_team(weft.require_company());
  if not weft.catalog_can_read() then raise exception 'catalog read required' using errcode='42501'; end if;
  if (p_language in ('it','en')) is not true then raise exception 'a language is required' using errcode='22023'; end if;
  verdict:=weft.line_check(p_kind,p_data);
  if verdict ? 'problem' then perform weft.line_refuse(verdict); end if;
  select * into price from weft.prices p where p.line_kind=p_kind and p.line_item=verdict->'item'
    order by p.withdrawn_at desc nulls first limit 1;
  problem:=case when price.id is null then 'price_missing' when price.withdrawn_at is not null then 'price_withdrawn'
    when price.amount_minor is distinct from p_seen then 'price_changed' end;
  if problem is not null then perform weft.line_refuse(jsonb_build_object('problem',problem)); end if;
  kept:=weft.quote_line_add_base(p_call,p_line,p_quote,p_kind,price.id,verdict#>>array['text',p_language],
    p_quantity,p_category,p_discount);
  update weft.quote_lines set data=p_data where id=p_line;
  set constraints weft.quote_line_guard immediate;
  set constraints weft.quote_line_guard deferred;
  return kept;
end $$;
revoke all on function weft.quote_line_add_checked(uuid,uuid,uuid,text,jsonb,integer,text,integer,bigint,text) from public;
grant execute on function weft.quote_line_add_checked(uuid,uuid,uuid,text,jsonb,integer,text,integer,bigint,text) to weft_business;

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
  price weft.prices:=weft.price_owned(p_price); rules jsonb:=weft.line_rules(p_kind); item jsonb; kept text[];
begin
  if rules ? 'problem' then perform weft.line_refuse(rules); end if;
  select jsonb_agg(p_item->k order by n) into item
    from jsonb_array_elements_text(rules->'item') with ordinality i(k,n)
    join jsonb_array_elements(rules->'fields') f on f.value->>'key'=k and weft.line_value(f.value,p_item->k);
  if jsonb_typeof(p_item) is distinct from 'object' or price.line_kind is not null or price.withdrawn_at is not null
    or jsonb_array_length(item) is distinct from jsonb_array_length(rules->'item')
    or p_item-array(select jsonb_array_elements_text(rules->'item'))<>'{}' then
    raise exception 'a price names one article once' using errcode='22023';
  end if;
  if exists(select from weft.prices p where p.line_kind=p_kind and p.line_item=item and p.withdrawn_at is null) then
    perform weft.line_refuse('{"problem":"price_taken"}');
  end if;
  update weft.prices set line_kind=p_kind,line_item=item where id=price.id;
  kept:=array[p_kind,item::text];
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
    ('quote_line_add(uuid,uuid,uuid,text,uuid,text,integer,text,integer)','  return kept;','  set constraints weft.quote_line_guard immediate;
  set constraints weft.quote_line_guard deferred;
  return kept;',8),
    ('quote_revise(uuid,uuid,uuid)','net_minor, vat_minor, gross_minor
      )','net_minor, vat_minor, gross_minor, data
      )',9),
    ('quote_revise(uuid,uuid,uuid)','net, vat, net + vat
      );
    end loop;','net, vat, net + vat, line.data
      );
    end loop;
    set constraints weft.quote_line_guard immediate;
    set constraints weft.quote_line_guard deferred;',10),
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
