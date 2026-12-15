-- SPDX-License-Identifier: AGPL-3.0-only
-- Existing S35 drafts have no historical prices or tax rules. Null keeps
-- those drafts unpriced. Both tables already force company RLS.
alter table weft.quotes add column tax_snapshot jsonb;
alter table weft.quote_lines
  add column unit_minor bigint,
  add column vat_included boolean,
  add column category text,
  add column rate_bps integer,
  add column discount_bps integer,
  add column net_minor bigint,
  add column vat_minor bigint,
  add column gross_minor bigint,
  add constraint quote_line_money check (
    pg_catalog.num_nonnulls(unit_minor, vat_included, category, rate_bps, discount_bps,
                           net_minor, vat_minor, gross_minor) = 0
    or (price_id is not null and
        pg_catalog.num_nonnulls(unit_minor, vat_included, category, rate_bps, discount_bps,
                               net_minor, vat_minor, gross_minor) = 8
        and unit_minor between 0 and 999999999999 and rate_bps between 0 and 10000
        and discount_bps between 0 and 10000 and net_minor >= 0 and vat_minor >= 0
        and gross_minor = net_minor + vat_minor)
  );

-- Quote creation may be granted independently of catalog read. Share the
-- same readiness decision with the catalog, keeping its public check intact.
create function weft.selected_tax_readiness() returns text
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    regime text;
    plugin text;
    mark text;
    state text;
  begin
    if person is null then return 'missing'; end if;
    select s.regime_id, s.plugin_id into regime, plugin
      from weft.tax_regime_selection s where s.company_id = company;
    if regime is null then return 'missing'; end if;
    select d.document->>'mark' into mark
      from weft.tax_regime_documents d
     where d.company_id = company and d.regime_id = regime and d.plugin_id = plugin;
    if mark is null then return 'missing'; end if;
    select p.state into state
      from weft.plugins p
     where p.company_id = company and p.plugin_id = plugin;
    if state is null or state = 'uninstalled_retained' then return 'missing'; end if;
    if state is distinct from 'enabled' then return 'disabled'; end if;
    if mark = 'unverified' and not exists (
      select from weft.tax_regime_checks c
       where c.company_id = company and c.plugin_id = plugin
    ) then
      return 'unverified';
    end if;
    return 'ready';
  end
  $$;
revoke all on function weft.selected_tax_readiness() from public;

create or replace function weft.tax_readiness() returns text
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.catalog_can_read() then
      raise exception 'catalog read required' using errcode = '42501';
    end if;
    return weft.selected_tax_readiness();
  end
  $$;

alter table weft.companies add column quote_discount_rule text not null default 'before_tax'
  check (quote_discount_rule in ('none', 'before_tax', 'after_tax'));
alter table weft.quotes add column discount_bps integer not null default 0
  check (discount_bps between 0 and 10000);

-- The tax settings grant covers this company-wide choice. A quote creator
-- can see the current rule only for a contact they may draft for.
create function weft.quote_rule(p_contact uuid) returns text
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
  begin
    if p_contact is null then
      if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
        return null;
      end if;
    elsif not weft.may_create_quote(p_contact) then
      return null;
    end if;
    return (select c.quote_discount_rule from weft.companies c where c.id = company);
  end
  $$;
revoke all on function weft.quote_rule(uuid) from public;
grant execute on function weft.quote_rule(uuid) to weft_business;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values ('core.catalog.quote_rule_changed', 1, 'catalog', '{}', 365, 'catalog', 'update', '{regime}', true);

create function weft.quote_rule_change(p_call uuid, p_rule text) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.catalog.quote_rule_changed', 'catalog', weft.require_company());
    prior text := weft.quote_rule(null);
    kept text[];
  begin
    if prior is null then
      raise exception 'tax settings grant required' using errcode = '42501';
    end if;
    if not weft.quote_sales_on() then
      raise exception 'Sales is off' using errcode = '55000';
    end if;
    if p_rule is null or p_rule not in ('none', 'before_tax', 'after_tax') then
      raise exception 'unknown discount rule' using errcode = '22023';
    end if;
    update weft.companies set quote_discount_rule = p_rule where id = company;
    kept := array[prior, p_rule];
    update weft.team_effects set previous = kept where id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_rule_change(uuid, text) from public;
grant execute on function weft.quote_rule_change(uuid, text) to weft_business;

-- The catalog preview and quote snapshot use the same local calendar.
-- Only the definer functions supply the instant.
create function weft.tax_company_date(p_instant timestamptz) returns date
  language sql stable set search_path = ''
  as $$
    select (p_instant at time zone c.time_zone)::date
      from weft.companies c where c.id = weft.require_company()
  $$;
revoke all on function weft.tax_company_date(timestamptz) from public;

create or replace function weft.tax_line(p_amount bigint, p_vat_included boolean, p_category text)
  returns table (code text, net_minor bigint, vat_minor bigint, gross_minor bigint)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    ready text;
    document jsonb;
    rate integer;
    today date := weft.tax_company_date(pg_catalog.statement_timestamp());
    net bigint;
    vat bigint;
  begin
    if person is null then
      return query select 'missing', null::bigint, null::bigint, null::bigint;
      return;
    end if;
    if not weft.catalog_can_read() then
      raise exception 'catalog read required' using errcode = '42501';
    end if;
    ready := weft.tax_readiness();
    if ready is distinct from 'ready' then
      return query select ready, null::bigint, null::bigint, null::bigint;
      return;
    end if;
    if p_amount is null or p_amount < 0 or p_amount > 999999999999 or p_vat_included is null
       or p_category is null or p_category !~ '^[a-z][a-z0-9_]{0,31}$' then
      return query select 'invalid', null::bigint, null::bigint, null::bigint;
      return;
    end if;
    select d.document into document
      from weft.tax_regime_selection s
      join weft.tax_regime_documents d
        on d.company_id = s.company_id and d.plugin_id = s.plugin_id and d.regime_id = s.regime_id
     where s.company_id = company;
    if document is null or document->>'rounding' is distinct from 'half_up' then
      return query select 'invalid', null::bigint, null::bigint, null::bigint;
      return;
    end if;
    select (r->>'rate_bps')::integer into rate
      from pg_catalog.jsonb_array_elements(document->'rates') r
     where r->>'category' = p_category
       and pg_catalog.jsonb_typeof(r->'rate_bps') = 'number'
       and weft.tax_date(r->>'valid_from') <= today
       and (
         pg_catalog.jsonb_typeof(r->'valid_to') = 'null'
         or weft.tax_date(r->>'valid_to') >= today
       )
     order by weft.tax_date(r->>'valid_from') desc
     limit 1;
    if rate is null or rate < 0 or rate > 10000 then
      return query select 'invalid', null::bigint, null::bigint, null::bigint;
      return;
    end if;
    if p_vat_included then
      net := weft.tax_div_half_up(p_amount * 10000, 10000 + rate);
      if net is null then
        return query select 'invalid', null::bigint, null::bigint, null::bigint;
        return;
      end if;
      vat := p_amount - net;
      return query select 'ready', net, vat, p_amount;
      return;
    end if;
    vat := weft.tax_div_half_up(p_amount * rate, 10000);
    if vat is null then
      return query select 'invalid', null::bigint, null::bigint, null::bigint;
      return;
    end if;
    return query select 'ready', p_amount, vat, p_amount + vat;
  end
  $$;
revoke all on function weft.tax_line(bigint, boolean, text) from public;

-- Runs inside quote_create after the Sales, site and grant checks. Keep
-- the active categories and labels in pack order, with the creation-day
-- rate for each. No clock or tax value comes from the caller.
create function weft.quote_snapshot() returns trigger
  language plpgsql set search_path = ''
  as $$
  declare
    today date := weft.tax_company_date(new.created_at);
    pack jsonb;
    plugin text;
    version text;
    categories jsonb;
  begin
    if weft.selected_tax_readiness() <> 'ready' then
      raise exception 'a ready tax regime is required' using errcode = 'P3601';
    end if;
    select d.document, d.plugin_id, p.manifest->>'version' into pack, plugin, version
      from weft.tax_regime_selection s
      join weft.tax_regime_documents d using (company_id, plugin_id, regime_id)
      join weft.plugins p using (company_id, plugin_id)
     where s.company_id = new.company_id;
    select pg_catalog.jsonb_agg(c.value || pg_catalog.jsonb_build_object('rate_bps', r.rate)
                                order by c.ordinality)
      into categories
      from pg_catalog.jsonb_array_elements(pack->'categories') with ordinality c
      cross join lateral (
        select (v->>'rate_bps')::integer as rate
          from pg_catalog.jsonb_array_elements(pack->'rates') v
         where v->>'category' = c.value->>'id'
           and weft.tax_date(v->>'valid_from') <= today
           and (v->>'valid_to' is null or weft.tax_date(v->>'valid_to') >= today)
         order by weft.tax_date(v->>'valid_from') desc limit 1
      ) r;
    if categories is null or version is null or pack->>'rounding' is distinct from 'half_up' then
      raise exception 'no applicable tax rules' using errcode = 'P3601';
    end if;
    new.tax_snapshot := pg_catalog.jsonb_build_object(
      'pluginId', plugin, 'version', version, 'regimeId', pack->>'regime_id',
      'currency', pack->>'currency', 'rounding', pack->>'rounding',
      'rule', (select c.quote_discount_rule from weft.companies c where c.id = new.company_id),
      'categories', categories, 'legalNotes', pack->'legal_notes'
    );
    return new;
  end
  $$;
revoke all on function weft.quote_snapshot() from public;
create trigger quote_snapshot before insert on weft.quotes
  for each row execute function weft.quote_snapshot();

-- Check the extended amount before multiplying by basis points, keeping
-- every intermediate inside bigint. The pack selects the rounding rule.
create function weft.quote_discount(p_amount bigint, p_discount integer, p_rule text)
  returns bigint language plpgsql immutable set search_path = ''
  as $$
  begin
    if p_rule is distinct from 'half_up' or p_amount is null
       or p_amount not between 0 and 999999999999
       or p_discount is null or p_discount not between 0 and 10000 then
      raise exception 'invalid quote amount, discount or rounding' using errcode = '22023';
    end if;
    return weft.tax_div_half_up(p_amount * (10000 - p_discount), 10000);
  end
  $$;
revoke all on function weft.quote_discount(bigint, integer, text) from public;

alter table weft.quote_line_facts
  add column category text,
  add column discount_bps integer,
  add column unit_minor bigint;

-- The original entry point is internal so every creation has a discount receipt.
revoke execute on function weft.quote_create(uuid, uuid, uuid, uuid, text) from weft_business;

-- Keep creation, site checks and the audit receipt in one transaction.
create function weft.quote_create(
  p_call uuid, p_id uuid, p_contact uuid, p_deal uuid, p_title text, p_discount integer
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    kept text[] := weft.quote_create(p_call, p_id, p_contact, p_deal, p_title);
  begin
    update weft.quotes q set discount_bps = p_discount
     where q.id = p_id and p_discount between 0 and 10000
       and (p_discount = 0 or q.tax_snapshot->>'rule' <> 'none');
    if not found then
      raise exception 'invalid document discount' using errcode = '22023';
    end if;
    kept := kept || array[p_discount::text];
    update weft.team_effects set previous = kept where id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_create(uuid, uuid, uuid, uuid, text, integer) from public;
grant execute on function weft.quote_create(uuid, uuid, uuid, uuid, text, integer) to weft_business;

-- A single statement reads the line list and its money, so concurrent
-- removal cannot leave the reader with totals for a different list.
create function weft.quote_document_for(p_quote uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    lines jsonb;
  begin
    -- Keep the authorized set on the preserved side of the join. The
    -- function checks site and lines access even for an empty quote.
    select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(v) || pg_catalog.jsonb_build_object(
      'money', case when l.unit_minor is not null then pg_catalog.jsonb_build_object(
        'unitMinor', l.unit_minor::text, 'vatIncluded', l.vat_included,
        'category', l.category, 'rateBps', l.rate_bps, 'discountBps', l.discount_bps,
        'netMinor', l.net_minor::text, 'vatMinor', l.vat_minor::text, 'grossMinor', l.gross_minor::text
      ) end
    ) order by v.line_position) into lines
      from weft.quote_lines_for(p_quote) v
      left join weft.quote_lines l on l.id = v.id and l.quote_id = p_quote;
    return (select pg_catalog.jsonb_build_object(
      'tax', q.tax_snapshot, 'discountBps', q.discount_bps, 'lines', coalesce(lines, '[]'::jsonb)
    ) from weft.quotes q where q.id = p_quote);
  end
  $$;
revoke all on function weft.quote_document_for(uuid) from public;
grant execute on function weft.quote_document_for(uuid) to weft_business;

-- Only the priced entry point may invoke the S35 insert. It holds the quote
-- lock and checks Vendite, the actor, site, line kind and item reference.
alter function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer)
  rename to quote_line_insert;
revoke all on function weft.quote_line_insert(uuid, uuid, uuid, text, uuid, text, integer)
  from weft_business;

create function weft.quote_line_add(
  p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text,
  p_quantity integer, p_category text, p_discount integer
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    kept text[] := weft.quote_line_insert(p_call, p_line, p_quote, p_kind, p_price, p_body, p_quantity);
    snap jsonb;
    discount integer;
    unit bigint;
    included boolean;
    rate integer;
    amount bigint;
    net bigint;
    vat bigint;
  begin
    if p_price is null then
      if p_category is not null or p_discount is distinct from 0 then
        raise exception 'text has no tax or discount' using errcode = '22023';
      end if;
      return kept;
    end if;
    if not weft.catalog_can_read() then
      raise exception 'catalog read required' using errcode = '42501';
    end if;
    select q.tax_snapshot, q.discount_bps into snap, discount from weft.quotes q where q.id = p_quote;
    select (c->>'rate_bps')::integer into rate
      from pg_catalog.jsonb_array_elements(snap->'categories') c where c->>'id' = p_category;
    if rate is null then
      raise exception 'choose a category from this quote' using errcode = '22023';
    end if;
    select p.amount_minor, l.vat_included into unit, included
      from weft.prices p join weft.price_lists l on l.company_id = p.company_id and l.id = p.price_list_id
     where p.id = p_price and l.currency = snap->>'currency';
    amount := weft.quote_discount(unit * p_quantity, p_discount, snap->>'rounding');
    if snap->>'rule' = 'before_tax' then
      amount := weft.quote_discount(amount, discount, snap->>'rounding');
    end if;
    if included then
      net := weft.tax_div_half_up(amount * 10000, 10000 + rate);
      vat := amount - net;
    else
      net := amount;
      vat := weft.tax_div_half_up(amount * rate, 10000);
    end if;
    update weft.quote_lines set unit_minor = unit, vat_included = included,
      category = p_category, rate_bps = rate, discount_bps = p_discount,
      net_minor = net, vat_minor = vat, gross_minor = net + vat
     where id = p_line and quote_id = p_quote;
    update weft.quote_line_facts set category = p_category, discount_bps = p_discount, unit_minor = unit
     where id = p_call and line_id = p_line;
    kept := kept || array[p_category, p_discount::text, unit::text];
    update weft.team_effects set previous = kept where id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer, text, integer) from public;
grant execute on function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer, text, integer) to weft_business;

-- Preserve the removed amounts in the receipt, including on undo.
create or replace function weft.quote_line_remove(p_call uuid, p_quote uuid, p_line uuid) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.quote_line.removed', 'quote', p_quote);
    person pg_catalog.uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    found_line weft.quote_lines%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    kept pg_catalog.text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    if p_quote is null or p_line is null then
      raise exception 'a line is removed from its quote' using errcode = '22023';
    end if;
    select q.* into found_quote from weft.quotes q where q.id = p_quote for update;
    if not found then
      raise exception 'the quote does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_quote.contact_id and c.merged_into is null;
    if not found then
      raise exception 'a merged contact has no line to remove' using errcode = '22023';
    end if;
    if not weft.grant_covers(
      person, 'quote', 'update', '{lines}', found_quote.id, array[site_id], assignee
    ) then
      raise exception 'no bundle removes a line from this quote' using errcode = '42501';
    end if;
    select l.* into found_line
      from weft.quote_lines l
     where l.id = p_line and l.quote_id = found_quote.id
       for update;
    if not found then
      raise exception 'the line does not exist' using errcode = 'P0002';
    end if;
    delete from weft.quote_lines l where l.id = found_line.id;
    insert into weft.quote_line_facts (
      company_id, id, quote_id, line_id, op, kind, price_id, body, quantity,
      category, discount_bps, unit_minor
    ) values (
      company, p_call, found_quote.id, found_line.id, 'removed', found_line.kind,
      found_line.price_id, found_line.body, found_line.quantity,
      found_line.category, found_line.discount_bps, found_line.unit_minor
    );
    kept := array[
      found_line.id::pg_catalog.text, found_line.kind,
      coalesce(found_line.price_id::pg_catalog.text, ''), found_line.body,
      found_line.quantity::pg_catalog.text
    ];
    if found_line.unit_minor is not null then
      kept := kept || array[found_line.category, found_line.discount_bps::text, found_line.unit_minor::text];
    end if;
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
