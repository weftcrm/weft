-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep the original audit trail and company details limit.
alter table weft.sales_print_settings
  drop constraint sales_print_settings_terms,
  add constraint sales_print_settings_terms check (weft.print_text_valid(terms, 60000));

-- NULL means no recoverable text. An empty string is a known empty box.
-- Nothing in today's settings tells us what was on an older signed sheet.
alter table weft.quote_prints add column terms text
  check (terms is null or weft.print_text_valid(terms, 60000));
alter table weft.file_uploads add column signed_print uuid;
alter table weft.quotes add column paper_terms text;

-- Extend the reservation, retaining its original permission checks, hash
-- lock and deduplication. Use the text actually rendered, even if the shop
-- changes its settings while the PDF is being written.
do $reserve$
declare
  body text := pg_get_functiondef('weft.quote_print_reserve(uuid,uuid,bytea,bigint,text,integer)'::regprocedure);
  patch record;
begin
  for patch in select * from (values
    ('weft.quote_print_reserve(', 'weft.quote_print_reserve_terms('),
    ('p_template_version integer)', 'p_template_version integer, p_terms text)'),
    -- Only a freshly rendered match of the same revision, digest and size
    -- can recover a legacy snapshot. Serialize this with paper acceptance.
    ('      existing := p_print;',
      $x$      existing := p_print;
    elsif p_terms is not null then
      perform 1 from weft.quotes q where q.company_id = company and q.id = found_quote.id for update;
      update weft.quote_prints p set terms = p_terms
        where p.company_id = company and p.id = existing and p.terms is null
          and p.byte_size = p_byte_size and p.sha256 = p_sha256;$x$),
    ('template_version, printed_by', 'template_version, printed_by, terms'),
    ('        person' || chr(10) || '      );', '        person, p_terms' || chr(10) || '      );')
  ) as patches(needle, replacement) loop
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected print reservation definition';
    end if;
    body := replace(body, patch.needle, patch.replacement);
  end loop;
  execute body;
end $reserve$;
revoke all on function weft.quote_print_reserve_terms(uuid,uuid,bytea,bigint,text,integer,text) from public;
grant execute on function weft.quote_print_reserve_terms(uuid,uuid,bytea,bigint,text,integer,text) to weft_business;

-- A caller from before 0191 supplies no snapshot. Keep its original API.
create or replace function weft.quote_print_reserve(
  p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer
) returns table (id uuid, state text)
language sql volatile security definer set search_path = '' as $$
  select * from weft.quote_print_reserve_terms(p_quote,p_print,p_sha256,p_byte_size,p_language,p_template_version,null)
$$;

-- Include the text for comparison only when a choice is needed. The ordinary
-- recent-print list stops at 50 and cannot decide which sheet was signed.
create function weft.quote_sheet_choices(p_quote uuid)
returns table (id uuid, printed_at timestamptz, language text, sha256 bytea, byte_size bigint, template_version integer, time_zone text, terms text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.quote_print_quote(weft.require_full_person(), p_quote);
  if exists (select distinct p.terms from weft.quote_prints p
      where p.company_id = weft.require_company() and p.quote_id = p_quote
      and p.published_at is not null offset 1) then
    return query select p.id, p.published_at, p.language, p.sha256, p.byte_size, p.template_version,
        c.time_zone, p.terms from weft.quote_prints p join weft.companies c on c.id = p.company_id
      where p.company_id = weft.require_company() and p.quote_id = p_quote
      and p.published_at is not null order by p.published_at desc, p.id desc;
  end if;
exception when sqlstate 'P0002' then return;
end $$;
revoke all on function weft.quote_sheet_choices(uuid) from public;
grant execute on function weft.quote_sheet_choices(uuid) to weft_business;

-- Bind an explicit choice to the one-use receipt. The acceptance trigger
-- validates it against the published prints under the quote's write lock.
create function weft.quote_sheet_store_for_print(p_upload uuid, p_quote uuid, p_person uuid,
  p_sha256 bytea, p_size bigint, p_type text, p_print uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform weft.quote_sheet_store(p_upload,p_quote,p_person,p_sha256,p_size,p_type);
  update weft.file_uploads set signed_print = p_print
    where company_id = weft.require_company() and id = p_upload;
end $$;
revoke all on function weft.quote_sheet_store_for_print(uuid,uuid,uuid,bytea,bigint,text,uuid) from public;
grant execute on function weft.quote_sheet_store_for_print(uuid,uuid,uuid,bytea,bigint,text,uuid) to weft_runtime;

-- Keep the existing quote projection string-valued, including its empty
-- box on older paper acceptances. Only the sources for derived copies need
-- to distinguish missing text from an explicitly empty signed print.
create function weft.quote_copy_source(q weft.quotes) returns jsonb
language sql stable set search_path = '' as $$
  select weft.quote_print_source(q.id) || case
    when q.status = 'accepted' and q.signature_id is null and q.paper_terms is null
      then '{"terms":null}'::jsonb
    else '{}'::jsonb end
$$;
revoke all on function weft.quote_copy_source(weft.quotes) from public;

do $patch$
declare
  body text;
  patch record;
begin
  for patch in select * from (values
    ('print_settings_change(uuid,text,text)',
      'weft.print_text_valid(p_terms, 4000)', 'weft.print_text_valid(p_terms, 60000)'),
    ('print_settings_change(uuid,text,text)',
      'up to 4000 characters', 'up to 60000 characters'),
    -- Draft merge receipts recorded before this column existed must still undo.
    ('merge_move_digest(text,uuid)',
      'pg_catalog.to_jsonb(q) into', $x$pg_catalog.to_jsonb(q) - 'paper_terms' into$x$),
    ('print_settings_change(uuid,text,text)',
      '    if not weft.print_text_valid(p_terms, 60000)',
      $x$    p_terms := translate(p_terms, U&'\2028\2029', E'\n\n');
    if not weft.print_text_valid(p_terms, 60000)$x$),
    ('quote_prints_fixed()',
      'if old.published_at is not null or new.published_at is null',
      $x$if old.terms is null and new.terms is not null
      and (to_jsonb(new) - 'terms') = (to_jsonb(old) - 'terms') then
    return new;
  end if;
  if old.published_at is not null or new.published_at is null or new.terms is distinct from old.terms$x$),
    ('quote_fixed()',
      '      delete from weft.file_uploads u',
      $x$      declare
        chosen uuid;
      begin
        select u.signed_print into chosen from weft.file_uploads u
          where u.company_id = old.company_id and u.id = new.signed_upload;
        if chosen is not null then
          select p.terms into new.paper_terms from weft.quote_prints p
            where p.company_id = old.company_id and p.quote_id = old.id
              and p.published_at is not null and p.id = chosen;
          if not found then
            raise exception 'Choose a published print of this revision' using errcode = 'P3944';
          end if;
        else
          -- A scalar subquery yields NULL for no prints and fails closed
          -- for more than one text, including a mix of known and unknown.
          new.paper_terms := (select distinct p.terms from weft.quote_prints p
            where p.company_id = old.company_id and p.quote_id = old.id
              and p.published_at is not null);
        end if;
      exception when cardinality_violation then
        raise exception 'Choose the signed print' using errcode = 'P3944';
      end;
      delete from weft.file_uploads u$x$),
    ('quote_print_source(uuid)',
      $x$'terms', coalesce(s.terms, '')$x$,
      $x$'terms', case when found_quote.status = 'accepted' then
          coalesce(found_quote.paper_terms, (select sig.document->>'terms'
            from weft.quote_signatures sig where sig.company_id = company
            and sig.id = found_quote.signature_id and sig.quote_id = found_quote.id), '')
          else coalesce(s.terms, '') end$x$),
    ('payment_view(uuid)',
      'source := weft.quote_print_source(current_quote.id)',
      'source := weft.quote_copy_source(current_quote)'),
    ('document_context(uuid,weft.quotes,jsonb)',
      'weft.quote_print_source(q.id)', 'weft.quote_copy_source(q)')
  ) as patches(signature, needle, replacement) loop
    body := pg_get_functiondef(('weft.' || patch.signature)::regprocedure);
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected definition of %', patch.signature;
    end if;
    execute replace(body, patch.needle, patch.replacement);
  end loop;
end $patch$;
