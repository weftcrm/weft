-- SPDX-License-Identifier: AGPL-3.0-only
-- S40. The immutable accepted revision is the order's scope and identity.
-- Store each complete document once. No line can change outside its revision.
create table weft.order_revisions (
  company_id uuid not null,
  quote_id uuid not null,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  revision integer not null check (revision between 1 and 9999),
  number text not null,
  won_deal uuid,
  won_seq integer,
  check ((won_deal is null) = (won_seq is null) and (revision = 1 or won_seq is null)),
  foreign key (company_id, won_deal, won_seq) references weft.deal_moves(company_id, deal_id, seq)
    deferrable initially deferred,
  document jsonb not null,
  tax_snapshot jsonb not null,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  foreign key (company_id, quote_id) references weft.quotes(company_id, id),
  unique (company_id, id),
  unique (company_id, quote_id, revision)
);
alter table weft.order_revisions enable row level security;
alter table weft.order_revisions force row level security;
create policy order_revisions_tenant on weft.order_revisions
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create function weft.order_fixed() returns trigger language plpgsql set search_path = ''
  as $$
  begin
    raise exception 'order revisions are immutable' using errcode = '42501';
  end
  $$;
revoke all on function weft.order_fixed() from public;
create trigger orders_fixed before update or delete or truncate on weft.order_revisions
  for each statement execute function weft.order_fixed();

create function weft.order_sales_on() returns boolean language sql stable set search_path = ''
  as $$
    select weft.quote_sales_on() and exists (
      select from weft.plugins p where p.plugin_id='com.weft.vendite'
        and p.manifest #>> array['providesCapabilities','sales.orders'] = '1'
    )
  $$;
revoke all on function weft.order_sales_on() from public;

-- Share the S36 rate selection between the editable order form and the
-- snapshot trigger. An unavailable preview must not block a stored read.
create function weft.document_tax_snapshot(p_company uuid, p_at timestamptz) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  declare
    today date := weft.tax_company_date(p_at);
    pack jsonb;
    plugin text;
    version text;
    categories jsonb;
  begin
    if weft.selected_tax_readiness() <> 'ready' then
      return null;
    end if;
    select d.document, d.plugin_id, p.manifest->>'version' into pack, plugin, version
      from weft.tax_regime_selection s
      join weft.tax_regime_documents d using (company_id, plugin_id, regime_id)
      join weft.plugins p using (company_id, plugin_id)
     where s.company_id = p_company;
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
      return null;
    end if;
    return pg_catalog.jsonb_build_object(
      'pluginId', plugin, 'version', version, 'regimeId', pack->>'regime_id',
      'currency', pack->>'currency', 'rounding', pack->>'rounding',
      'rule', (select c.quote_discount_rule from weft.companies c where c.id = p_company),
      'categories', categories, 'legalNotes', pack->'legal_notes'
    );
  end
  $$;
revoke all on function weft.document_tax_snapshot(uuid,timestamptz) from public;

create or replace function weft.quote_snapshot() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    new.tax_snapshot := weft.document_tax_snapshot(new.company_id, new.created_at);
    if new.tax_snapshot is null then
      raise exception 'a ready tax regime is required' using errcode = 'P3601';
    end if;
    return new;
  end
  $$;

-- Existing lines retain their complete money and discount treatment.
-- Only a newly added price reads the current rates and company rule.
create function weft.order_amend(p_doc jsonb, p_tax jsonb, p_change jsonb, p_quote uuid)
  returns jsonb language plpgsql volatile set search_path = ''
  as $$
  declare
    removed uuid := (p_change->>'remove')::uuid;
    price uuid := (p_change->>'priceId')::uuid;
    kind_key text := p_change->>'kind';
    k weft.quote_line_kinds%rowtype;
    qty integer := (p_change->>'quantity')::integer;
    reduction integer := (p_change->>'discountBps')::integer;
    body text := pg_catalog.btrim(p_change->>'body');
    discount integer := (p_doc->>'discountBps')::integer;
    lines jsonb := p_doc->'lines';
    position integer;
    money jsonb;
    unit bigint;
    included boolean;
    rate integer;
    amount bigint;
    net bigint;
    vat bigint;
  begin
    if removed is not null then
      select ordinality::integer - 1 into position
        from pg_catalog.jsonb_array_elements(lines) with ordinality l
       where l.value->>'id' = removed::text;
      if not found then
        raise exception 'unknown order line' using errcode = '22023';
      end if;
      lines := lines - position;
    else
      if not weft.quote_kind_key(kind_key) or not weft.quote_text(body)
         or qty is null or qty not between 1 and 9999 or reduction is null or reduction not between 0 and 10000 then
        raise exception 'invalid order line' using errcode = '22023';
      end if;
      select * into k from weft.quote_line_kinds where key = kind_key;
      if (k.id is not null and not weft.quote_line_kind_live(
          k.provider, k.publisher, k.key, k.capability, k.capability_version))
         or (price is not null) <> coalesce(k.item_ref = 'price', false) then
        raise exception 'invalid line kind or price' using errcode = '22023';
      end if;
      if price is not null then
        if not weft.catalog_can_read() then
          raise exception 'catalog read required' using errcode = '42501';
        end if;
        select p.amount_minor, l.vat_included into unit, included
          from weft.prices p join weft.price_lists l on l.company_id=p.company_id and l.id=p.price_list_id
          where p.id=price and l.currency=p_tax->>'currency';
        if not found then raise exception 'invalid price' using errcode = '22023'; end if;
        money := pg_catalog.jsonb_build_object('unitMinor', unit::text, 'vatIncluded', included,
          'rule', p_tax->>'rule',
          'category', p_change->>'category', 'discountBps', reduction);
        select (c->>'rate_bps')::integer into rate
          from pg_catalog.jsonb_array_elements(p_tax->'categories') c where c->>'id' = money->>'category';
        if rate is null then raise exception 'invalid tax category' using errcode = '22023'; end if;
        amount := weft.quote_discount(unit * qty, reduction, p_tax->>'rounding');
        if p_tax->>'rule' = 'before_tax' then
          amount := weft.quote_discount(amount, discount, p_tax->>'rounding');
        end if;
        if included then
          net := weft.tax_div_half_up(amount * 10000, 10000 + rate);
          vat := amount - net;
        else
          net := amount;
          vat := weft.tax_div_half_up(amount * rate, 10000);
        end if;
        money := money || pg_catalog.jsonb_build_object('rateBps', rate, 'netMinor', net::text,
          'vatMinor', vat::text, 'grossMinor', (net + vat)::text);
      elsif reduction <> 0 or p_change->>'category' is not null then
        raise exception 'text has no discount or tax' using errcode = '22023';
      end if;
      select coalesce(pg_catalog.max((l->>'line_position')::integer),0)+1 into position
        from pg_catalog.jsonb_array_elements(lines) l;
      lines := lines || pg_catalog.jsonb_build_object('id', pg_catalog.gen_random_uuid(),
        'line_position', position, 'kind', kind_key, 'price_id', price, 'quote_id', p_quote, 'body', body, 'printable', body,
        'quantity', qty, 'known', k.id is not null, 'money', money);
    end if;
    return pg_catalog.jsonb_set(p_doc, '{lines}', lines);
  end
  $$;
revoke all on function weft.order_amend(jsonb,jsonb,jsonb,uuid) from public;

-- The second trigger runs after the snapshot trigger. For revision one
-- readiness still applies, but the signed amounts and rules win verbatim.
create trigger order_snapshot before insert on weft.order_revisions
  for each row when (new.revision > 1) execute function weft.quote_snapshot();
create function weft.order_store() returns trigger language plpgsql set search_path = ''
  as $$
  declare
    prior weft.order_revisions%rowtype;
  begin
    perform 1 from weft.quotes q where q.company_id=new.company_id and q.id=new.quote_id
      and q.status='accepted' for update;
    if not found then raise exception 'accepted quote required' using errcode = '22023'; end if;
    select * into prior from weft.order_revisions r
      where r.company_id=new.company_id and r.quote_id=new.quote_id order by revision desc limit 1;
    if new.revision is distinct from coalesce(prior.revision,0) + 1 then
      raise exception 'order already created or revised' using errcode = '22023';
    end if;
    if new.revision = 1 then
      if weft.selected_tax_readiness() <> 'ready' then
        raise exception 'a ready tax regime is required' using errcode = 'P3601';
      end if;
      new.document := weft.quote_document_for(new.quote_id);
      new.tax_snapshot := new.document->'tax';
      select n.number into new.number from weft.document_number_next('order',new.created_at,new.id) n;
    else
      new.number := prior.number;
      new.document := weft.order_amend(prior.document,new.tax_snapshot,new.document,new.quote_id);
    end if;
    return new;
  end
  $$;
revoke all on function weft.order_store() from public;
create trigger order_store before insert on weft.order_revisions
  for each row execute function weft.order_store();

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.order.created',1,'quote','{}',365,'quote','update','{lines}',true),
       ('core.order.revised',1,'quote','{}',365,'quote','update','{lines}',true);

create function weft.order_write(p_call uuid, p_quote uuid, p_previous uuid, p_change jsonb)
  returns text[] language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, case when p_previous is null then 'core.order.created'
      else 'core.order.revised' end, 'quote', p_quote);
    source weft.quotes%rowtype;
    saved weft.order_revisions%rowtype;
    next_revision integer := 1;
    won uuid;
    current_stage uuid;
    move_seq integer;
    changed jsonb;
    kept text[];
  begin
    if not weft.order_sales_on() then raise exception 'Sales is off' using errcode = '55000'; end if;
    select * into source from weft.quotes where id=p_quote for update;
    if not found or not weft.quote_accept_allowed(p_quote) then
      raise exception 'quote access required' using errcode = '42501';
    end if;
    if p_previous is not null then
      select revision+1 into next_revision from weft.order_revisions
        where company_id=company and quote_id=p_quote and id=p_previous;
      if not found then raise exception 'invalid revision' using errcode = '22023'; end if;
    elsif source.deal_id is not null then
      select s.id, d.stage_id into won, current_stage from weft.deal_stages s join weft.deals d on d.company_id=s.company_id
        where d.id=source.deal_id and s.type='won'
        order by (s.id=d.stage_id) desc, s.top desc, s.position limit 1 for update of d;
      if not found then raise exception 'won stage required' using errcode = '22023'; end if;
      -- The deal row is locked until the follow commits. Reserve the same
      -- sequence as deal_move and require that move at commit, except on a no-op.
      if current_stage <> won then
        select coalesce(pg_catalog.max(m.seq),0)+1 into move_seq
          from weft.deal_moves m where m.deal_id=source.deal_id;
      end if;
    end if;
    insert into weft.order_revisions(company_id,quote_id,revision,document,won_deal,won_seq)
      values(company,p_quote,next_revision,p_change,
        case when move_seq is not null then source.deal_id end,move_seq) returning * into saved;
    kept := array[saved.id::text, saved.number, saved.revision::text];
    if p_previous is not null then
      if p_change->>'remove' is not null then
        select l.value into changed from weft.order_revisions r
          cross join lateral pg_catalog.jsonb_array_elements(r.document->'lines') l
         where r.id=p_previous and (l.value->>'id')::uuid=(p_change->>'remove')::uuid;
        kept := kept || array['removed',changed::text];
      else
        kept := kept || array['added',(saved.document->'lines'->-1)::text];
      end if;
    end if;
    update weft.team_effects set previous=kept where id=p_call;
    return kept || array[source.contact_id::text, source.deal_id::text, won::text];
  end
  $$;
revoke all on function weft.order_write(uuid,uuid,uuid,jsonb) from public;
grant execute on function weft.order_write(uuid,uuid,uuid,jsonb) to weft_business;

create function weft.order_for(p_quote uuid, p_revision uuid)
  returns jsonb language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid := weft.require_full_person();
    selected weft.order_revisions%rowtype;
    revisions jsonb;
    editable boolean;
  begin
    if not exists (select from weft.quotes q join weft.contacts c on c.id=q.contact_id
      where q.company_id=weft.require_company() and q.id=p_quote and q.status='accepted'
        and c.merged_into is null and weft.grant_covers(person,'quote','read','{title,lines}',
          q.id,array[c.site_id],c.assignee)) then return null; end if;
    select * into selected from weft.order_revisions where quote_id=p_quote
      and (p_revision is null or id=p_revision) order by revision desc limit 1;
    if not found and p_revision is not null then return null; end if;
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id',id,'revision',revision) order by revision)
      into revisions from weft.order_revisions where quote_id=p_quote;
    editable := weft.quote_accept_allowed(p_quote)
      and weft.order_sales_on() and coalesce(selected.revision,0)=coalesce(pg_catalog.jsonb_array_length(revisions),0);
    return pg_catalog.jsonb_build_object('canEdit', editable,
      'categories', case when editable and selected.id is not null and weft.catalog_can_read()
        then weft.document_tax_snapshot(selected.company_id,pg_catalog.statement_timestamp())->'categories' end,
      'revisions',coalesce(revisions,'[]'),'id',selected.id,'number',selected.number,
      'revision',selected.revision,'document',selected.document);
  end
  $$;
revoke all on function weft.order_for(uuid,uuid) from public;
grant execute on function weft.order_for(uuid,uuid) to weft_business;

-- The runner sees only the latest revision and no line or tax data.
create function weft.orders_for() returns table (
  id uuid, quote_id uuid, contact_id uuid, title text, number text, revision integer
) language sql stable security definer set search_path = ''
  as $$
    select distinct on (q.id) r.id, q.id, c.id, q.title, r.number, r.revision
      from weft.order_revisions r
      join weft.quotes q on q.company_id=r.company_id and q.id=r.quote_id
      join weft.contacts c on c.company_id=q.company_id and c.id=q.contact_id
     where r.company_id=weft.require_company() and c.merged_into is null
       and weft.grant_covers(weft.require_full_person(),'quote','read','{title,lines}',
         q.id,array[c.site_id],c.assignee)
     order by q.id, r.revision desc
  $$;
revoke all on function weft.orders_for() from public;
grant execute on function weft.orders_for() to weft_business;

-- Only the specific move made by order creation loses its history inverse.
create index order_won_move on weft.order_revisions(company_id, won_deal, won_seq)
  where won_seq is not null;
alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_inverse_s39;
create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  begin
    if f.action_id='core.deal.moved' and exists (
      select from weft.deal_moves m join weft.order_revisions r
        on r.company_id=m.company_id and r.won_deal=m.deal_id and r.won_seq=m.seq
       where m.company_id=f.company_id and m.id=f.id
    ) then return null; end if;
    return weft.history_inverse_s39(p_person,f);
  end
  $$;
revoke all on function weft.history_inverse(uuid,weft.audit_facts) from public;
