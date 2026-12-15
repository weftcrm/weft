-- SPDX-License-Identifier: AGPL-3.0-only
-- Quotes (S35). A quote belongs to one contact and may name one deal of that
-- contact. A line stores its own text. A kind its provider declares for a
-- capability and version may also name a price-list item, while that provider
-- is enabled and still declares it. A kind this database does not know stays
-- a line of text. Money, tax and numbering are later slices. Nothing here
-- follows another action.

-- A kind belongs to the plugin that declared it first (provider and its
-- publisher), at the capability version that plugin declared
-- (capability_version). A plugin ID reused by another publisher, even after
-- retention purged the first, does not own it.
create table weft.quote_line_kinds (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  key text not null,
  provider text not null,
  publisher text not null,
  capability text not null,
  capability_version text not null,
  printable boolean not null,
  item_ref text not null,
  created_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint quote_line_kinds_company_id_id_key unique (company_id, id),
  constraint quote_line_kinds_key unique (company_id, key),
  constraint quote_line_kinds_key_shape check (
    key ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
    and key !~ '^core\.'
    and char_length(key) <= 80
  ),
  constraint quote_line_kinds_capability check (
    capability ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
    and char_length(capability) <= 80
  ),
  constraint quote_line_kinds_provider check (
    char_length(provider) between 1 and 120 and provider !~ '[[:cntrl:][:space:]]'
  ),
  constraint quote_line_kinds_publisher check (
    char_length(publisher) between 1 and 120 and publisher !~ '[[:cntrl:]]'
  ),
  constraint quote_line_kinds_capability_version check (
    capability_version ~ '^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8}))?)?$'
  ),
  constraint quote_line_kinds_item_ref check (item_ref in ('price', 'text'))
);

alter table weft.quote_line_kinds enable row level security;
alter table weft.quote_line_kinds force row level security;
create policy quote_line_kinds_tenant on weft.quote_line_kinds
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.quotes (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  contact_id uuid not null,
  deal_id uuid,
  title text not null,
  status text not null default 'draft',
  created_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint quotes_company_id_id_key unique (company_id, id),
  constraint quotes_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id),
  constraint quotes_deal foreign key (company_id, deal_id)
    references weft.deals (company_id, id),
  constraint quotes_title check (
    char_length(title) between 1 and 80 and title !~ '[[:cntrl:]]' and btrim(title) <> ''
  ),
  constraint quotes_status check (status = 'draft')
);

create index quotes_contact_idx on weft.quotes (company_id, contact_id);
create index quotes_deal_idx on weft.quotes (company_id, deal_id);

alter table weft.quotes enable row level security;
alter table weft.quotes force row level security;
create policy quotes_tenant on weft.quotes
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create function weft.quotes_deal_contact() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  begin
    if pg_catalog.current_setting('weft.contact_unmerge', true) = 'on' then
      return new;
    end if;
    -- The caller may be a superuser with no company set. Force row security
    -- would then hide the deal, and a missing row would refuse every quote.
    perform pg_catalog.set_config('weft.company_id', new.company_id::pg_catalog.text, true);
    if new.deal_id is not null and not exists (
      select from weft.deals d
      join weft.contacts deal_contact
        on deal_contact.company_id = d.company_id and deal_contact.id = d.contact_id
      join weft.contacts quote_contact
        on quote_contact.company_id = new.company_id and quote_contact.id = new.contact_id
       where d.company_id = new.company_id
         and d.id = new.deal_id
         and d.contact_id = new.contact_id
         and deal_contact.site_id is not distinct from quote_contact.site_id
    ) then
      raise exception 'a quote follows the contact and site of its deal' using errcode = '22023';
    end if;
    perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
    return new;
  end
  $$;

revoke all on function weft.quotes_deal_contact() from public;

create trigger quotes_deal_contact
  before insert or update on weft.quotes
  for each row execute function weft.quotes_deal_contact();

-- Moving a deal is the other side of the same rule. A merge sets the same
-- flag while it moves the deal and the quote together, then checks the pair.
create function weft.deals_quote_contact() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  begin
    if pg_catalog.current_setting('weft.contact_unmerge', true) = 'on' then
      return new;
    end if;
    -- Same as the quote trigger: without the company, force row security hides
    -- the quotes and a moved deal would keep a quote on the old contact.
    perform pg_catalog.set_config('weft.company_id', new.company_id::pg_catalog.text, true);
    if new.contact_id is distinct from old.contact_id and exists (
      select from weft.quotes q
      join weft.contacts quote_contact
        on quote_contact.company_id = q.company_id and quote_contact.id = q.contact_id
      join weft.contacts deal_contact
        on deal_contact.company_id = new.company_id and deal_contact.id = new.contact_id
       where q.company_id = new.company_id
         and q.deal_id = new.id
         and (
           q.contact_id is distinct from new.contact_id
           or quote_contact.site_id is distinct from deal_contact.site_id
         )
    ) then
      raise exception 'a quote follows the contact and site of its deal' using errcode = '22023';
    end if;
    perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
    return new;
  end
  $$;

revoke all on function weft.deals_quote_contact() from public;

create trigger deals_quote_contact
  before update of contact_id on weft.deals
  for each row execute function weft.deals_quote_contact();

create table weft.quote_lines (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  quote_id uuid not null,
  position integer not null,
  kind text not null,
  price_id uuid,
  body text not null,
  quantity integer not null,
  constraint quote_lines_company_id_id_key unique (company_id, id),
  constraint quote_lines_quote foreign key (company_id, quote_id)
    references weft.quotes (company_id, id),
  constraint quote_lines_price foreign key (company_id, price_id)
    references weft.prices (company_id, id),
  constraint quote_lines_position unique (company_id, quote_id, position),
  constraint quote_lines_position_positive check (position >= 1),
  constraint quote_lines_kind check (
    kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
    and kind !~ '^core\.'
    and char_length(kind) <= 80
  ),
  constraint quote_lines_body check (
    char_length(body) between 1 and 500 and body !~ '[[:cntrl:]]' and btrim(body) <> ''
  ),
  constraint quote_lines_quantity check (quantity between 1 and 9999)
);

create index quote_lines_quote_idx on weft.quote_lines (company_id, quote_id, position);

alter table weft.quote_lines enable row level security;
alter table weft.quote_lines force row level security;
create policy quote_lines_tenant on weft.quote_lines
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- One row per line added or removed. The id is the call id, so undo finds
-- the line from the fact. Removing a line leaves the fact and deletes the line.
create table weft.quote_line_facts (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  quote_id uuid not null,
  line_id uuid not null,
  op text not null,
  kind text not null,
  price_id uuid,
  body text not null,
  quantity integer not null,
  constraint quote_line_facts_company_id_id_key unique (company_id, id),
  constraint quote_line_facts_quote foreign key (company_id, quote_id)
    references weft.quotes (company_id, id),
  constraint quote_line_facts_op check (op in ('added', 'removed')),
  constraint quote_line_facts_body check (
    char_length(body) between 1 and 500 and body !~ '[[:cntrl:]]' and btrim(body) <> ''
  ),
  constraint quote_line_facts_quantity check (quantity between 1 and 9999)
);

alter table weft.quote_line_facts enable row level security;
alter table weft.quote_line_facts force row level security;
create policy quote_line_facts_tenant on weft.quote_line_facts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

insert into weft_meta.resources (resource, own_within_sites)
values ('quote', true), ('quote_line_kind', false);

insert into weft_meta.resource_fields (resource, field)
values
  ('quote', 'title'),
  ('quote', 'deal'),
  ('quote', 'lines'),
  ('quote_line_kind', 'key');

-- A quote is visible where its contact is visible. Warehouse has no quotes.
-- A line kind is registered by the plugin that provides it. People only read it.
insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  ('owner', 'quote', 'create', '{title,deal}', 'all'),
  ('owner', 'quote', 'read', '{title,deal,lines}', 'all'),
  ('owner', 'quote', 'update', '{title,deal,lines}', 'all'),
  ('site_manager', 'quote', 'create', '{title,deal}', 'site'),
  ('site_manager', 'quote', 'read', '{title,deal,lines}', 'site'),
  ('site_manager', 'quote', 'update', '{title,deal,lines}', 'site'),
  ('sales', 'quote', 'create', '{title,deal}', 'own'),
  ('sales', 'quote', 'read', '{title,deal,lines}', 'own'),
  ('sales', 'quote', 'update', '{title,deal,lines}', 'own'),
  ('read_only', 'quote', 'read', '{title,deal,lines}', 'site'),
  ('owner', 'quote_line_kind', 'read', '{key}', 'all'),
  ('site_manager', 'quote_line_kind', 'read', '{key}', 'all'),
  ('sales', 'quote_line_kind', 'read', '{key}', 'all');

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
     where r.company_id = company and g.resource in ('quote', 'quote_line_kind')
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

create or replace function weft.record_scope(p_kind text, p_record uuid, out sites uuid[], out assignee uuid)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    case p_kind
      when 'user' then
        if exists (select from weft_auth.users u where u.id = p_record) then
          sites := weft.person_sites(p_record);
          assignee := p_record;
        end if;
      when 'site' then
        if exists (select from weft.sites s where s.id = p_record) then
          sites := array[p_record];
        end if;
      when 'contact' then
        select array[c.site_id], c.assignee into sites, assignee from weft.contacts c where c.id = p_record;
      when 'record' then
        select array[r.site_id], r.assignee into sites, assignee from weft.records r where r.id = p_record;
      when 'deal' then
        select array[c.site_id], c.assignee into sites, assignee
          from weft.deals d
          join weft.contacts c on c.company_id = d.company_id and c.id = d.contact_id
         where d.id = p_record;
      when 'quote' then
        select array[c.site_id], c.assignee into sites, assignee
          from weft.quotes q
          join weft.contacts c on c.company_id = q.company_id and c.id = q.contact_id
         where q.id = p_record;
      else null;
    end case;
  end
  $$;

create or replace function weft.new_record_scope(p_kind text, p_person uuid, out sites uuid[], out assignee uuid)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    if p_kind in ('contact', 'record', 'deal', 'quote') then
      sites := nullif(weft.person_sites(p_person), '{}');
      if sites is not null then assignee := p_person; end if;
    end if;
  end
  $$;

create function weft.quote_title(p_title text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_title is not null and char_length(p_title) between 1 and 80
      and p_title !~ '[[:cntrl:]]' and btrim(p_title) <> ''
  $$;
revoke all on function weft.quote_title(text) from public;

create function weft.quote_text(p_body text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_body is not null and char_length(p_body) between 1 and 500
      and p_body !~ '[[:cntrl:]]' and btrim(p_body) <> ''
  $$;
revoke all on function weft.quote_text(text) from public;

create function weft.quote_kind_key(p_key text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_key is not null
      and p_key ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
      and p_key !~ '^core\.'
      and char_length(p_key) <= 80
  $$;
revoke all on function weft.quote_kind_key(text) from public;

-- Quote writes follow the Sales installation and nothing else: the enabled
-- Vendite of publisher weft that provides sales.quotes. Another plugin that
-- provides sales.quotes adds line kinds, and never turns quote writes on.
create function weft.quote_sales_on() returns boolean
  language sql stable security definer set search_path = ''
  as $$
    select exists (
      select from weft.plugins p
       where p.plugin_id = 'com.weft.vendite'
         and p.manifest ->> 'publisher' = 'weft'
         and p.state = 'enabled'
         and p.manifest #>> array['providesCapabilities', 'sales.quotes'] is not null
    )
  $$;
revoke all on function weft.quote_sales_on() from public;

-- A kind is live while its own provider, of its own publisher, is enabled,
-- still provides the
-- capability at the stored version, and still declares the kind for it.
-- Another plugin that provides the same capability does not keep it live.
create function weft.quote_line_kind_live(
  p_provider text, p_publisher text, p_key text, p_capability text, p_version text
) returns boolean
  language sql stable security definer set search_path = ''
  as $$
    select exists (
      select from weft.plugins p
       where p.plugin_id = p_provider
         and p.manifest ->> 'publisher' = p_publisher
         and p.state = 'enabled'
         and p.manifest #>> array['providesCapabilities', p_capability] = p_version
         and exists (
           select from pg_catalog.jsonb_array_elements(
             case
               when pg_catalog.jsonb_typeof(p.manifest #> '{data,adds,lineKinds}') = 'array'
                 then p.manifest #> '{data,adds,lineKinds}'
               else '[]'::pg_catalog.jsonb
             end
           ) k
            where k->>'key' = p_key
              and k->>'capability' = p_capability
              and k->>'version' = p_version
         )
    )
  $$;
revoke all on function weft.quote_line_kind_live(text, text, text, text, text) from public;

-- Whether quote writes are open in the database: Sales is enabled. The web
-- also needs an approved barrier report for Sales.
create function weft.quote_writes_open() returns boolean
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_full_person();
    return weft.quote_sales_on();
  end
  $$;
revoke all on function weft.quote_writes_open() from public;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.quote.created', 1, 'quote', '{}', 365, 'quote', 'create', '{title}', true),
  ('core.quote_line.added', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote_line.removed', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote_line_kind.registered', 1, 'quote_line_kind', '{}', 365, 'quote_line_kind', 'create', '{key}', true);

create function weft.quote_create(
  p_call uuid, p_id uuid, p_contact uuid, p_deal uuid, p_title text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.quote.created', 'quote', p_id);
    person pg_catalog.uuid := weft.require_full_person();
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    merged pg_catalog.uuid;
    kept pg_catalog.text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    if p_id is null or p_contact is null or not weft.quote_title(p_title) then
      raise exception 'a quote needs a contact and a title' using errcode = '22023';
    end if;
    select c.site_id, c.assignee, c.merged_into into site_id, assignee, merged
      from weft.contacts c
     where c.id = p_contact
       for update;
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    if merged is not null then
      raise exception 'a merged contact has no new quote' using errcode = '22023';
    end if;
    if not weft.grant_covers(
      person, 'quote', 'create',
      case when p_deal is null then '{title}'::text[] else '{title,deal}'::text[] end,
      p_id, array[site_id], assignee
    ) then
      raise exception 'no bundle creates a quote for this contact' using errcode = '42501';
    end if;
    if p_deal is not null and not exists (
      select from weft.deals d
       where d.id = p_deal and d.contact_id = p_contact
    ) then
      raise exception 'the deal is not one of this contact' using errcode = '22023';
    end if;
    insert into weft.quotes (company_id, id, contact_id, deal_id, title)
    values (company, p_id, p_contact, p_deal, btrim(p_title));
    kept := array[btrim(p_title), p_contact::pg_catalog.text, coalesce(p_deal::pg_catalog.text, '')];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_create(uuid, uuid, uuid, uuid, text) from public;

-- People do not register a line kind. The plugin that provides it does, when
-- it is installed or enabled. This action stays in the catalogue and refuses.
create function weft.quote_line_kind_register(
  p_call uuid, p_id uuid, p_key text, p_capability text, p_printable boolean, p_item_ref text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    raise exception 'a line kind is registered by the plugin that provides it' using errcode = '22023';
  end
  $$;
revoke all on function weft.quote_line_kind_register(uuid, uuid, text, text, boolean, text) from public;

create function weft.quote_line_add(
  p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.quote_line.added', 'quote', p_quote);
    person pg_catalog.uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    found_kind weft.quote_line_kinds%rowtype;
    next_position pg_catalog.int4;
    kept_body pg_catalog.text;
    kept pg_catalog.text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    if p_line is null or p_quote is null or not weft.quote_kind_key(p_kind)
       or p_quantity is null or p_quantity < 1 or p_quantity > 9999
       or not weft.quote_text(p_body) then
      raise exception 'a line needs a quote, a kind, a text and a quantity' using errcode = '22023';
    end if;
    select q.* into found_quote from weft.quotes q where q.id = p_quote for update;
    if not found then
      raise exception 'the quote does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_quote.contact_id and c.merged_into is null;
    if not found then
      raise exception 'a merged contact has no new line' using errcode = '22023';
    end if;
    if not weft.grant_covers(
      person, 'quote', 'update', '{lines}', found_quote.id, array[site_id], assignee
    ) then
      raise exception 'no bundle adds a line to this quote' using errcode = '42501';
    end if;
    select k.* into found_kind from weft.quote_line_kinds k where k.key = p_kind;
    if found_kind.id is not null then
      if not weft.quote_line_kind_live(
        found_kind.provider, found_kind.publisher, found_kind.key, found_kind.capability,
        found_kind.capability_version
      ) then
        raise exception 'the plugin that provides this line kind is not enabled' using errcode = '22023';
      end if;
      if found_kind.item_ref = 'price' then
        if p_price is null or not exists (select from weft.prices p where p.id = p_price) then
          raise exception 'this line kind names a price-list item' using errcode = '22023';
        end if;
      elsif p_price is not null then
        raise exception 'this line kind is text' using errcode = '22023';
      end if;
    elsif p_price is not null then
      raise exception 'an unknown line kind is text' using errcode = '22023';
    end if;
    kept_body := btrim(p_body);
    select coalesce(pg_catalog.max(l.position), 0) + 1 into next_position
      from weft.quote_lines l
     where l.quote_id = found_quote.id;
    insert into weft.quote_lines (company_id, id, quote_id, position, kind, price_id, body, quantity)
    values (company, p_line, found_quote.id, next_position, p_kind, p_price, kept_body, p_quantity);
    insert into weft.quote_line_facts (
      company_id, id, quote_id, line_id, op, kind, price_id, body, quantity
    ) values (
      company, p_call, found_quote.id, p_line, 'added', p_kind, p_price, kept_body, p_quantity
    );
    kept := array[
      p_line::pg_catalog.text, p_kind, coalesce(p_price::pg_catalog.text, ''),
      kept_body, p_quantity::pg_catalog.text
    ];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer) from public;

create function weft.quote_line_remove(p_call uuid, p_quote uuid, p_line uuid) returns text[]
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
      company_id, id, quote_id, line_id, op, kind, price_id, body, quantity
    ) values (
      company, p_call, found_quote.id, found_line.id, 'removed', found_line.kind,
      found_line.price_id, found_line.body, found_line.quantity
    );
    kept := array[
      found_line.id::pg_catalog.text, found_line.kind,
      coalesce(found_line.price_id::pg_catalog.text, ''), found_line.body,
      found_line.quantity::pg_catalog.text
    ];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_line_remove(uuid, uuid, uuid) from public;

create function weft.quotes_for(p_contact uuid)
  returns table (
    id uuid,
    contact_id uuid,
    contact_name text,
    deal_id uuid,
    title text,
    status text,
    created_at timestamptz,
    can_edit boolean
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    return query
      select q.id, q.contact_id, c.name,
             case
               when weft.grant_covers(
                 person, 'quote', 'read', '{deal}', q.id, array[c.site_id], c.assignee
               ) then q.deal_id
               else null
             end,
             q.title, q.status, q.created_at,
             weft.grant_covers(
               person, 'quote', 'update', '{lines}', q.id, array[c.site_id], c.assignee
             )
        from weft.quotes q
        join weft.contacts c on c.company_id = q.company_id and c.id = q.contact_id
       where c.merged_into is null
         and (p_contact is null or q.contact_id = p_contact)
         and weft.grant_covers(person, 'quote', 'read', '{title}', q.id, array[c.site_id], c.assignee)
       order by q.created_at, q.id;
  end
  $$;
revoke all on function weft.quotes_for(uuid) from public;

create function weft.quote_lines_for(p_quote uuid)
  returns table (
    id uuid,
    quote_id uuid,
    line_position integer,
    kind text,
    price_id uuid,
    body text,
    quantity integer,
    printable text,
    known boolean
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    if p_quote is null then
      raise exception 'a quote is required' using errcode = '22023';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.quotes q
      join weft.contacts c on c.company_id = q.company_id and c.id = q.contact_id
     where q.id = p_quote and c.merged_into is null;
    if not found or not weft.grant_covers(
      person, 'quote', 'read', '{lines}', p_quote, array[site_id], assignee
    ) then
      raise exception 'no bundle reads the lines of this quote' using errcode = '42501';
    end if;
    return query
      select l.id, l.quote_id, l.position, l.kind, l.price_id, l.body, l.quantity, l.body,
             exists (
               select from weft.quote_line_kinds k
                where k.key = l.kind
                  and weft.quote_line_kind_live(
                    k.provider, k.publisher, k.key, k.capability, k.capability_version
                  )
             )
        from weft.quote_lines l
       where l.quote_id = p_quote
       order by l.position, l.id;
  end
  $$;
revoke all on function weft.quote_lines_for(uuid) from public;

create function weft.quote_line_kinds_for()
  returns table (
    id uuid,
    key text,
    provider text,
    capability text,
    capability_version text,
    printable boolean,
    item_ref text
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    if not exists (
      select from weft.person_bundles(person) b
       where b.resource = 'quote_line_kind' and b.operation = 'read'
    ) then
      raise exception 'no bundle reads line kinds' using errcode = '42501';
    end if;
    return query
      select k.id, k.key, k.provider, k.capability, k.capability_version, k.printable, k.item_ref
        from weft.quote_line_kinds k
       where weft.quote_line_kind_live(
               k.provider, k.publisher, k.key, k.capability, k.capability_version
             )
       order by k.key;
  end
  $$;
revoke all on function weft.quote_line_kinds_for() from public;

create function weft.may_read_quotes() returns boolean
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    return exists (
      select from weft.person_bundles(person) b
       where b.resource = 'quote' and b.operation = 'read'
    );
  end
  $$;
revoke all on function weft.may_read_quotes() from public;

create function weft.may_create_quote(p_contact uuid) returns boolean
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    merged pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    if p_contact is null then
      return false;
    end if;
    select c.site_id, c.assignee, c.merged_into
      into site_id, assignee, merged
      from weft.contacts c
     where c.id = p_contact;
    if not found or merged is not null then
      return false;
    end if;
    return weft.grant_covers(
      person, 'quote', 'create', '{title}', null, array[site_id], assignee
    );
  end
  $$;
revoke all on function weft.may_create_quote(uuid) from public;

create or replace function weft.history_record_fields(
  p_person uuid, p_kind text, p_id uuid, p_merged boolean
) returns text[] language sql stable set search_path = ''
  as $$
    select coalesce(case p_kind
      when 'record' then weft.contract_fields(p_person, p_kind, p_id)
      when 'record_type' then weft.contract_fields(p_person, p_kind, p_id)
      when 'contact' then (select weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee)
        from weft.contacts c where c.id = p_id and (p_merged or c.merged_into is null))
      when 'contact_status' then (select weft.visible_fields(p_person, 'contact_status', s.id, null, null)
        from weft.contact_statuses s where s.id = p_id)
      when 'company_theme' then (select weft.visible_fields(p_person, 'company_theme', c.id, null, null)
        from weft.companies c where c.id = p_id)
      when 'deal' then (select weft.visible_fields(p_person, 'deal', d.id, array[c.site_id], c.assignee)
        from weft.deals d
        join weft.contacts c on c.company_id = d.company_id and c.id = d.contact_id
        where d.id = p_id and (p_merged or c.merged_into is null))
      when 'deal_stage' then (select weft.visible_fields(p_person, 'deal_stage', s.id, null, null)
        from weft.deal_stages s where s.id = p_id)
      when 'quote' then (select weft.visible_fields(p_person, 'quote', q.id, array[c.site_id], c.assignee)
        from weft.quotes q
        join weft.contacts c on c.company_id = q.company_id and c.id = q.contact_id
        where q.id = p_id and (p_merged or c.merged_into is null))
    end, '{}')
  $$;

create or replace function weft.history_search_fields(p_person uuid, p_kind text, p_id uuid)
  returns text[] language sql stable set search_path = ''
  as $$
    select case
      when p_kind = 'plugin' then
        case when weft.can_manage_plugins(p_person) then array['lifecycle'] else '{}' end
      when p_kind in (
        'contact', 'contact_status', 'record', 'record_type', 'company_theme', 'deal', 'deal_stage',
        'quote'
      ) then weft.history_record_fields(p_person, p_kind, p_id, true)
      when p_kind in ('user', 'site', 'role', 'company', 'audit_search', 'contact_custom_type')
        then (select weft.visible_fields(p_person, p_kind, p_id, s.sites, s.assignee)
              from weft.record_scope(p_kind, p_id) s)
      else '{}'
    end
  $$;

alter function weft.history_inverse(uuid, weft.audit_facts) rename to history_inverse_s34;

-- Undo of an added line removes that line, and only while it is still the
-- line that was added. It does not put a removed line back.
create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  declare
    added weft.quote_line_facts%rowtype;
    current_line weft.quote_lines%rowtype;
  begin
    if f.id is null or f.action_id is distinct from 'core.quote_line.added' then
      return weft.history_inverse_s34(p_person, f);
    end if;
    if f.outcome <> 'succeeded' or f.action_version <> 1
       or f.retain_until <= pg_catalog.statement_timestamp() then
      return null;
    end if;
    if f.target_kind is distinct from 'quote' then
      return null;
    end if;
    -- While Sales is off, a line stays as it is. The web also checks the barrier.
    if not weft.quote_sales_on() then
      return null;
    end if;
    if not (weft.history_record_fields(p_person, f.target_kind, f.target_id, false)
            operator(pg_catalog.@>) '{lines}'::pg_catalog.text[]) then
      return null;
    end if;
    select a.* into added
      from weft.quote_line_facts a
     where a.company_id = f.company_id and a.id = f.id and a.quote_id = f.target_id and a.op = 'added';
    if added.id is null then
      return null;
    end if;
    select l.* into current_line
      from weft.quote_lines l
     where l.id = added.line_id and l.quote_id = added.quote_id;
    if current_line.id is null
       or current_line.kind is distinct from added.kind
       or current_line.price_id is distinct from added.price_id
       or current_line.body is distinct from added.body
       or current_line.quantity is distinct from added.quantity then
      return null;
    end if;
    perform weft.audit_admitted(
      'user', p_person::pg_catalog.text, 'core.quote_line.removed', 1, f.target_kind, f.target_id);
    return pg_catalog.jsonb_build_object(
      'source', f.action_id || '@' || f.action_version,
      'action', 'core.quote_line.removed@1',
      'kind', f.target_kind,
      'id', f.target_id,
      'input', pg_catalog.jsonb_build_object('lineId', added.line_id));
  exception when insufficient_privilege then return null;
  end
  $$;
revoke all on function weft.history_inverse(uuid, weft.audit_facts) from public;

-- A merge moves the absorbed contact's quotes with the rest of its rows, and
-- undo gives them back. A quote is moved only when the person may update
-- quotes on both contacts. Digests of the kinds already recorded stay as they were.
alter table weft.contact_merge_moves drop constraint contact_merge_moves_kind;
alter table weft.contact_merge_moves add constraint contact_merge_moves_kind
  check (kind in ('channel', 'note', 'status_change', 'activity', 'deal', 'quote'));

create or replace function weft.merge_move_digest(p_kind text, p_row uuid) returns text
  language plpgsql
  stable
  security definer
  set search_path = ''
  set timezone to 'UTC'
  as $$
  declare
    found pg_catalog.jsonb;
  begin
    case p_kind
      when 'channel' then
        select pg_catalog.to_jsonb(ch) into found from weft.contact_channels ch where ch.id = p_row;
      when 'note' then
        select pg_catalog.to_jsonb(n) into found from weft.notes n where n.id = p_row;
      when 'status_change' then
        select pg_catalog.to_jsonb(h) into found from weft.contact_status_changes h where h.id = p_row;
      when 'activity' then
        select pg_catalog.to_jsonb(a) - 'revision' into found from weft.activities a where a.id = p_row;
      when 'deal' then
        select pg_catalog.to_jsonb(d) into found from weft.deals d where d.id = p_row;
      when 'quote' then
        select pg_catalog.to_jsonb(q) into found from weft.quotes q where q.id = p_row;
      else
        return null;
    end case;
    if found is null then
      return null;
    end if;
    return pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(found::pg_catalog.text, 'UTF8')), 'hex'
    );
  end
  $$;

create or replace function weft.contact_merge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.merged', 'contact', p_survivor);
    person pg_catalog.uuid := weft.require_person();
  begin
    if not weft.contact_merge_allowed(person, p_survivor, p_absorbed) then
      raise exception 'no single bundle of the person''s roles merges these two contacts'
        using errcode = '42501';
    end if;
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    insert into weft.contact_merges (company_id, id, survivor_id, absorbed_id, merged_by)
    values (company, p_call, p_survivor, p_absorbed, person);
    with moved as (
      update weft.contact_channels ch
         set contact_id = p_survivor
       where ch.contact_id = p_absorbed
         and not exists (
           select from weft.contact_channels o
            where o.contact_id = p_survivor and o.kind = ch.kind and o.value = ch.value
         )
      returning ch.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'channel', m.id from moved m;
    with moved as (
      update weft.notes n set contact_id = p_survivor where n.contact_id = p_absorbed returning n.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'note', m.id from moved m;
    with moved as (
      update weft.contact_status_changes h
         set contact_id = p_survivor, merged_from = coalesce(o.merged_from, p_absorbed)
        from weft.contact_status_changes o
       where o.id = h.id and h.contact_id = p_absorbed
      returning h.id, o.merged_from
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id, merged_from)
    select company, p_call, 'status_change', m.id, m.merged_from from moved m;
    with moved as (
      update weft.activities a set contact_id = p_survivor
       where a.contact_id = p_absorbed returning a.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'activity', m.id from moved m;
    perform pg_catalog.set_config('weft.contact_unmerge', 'on', true);
    with moved as (
      update weft.deals d set contact_id = p_survivor
       where d.contact_id = p_absorbed returning d.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'deal', m.id from moved m;
    with moved as (
      update weft.quotes q set contact_id = p_survivor
       where q.contact_id = p_absorbed returning q.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'quote', m.id from moved m;
    perform pg_catalog.set_config('weft.contact_unmerge', 'off', true);
    if exists (
      select from weft.quotes q
      join weft.deals d on d.company_id = q.company_id and d.id = q.deal_id
      join weft.contacts quote_contact
        on quote_contact.company_id = q.company_id and quote_contact.id = q.contact_id
      join weft.contacts deal_contact
        on deal_contact.company_id = d.company_id and deal_contact.id = d.contact_id
       where q.company_id = company
         and q.deal_id is not null
         and (
           q.contact_id is distinct from d.contact_id
           or quote_contact.site_id is distinct from deal_contact.site_id
         )
    ) then
      raise exception 'a quote follows the contact and site of its deal' using errcode = '22023';
    end if;
    update weft.contact_merge_moves v
       set digest = weft.merge_move_digest(v.kind, v.row_id)
     where v.merge_id = p_call;
    update weft.contacts c set merged_into = p_survivor where c.id = p_absorbed;
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

create or replace function weft.contact_unmerge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.unmerged', 'contact', p_survivor);
    person pg_catalog.uuid := weft.require_person();
    permitted weft.contact_merges%rowtype;
    undone weft.contact_merges%rowtype;
  begin
    permitted := weft.contact_undo_permitted(person, p_survivor, p_absorbed);
    if permitted.id is null then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    perform from weft.contact_merges m where m.id = permitted.id for update;
    perform from weft.contact_channels ch
     where ch.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'channel'
     )
     order by ch.id
       for update;
    perform from weft.notes n
     where n.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'note'
     )
     order by n.id
       for update;
    perform from weft.contact_status_changes h
     where h.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'status_change'
     )
     order by h.id
       for update;
    perform from weft.activities a
     where a.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'activity'
     )
     order by a.id for update;
    perform from weft.deals d
     where d.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'deal'
     )
     order by d.id for update;
    perform from weft.quotes q
     where q.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'quote'
     )
     order by q.id for update;
    perform from weft.quotes q
     where q.company_id = company
       and q.deal_id in (
         select v.row_id from weft.contact_merge_moves v
          where v.merge_id = permitted.id and v.kind = 'deal'
       )
     order by q.id for update;
    undone := weft.contact_undoable_merge(person, p_survivor, p_absorbed);
    if undone.id is distinct from permitted.id then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
    if exists (
      select from weft.quotes q
       where q.company_id = company
         and q.deal_id in (
           select v.row_id from weft.contact_merge_moves v
            where v.merge_id = undone.id and v.kind = 'deal'
         )
         and not exists (
           select from weft.contact_merge_moves v
            where v.merge_id = undone.id and v.kind = 'quote' and v.row_id = q.id
         )
    ) then
      raise exception 'a later quote links a deal this merge moved, so this merge cannot be undone'
        using errcode = '22023';
    end if;
    update weft.contact_channels ch
       set contact_id = p_absorbed
     where ch.contact_id = p_survivor
       and ch.id in (
         select v.row_id from weft.contact_merge_moves v where v.merge_id = undone.id and v.kind = 'channel'
       );
    update weft.notes n
       set contact_id = p_absorbed
     where n.contact_id = p_survivor
       and n.id in (
         select v.row_id from weft.contact_merge_moves v where v.merge_id = undone.id and v.kind = 'note'
       );
    update weft.contact_status_changes h
       set contact_id = p_absorbed, merged_from = v.merged_from
      from weft.contact_merge_moves v
     where v.merge_id = undone.id and v.kind = 'status_change' and v.row_id = h.id
       and h.contact_id = p_survivor;
    update weft.activities a set contact_id = p_absorbed
     where a.contact_id = p_survivor and a.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'activity'
     );
    perform pg_catalog.set_config('weft.contact_unmerge', 'on', true);
    update weft.deals d set contact_id = p_absorbed
     where d.contact_id = p_survivor and d.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'deal'
     );
    update weft.quotes q set contact_id = p_absorbed
     where q.contact_id = p_survivor and q.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'quote'
     );
    perform pg_catalog.set_config('weft.contact_unmerge', 'off', true);
    if exists (
      select from weft.quotes q
      join weft.deals d on d.company_id = q.company_id and d.id = q.deal_id
      join weft.contacts quote_contact
        on quote_contact.company_id = q.company_id and quote_contact.id = q.contact_id
      join weft.contacts deal_contact
        on deal_contact.company_id = d.company_id and deal_contact.id = d.contact_id
       where q.company_id = company
         and q.deal_id is not null
         and (
           q.contact_id is distinct from d.contact_id
           or quote_contact.site_id is distinct from deal_contact.site_id
         )
    ) then
      raise exception 'a quote follows the contact and site of its deal' using errcode = '22023';
    end if;
    update weft.contacts c set merged_into = null where c.id = p_absorbed;
    update weft.contact_merges m
       set undone_at = pg_catalog.clock_timestamp(), undone_by = person, undo_call = p_call
     where m.id = undone.id;
    update weft.contact_merge_moves v set digest = null where v.merge_id = undone.id;
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

create or replace function weft.contact_merge_allowed(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns boolean
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    fields pg_catalog.text[] := weft.contact_all_fields() || '{activities}'::text[];
    survivor weft.contacts%rowtype;
    absorbed weft.contacts%rowtype;
  begin
    if p_person is null or p_survivor is null or p_absorbed is null or p_survivor = p_absorbed then
      return false;
    end if;
    select c.* into survivor from weft.contacts c where c.id = p_survivor and c.merged_into is null;
    if not found then
      return false;
    end if;
    select c.* into absorbed from weft.contacts c where c.id = p_absorbed and c.merged_into is null;
    if not found then
      return false;
    end if;
    return weft.contact_activity_merge_fields(p_person, survivor, absorbed, fields)
       and weft.grant_covers_both(
         p_person, 'deal', 'update', '{title,stage}',
         null, array[survivor.site_id], survivor.assignee,
         null, array[absorbed.site_id], absorbed.assignee)
       and (
         not exists (select from weft.quotes q where q.contact_id = absorbed.id)
         or weft.grant_covers_both(
           p_person, 'quote', 'update', '{lines}',
           null, array[survivor.site_id], survivor.assignee,
           null, array[absorbed.site_id], absorbed.assignee)
       );
  end
  $$;

create or replace function weft.contact_undo_permitted(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns weft.contact_merges
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    fields pg_catalog.text[] := weft.contact_all_fields() || '{activities}'::text[];
    survivor weft.contacts%rowtype;
    absorbed weft.contacts%rowtype;
    latest weft.contact_merges%rowtype;
  begin
    if p_person is null or p_survivor is null or p_absorbed is null then
      return null;
    end if;
    select c.* into survivor from weft.contacts c where c.id = p_survivor and c.merged_into is null;
    if not found then
      return null;
    end if;
    select c.* into absorbed from weft.contacts c where c.id = p_absorbed and c.merged_into = p_survivor;
    if not found then
      return null;
    end if;
    select m.* into latest
      from weft.contact_merges m
     where m.survivor_id = p_survivor and m.undone_at is null
     order by m.seq desc
     limit 1;
    if latest.id is null or latest.absorbed_id <> p_absorbed then
      return null;
    end if;
    if not weft.contact_activity_merge_fields(p_person, survivor, absorbed, fields)
       or not weft.grant_covers_both(
         p_person, 'deal', 'update', '{title,stage}',
         null, array[survivor.site_id], survivor.assignee,
         null, array[absorbed.site_id], absorbed.assignee)
       or (
         exists (
           select from weft.contact_merge_moves v
            where v.merge_id = latest.id and v.kind = 'quote'
         )
         and not weft.grant_covers_both(
           p_person, 'quote', 'update', '{lines}',
           null, array[survivor.site_id], survivor.assignee,
           null, array[absorbed.site_id], absorbed.assignee)
       ) then
      return null;
    end if;
    return latest;
  end
  $$;

-- A merge whose moved deal a later quote links cannot be undone: undo would
-- leave that quote on one contact and its deal on another.
create function weft.contact_merge_later_quote(p_merge uuid) returns boolean
  language sql stable security definer set search_path = ''
  as $$
    select exists (
      select from weft.quotes q
       where q.deal_id in (
           select v.row_id from weft.contact_merge_moves v
            where v.merge_id = p_merge and v.kind = 'deal'
         )
         and not exists (
           select from weft.contact_merge_moves v
            where v.merge_id = p_merge and v.kind = 'quote' and v.row_id = q.id
         )
    )
  $$;
revoke all on function weft.contact_merge_later_quote(uuid) from public;

-- Whether p_person may read such a later quote with its deal link. Only then
-- does the answer to an undo name the quote as its reason.
create function weft.contact_merge_later_quote_seen(p_person uuid, p_merge uuid)
  returns boolean
  language sql stable security definer set search_path = ''
  as $$
    select exists (
      select from weft.quotes q
        join weft.contacts c on c.company_id = q.company_id and c.id = q.contact_id
       where q.deal_id in (
           select v.row_id from weft.contact_merge_moves v
            where v.merge_id = p_merge and v.kind = 'deal'
         )
         and not exists (
           select from weft.contact_merge_moves v
            where v.merge_id = p_merge and v.kind = 'quote' and v.row_id = q.id
         )
         and weft.grant_covers(
           p_person, 'quote', 'read', '{deal,title}', q.id, array[c.site_id], c.assignee
         )
    )
  $$;
revoke all on function weft.contact_merge_later_quote_seen(uuid, uuid) from public;

-- Same as 0017, and a merge a later quote depends on is not undoable, so the
-- contact page offers no undo for it.
create or replace function weft.contact_undoable_merge(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns weft.contact_merges
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    latest weft.contact_merges%rowtype;
  begin
    latest := weft.contact_undo_permitted(p_person, p_survivor, p_absorbed);
    if latest.id is null then
      return null;
    end if;
    if exists (
      select from weft.contact_merge_moves v
       where v.merge_id = latest.id
         and (
           v.digest is null
           or v.digest is distinct from weft.merge_move_digest(v.kind, v.row_id)
         )
    ) then
      return null;
    end if;
    if weft.contact_merge_later_quote(latest.id) then
      return null;
    end if;
    return latest;
  end
  $$;

-- Same as 0017. "merge_quote" when the person may undo this merge in every
-- other respect, a later quote links a deal it moved, and the person may read
-- that quote and its deal link. Anyone else, a role without quote reads
-- included, gets "merge", so the answer names no record they cannot see.
create or replace function weft.contact_merge_problem(p_survivor uuid, p_absorbed uuid, p_undo boolean)
  returns text
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
    permitted weft.contact_merges%rowtype;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    if coalesce(p_undo, false) then
      if (weft.contact_undoable_merge(viewer, p_survivor, p_absorbed)).id is null then
        permitted := weft.contact_undo_permitted(viewer, p_survivor, p_absorbed);
        if permitted.id is not null
           and weft.contact_merge_later_quote_seen(viewer, permitted.id)
           and not exists (
             select from weft.contact_merge_moves v
              where v.merge_id = permitted.id
                and (
                  v.digest is null
                  or v.digest is distinct from weft.merge_move_digest(v.kind, v.row_id)
                )
           ) then
          return 'merge_quote';
        end if;
        return 'merge';
      end if;
      return null;
    end if;
    if not weft.contact_merge_allowed(viewer, p_survivor, p_absorbed) then
      return 'merge';
    end if;
    return null;
  end
  $$;

-- A provider owns its line kinds. Kinds that name no capability stay as they
-- were. A named capability must be one this provider declares, at that version.
-- A key belongs to the plugin that registered it first, with its publisher.
-- When that plugin is installed, restored or enabled again, its kind follows
-- its current card: the version, printable and item reference. Another
-- plugin, or the same plugin ID of another publisher, that declares the same
-- key is refused, and that transition changes nothing. A kind is never
-- deleted: its lines keep their text whether or not the kind is live.
create function weft.quote_line_kinds_seed(p_plugin uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    plugin weft.plugins%rowtype;
    kind pg_catalog.jsonb;
    kind_key pg_catalog.text;
    kind_capability pg_catalog.text;
    kind_version pg_catalog.text;
    kind_item pg_catalog.text;
    kind_printable pg_catalog.bool;
    provided pg_catalog.text;
    found weft.quote_line_kinds%rowtype;
  begin
    select p.* into plugin from weft.plugins p
     where p.company_id = company and p.id = p_plugin;
    if plugin.id is null or plugin.state <> 'enabled' then
      return;
    end if;
    if pg_catalog.jsonb_typeof(plugin.manifest #> '{data,adds,lineKinds}') is distinct from 'array' then
      return;
    end if;
    for kind in
      select pg_catalog.jsonb_array_elements(plugin.manifest #> '{data,adds,lineKinds}')
    loop
      kind_key := kind->>'key';
      kind_capability := kind->>'capability';
      kind_version := kind->>'version';
      kind_item := kind->>'itemRef';
      if kind_capability is null and kind_version is null and kind_item is null then
        continue;
      end if;
      if kind_capability is null or kind_version is null or not weft.quote_kind_key(kind_key) then
        raise exception 'a line kind names the capability and version its provider declares'
          using errcode = '22023';
      end if;
      provided := plugin.manifest #>> array['providesCapabilities', kind_capability];
      if provided is null or provided is distinct from kind_version then
        raise exception 'a line kind names a capability its provider does not declare'
          using errcode = '22023';
      end if;
      if kind_item is null then
        kind_item := 'text';
      elsif kind_item not in ('price', 'text') then
        raise exception 'a line kind names a text or a price' using errcode = '22023';
      end if;
      if kind ? 'printable' then
        if pg_catalog.jsonb_typeof(kind->'printable') <> 'boolean' then
          raise exception 'a line kind names a text or a price' using errcode = '22023';
        end if;
        kind_printable := (kind->>'printable')::pg_catalog.bool;
      else
        kind_printable := false;
      end if;
      perform pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext(company::pg_catalog.text), pg_catalog.hashtext(kind_key));
      select k.* into found from weft.quote_line_kinds k
       where k.company_id = company and k.key = kind_key
         for update;
      if found.id is not null then
        if found.provider is distinct from plugin.plugin_id
           or found.publisher is distinct from plugin.manifest ->> 'publisher' then
          raise exception 'this line kind belongs to another plugin' using errcode = '22023';
        end if;
        update weft.quote_line_kinds k
           set capability = kind_capability,
               capability_version = kind_version,
               printable = kind_printable,
               item_ref = kind_item
         where k.id = found.id
           and (k.capability, k.capability_version, k.printable, k.item_ref)
               is distinct from (kind_capability, kind_version, kind_printable, kind_item);
        continue;
      end if;
      insert into weft.quote_line_kinds (
        company_id, id, key, provider, publisher, capability, capability_version, printable,
        item_ref
      ) values (
        company, pg_catalog.gen_random_uuid(), kind_key, plugin.plugin_id,
        plugin.manifest ->> 'publisher', kind_capability, kind_version, kind_printable, kind_item
      );
    end loop;
  end
  $$;
revoke all on function weft.quote_line_kinds_seed(uuid) from public;

-- Same transition as 0040. An enabled install or enable also seeds that
-- plugin's line kinds. A refusal from the seed aborts the transition.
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
    if event in ('installed', 'restored', 'enabled') and plugin.state = 'enabled' then
      perform weft.quote_line_kinds_seed(plugin.id);
    end if;
    perform weft.plugin_fact(plugin.id, event, person, weft.plugin_identity(plugin));
    return event;
  end
  $$;

-- Same sweep as 0020. Line bodies share the call's retention and leave with it.
create or replace function weft.sweep_audit_retention() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    cutoff timestamptz := statement_timestamp();
    expired uuid[];
    linked uuid[];
  begin
    insert into weft.audit_retention (company_id) values (company) on conflict (company_id) do nothing;
    perform from weft.audit_retention r
     where r.company_id = company and r.next_pass <= cutoff for update skip locked;
    if not found then return 0; end if;
    expired := array(
      select f.id from weft.audit_facts f
      where f.company_id = company and f.retain_until <= cutoff
        and not exists (
          select from weft.action_attempts a
          where a.company_id = company and a.id = f.id and a.state = 'pending'
        )
      order by f.retain_until, f.id limit 100
    );
    with kept as (
      update weft.team_effects e
         set actor_kind = null, actor_name = null, via = null, action_id = null,
             action_version = null, target_kind = null, target_id = null, previous = null
       where e.company_id = company and e.id = any(expired) and e.recorded
         and (exists (select from weft.contact_status_changes s
                      where s.company_id = company and s.call_id = e.id)
           or exists (select from weft.contact_merges m
                      where m.company_id = company and (m.id = e.id or m.undo_call = e.id)))
      returning e.id
    )
    select coalesce(array_agg(id), '{}') into linked from kept;
    delete from weft.team_effects e where e.company_id = company and e.id = any(expired)
      and e.recorded and not (e.id = any(linked));
    delete from weft_auth.audited_writes w where w.company_id = company and w.call_id = any(expired);
    delete from weft.action_attempts a where a.company_id = company and a.id = any(expired)
      and a.state = 'reconciled';
    delete from weft.quote_line_facts f where f.company_id = company and f.id = any(expired);
    delete from weft.audit_facts f where f.company_id = company and f.id = any(expired);
    if cardinality(expired) < 100 then
      update weft.audit_retention r set next_pass =
        (((cutoff at time zone c.time_zone)::date + 1)::timestamp at time zone c.time_zone)
        from weft.companies c where r.company_id = company and c.id = company;
    end if;
    return cardinality(expired);
  end
  $$;

grant execute on function weft.quote_create(uuid, uuid, uuid, uuid, text) to weft_business;
grant execute on function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer) to weft_business;
grant execute on function weft.quote_line_remove(uuid, uuid, uuid) to weft_business;
grant execute on function weft.quotes_for(uuid) to weft_business;
grant execute on function weft.quote_lines_for(uuid) to weft_business;
grant execute on function weft.quote_line_kinds_for() to weft_business;
grant execute on function weft.may_read_quotes() to weft_business;
grant execute on function weft.may_create_quote(uuid) to weft_business;
grant execute on function weft.quote_writes_open() to weft_business;
