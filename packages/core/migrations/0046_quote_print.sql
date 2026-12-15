-- SPDX-License-Identifier: AGPL-3.0-only
-- Print (S38, OC7 = A). A quote revision prints as an A4 PDF from the CC0
-- template of Vendite. The core renders it from the quote's own snapshot,
-- never from the tax pack, with the company name, the company details box
-- and the terms of sale box of the Sales settings. Both boxes are empty by
-- default and Weft ships no legal text: an empty box prints nothing.
--
-- The bytes are stored on disk by the file store of S23, under the company
-- and their sha256. weft.quote_prints keeps the hash, the size, the language
-- and the template version of each print. A print is never changed and never
-- removed: the same bytes printed again for the same revision reuse the row.
-- A print is recorded as a fact only once its bytes are stored: the row is
-- reserved, the bytes are written, then the action publishes the row.
-- Reading and downloading a stored print need only read access to the quote,
-- so they stay open while Sales is off; a new print is a write and needs
-- Sales on.

-- Multi-line text of a box: newlines allowed, no other control character.
create function weft.print_text_valid(p_text text, p_max integer) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_text is not null
       and pg_catalog.char_length(p_text) <= p_max
       and p_text !~ '[\u0001-\u0009\u000b-\u001f\u007f]'
  $$;
revoke all on function weft.print_text_valid(text, integer) from public;

-- One row per company once a box was saved. No row prints nothing.
create table weft.sales_print_settings (
  company_id uuid not null references weft.companies (id),
  id uuid not null default pg_catalog.gen_random_uuid(),
  terms text not null default '',
  company_details text not null default '',
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  primary key (company_id),
  constraint sales_print_settings_company_id_id_key unique (company_id, id),
  constraint sales_print_settings_terms check (weft.print_text_valid(terms, 4000)),
  constraint sales_print_settings_details check (weft.print_text_valid(company_details, 600))
);

alter table weft.sales_print_settings enable row level security;
alter table weft.sales_print_settings force row level security;
create policy sales_print_settings_tenant on weft.sales_print_settings
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- A print of one quote revision. published_at is set once the bytes are on
-- disk; until then the row is invisible and may be abandoned.
create table weft.quote_prints (
  company_id uuid not null references weft.companies (id),
  id uuid not null,
  quote_id uuid not null,
  sha256 bytea not null,
  byte_size bigint not null,
  language text not null,
  template_version integer not null,
  printed_by uuid not null references weft_auth.users (id),
  printed_at timestamptz not null default pg_catalog.clock_timestamp(),
  published_at timestamptz,
  primary key (id),
  constraint quote_prints_company_id_id_key unique (company_id, id),
  constraint quote_prints_quote foreign key (company_id, quote_id)
    references weft.quotes (company_id, id),
  constraint quote_prints_same unique (company_id, quote_id, sha256),
  constraint quote_prints_sha256 check (pg_catalog.octet_length(sha256) = 32),
  constraint quote_prints_byte_size check (byte_size > 0 and byte_size <= 8388608),
  constraint quote_prints_language check (language in ('en', 'it')),
  constraint quote_prints_template_version check (template_version between 1 and 9999)
);

create index quote_prints_sha256 on weft.quote_prints (company_id, sha256);

alter table weft.quote_prints enable row level security;
alter table weft.quote_prints force row level security;
create policy quote_prints_tenant on weft.quote_prints
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Stored bytes are never regenerated: a row is published once, and only a
-- row that was never published is removed. The person who publishes it and
-- the time are those of the print that counted, set with the publication.
create function weft.quote_prints_fixed() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    if tg_op = 'DELETE' then
      if old.published_at is not null then
        raise exception 'a published print is kept' using errcode = '22023';
      end if;
      return old;
    end if;
    if old.published_at is not null
       or new.published_at is null
       or (new.company_id, new.id, new.quote_id, new.sha256, new.byte_size, new.language,
           new.template_version)
          is distinct from
          (old.company_id, old.id, old.quote_id, old.sha256, old.byte_size, old.language,
           old.template_version) then
      raise exception 'a print never changes' using errcode = '22023';
    end if;
    return new;
  end
  $$;
revoke all on function weft.quote_prints_fixed() from public;
create trigger quote_prints_fixed before update or delete on weft.quote_prints
  for each row execute function weft.quote_prints_fixed();

-- The quote, when this person may read its lines: the same scope as
-- weft.quotes_for(). Any other quote, of this company or not, is absent.
create function weft.quote_print_quote(p_person uuid, p_quote uuid) returns weft.quotes
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    found_quote weft.quotes%rowtype;
    site_id uuid;
    assignee uuid;
    present boolean := false;
  begin
    select q.* into found_quote from weft.quotes q
     where q.company_id = weft.require_company() and q.id = p_quote;
    if found then
      select c.site_id, c.assignee into site_id, assignee
        from weft.contacts c
       where c.company_id = found_quote.company_id and c.id = found_quote.contact_id
         and c.merged_into is null;
      present := found;
    end if;
    if not present or not weft.grant_covers(
      p_person, 'quote', 'read', '{title,lines}', found_quote.id, array[site_id], assignee
    ) then
      raise exception 'the quote does not exist' using errcode = 'P0002';
    end if;
    return found_quote;
  end
  $$;
revoke all on function weft.quote_print_quote(uuid, uuid) from public;

-- Both boxes as saved. The Sales settings grant (catalog update of the
-- regime, as for the numbering) reads and saves them.
create function weft.print_settings_for()
  returns table (terms text, company_details text)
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
      select coalesce(s.terms, ''), coalesce(s.company_details, '')
        from (select) one
        left join weft.sales_print_settings s on s.company_id = company;
  end
  $$;
revoke all on function weft.print_settings_for() from public;
grant execute on function weft.print_settings_for() to weft_business;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.catalog.print_settings_changed', 1, 'catalog', '{}', 365, 'catalog', 'update', '{regime}', true),
  ('core.quote.printed', 1, 'quote', '{}', 365, 'quote', 'read', '{title,lines}', true);

-- Saves both boxes. The previous and the new text are kept with the fact.
create function weft.print_settings_change(p_call uuid, p_terms text, p_details text)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(
      p_call, 'core.catalog.print_settings_changed', 'catalog', weft.require_company()
    );
    person uuid := weft.require_full_person();
    old_terms text;
    old_details text;
    kept text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
      raise exception 'Sales settings grant required' using errcode = '42501';
    end if;
    if not weft.quote_sales_on() then
      raise exception 'Sales is off' using errcode = '55000';
    end if;
    if not weft.print_text_valid(p_terms, 4000) then
      raise exception 'the terms of sale are up to 4000 characters without controls'
        using errcode = '22023', constraint = 'sales_print_settings_terms';
    end if;
    if not weft.print_text_valid(p_details, 600) then
      raise exception 'the company details are up to 600 characters without controls'
        using errcode = '22023', constraint = 'sales_print_settings_details';
    end if;
    select coalesce(s.terms, ''), coalesce(s.company_details, '') into old_terms, old_details
      from (select) one
      left join weft.sales_print_settings s on s.company_id = company;
    insert into weft.sales_print_settings as s (company_id, terms, company_details)
    values (company, p_terms, p_details)
    on conflict (company_id) do update
      set terms = excluded.terms, company_details = excluded.company_details,
          updated_at = pg_catalog.statement_timestamp();
    kept := array[old_terms, old_details, p_terms, p_details];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.print_settings_change(uuid, text, text) from public;
grant execute on function weft.print_settings_change(uuid, text, text) to weft_business;

-- What a print shows, read in one statement: the revision's number, title,
-- company-local date and its money document (the quote's snapshot, never
-- the tax pack), the contact's name, the company name and both boxes.
-- Open while Sales is off: it only reads.
create function weft.quote_print_source(p_quote uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
  begin
    begin
      found_quote := weft.quote_print_quote(person, p_quote);
    exception
      when sqlstate 'P0002' then
        return null;
    end;
    return (
      select pg_catalog.jsonb_build_object(
        'number', found_quote.number,
        'revision', found_quote.revision,
        'title', found_quote.title,
        'status', found_quote.status,
        'date', pg_catalog.to_char(found_quote.created_at at time zone c.time_zone, 'YYYY-MM-DD'),
        'contact', k.name,
        'company', c.name,
        'details', coalesce(s.company_details, ''),
        'terms', coalesce(s.terms, ''),
        'document', weft.quote_document_for(found_quote.id)
      )
        from weft.companies c
        join weft.contacts k on k.company_id = c.id and k.id = found_quote.contact_id
        left join weft.sales_print_settings s on s.company_id = c.id
       where c.id = company
    );
  end
  $$;
revoke all on function weft.quote_print_source(uuid) from public;
grant execute on function weft.quote_print_source(uuid) to weft_business;

-- Reserves the row of a print of p_quote with the bytes of hash p_sha256,
-- before the bytes go to disk. No fact is recorded here: a print counts only
-- once its bytes are stored and weft.quote_print_publish() records it. The
-- same bytes printed again for the same quote return the row that holds them,
-- published or not. A row reserved but never published is removed by
-- weft.quote_print_abandon(), or by weft.quote_print_reap() after an hour.
create function weft.quote_print_reserve(
  p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text,
  p_template_version integer
) returns table (id uuid, state text)
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    existing uuid;
    published timestamptz;
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    found_quote := weft.quote_print_quote(person, p_quote);
    -- A cancelled quote is not offered to a customer again; its earlier
    -- prints stay readable.
    if found_quote.status = 'cancelled' then
      raise exception 'a cancelled quote is not printed' using errcode = '22023';
    end if;
    if p_print is null or p_sha256 is null or pg_catalog.octet_length(p_sha256) <> 32
       or p_byte_size is null or p_byte_size not between 1 and 8388608
       or p_language is null or p_language not in ('en', 'it')
       or p_template_version is null or p_template_version not between 1 and 9999 then
      raise exception 'a print needs its hash, size, language and template' using errcode = '22023';
    end if;
    -- The lock of the file store for these bytes: the sweeper of S23 never
    -- unlinks bytes a print row names, pending or published.
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(p_sha256, 'hex'))::bigint
    );
    select p.id, p.published_at into existing, published from weft.quote_prints p
     where p.company_id = company and p.quote_id = found_quote.id and p.sha256 = p_sha256;
    if existing is null then
      insert into weft.quote_prints (
        company_id, id, quote_id, sha256, byte_size, language, template_version, printed_by
      ) values (
        company, p_print, found_quote.id, p_sha256, p_byte_size, p_language, p_template_version,
        person
      );
      existing := p_print;
    end if;
    return query select existing, case when published is null then 'pending' else 'published' end;
  end
  $$;
revoke all on function weft.quote_print_reserve(uuid, uuid, bytea, bigint, text, integer) from public;
grant execute on function weft.quote_print_reserve(uuid, uuid, bytea, bigint, text, integer) to weft_business;

-- Holds the lock of the bytes of a print until the transaction ends:
-- 'pending' (write the bytes, then publish), 'published', or null for a
-- print that is not there or whose quote this person may not read.
create function weft.quote_print_hold(p_print uuid) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    hash bytea;
    quote uuid;
    published timestamptz;
  begin
    -- A print another person started for the same bytes is finished by
    -- whoever comes first: the bytes are the same, named by their hash.
    select p.sha256, p.quote_id into hash, quote from weft.quote_prints p
     where p.company_id = company and p.id = p_print;
    if hash is null then
      return null;
    end if;
    perform weft.quote_print_quote(person, quote);
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(hash, 'hex'))::bigint
    );
    select p.published_at into published from weft.quote_prints p
     where p.company_id = company and p.id = p_print
       for update;
    if not found then
      return null;
    end if;
    return case when published is null then 'pending' else 'published' end;
  end
  $$;
revoke all on function weft.quote_print_hold(uuid) from public;
grant execute on function weft.quote_print_hold(uuid) to weft_business;

-- The print, as the fact of the action: called once the bytes of a reserved
-- row are on disk, or for bytes printed before. It publishes a pending row
-- under the name of this person and records who printed which bytes of
-- which revision. A row that is not there (abandoned or reaped) is refused,
-- so no fact names bytes that were never stored.
create function weft.quote_print_publish(p_call uuid, p_quote uuid, p_print uuid)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.quote.printed', 'quote', p_quote);
    person uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    hash bytea;
    kept text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    found_quote := weft.quote_print_quote(person, p_quote);
    if found_quote.status = 'cancelled' then
      raise exception 'a cancelled quote is not printed' using errcode = '22023';
    end if;
    select p.sha256 into hash from weft.quote_prints p
     where p.company_id = company and p.id = p_print and p.quote_id = found_quote.id;
    if hash is null then
      raise exception 'the print was not reserved' using errcode = '22023';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(hash, 'hex'))::bigint
    );
    update weft.quote_prints p
       set published_at = pg_catalog.clock_timestamp(),
           printed_by = person,
           printed_at = pg_catalog.clock_timestamp()
     where p.company_id = company and p.id = p_print and p.published_at is null;
    if not found and not exists (
      select from weft.quote_prints p
       where p.company_id = company and p.id = p_print and p.published_at is not null
    ) then
      raise exception 'the print was not reserved' using errcode = '22023';
    end if;
    kept := array[p_print::text, pg_catalog.encode(hash, 'hex'), found_quote.number,
                  found_quote.revision::text];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_print_publish(uuid, uuid, uuid) from public;
grant execute on function weft.quote_print_publish(uuid, uuid, uuid) to weft_business;

-- Removes a print whose bytes could not be written, and queues its bytes
-- for the sweeper of S23 when nothing else names them.
create function weft.quote_print_abandon(p_print uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    hash bytea;
  begin
    delete from weft.quote_prints p
     where p.company_id = company and p.id = p_print and p.printed_by = person
       and p.published_at is null
    returning p.sha256 into hash;
    if hash is null then
      return;
    end if;
    insert into weft.file_byte_drops (company_id, sha256)
    select company, hash
     where not exists (select from weft.files f where f.sha256 = hash)
       and not exists (select from weft.quote_prints p where p.sha256 = hash)
    on conflict (company_id, sha256) do nothing;
  end
  $$;
revoke all on function weft.quote_print_abandon(uuid) from public;
grant execute on function weft.quote_print_abandon(uuid) to weft_business;

-- The worker of S23 removes rows reserved more than an hour ago and never
-- published (the app stopped between the reservation and the publication),
-- and queues their bytes when nothing else names them. No fact names them.
create function weft.quote_print_reap(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    batch integer := least(greatest(coalesce(p_limit, 100), 1), 100);
    company uuid := weft.require_company();
    doomed record;
    removed integer := 0;
  begin
    for doomed in
      select p.id, p.sha256 from weft.quote_prints p
       where p.company_id = company and p.published_at is null
         and p.printed_at <= pg_catalog.clock_timestamp() - interval '1 hour'
       order by p.printed_at, p.id
       limit batch
    loop
      perform pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext(company::text || pg_catalog.encode(doomed.sha256, 'hex'))::bigint
      );
      delete from weft.quote_prints p
       where p.company_id = company and p.id = doomed.id and p.published_at is null;
      if found then
        removed := removed + 1;
        insert into weft.file_byte_drops (company_id, sha256)
        select company, doomed.sha256
         where not exists (select from weft.files f where f.sha256 = doomed.sha256)
           and not exists (select from weft.quote_prints p where p.sha256 = doomed.sha256)
        on conflict (company_id, sha256) do nothing;
      end if;
    end loop;
    return removed;
  end
  $$;
revoke all on function weft.quote_print_reap(integer) from public;
grant execute on function weft.quote_print_reap(integer) to weft_jobs;

-- The published prints of a quote revision this person may read, newest first.
create function weft.quote_prints_for(p_quote uuid)
  returns table (
    id uuid, sha256 bytea, byte_size bigint, language text, template_version integer,
    printed_at timestamptz
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    begin
      perform weft.quote_print_quote(person, p_quote);
    exception
      when sqlstate 'P0002' then
        return;
    end;
    return query
      select p.id, p.sha256, p.byte_size, p.language, p.template_version, p.published_at
        from weft.quote_prints p
       where p.quote_id = p_quote and p.published_at is not null
       order by p.published_at desc, p.id desc
       limit 50;
  end
  $$;
revoke all on function weft.quote_prints_for(uuid) from public;
grant execute on function weft.quote_prints_for(uuid) to weft_business;

-- One published print of a quote this person may read, whatever its age:
-- the print a call just returned, even past the 50 newest of the list.
create function weft.quote_print_row(p_quote uuid, p_print uuid)
  returns table (
    id uuid, sha256 bytea, byte_size bigint, language text, template_version integer,
    printed_at timestamptz
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    begin
      perform weft.quote_print_quote(person, p_quote);
    exception
      when sqlstate 'P0002' then
        return;
    end;
    return query
      select p.id, p.sha256, p.byte_size, p.language, p.template_version, p.published_at
        from weft.quote_prints p
       where p.id = p_print and p.quote_id = p_quote and p.published_at is not null;
  end
  $$;
revoke all on function weft.quote_print_row(uuid, uuid) from public;
grant execute on function weft.quote_print_row(uuid, uuid) to weft_business;

-- One published print for a download, or no row: a print of a quote this
-- person may not read is absent, whatever the reason.
create function weft.quote_print_download(p_quote uuid, p_print uuid)
  returns table (sha256 bytea, byte_size bigint, number text, revision integer)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person uuid;
    found_quote weft.quotes%rowtype;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    begin
      found_quote := weft.quote_print_quote(person, p_quote);
    exception
      when sqlstate 'P0002' then
        return;
    end;
    return query
      select p.sha256, p.byte_size, found_quote.number, found_quote.revision
        from weft.quote_prints p
       where p.id = p_print and p.quote_id = found_quote.id and p.published_at is not null;
  end
  $$;
revoke all on function weft.quote_print_download(uuid, uuid) from public;
grant execute on function weft.quote_print_download(uuid, uuid) to weft_business;

-- The sweeper of S23 keeps bytes a print names, as it keeps bytes a file names.
create or replace function weft.file_drop_hold(p_sha256 bytea) returns boolean
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
  begin
    if p_sha256 is null or pg_catalog.octet_length(p_sha256) <> 32 then
      return false;
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(p_sha256, 'hex'))::bigint
    );
    if not exists (select from weft.file_byte_drops d where d.sha256 = p_sha256) then
      return false;
    end if;
    if exists (select from weft.files f where f.sha256 = p_sha256)
       or exists (select from weft.quote_prints p where p.sha256 = p_sha256) then
      delete from weft.file_byte_drops d where d.sha256 = p_sha256;
      return false;
    end if;
    return true;
  end
  $$;
