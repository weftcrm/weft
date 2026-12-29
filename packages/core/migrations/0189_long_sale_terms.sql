-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep the original grants, audit trail and company details limit.
alter table weft.sales_print_settings
  drop constraint sales_print_settings_terms,
  add constraint sales_print_settings_terms check (weft.print_text_valid(terms, 60000));

-- Electronic acceptance already has an immutable document. For paper, keep
-- the terms at acceptance on the same immutable revision as the upload.
-- Leave older rows untouched: a paper file is its own original and today's
-- settings cannot tell us what that file said.
alter table weft.quotes add column paper_terms text;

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
    ('quote_fixed()',
      '      delete from weft.file_uploads u',
      $x$      new.paper_terms := coalesce((select s.terms from weft.sales_print_settings s
        where s.company_id = old.company_id), '');
      delete from weft.file_uploads u$x$),
    ('quote_print_source(uuid)',
      $x$'terms', coalesce(s.terms, '')$x$,
      $x$'terms', case when found_quote.status = 'accepted' then
          coalesce(found_quote.paper_terms, (select sig.document->>'terms'
            from weft.quote_signatures sig where sig.company_id = company
            and sig.id = found_quote.signature_id and sig.quote_id = found_quote.id), '')
          else coalesce(s.terms, '') end$x$)
  ) as patches(signature, needle, replacement) loop
    body := pg_get_functiondef(('weft.' || patch.signature)::regprocedure);
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected definition of %', patch.signature;
    end if;
    execute replace(body, patch.needle, patch.replacement);
  end loop;
end $patch$;
