-- SPDX-License-Identifier: AGPL-3.0-only
-- Quotes (S35). A quote belongs to one contact and may name one deal of that
-- contact. A line stores its own text. A kind registered for a capability an
-- enabled plugin provides may also name a price-list item. A kind this
-- database does not know stays a line of text. Money, tax and numbering are
-- later slices. Nothing here follows another action.

create table weft.quote_line_kinds (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  key text not null,
  capability text not null,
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
  begin
    if new.deal_id is not null and not exists (
      select from weft.deals d
       where d.company_id = new.company_id
         and d.id = new.deal_id
         and d.contact_id = new.contact_id
    ) then
      raise exception 'a quote follows the contact of its deal' using errcode = '22023';
    end if;
    return new;
  end
  $$;

revoke all on function weft.quotes_deal_contact() from public;

create trigger quotes_deal_contact
  before insert or update on weft.quotes
  for each row execute function weft.quotes_deal_contact();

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
-- Registering a line kind is company-wide: the owner, a site manager and sales.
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
  ('owner', 'quote_line_kind', 'create', '{key}', 'all'),
  ('owner', 'quote_line_kind', 'read', '{key}', 'all'),
  ('site_manager', 'quote_line_kind', 'create', '{key}', 'all'),
  ('site_manager', 'quote_line_kind', 'read', '{key}', 'all'),
  ('sales', 'quote_line_kind', 'create', '{key}', 'all'),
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

create function weft.quote_capability_live(p_capability text) returns boolean
  language sql stable security definer set search_path = ''
  as $$
    select exists (
      select from weft.plugins p
       where p.state = 'enabled'
         and p_capability ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
         and p.manifest #>> array['providesCapabilities', p_capability] is not null
    )
  $$;
revoke all on function weft.quote_capability_live(text) from public;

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
    if not weft.grant_covers(person, 'quote', 'create', '{title}', p_id, array[site_id], assignee) then
      raise exception 'no bundle creates a quote for this contact' using errcode = '42501';
    end if;
    if p_deal is not null then
      if not weft.grant_covers(person, 'quote', 'create', '{deal}', p_id, array[site_id], assignee) then
        raise exception 'no bundle links a deal on this quote' using errcode = '42501';
      end if;
      if not exists (
        select from weft.deals d
         where d.id = p_deal and d.contact_id = p_contact
      ) then
        raise exception 'the deal is not one of this contact' using errcode = '22023';
      end if;
    end if;
    insert into weft.quotes (company_id, id, contact_id, deal_id, title)
    values (company, p_id, p_contact, p_deal, btrim(p_title));
    kept := array[btrim(p_title), p_contact::pg_catalog.text, coalesce(p_deal::pg_catalog.text, '')];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_create(uuid, uuid, uuid, uuid, text) from public;

create function weft.quote_line_kind_register(
  p_call uuid, p_id uuid, p_key text, p_capability text, p_printable boolean, p_item_ref text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.quote_line_kind.registered', 'quote_line_kind', p_id);
    person pg_catalog.uuid := weft.require_full_person();
    found weft.quote_line_kinds%rowtype;
    kept pg_catalog.text[];
  begin
    if p_id is null or not weft.quote_kind_key(p_key) or p_printable is null
       or p_item_ref not in ('price', 'text') then
      raise exception 'a line kind needs a key, a capability and a text or a price' using errcode = '22023';
    end if;
    if not weft.grant_covers(person, 'quote_line_kind', 'create', '{key}', null, null, null) then
      raise exception 'no bundle registers a line kind' using errcode = '42501';
    end if;
    if not weft.quote_capability_live(p_capability) then
      raise exception 'no enabled plugin provides this line kind' using errcode = '22023';
    end if;
    select k.* into found from weft.quote_line_kinds k where k.key = p_key;
    if found.id is not null then
      if found.capability is distinct from p_capability
         or found.printable is distinct from p_printable
         or found.item_ref is distinct from p_item_ref then
        raise exception 'this line kind is already registered' using errcode = '22023';
      end if;
      kept := array[found.id::pg_catalog.text, found.key, found.capability, found.item_ref, 'f'];
      update weft.team_effects e set previous = kept where e.id = p_call;
      return kept;
    end if;
    insert into weft.quote_line_kinds (company_id, id, key, capability, printable, item_ref)
    values (company, p_id, p_key, p_capability, p_printable, p_item_ref);
    kept := array[p_id::pg_catalog.text, p_key, p_capability, p_item_ref, 't'];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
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
      if not weft.quote_capability_live(found_kind.capability) then
        raise exception 'no enabled plugin provides this line kind' using errcode = '22023';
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
      select q.id, q.contact_id, c.name, q.deal_id, q.title, q.status, q.created_at,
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
             exists (select from weft.quote_line_kinds k where k.key = l.kind)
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
    capability text,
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
      select k.id, k.key, k.capability, k.printable, k.item_ref
        from weft.quote_line_kinds k
       where weft.quote_capability_live(k.capability)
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
    undone := weft.contact_undoable_merge(person, p_survivor, p_absorbed);
    if undone.id is distinct from permitted.id then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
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

grant execute on function weft.quote_create(uuid, uuid, uuid, uuid, text) to weft_business;
grant execute on function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer) to weft_business;
grant execute on function weft.quote_line_remove(uuid, uuid, uuid) to weft_business;
grant execute on function weft.quote_line_kind_register(uuid, uuid, text, text, boolean, text) to weft_business;
grant execute on function weft.quotes_for(uuid) to weft_business;
grant execute on function weft.quote_lines_for(uuid) to weft_business;
grant execute on function weft.quote_line_kinds_for() to weft_business;
grant execute on function weft.may_read_quotes() to weft_business;
grant execute on function weft.may_create_quote(uuid) to weft_business;
