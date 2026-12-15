-- SPDX-License-Identifier: AGPL-3.0-only
-- Numbering and revisions (S37, OC5). Quotes and orders have separate series,
-- one per document type per company per year, each with its own prefix and
-- format. A quote takes its number in the transaction that creates it: the
-- counter row of its series and year is locked and incremented there, so a
-- refused or rolled-back creation leaves no gap. Quotes are never deleted.
-- A cancelled quote keeps its number. A revision is a new row with the same
-- number. The previous revision keeps its snapshot, lines and totals and no
-- longer changes. Orders arrive in S40: their series is configured and
-- validated now, and nothing allocates from it yet.
--
-- A displayed number is unique in its company across both series and every
-- format a series ever had: document_numbers reserves the key of each number
-- given, in the same transaction, and every revision of a quote shares the
-- reservation of its first revision (its lineage).

-- Whitespace as a JavaScript \s and String.prototype.trim() see it, the
-- nonbreaking and ideographic spaces included. documentTrim() of @weft/core
-- uses the same set.
create function weft.document_trim(p_text text) returns text
  language sql immutable strict set search_path = ''
  as $$
    select pg_catalog.regexp_replace(
      p_text,
      '^[\u0009-\u000d    -     　﻿]+|[\u0009-\u000d    -     　﻿]+$',
      '', 'g'
    )
  $$;
revoke all on function weft.document_trim(text) from public;
grant execute on function weft.document_trim(text) to weft_business;

-- The key two prefixes or two numbers are compared by, the only definition
-- of it: documentKey() of @weft/core calls this function. The compatibility
-- composition (NFKC), without any whitespace, with the capital I with dot
-- above (U+0130) written as i and a combining dot above (its full lowercase,
-- so "İ" and "i̇" are one key), each character then in lowercase by the
-- simple mapping of Unicode (the builtin collation pg_c_utf8, the same on
-- every server). " prv " with nonbreaking spaces, "PRV" and a fullwidth
-- "ＰＲＶ" give "prv"; "ﬁ" gives "fi"; "ẞ" gives "ß".
create function weft.document_key(p_text text) returns text
  language sql immutable strict set search_path = ''
  as $$
    select pg_catalog.lower(
      pg_catalog.replace(
        pg_catalog.regexp_replace(
          pg_catalog.normalize(p_text, 'NFKC'), '[\u0009-\u000d    -     　﻿]+', '', 'g'
        ),
        pg_catalog.chr(304), 'i' || pg_catalog.chr(775)
      ) collate pg_catalog.pg_c_utf8
    )
  $$;
revoke all on function weft.document_key(text) from public;
grant execute on function weft.document_key(text) to weft_business;

-- Tokens: {prefix} once, {seq} or {seq:N} (N from 1 to 9) once, {year} at
-- least once, and literal text without braces or controls. A number longer
-- than N digits is printed in full.
create function weft.document_template_valid(p_template text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_template is not null
       and pg_catalog.char_length(p_template) between 1 and 60
       and p_template !~ '[[:cntrl:]]'
       and pg_catalog.regexp_replace(p_template, '\{(prefix|year|seq|seq:[1-9])\}', '', 'g') !~ '[{}]'
       and pg_catalog.regexp_count(p_template, '\{prefix\}') = 1
       and pg_catalog.regexp_count(p_template, '\{seq(:[1-9])?\}') = 1
       and pg_catalog.regexp_count(p_template, '\{year\}') >= 1
  $$;
revoke all on function weft.document_template_valid(text) from public;

-- Stored trimmed of every whitespace. Compared with the other series by
-- document_key().
create function weft.document_prefix_valid(p_prefix text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_prefix is not null
       and pg_catalog.char_length(weft.document_trim(p_prefix)) between 1 and 16
       and weft.document_key(p_prefix) <> ''
       and p_prefix !~ '[[:cntrl:]{}]'
  $$;
revoke all on function weft.document_prefix_valid(text) from public;

create function weft.document_number_render(
  p_template text, p_prefix text, p_year integer, p_seq integer
) returns text
  language plpgsql immutable set search_path = ''
  as $$
  declare
    digits text := p_seq::text;
    width integer := coalesce(
      pg_catalog.substring(p_template, '\{seq:([1-9])\}')::integer, 0);
  begin
    if not weft.document_template_valid(p_template) or not weft.document_prefix_valid(p_prefix)
       or p_year is null or p_year not between 1 and 9999 or p_seq is null or p_seq < 1 then
      raise exception 'invalid document number format' using errcode = '22023';
    end if;
    if pg_catalog.char_length(digits) < width then
      digits := pg_catalog.lpad(digits, width, '0');
    end if;
    -- Replacements hold no braces, so no token is formed by another.
    return pg_catalog.replace(
      pg_catalog.replace(
        pg_catalog.regexp_replace(p_template, '\{seq(:[1-9])?\}', digits),
        '{year}', pg_catalog.lpad(p_year::text, 4, '0')),
      '{prefix}', weft.document_trim(p_prefix));
  end
  $$;
revoke all on function weft.document_number_render(text, text, integer, integer) from public;

-- A company without a row uses the default of its kind.
create table weft.document_series (
  company_id uuid not null references weft.companies (id),
  id uuid not null default pg_catalog.gen_random_uuid(),
  kind text not null,
  prefix text not null,
  template text not null,
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  primary key (company_id, kind),
  constraint document_series_company_id_id_key unique (company_id, id),
  constraint document_series_kind check (kind in ('quote', 'order')),
  constraint document_series_prefix check (
    weft.document_prefix_valid(prefix) and prefix = weft.document_trim(prefix)
  ),
  constraint document_series_template check (weft.document_template_valid(template))
);

alter table weft.document_series enable row level security;
alter table weft.document_series force row level security;
create policy document_series_tenant on weft.document_series
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- One row per series and company-local year. The last number given.
create table weft.document_counters (
  company_id uuid not null references weft.companies (id),
  id uuid not null default pg_catalog.gen_random_uuid(),
  kind text not null,
  year integer not null,
  last_seq integer not null,
  primary key (company_id, kind, year),
  constraint document_counters_company_id_id_key unique (company_id, id),
  constraint document_counters_kind check (kind in ('quote', 'order')),
  constraint document_counters_year check (year between 1 and 9999),
  constraint document_counters_seq check (last_seq >= 1)
);

alter table weft.document_counters enable row level security;
alter table weft.document_counters force row level security;
create policy document_counters_tenant on weft.document_counters
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Every number given in the company, by its key, whatever its series and the
-- format that rendered it. A key is given once: to one order, or to one
-- quote and all its revisions (document_id is the first revision).
create table weft.document_numbers (
  company_id uuid not null references weft.companies (id),
  id uuid not null default pg_catalog.gen_random_uuid(),
  number_key text not null,
  number text not null,
  kind text not null,
  document_id uuid not null,
  primary key (company_id, number_key),
  constraint document_numbers_company_id_id_key unique (company_id, id),
  constraint document_numbers_document unique (company_id, document_id),
  constraint document_numbers_kind check (kind in ('quote', 'order')),
  constraint document_numbers_key check (
    number_key = weft.document_key(number) and number_key <> ''
  )
);

alter table weft.document_numbers enable row level security;
alter table weft.document_numbers force row level security;
create policy document_numbers_tenant on weft.document_numbers
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create function weft.document_series_of(p_company uuid, p_kind text)
  returns table (prefix text, template text)
  language sql stable set search_path = ''
  as $$
    select coalesce(s.prefix, d.prefix), coalesce(s.template, '{prefix}-{year}/{seq:4}')
      from (values ('quote', 'PRV'), ('order', 'ORD')) d (kind, prefix)
      left join weft.document_series s on s.company_id = p_company and s.kind = d.kind
     where d.kind = p_kind
  $$;
revoke all on function weft.document_series_of(uuid, text) from public;

-- Locks the counter row of the series and the company-local year of the
-- instant until the transaction ends, and reserves the number for
-- p_document. A rollback gives the number back, and a waiting session then
-- takes it. A number whose key was already given (another series, or an
-- earlier format of this one, rendered the same identifier) is refused with
-- 23505 on document_numbers_pkey: the transaction fails and the counter
-- does not move, so no number is skipped.
create function weft.document_number_next(p_kind text, p_instant timestamptz, p_document uuid)
  returns table (number text, year integer, seq integer)
  language plpgsql volatile set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    local_year integer;
    given integer;
    series record;
    rendered text;
  begin
    if p_kind is null or p_kind not in ('quote', 'order') or p_instant is null or p_document is null then
      raise exception 'a number needs a series and an instant' using errcode = '22023';
    end if;
    select pg_catalog.date_part('year', p_instant at time zone c.time_zone)::integer
      into local_year
      from weft.companies c where c.id = company;
    if local_year is null then
      raise exception 'the company of the transaction does not exist' using errcode = '42501';
    end if;
    insert into weft.document_counters as k (company_id, kind, year, last_seq)
    values (company, p_kind, local_year, 1)
    on conflict on constraint document_counters_pkey do update set last_seq = k.last_seq + 1
    returning k.last_seq into given;
    select * into series from weft.document_series_of(company, p_kind);
    rendered := weft.document_number_render(series.template, series.prefix, local_year, given);
    insert into weft.document_numbers (company_id, number_key, number, kind, document_id)
    values (company, weft.document_key(rendered), rendered, p_kind, p_document)
    on conflict on constraint document_numbers_pkey do nothing;
    if not found then
      raise exception 'the number % was already given in this company', rendered
        using errcode = '23505', constraint = 'document_numbers_pkey';
    end if;
    return query select rendered, local_year, given;
  end
  $$;
revoke all on function weft.document_number_next(text, timestamptz, uuid) from public;

alter table weft.quotes
  add column number text,
  add column number_year integer,
  add column number_seq integer,
  add column revision integer not null default 1,
  add column revision_of uuid,
  add column lineage uuid;

alter table weft.quotes drop constraint quotes_status;
alter table weft.quotes add constraint quotes_status
  check (status in ('draft', 'superseded', 'cancelled'));

-- S35 and S36 drafts are numbered in creation order with the default
-- series, per company and company-local year of creation.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    with ordered as (
      select q.id,
             pg_catalog.date_part('year', q.created_at at time zone c.time_zone)::integer as y,
             pg_catalog.row_number() over (
               partition by pg_catalog.date_part('year', q.created_at at time zone c.time_zone)
               order by q.created_at, q.id
             )::integer as n
        from weft.quotes q join weft.companies c on c.id = q.company_id
       where q.company_id = company
    )
    update weft.quotes q
       set number = weft.document_number_render('{prefix}-{year}/{seq:4}', 'PRV', o.y, o.n),
           number_year = o.y, number_seq = o.n, lineage = q.id
      from ordered o where q.id = o.id;
    insert into weft.document_numbers (company_id, number_key, number, kind, document_id)
    select company, weft.document_key(q.number), q.number, 'quote', q.id
      from weft.quotes q where q.company_id = company;
    insert into weft.document_counters (company_id, kind, year, last_seq)
    select company, 'quote', q.number_year, pg_catalog.max(q.number_seq)
      from weft.quotes q where q.company_id = company
     group by q.number_year;
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

alter table weft.quotes
  alter column number set not null,
  alter column number_year set not null,
  alter column number_seq set not null,
  alter column lineage set not null,
  add constraint quotes_number check (
    pg_catalog.char_length(number) between 1 and 120 and number !~ '[[:cntrl:]]'
    and number_year between 1 and 9999 and number_seq >= 1
  ),
  add constraint quotes_revision check (
    revision between 1 and 9999 and (revision = 1) = (revision_of is null)
  ),
  add constraint quotes_revision_of foreign key (company_id, revision_of)
    references weft.quotes (company_id, id),
  add constraint quotes_lineage foreign key (company_id, lineage)
    references weft.document_numbers (company_id, document_id),
  add constraint quotes_lineage_revision unique (company_id, lineage, revision);

create index quotes_revision_of_idx on weft.quotes (company_id, revision_of);

-- A first revision takes the next number of the quote series and reserves
-- it for its lineage, itself. A later one carries the number and lineage of
-- the revision it follows. Runs before the snapshot trigger, inside the
-- creating transaction. The number, revision and lineage never change.
create function weft.quote_number() returns trigger
  language plpgsql set search_path = ''
  as $$
  declare
    previous weft.quotes%rowtype;
    given record;
  begin
    if new.revision_of is null then
      select * into given from weft.document_number_next('quote', new.created_at, new.id);
      new.lineage := new.id;
      new.number := given.number;
      new.number_year := given.year;
      new.number_seq := given.seq;
      new.revision := 1;
      new.status := 'draft';
      return new;
    end if;
    select q.* into previous from weft.quotes q
     where q.company_id = new.company_id and q.id = new.revision_of;
    if previous.id is null or new.number is distinct from previous.number
       or new.number_year is distinct from previous.number_year
       or new.number_seq is distinct from previous.number_seq
       or new.revision is distinct from previous.revision + 1
       or new.status is distinct from 'draft' then
      raise exception 'a revision keeps the number of the revision it follows' using errcode = '22023';
    end if;
    new.lineage := previous.lineage;
    return new;
  end
  $$;
revoke all on function weft.quote_number() from public;
create trigger quote_number before insert on weft.quotes
  for each row execute function weft.quote_number();

create function weft.quote_number_fixed() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    if new.number is distinct from old.number or new.number_year is distinct from old.number_year
       or new.number_seq is distinct from old.number_seq or new.revision is distinct from old.revision
       or new.revision_of is distinct from old.revision_of or new.lineage is distinct from old.lineage then
      raise exception 'a quote keeps its number, revision and lineage' using errcode = '22023';
    end if;
    return new;
  end
  $$;
revoke all on function weft.quote_number_fixed() from public;
create trigger quote_number_fixed before update on weft.quotes
  for each row execute function weft.quote_number_fixed();

-- Only the current draft revision gains or loses a line. A superseded or
-- cancelled revision keeps the lines it had.
create function weft.quote_lines_open() returns trigger
  language plpgsql set search_path = ''
  as $$
  declare
    quote_id uuid := case when tg_op = 'DELETE' then old.quote_id else new.quote_id end;
  begin
    if exists (select from weft.quotes q where q.id = quote_id and q.status <> 'draft') then
      raise exception 'only the current draft revision of a quote changes' using errcode = '22023';
    end if;
    return case when tg_op = 'DELETE' then old else new end;
  end
  $$;
revoke all on function weft.quote_lines_open() from public;
create trigger quote_lines_open before insert or delete on weft.quote_lines
  for each row execute function weft.quote_lines_open();

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.quote.revised', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote.cancelled', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.catalog.numbering_changed', 1, 'catalog', '{}', 365, 'catalog', 'update', '{regime}', true);

-- The draft revision p_quote is superseded by a new draft p_id with the same
-- number. The call targets the revision it supersedes. The new revision takes a fresh tax snapshot, so the readiness guard
-- refuses it without a ready pack. Each line is copied with its frozen item,
-- unit price, VAT mode, category and discount; its VAT follows the new
-- snapshot. The previous revision keeps its snapshot, lines and totals.
create function weft.quote_revise(p_call uuid, p_quote uuid, p_id uuid) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.quote.revised', 'quote', p_quote);
    person pg_catalog.uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    snap jsonb;
    discount integer;
    line weft.quote_lines%rowtype;
    rate integer;
    amount bigint;
    net bigint;
    vat bigint;
    kept text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    if p_quote is null or p_id is null or p_quote = p_id then
      raise exception 'a revision names its quote' using errcode = '22023';
    end if;
    select q.* into found_quote from weft.quotes q where q.id = p_quote for update;
    if not found then
      raise exception 'the quote does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_quote.contact_id and c.merged_into is null;
    if not found then
      raise exception 'a merged contact has no new revision' using errcode = '22023';
    end if;
    if not weft.grant_covers(
      person, 'quote', 'update', '{lines}', found_quote.id, array[site_id], assignee
    ) then
      raise exception 'no bundle revises this quote' using errcode = '42501';
    end if;
    if found_quote.status <> 'draft' then
      raise exception 'only the current draft revision is revised' using errcode = '22023';
    end if;
    update weft.quotes q set status = 'superseded' where q.id = found_quote.id;
    insert into weft.quotes (
      company_id, id, contact_id, deal_id, title, number, number_year, number_seq,
      revision, revision_of, discount_bps
    ) values (
      company, p_id, found_quote.contact_id, found_quote.deal_id, found_quote.title,
      found_quote.number, found_quote.number_year, found_quote.number_seq,
      found_quote.revision + 1, found_quote.id, 0
    );
    select q.tax_snapshot into snap from weft.quotes q where q.id = p_id;
    -- A company that now has line discounts only drops the document discount.
    discount := case when snap->>'rule' = 'none' then 0 else found_quote.discount_bps end;
    update weft.quotes q set discount_bps = discount where q.id = p_id;
    for line in
      select l.* from weft.quote_lines l where l.quote_id = found_quote.id order by l.position
    loop
      net := null;
      vat := null;
      rate := null;
      if line.unit_minor is not null then
        select (c->>'rate_bps')::integer into rate
          from pg_catalog.jsonb_array_elements(snap->'categories') c where c->>'id' = line.category;
        if rate is null then
          raise exception 'a line category is not in the current tax pack' using errcode = '22023';
        end if;
        amount := weft.quote_discount(line.unit_minor * line.quantity, line.discount_bps, snap->>'rounding');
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
      insert into weft.quote_lines (
        company_id, id, quote_id, position, kind, price_id, body, quantity,
        unit_minor, vat_included, category, rate_bps, discount_bps, net_minor, vat_minor, gross_minor
      ) values (
        company, pg_catalog.gen_random_uuid(), p_id, line.position, line.kind, line.price_id,
        line.body, line.quantity, line.unit_minor, line.vat_included, line.category, rate,
        line.discount_bps, net, vat, net + vat
      );
    end loop;
    kept := array[p_id::text, found_quote.number, (found_quote.revision + 1)::text];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_revise(uuid, uuid, uuid) from public;
grant execute on function weft.quote_revise(uuid, uuid, uuid) to weft_business;

-- A cancelled quote keeps its number and every revision.
create function weft.quote_cancel(p_call uuid, p_quote uuid) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.quote.cancelled', 'quote', p_quote);
    person pg_catalog.uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    kept text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    select q.* into found_quote from weft.quotes q where q.id = p_quote for update;
    if not found then
      raise exception 'the quote does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_quote.contact_id and c.merged_into is null;
    if not found then
      raise exception 'a merged contact has no quote to cancel' using errcode = '22023';
    end if;
    if not weft.grant_covers(
      person, 'quote', 'update', '{lines}', found_quote.id, array[site_id], assignee
    ) then
      raise exception 'no bundle cancels this quote' using errcode = '42501';
    end if;
    if found_quote.status <> 'draft' then
      raise exception 'only the current draft revision is cancelled' using errcode = '22023';
    end if;
    update weft.quotes q set status = 'cancelled' where q.id = found_quote.id;
    kept := array[found_quote.number, found_quote.revision::text, found_quote.status];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_cancel(uuid, uuid) from public;
grant execute on function weft.quote_cancel(uuid, uuid) to weft_business;

-- Same as 0043, with the number and revision. Only the current draft is editable.
drop function weft.quotes_for(uuid);
create function weft.quotes_for(p_contact uuid)
  returns table (
    id uuid,
    contact_id uuid,
    contact_name text,
    deal_id uuid,
    title text,
    status text,
    created_at timestamptz,
    can_edit boolean,
    number text,
    revision integer,
    revision_of uuid,
    lineage uuid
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
             q.status = 'draft' and weft.grant_covers(
               person, 'quote', 'update', '{lines}', q.id, array[c.site_id], c.assignee
             ),
             q.number, q.revision, q.revision_of, q.lineage
        from weft.quotes q
        join weft.contacts c on c.company_id = q.company_id and c.id = q.contact_id
       where c.merged_into is null
         and (p_contact is null or q.contact_id = p_contact)
         and weft.grant_covers(person, 'quote', 'read', '{title}', q.id, array[c.site_id], c.assignee)
       order by q.number_year, q.number_seq, q.revision, q.id;
  end
  $$;
revoke all on function weft.quotes_for(uuid) from public;
grant execute on function weft.quotes_for(uuid) to weft_business;

-- Undo of an added line is offered only on the current draft revision.
alter function weft.history_inverse(uuid, weft.audit_facts) rename to history_inverse_s36;
create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  begin
    if f.id is not null and f.action_id = 'core.quote_line.added' and f.target_kind = 'quote'
       and exists (select from weft.quotes q where q.id = f.target_id and q.status <> 'draft') then
      return null;
    end if;
    return weft.history_inverse_s36(p_person, f);
  end
  $$;
revoke all on function weft.history_inverse(uuid, weft.audit_facts) from public;

-- Both series as configured, defaults included, with the company-local year
-- now. The Sales settings grant (the tax settings grant: catalog update of
-- the regime) reads and saves them.
create function weft.document_series_for()
  returns table (kind text, prefix text, template text, local_year integer)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
      raise exception 'Sales settings grant required' using errcode = '42501';
    end if;
    return query
      select k.kind, s.prefix, s.template,
             pg_catalog.date_part(
               'year', pg_catalog.statement_timestamp() at time zone c.time_zone
             )::integer
        from (values ('quote', 1), ('order', 2)) k (kind, ord)
        cross join lateral weft.document_series_of(company, k.kind) s
        join weft.companies c on c.id = company
       order by k.ord;
  end
  $$;
revoke all on function weft.document_series_for() from public;
grant execute on function weft.document_series_for() to weft_business;

-- Saves both series at once. Prefixes are trimmed of every whitespace,
-- non-empty, and differ by document_key(). Existing numbers never change.
-- A repeat that can be seen now is refused: the next 1000 numbers of each
-- series this year must differ from each other and from every number
-- already given. A repeat further on is refused when it is allocated.
create function weft.document_series_change(
  p_call uuid, p_quote_prefix text, p_quote_template text, p_order_prefix text, p_order_template text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.catalog.numbering_changed', 'catalog', weft.require_company());
    person uuid := weft.require_full_person();
    old_quote record;
    old_order record;
    quote_prefix text := weft.document_trim(p_quote_prefix);
    order_prefix text := weft.document_trim(p_order_prefix);
    local_year integer;
    repeated boolean;
    kept text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
      raise exception 'Sales settings grant required' using errcode = '42501';
    end if;
    if not weft.quote_sales_on() then
      raise exception 'Sales is off' using errcode = '55000';
    end if;
    if not weft.document_prefix_valid(p_quote_prefix) or not weft.document_prefix_valid(p_order_prefix) then
      raise exception 'a prefix is 1 to 16 characters without braces or controls'
        using errcode = '22023', constraint = 'document_series_prefix';
    end if;
    if weft.document_key(p_quote_prefix) = weft.document_key(p_order_prefix) then
      raise exception 'quotes and orders need different prefixes'
        using errcode = '22023', constraint = 'document_series_prefix_same';
    end if;
    if not weft.document_template_valid(p_quote_template) or not weft.document_template_valid(p_order_template) then
      raise exception 'a format needs {prefix}, one sequence token and {year}'
        using errcode = '22023', constraint = 'document_series_template';
    end if;
    select pg_catalog.date_part('year', pg_catalog.statement_timestamp() at time zone c.time_zone)::integer
      into local_year from weft.companies c where c.id = company;
    with upcoming as (
      select s.kind,
             weft.document_key(weft.document_number_render(
               s.template, s.prefix, local_year, coalesce(k.last_seq, 0) + g.n
             )) as number_key
        from (values ('quote', quote_prefix, p_quote_template),
                     ('order', order_prefix, p_order_template)) s (kind, prefix, template)
        left join weft.document_counters k
          on k.company_id = company and k.kind = s.kind and k.year = local_year
        cross join pg_catalog.generate_series(1, 1000) g (n)
    )
    select exists (
             select from upcoming a join upcoming b on a.number_key = b.number_key and a.kind < b.kind
           )
        or exists (
             select from upcoming a
               join weft.document_numbers d on d.company_id = company and d.number_key = a.number_key
           )
      into repeated;
    if repeated then
      raise exception 'this numbering would repeat a number of this company'
        using errcode = '23505', constraint = 'document_numbers_pkey';
    end if;
    select * into old_quote from weft.document_series_of(company, 'quote');
    select * into old_order from weft.document_series_of(company, 'order');
    insert into weft.document_series as s (company_id, kind, prefix, template)
    values (company, 'quote', quote_prefix, p_quote_template),
           (company, 'order', order_prefix, p_order_template)
    on conflict (company_id, kind) do update
      set prefix = excluded.prefix, template = excluded.template,
          updated_at = pg_catalog.statement_timestamp();
    kept := array[old_quote.prefix, old_quote.template, old_order.prefix, old_order.template,
                  quote_prefix, p_quote_template, order_prefix, p_order_template];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.document_series_change(uuid, text, text, text, text) from public;
grant execute on function weft.document_series_change(uuid, text, text, text, text) to weft_business;
