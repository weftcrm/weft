-- SPDX-License-Identifier: AGPL-3.0-only
-- Products, price lists and tax regimes (S33). Money is integer minor units.
-- A regime is data from the selected pack. This migration names no country.

create table weft.products (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  name text not null,
  primary key (company_id, id),
  constraint products_name check (
    char_length(name) between 1 and 80 and name !~ '[[:cntrl:]]'
  )
);
alter table weft.products enable row level security;
alter table weft.products force row level security;
create policy products_tenant on weft.products
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.product_variants (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  product_id uuid not null,
  name text not null,
  primary key (company_id, id),
  constraint product_variants_product foreign key (company_id, product_id)
    references weft.products (company_id, id),
  constraint product_variants_name check (
    char_length(name) between 1 and 80 and name !~ '[[:cntrl:]]'
  )
);
alter table weft.product_variants enable row level security;
alter table weft.product_variants force row level security;
create policy product_variants_tenant on weft.product_variants
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());
create index product_variants_product_idx on weft.product_variants (company_id, product_id);

create table weft.price_lists (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  name text not null,
  currency text not null default 'EUR',
  vat_included boolean not null default true,
  primary key (company_id, id),
  constraint price_lists_name check (
    char_length(name) between 1 and 80 and name !~ '[[:cntrl:]]'
  ),
  constraint price_lists_currency check (currency = 'EUR')
);
alter table weft.price_lists enable row level security;
alter table weft.price_lists force row level security;
create policy price_lists_tenant on weft.price_lists
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.prices (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  price_list_id uuid not null,
  variant_id uuid not null,
  amount_minor bigint not null,
  primary key (company_id, id),
  constraint prices_list foreign key (company_id, price_list_id)
    references weft.price_lists (company_id, id),
  constraint prices_variant foreign key (company_id, variant_id)
    references weft.product_variants (company_id, id),
  constraint prices_once unique (company_id, price_list_id, variant_id),
  constraint prices_amount check (amount_minor >= 0 and amount_minor <= 999999999999)
);
alter table weft.prices enable row level security;
alter table weft.prices force row level security;
create policy prices_tenant on weft.prices
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());
create index prices_variant_idx on weft.prices (company_id, variant_id);

create table weft.tax_regime_documents (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  plugin_id text not null,
  regime_id text not null,
  document jsonb not null,
  primary key (company_id, plugin_id),
  constraint tax_regime_documents_id unique (company_id, id),
  constraint tax_regime_documents_regime unique (company_id, regime_id),
  constraint tax_regime_documents_size check (pg_catalog.octet_length(document::text) <= 32768)
);
alter table weft.tax_regime_documents enable row level security;
alter table weft.tax_regime_documents force row level security;
create policy tax_regime_documents_tenant on weft.tax_regime_documents
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.tax_regime_selection (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  regime_id text not null,
  plugin_id text not null,
  selected_at timestamptz not null default pg_catalog.statement_timestamp(),
  primary key (company_id),
  constraint tax_regime_selection_id unique (company_id, id)
);
alter table weft.tax_regime_selection enable row level security;
alter table weft.tax_regime_selection force row level security;
create policy tax_regime_selection_tenant on weft.tax_regime_selection
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.tax_regime_checks (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  plugin_id text not null,
  regime_id text not null,
  checked_at timestamptz not null default pg_catalog.statement_timestamp(),
  primary key (company_id, plugin_id),
  constraint tax_regime_checks_id unique (company_id, id)
);
alter table weft.tax_regime_checks enable row level security;
alter table weft.tax_regime_checks force row level security;
create policy tax_regime_checks_tenant on weft.tax_regime_checks
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

insert into weft_meta.resources (resource) values ('catalog');
insert into weft_meta.resource_fields (resource, field)
values
  ('catalog', 'name'),
  ('catalog', 'amount'),
  ('catalog', 'currency'),
  ('catalog', 'vat_included'),
  ('catalog', 'regime');

insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  ('owner', 'catalog', 'read', '{name,amount,currency,vat_included,regime}', 'all'),
  ('owner', 'catalog', 'create', '{name,amount,currency,vat_included,regime}', 'all'),
  ('owner', 'catalog', 'update', '{name,amount,currency,vat_included,regime}', 'all'),
  ('owner', 'catalog', 'delete', '{name,amount,currency,vat_included,regime}', 'all'),
  ('sales', 'catalog', 'read', '{name,amount,currency,vat_included,regime}', 'all'),
  ('sales', 'catalog', 'create', '{name,currency,vat_included}', 'all'),
  ('sales', 'catalog', 'update', '{amount}', 'all'),
  ('read_only', 'catalog', 'read', '{name,amount,currency,vat_included,regime}', 'all');

do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select company, r.id, g.resource, g.operation, g.fields, g.scope
      from weft.roles r
      join weft_meta.ready_role_grants g on g.role_key = r.ready_key
     where r.company_id = company and g.resource = 'catalog'
       and not exists (
         select from weft.role_grants x
          where x.company_id = company and x.role_id = r.id
            and x.resource = g.resource and x.operation = g.operation and x.scope = g.scope
       );
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.catalog.price_list_created', 1, 'catalog', '{}', 365, 'catalog', 'create',
   '{name,currency,vat_included}', true),
  ('core.catalog.price_set', 1, 'catalog', '{}', 365, 'catalog', 'update', '{amount}', true),
  ('core.catalog.product_created', 1, 'catalog', '{}', 365, 'catalog', 'create', '{name}', true),
  ('core.catalog.regime_checked', 1, 'catalog', '{}', 365, 'catalog', 'update', '{regime}', true),
  ('core.catalog.regime_selected', 1, 'catalog', '{}', 365, 'catalog', 'update', '{regime}', true),
  ('core.catalog.variant_created', 1, 'catalog', '{}', 365, 'catalog', 'create', '{name}', true);

create function weft.catalog_name(p_name text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_name is not null and char_length(p_name) between 1 and 80 and p_name !~ '[[:cntrl:]]'
      and btrim(p_name) <> ''
  $$;
revoke all on function weft.catalog_name(text) from public;

create function weft.catalog_product_create(p_call uuid, p_id uuid, p_name text) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.product_created', 'catalog', p_id);
    person pg_catalog.uuid := weft.require_full_person();
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'create', '{name}', p_id, null, null) then
      raise exception 'no bundle creates a product' using errcode = '42501';
    end if;
    if p_id is null or not weft.catalog_name(p_name) then
      raise exception 'a product needs a name' using errcode = '22023';
    end if;
    insert into weft.products (company_id, id, name) values (company, p_id, p_name);
    kept := array[p_name];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.catalog_product_create(uuid, uuid, text) from public;

create function weft.catalog_variant_create(
  p_call uuid, p_id uuid, p_product uuid, p_name text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.variant_created', 'catalog', p_id);
    person pg_catalog.uuid := weft.require_full_person();
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'create', '{name}', p_id, null, null) then
      raise exception 'no bundle creates a variant' using errcode = '42501';
    end if;
    if p_id is null or p_product is null or not weft.catalog_name(p_name) then
      raise exception 'a variant needs a product and a name' using errcode = '22023';
    end if;
    if not exists (
      select from weft.products p where p.company_id = company and p.id = p_product
    ) then
      raise exception 'the product is not in this company' using errcode = '22023';
    end if;
    insert into weft.product_variants (company_id, id, product_id, name)
    values (company, p_id, p_product, p_name);
    kept := array[p_product::pg_catalog.text, p_name];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.catalog_variant_create(uuid, uuid, uuid, text) from public;

create function weft.catalog_price_list_create(
  p_call uuid, p_id uuid, p_name text, p_currency text, p_vat_included boolean
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.price_list_created', 'catalog', p_id);
    person pg_catalog.uuid := weft.require_full_person();
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(
      person, 'catalog', 'create', '{name,currency,vat_included}', p_id, null, null
    ) then
      raise exception 'no bundle creates a price list' using errcode = '42501';
    end if;
    if p_id is null or not weft.catalog_name(p_name) or p_currency is distinct from 'EUR'
       or p_vat_included is null then
      raise exception 'a price list needs a name, EUR and a VAT mode' using errcode = '22023';
    end if;
    insert into weft.price_lists (company_id, id, name, currency, vat_included)
    values (company, p_id, p_name, p_currency, p_vat_included);
    kept := array[p_name, p_currency, case when p_vat_included then 'included' else 'excluded' end];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.catalog_price_list_create(uuid, uuid, text, text, boolean) from public;

create function weft.catalog_price_set(
  p_call uuid, p_list uuid, p_variant uuid, p_amount bigint
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.price_set', 'catalog', p_variant);
    person pg_catalog.uuid := weft.require_full_person();
    replaced pg_catalog.text;
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{amount}', p_variant, null, null) then
      raise exception 'no bundle sets a price' using errcode = '42501';
    end if;
    if p_list is null or p_variant is null or p_amount is null or p_amount < 0
       or p_amount > 999999999999 then
      raise exception 'a price needs a list, a variant and an amount in range' using errcode = '22023';
    end if;
    if not exists (
      select from weft.price_lists l where l.company_id = company and l.id = p_list
    ) or not exists (
      select from weft.product_variants v where v.company_id = company and v.id = p_variant
    ) then
      raise exception 'the list or the variant is not in this company' using errcode = '22023';
    end if;
    select pr.amount_minor::pg_catalog.text into replaced
      from weft.prices pr
     where pr.company_id = company and pr.price_list_id = p_list and pr.variant_id = p_variant;
    insert into weft.prices (company_id, price_list_id, variant_id, amount_minor)
    values (company, p_list, p_variant, p_amount)
    on conflict (company_id, price_list_id, variant_id) do update
      set amount_minor = excluded.amount_minor;
    kept := array[coalesce(replaced, ''), p_amount::pg_catalog.text];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.catalog_price_set(uuid, uuid, uuid, bigint) from public;

create function weft.tax_label(p_text text, p_limit integer) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_text is not null and char_length(p_text) between 1 and p_limit
       and p_text !~ '[[:cntrl:]]'
  $$;
revoke all on function weft.tax_label(text, integer) from public;

create function weft.tax_content_path(p_path text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_path is not null
       and char_length(p_path) between 1 and 120
       and p_path !~ '[[:cntrl:]]'
       and left(p_path, 1) <> '/'
       and right(p_path, 1) <> '/'
       and p_path !~ '//'
       and p_path !~ '(^|/)\.\.(/|$)'
       and p_path !~ '(^|/)\.(/|$)'
  $$;
revoke all on function weft.tax_content_path(text) from public;

create function weft.tax_date(p_text text) returns date
  language plpgsql immutable set search_path = ''
  as $$
  begin
    if p_text is null or p_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      return null;
    end if;
    return p_text::date;
  exception when others then
    return null;
  end
  $$;
revoke all on function weft.tax_date(text) from public;

create function weft.tax_regime_problem(p_document jsonb) returns text
  language plpgsql stable set search_path = ''
  as $$
  declare
    keys text[];
    category jsonb;
    ids text[] := '{}';
    rates jsonb[];
    rate jsonb;
    other jsonb;
    note jsonb;
    field text;
    seen text[] := '{}';
    n integer;
    raw text;
    start_on date;
    end_on date;
    other_start date;
    other_end date;
    i integer;
    j integer;
  begin
    if pg_catalog.jsonb_typeof(p_document) is distinct from 'object' then return 'invalid'; end if;
    -- jsonb text inserts a space after ':' and ',', so a source the licence
    -- gate admitted (16384 bytes) can expand. The ceiling is twice that.
    if pg_catalog.octet_length(p_document::text) > 32768 then return 'invalid'; end if;
    select pg_catalog.array_agg(k order by k) into keys
      from pg_catalog.jsonb_object_keys(p_document) k;
    if keys is distinct from array[
      'categories', 'currency', 'document_fields', 'legal_notes', 'line_fields', 'mark', 'path',
      'purpose', 'rates', 'regime_id', 'rounding', 'schema'
    ] then
      return 'invalid';
    end if;
    if p_document->>'schema' is distinct from 'tax.regime@1'
       or p_document->>'purpose' is distinct from 'tax-regime'
       or p_document->>'mark' not in ('none', 'unverified')
       or p_document->>'currency' is distinct from 'EUR'
       or p_document->>'rounding' is distinct from 'half_up'
       or p_document->>'regime_id' !~ '^[a-z][a-z0-9]{0,15}$'
       or not weft.tax_content_path(p_document->>'path') then
      return 'invalid';
    end if;
    if pg_catalog.jsonb_typeof(p_document->'categories') is distinct from 'array' then
      return 'invalid';
    end if;
    n := pg_catalog.jsonb_array_length(p_document->'categories');
    if n < 1 or n > 32 then return 'invalid'; end if;
    for category in select pg_catalog.jsonb_array_elements(p_document->'categories') loop
      if pg_catalog.jsonb_typeof(category) is distinct from 'object' then return 'invalid'; end if;
      select pg_catalog.array_agg(k order by k) into keys
        from pg_catalog.jsonb_object_keys(category) k;
      if keys is distinct from array['id', 'label'] then return 'invalid'; end if;
      if category->>'id' !~ '^[a-z][a-z0-9_]{0,31}$' or category->>'id' = any (ids) then
        return 'invalid';
      end if;
      ids := ids || (category->>'id');
      if pg_catalog.jsonb_typeof(category->'label') is distinct from 'object' then
        return 'invalid';
      end if;
      select pg_catalog.array_agg(k order by k) into keys
        from pg_catalog.jsonb_object_keys(category->'label') k;
      if keys is distinct from array['en', 'it'] then return 'invalid'; end if;
      if not weft.tax_label(category #>> '{label,en}', 80)
         or not weft.tax_label(category #>> '{label,it}', 80) then
        return 'invalid';
      end if;
    end loop;
    if pg_catalog.jsonb_typeof(p_document->'rates') is distinct from 'array' then
      return 'invalid';
    end if;
    n := pg_catalog.jsonb_array_length(p_document->'rates');
    if n < 1 or n > 64 then return 'invalid'; end if;
    rates := array(select pg_catalog.jsonb_array_elements(p_document->'rates'));
    for i in 1 .. pg_catalog.cardinality(rates) loop
      rate := rates[i];
      if pg_catalog.jsonb_typeof(rate) is distinct from 'object' then return 'invalid'; end if;
      select pg_catalog.array_agg(k order by k) into keys
        from pg_catalog.jsonb_object_keys(rate) k;
      if keys is distinct from array['category', 'rate_bps', 'valid_from', 'valid_to'] then
        return 'invalid';
      end if;
      if not (rate->>'category' = any (ids)) then return 'invalid'; end if;
      if pg_catalog.jsonb_typeof(rate->'rate_bps') is distinct from 'number' then
        return 'invalid';
      end if;
      raw := rate->>'rate_bps';
      if raw is null or raw !~ '^[0-9]+$' or raw::numeric > 10000 then return 'invalid'; end if;
      start_on := weft.tax_date(rate->>'valid_from');
      if start_on is null then return 'invalid'; end if;
      if pg_catalog.jsonb_typeof(rate->'valid_to') is distinct from 'null' then
        end_on := weft.tax_date(rate->>'valid_to');
        if end_on is null or end_on < start_on then return 'invalid'; end if;
      else
        end_on := date '9999-12-31';
      end if;
      for j in i + 1 .. pg_catalog.cardinality(rates) loop
        other := rates[j];
        if other->>'category' is distinct from rate->>'category' then continue; end if;
        other_start := weft.tax_date(other->>'valid_from');
        if other_start is null then return 'invalid'; end if;
        if pg_catalog.jsonb_typeof(other->'valid_to') is distinct from 'null' then
          other_end := weft.tax_date(other->>'valid_to');
          if other_end is null then return 'invalid'; end if;
        else
          other_end := date '9999-12-31';
        end if;
        if start_on <= other_end and other_start <= end_on then return 'invalid'; end if;
      end loop;
    end loop;
    foreach field in array array['line_fields', 'document_fields'] loop
      if pg_catalog.jsonb_typeof(p_document->field) is distinct from 'array' then
        return 'invalid';
      end if;
      n := pg_catalog.jsonb_array_length(p_document->field);
      if n > 16 then return 'invalid'; end if;
      seen := '{}';
      for raw in select pg_catalog.jsonb_array_elements_text(p_document->field) loop
        if raw !~ '^[a-z][a-z0-9_]{0,31}$' or raw = any (seen) then return 'invalid'; end if;
        seen := seen || raw;
      end loop;
    end loop;
    if pg_catalog.jsonb_typeof(p_document->'legal_notes') is distinct from 'array' then
      return 'invalid';
    end if;
    n := pg_catalog.jsonb_array_length(p_document->'legal_notes');
    if n < 1 or n > 8 then return 'invalid'; end if;
    for note in select pg_catalog.jsonb_array_elements(p_document->'legal_notes') loop
      if pg_catalog.jsonb_typeof(note) is distinct from 'object' then return 'invalid'; end if;
      select pg_catalog.array_agg(k order by k) into keys
        from pg_catalog.jsonb_object_keys(note) k;
      if keys is distinct from array['en', 'it'] then return 'invalid'; end if;
      if not weft.tax_label(note->>'en', 400) or not weft.tax_label(note->>'it', 400) then
        return 'invalid';
      end if;
    end loop;
    return null;
  end
  $$;
revoke all on function weft.tax_regime_problem(jsonb) from public;

create function weft.tax_provider_present() returns boolean
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_open_session();
    return exists (
      select from weft.plugins p
      join weft.tax_regime_documents d
        on d.company_id = p.company_id and d.plugin_id = p.plugin_id
     where p.state = 'enabled'
       and p.manifest #>> '{providesCapabilities,tax.regime}' = '1'
    );
  end
  $$;
revoke all on function weft.tax_provider_present() from public;

create function weft.tax_regime_store(p_plugin_id text, p_document jsonb) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    regime text;
  begin
    if not weft.can_manage_plugins(person) then
      raise exception 'plugin management right required' using errcode = '42501';
    end if;
    if p_plugin_id is null or pg_catalog.octet_length(p_plugin_id) > 120 then
      return 'invalid';
    end if;
    if not exists (
      select from weft.plugins p
       where p.company_id = company and p.plugin_id = p_plugin_id
         and p.manifest #>> '{providesCapabilities,tax.regime}' = '1'
    ) then
      return 'invalid';
    end if;
    if weft.tax_regime_problem(p_document) is not null then return 'invalid'; end if;
    regime := p_document->>'regime_id';
    if exists (
      select from weft.tax_regime_documents d
       where d.company_id = company and d.regime_id = regime and d.plugin_id <> p_plugin_id
    ) then
      return 'regime_conflict';
    end if;
    insert into weft.tax_regime_documents (company_id, plugin_id, regime_id, document)
    values (company, p_plugin_id, regime, p_document)
    on conflict (company_id, plugin_id) do update
      set regime_id = excluded.regime_id, document = excluded.document;
    return 'stored';
  end
  $$;
revoke all on function weft.tax_regime_store(text, jsonb) from public;

create function weft.catalog_can_read() returns boolean
  language sql stable security definer set search_path = ''
  as $$
    select weft.grant_covers(
      weft.require_full_person(), 'catalog', 'read',
      '{name,amount,currency,vat_included,regime}', null, null, null
    )
  $$;
revoke all on function weft.catalog_can_read() from public;

create function weft.tax_readiness() returns text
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
    if not weft.catalog_can_read() then
      raise exception 'catalog read required' using errcode = '42501';
    end if;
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
revoke all on function weft.tax_readiness() from public;

create function weft.catalog_regime_select(p_call uuid, p_regime text) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.regime_selected', 'catalog', weft.require_company());
    person pg_catalog.uuid := weft.require_full_person();
    plugin text;
    replaced text;
    matches integer;
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
      raise exception 'no bundle selects a tax regime' using errcode = '42501';
    end if;
    if p_regime is null or p_regime !~ '^[a-z][a-z0-9]{0,15}$' then
      raise exception 'a regime id is required' using errcode = '22023';
    end if;
    select count(*)::integer, min(d.plugin_id) into matches, plugin
      from weft.tax_regime_documents d
      join weft.plugins p on p.company_id = d.company_id and p.plugin_id = d.plugin_id
     where d.company_id = company and d.regime_id = p_regime and p.state = 'enabled';
    if matches is distinct from 1 then
      raise exception 'select exactly one enabled regime' using errcode = '22023';
    end if;
    select s.regime_id into replaced from weft.tax_regime_selection s where s.company_id = company;
    insert into weft.tax_regime_selection (company_id, regime_id, plugin_id, selected_at)
    values (company, p_regime, plugin, pg_catalog.statement_timestamp())
    on conflict (company_id) do update
      set regime_id = excluded.regime_id,
          plugin_id = excluded.plugin_id,
          selected_at = excluded.selected_at;
    kept := array[coalesce(replaced, ''), p_regime];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.catalog_regime_select(uuid, text) from public;

create function weft.catalog_regime_check(p_call uuid, p_plugin text) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.regime_checked', 'catalog', weft.require_company());
    person pg_catalog.uuid := weft.require_full_person();
    regime text;
    mark text;
    answer text;
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
      raise exception 'no bundle records a regime check' using errcode = '42501';
    end if;
    select d.regime_id, d.document->>'mark' into regime, mark
      from weft.tax_regime_documents d
     where d.company_id = company and d.plugin_id = p_plugin;
    if regime is null or mark is distinct from 'unverified' then
      raise exception 'only an unverified regime can be checked' using errcode = '22023';
    end if;
    if exists (
      select from weft.tax_regime_checks c
       where c.company_id = company and c.plugin_id = p_plugin
    ) then
      answer := 'unchanged';
    else
      insert into weft.tax_regime_checks (company_id, plugin_id, regime_id, checked_at)
      values (company, p_plugin, regime, pg_catalog.statement_timestamp());
      answer := 'checked';
    end if;
    kept := array[p_plugin, answer];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.catalog_regime_check(uuid, text) from public;

-- Half up, away from zero on a tie. Null when the division is not defined.
-- The comparison avoids multiplying the remainder by two, so a large remainder
-- cannot overflow.
create function weft.tax_div_half_up(p_num bigint, p_den bigint) returns bigint
  language sql immutable set search_path = ''
  as $$
    select case
      when p_den is null or p_den <= 0 or p_num is null or p_num < 0 then null
      when (p_num % p_den) >= (p_den / 2 + p_den % 2) then p_num / p_den + 1
      else p_num / p_den
    end
  $$;
revoke all on function weft.tax_div_half_up(bigint, bigint) from public;

create function weft.tax_line(p_amount bigint, p_vat_included boolean, p_category text)
  returns table (code text, net_minor bigint, vat_minor bigint, gross_minor bigint)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    ready text;
    document jsonb;
    rate integer;
    today date := timezone('UTC', pg_catalog.statement_timestamp())::date;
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

create function weft.catalog_products()
  returns table (id uuid, name text)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.catalog_can_read() then return; end if;
    return query
      select p.id, p.name from weft.products p order by p.name, p.id;
  end
  $$;
revoke all on function weft.catalog_products() from public;

create function weft.catalog_variants()
  returns table (id uuid, product_id uuid, name text)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.catalog_can_read() then return; end if;
    return query
      select v.id, v.product_id, v.name from weft.product_variants v order by v.name, v.id;
  end
  $$;
revoke all on function weft.catalog_variants() from public;

create function weft.catalog_price_lists()
  returns table (id uuid, name text, currency text, vat_included boolean)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.catalog_can_read() then return; end if;
    return query
      select l.id, l.name, l.currency, l.vat_included
        from weft.price_lists l order by l.name, l.id;
  end
  $$;
revoke all on function weft.catalog_price_lists() from public;

create function weft.catalog_prices()
  returns table (id uuid, price_list_id uuid, variant_id uuid, amount_minor bigint)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.catalog_can_read() then return; end if;
    return query
      select p.id, p.price_list_id, p.variant_id, p.amount_minor
        from weft.prices p order by p.price_list_id, p.variant_id;
  end
  $$;
revoke all on function weft.catalog_prices() from public;

create function weft.tax_regimes()
  returns table (
    regime_id text, plugin_id text, mark text, state text, verified boolean, selected boolean
  )
  language plpgsql stable security definer set search_path = ''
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
             )
        from weft.tax_regime_documents d
        join weft.plugins p on p.company_id = d.company_id and p.plugin_id = d.plugin_id
       where d.company_id = company
       order by d.regime_id;
  end
  $$;
revoke all on function weft.tax_regimes() from public;

create function weft.tax_pack_code_refusal(p_manifest jsonb) returns text
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if p_manifest is null then return null; end if;
    if p_manifest #>> '{providesCapabilities,tax.regime}' is distinct from '1' then
      return null;
    end if;
    if (
      pg_catalog.jsonb_typeof(p_manifest->'actions') = 'array'
      and pg_catalog.jsonb_array_length(p_manifest->'actions') > 0
    ) or (
      pg_catalog.jsonb_typeof(p_manifest->'jobs') = 'array'
      and pg_catalog.jsonb_array_length(p_manifest->'jobs') > 0
    ) or (
      pg_catalog.jsonb_typeof(p_manifest->'connectors') = 'array'
      and pg_catalog.jsonb_array_length(p_manifest->'connectors') > 0
    ) then
      return 'content_refused';
    end if;
    return null;
  end
  $$;
revoke all on function weft.tax_pack_code_refusal(jsonb) from public;

-- Volatile: it calls tax_provider_present, which reads the session.
create function weft.tax_capability_refusal(p_manifest jsonb) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    needed text;
  begin
    if p_manifest is null then return null; end if;
    needed := p_manifest #>> '{requiresCapabilities,tax.regime}';
    if needed is null then return null; end if;
    if needed not in ('^1', '1') or not weft.tax_provider_present() then
      return 'capability_missing';
    end if;
    return null;
  end
  $$;
revoke all on function weft.tax_capability_refusal(jsonb) from public;

-- Same transition as 0039, plus the tax.regime capability. An already enabled
-- match returns unchanged without asking for a provider again. A fresh
-- install asks even when the new row stays disabled.
create or replace function weft.plugin_transition(
  p_operation text, p_plugin_id text, p_manifest jsonb, p_enable boolean
) returns text language plpgsql volatile set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid;
    plugin weft.plugins%rowtype;
    event text;
    refusal text;
    requested text := case p_operation when 'install' then 'installed' when 'enable' then 'enabled'
                       when 'disable' then 'disabled' when 'uninstall' then 'uninstalled' end;
    next_state text := case when p_enable then 'enabled' else 'disabled' end;
  begin
    if requested is null or p_plugin_id is null or pg_catalog.octet_length(p_plugin_id) > 120
       or (p_operation = 'install' and p_enable is null) then
      return 'invalid';
    end if;
    perform weft.lock_team(company);
    person := weft.require_open_session();
    if not weft.can_manage_plugins(person) then
      perform weft.plugin_fact(pg_catalog.gen_random_uuid(), requested, person, null);
      return 'denied';
    end if;
    select p.* into plugin from weft.plugins p
      where p.company_id = company and p.plugin_id = p_plugin_id for update;

    if p_operation = 'install' then
      if plugin.state = 'uninstalled_retained' and plugin.retain_until < pg_catalog.statement_timestamp() then
        perform weft.plugin_purge(plugin, person);
        plugin := null;
      end if;
      if plugin.id is null then
        refusal := coalesce(weft.tax_pack_code_refusal(p_manifest), weft.tax_capability_refusal(p_manifest));
        if refusal is null then
          insert into weft.plugins (company_id, plugin_id, manifest, state)
            values (company, p_plugin_id, p_manifest, next_state) returning * into plugin;
          event := 'installed';
        end if;
      elsif plugin.manifest->>'publisher' is distinct from p_manifest->>'publisher' then
        refusal := 'publisher_mismatch';
      elsif plugin.state = 'uninstalled_retained' then
        refusal := coalesce(weft.tax_pack_code_refusal(p_manifest), weft.tax_capability_refusal(p_manifest));
        if refusal is null then
          update weft.plugins set state = next_state, retain_until = null, manifest = p_manifest
            where id = plugin.id returning * into plugin;
          event := 'restored';
        end if;
      elsif plugin.manifest is distinct from p_manifest then
        refusal := 'install_conflict';
      elsif plugin.state = 'enabled' and p_enable then
        return 'unchanged';
      elsif plugin.state = 'disabled' and not p_enable then
        return 'unchanged';
      elsif plugin.state = 'enabled' then
        update weft.plugin_jobs set state = 'cancelled'
          where company_id = company and weft.plugin_jobs.plugin = plugin.id and state = 'queued';
        update weft.plugins set state = 'disabled' where id = plugin.id returning * into plugin;
        event := 'disabled';
      else
        refusal := coalesce(weft.tax_pack_code_refusal(plugin.manifest), weft.tax_capability_refusal(plugin.manifest));
        if refusal is null then
          update weft.plugins set state = 'enabled' where id = plugin.id returning * into plugin;
          event := 'enabled';
        end if;
      end if;
    elsif plugin.id is null then
      refusal := 'missing';
    elsif plugin.state = 'uninstalled_retained' then
      if p_operation = 'uninstall' then return 'unchanged'; end if;
      refusal := 'invalid_transition';
    elsif p_operation = 'enable' then
      if plugin.state = 'enabled' then return 'unchanged'; end if;
      refusal := coalesce(weft.tax_pack_code_refusal(plugin.manifest), weft.tax_capability_refusal(plugin.manifest));
      if refusal is null then
        update weft.plugins set state = 'enabled' where id = plugin.id returning * into plugin;
        event := 'enabled';
      end if;
    elsif p_operation = 'disable' and plugin.state = 'disabled' then
      return 'unchanged';
    else
      update weft.plugin_jobs set state = 'cancelled'
        where company_id = company and weft.plugin_jobs.plugin = plugin.id and state = 'queued';
      if p_operation = 'disable' then
        update weft.plugins set state = 'disabled' where id = plugin.id returning * into plugin;
        event := 'disabled';
      else
        update weft.plugins set state = 'uninstalled_retained',
            retain_until = pg_catalog.statement_timestamp() + interval '720 hours'
          where id = plugin.id returning * into plugin;
        event := 'uninstalled';
      end if;
    end if;
    if refusal is not null then
      perform weft.plugin_fact(coalesce(plugin.id, pg_catalog.gen_random_uuid()), requested, person, null);
      return refusal;
    end if;
    perform weft.plugin_fact(plugin.id, event, person, weft.plugin_identity(plugin));
    return event;
  end
  $$;

-- A purge drops the pack's regime document and recorded check. The selection
-- has no foreign key, so readiness stays missing until the owner selects again.
create or replace function weft.plugin_purge(p_plugin weft.plugins, p_person uuid) returns void
  language plpgsql volatile set search_path = ''
  as $$
  begin
    delete from weft.plugins
     where company_id = p_plugin.company_id and id = p_plugin.id
       and state = 'uninstalled_retained' and retain_until < pg_catalog.statement_timestamp();
    if found then
      delete from weft.tax_regime_documents
       where company_id = p_plugin.company_id and plugin_id = p_plugin.plugin_id;
      delete from weft.tax_regime_checks
       where company_id = p_plugin.company_id and plugin_id = p_plugin.plugin_id;
      perform weft.plugin_fact(p_plugin.id, 'purged', p_person, weft.plugin_identity(p_plugin));
    end if;
  end
  $$;

grant execute on function weft.catalog_product_create(uuid, uuid, text) to weft_business;
grant execute on function weft.catalog_variant_create(uuid, uuid, uuid, text) to weft_business;
grant execute on function weft.catalog_price_list_create(uuid, uuid, text, text, boolean) to weft_business;
grant execute on function weft.catalog_price_set(uuid, uuid, uuid, bigint) to weft_business;
grant execute on function weft.catalog_regime_select(uuid, text) to weft_business;
grant execute on function weft.catalog_regime_check(uuid, text) to weft_business;
grant execute on function weft.tax_regime_store(text, jsonb) to weft_business;
grant execute on function weft.tax_provider_present() to weft_business;
grant execute on function weft.tax_readiness() to weft_business;
grant execute on function weft.tax_div_half_up(bigint, bigint) to weft_business;
grant execute on function weft.tax_line(bigint, boolean, text) to weft_business;
grant execute on function weft.catalog_products() to weft_business;
grant execute on function weft.catalog_variants() to weft_business;
grant execute on function weft.catalog_price_lists() to weft_business;
grant execute on function weft.catalog_prices() to weft_business;
grant execute on function weft.tax_regimes() to weft_business;
