-- SPDX-License-Identifier: AGPL-3.0-only
-- Preserve the existing terms column and the exact JSON of older signatures.
-- Only populated fields travel with a print. The second language and the
-- company's blocking policy belong to settings, never to the signed source.
create function weft.print_pair_valid(terms text, extras jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(
    jsonb_typeof(extras) = 'object'
    and extras - array['privacy','termsVersion','privacyVersion'] = '{}'
    and (select bool_and(jsonb_typeof(value) = 'string' and value <> '""')
           from jsonb_each(extras)) is not false
    and weft.print_text_valid(terms || coalesce(extras->>'privacy',''), 60000)
    and weft.print_text_valid(coalesce(extras->>'termsVersion',''), 32)
    and weft.print_text_valid(coalesce(extras->>'privacyVersion',''), 32)
    and concat(extras->>'termsVersion',extras->>'privacyVersion') !~ '[\n\u2028\u2029]'
    and (not extras ? 'termsVersion' or terms <> '')
    and (not extras ? 'privacyVersion' or extras ? 'privacy'), false)
$$;
revoke all on function weft.print_pair_valid(text,jsonb) from public;

alter table weft.sales_print_settings add column print_options jsonb not null default '{}',
  add column texts_required_since timestamptz,
  add constraint sales_print_settings_texts check (
    (print_options ? 'requireTexts') = (texts_required_since is not null) and
    weft.print_pair_valid(terms, print_options - 'english' - 'requireTexts')
    and (not print_options ? 'requireTexts' or print_options->'requireTexts' = 'true')
    and (not print_options ? 'english' or (
      jsonb_typeof(print_options->'english'->'terms') = 'string'
      and weft.print_pair_valid(print_options->'english'->>'terms', (print_options->'english') - 'terms'))));
alter table weft.quote_prints add column print_extras jsonb not null default '{}',
  add constraint quote_prints_pair check (case when terms is null then print_extras = '{}'
    else weft.print_pair_valid(terms, print_extras) end);
alter table weft.quotes add column paper_extras jsonb;

-- Keep the previous grant, role check, audit and deduplication semantics.
do $upgrade$
declare
  body text;
  patch record;
begin
  body := pg_get_functiondef('weft.print_settings_for()'::regprocedure);
  drop function weft.print_settings_for();
  execute replace(replace(body, 'company_details text)', 'company_details text, print_options jsonb)'),
    $x$coalesce(s.company_details, '')$x$, $x$coalesce(s.company_details, ''), coalesce(s.print_options, '{}')$x$);

  body := pg_get_functiondef('weft.print_settings_change(uuid,text,text)'::regprocedure);
  for patch in select * from (values
    ('weft.print_settings_change(', 'weft.print_settings_save('),
    ('p_details text)', 'p_details text, p_options jsonb)'),
    ('old_details text;', 'old_details text; old_options jsonb;'),
    ('into old_terms, old_details', $x$, coalesce(s.print_options, '{}') into old_terms, old_details, old_options$x$),
    -- Date the transition, not subsequent edits while the rule stays on.
    ('(company_id, terms, company_details)', '(company_id, terms, company_details, print_options, texts_required_since)'),
    ('(company, p_terms, p_details)', $x$(company, p_terms, p_details, p_options,
      case when p_options ? 'requireTexts' then clock_timestamp() end)$x$),
    ('set terms = excluded.terms,', $x$set print_options = excluded.print_options,
          texts_required_since = case when excluded.print_options ? 'requireTexts'
            then coalesce(s.texts_required_since, excluded.texts_required_since) end,
          terms = excluded.terms,$x$),
    ('    update weft.team_effects', $x$    if old_options <> '{}' or p_options <> '{}' then
      kept := kept || array[old_options::text, p_options::text];
    end if;
    update weft.team_effects$x$)
  ) as patches(needle, replacement) loop
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected print settings definition';
    end if;
    body := replace(body, patch.needle, patch.replacement);
  end loop;
  execute body;

  body := pg_get_functiondef('weft.quote_sheet_choices(uuid)'::regprocedure);
  drop function weft.quote_sheet_choices(uuid);
  execute replace(replace(replace(body, 'time_zone text, terms text)', 'time_zone text, terms text, print_extras jsonb)'),
    'distinct p.terms from', 'distinct p.terms, p.print_extras from'),
    'c.time_zone, p.terms from', 'c.time_zone, p.terms, p.print_extras from');
end $upgrade$;
revoke all on function weft.print_settings_for(), weft.print_settings_save(uuid,text,text,jsonb),
  weft.quote_sheet_choices(uuid) from public;
grant execute on function weft.print_settings_for(), weft.print_settings_save(uuid,text,text,jsonb),
  weft.quote_sheet_choices(uuid) to weft_business;

-- Apply the rule to the actual print or signature, even if an old client
-- lacks a snapshot or the policy changed between reservation and publication.
create function weft.print_missing(company uuid, terms text, extras jsonb) returns boolean
language sql stable set search_path = '' as $$
  select (coalesce(terms,'') !~ '[^[:space:]]' or coalesce(extras->>'privacy','') !~ '[^[:space:]]')
    and exists (select from weft.sales_print_settings s
      where s.company_id = company and s.print_options ? 'requireTexts')
$$;
revoke all on function weft.print_missing(uuid,text,jsonb) from public;

create function weft.print_extras(doc jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('privacy', doc->'privacy',
    'termsVersion', doc->'termsVersion', 'privacyVersion', doc->'privacyVersion'))
$$;
revoke all on function weft.print_extras(jsonb) from public;

create function weft.sign_document(q uuid, locale text) returns jsonb
language sql stable set search_path = '' as $$
  select case when locale = 'en' and doc ? 'english'
    then (doc - 'english' - 'privacy' - 'termsVersion' - 'privacyVersion') || (doc->'english')
    else doc - 'english' end
  from (select weft.quote_print_source(q) - 'status' - 'requireTexts' as doc) original
$$;
revoke all on function weft.sign_document(uuid,text) from public;

do $reserve$
declare
  body text := pg_get_functiondef('weft.quote_print_reserve_terms(uuid,uuid,bytea,bigint,text,integer,text)'::regprocedure);
  patch record;
begin
  for patch in select * from (values
    ('weft.quote_print_reserve_terms(', 'weft.quote_print_reserve_texts('),
    ('p_terms text)', 'p_terms text, p_extras jsonb)'),
    ('    if p_print is null', $x$    if weft.print_missing(company,p_terms,p_extras) then
      raise exception 'Required quote texts missing' using errcode = 'P3945';
    end if;
    if p_print is null$x$),
    ('printed_by, terms', 'printed_by, terms, print_extras'),
    ('person, p_terms', 'person, p_terms, p_extras'),
    ('elsif p_terms is not null then', $x$elsif p_terms is not null and p_extras = '{}' then$x$)
  ) as patches(needle, replacement) loop
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected print reservation definition';
    end if;
    body := replace(body, patch.needle, patch.replacement);
  end loop;
  execute body;
end $reserve$;
revoke all on function weft.quote_print_reserve_texts(uuid,uuid,bytea,bigint,text,integer,text,jsonb) from public;
grant execute on function weft.quote_print_reserve_texts(uuid,uuid,bytea,bigint,text,integer,text,jsonb) to weft_business;
create or replace function weft.quote_print_reserve_terms(
  p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer, p_terms text
) returns table (id uuid, state text)
language sql volatile security definer set search_path = '' as $$
  select * from weft.quote_print_reserve_texts(p_quote,p_print,p_sha256,p_byte_size,p_language,p_template_version,p_terms,'{}')
$$;

-- An acknowledgment of delivery is separate from acceptance. Preserve the
-- old wording verbatim for documents without a notice.
CREATE OR REPLACE FUNCTION weft.quote_sign_text(p_locale text, p_doc jsonb, p_signer text, p_last4 text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case when p_doc ? 'privacy' then case p_locale
    when 'it' then pg_catalog.format(
      'Io, %s, ho letto e accetto il preventivo %s, revisione %s, di %s%s. '
      'Con la firma elettronica tramite il codice SMS inviato al numero che termina con %s il preventivo diventa un ordine. '
      'Ho ricevuto l’informativa sulla privacy.',
      p_signer, p_doc->>'number', p_doc->>'revision', p_doc->>'company',
      case when p_doc->>'terms' <> '' then ' e le condizioni di vendita' else '' end, p_last4)
    when 'en' then pg_catalog.format(
      'I, %s, have read and accept quote %s, revision %s, from %s%s. '
      'Signing electronically with the SMS code sent to the number ending in %s turns the quote into an order. '
      'I have received the privacy notice.',
      p_signer, p_doc->>'number', p_doc->>'revision', p_doc->>'company',
      case when p_doc->>'terms' <> '' then ' and its terms of sale' else '' end, p_last4)
    end else case p_locale
    when 'it' then pg_catalog.format(
      'Io, %s, dichiaro di aver letto per intero il preventivo %s, revisione %s, di %s, con le condizioni di vendita. '
      'Lo accetto con una firma elettronica, digitando il codice ricevuto via SMS al numero che termina con %s. '
      'Con questa firma il preventivo diventa un ordine.',
      p_signer, p_doc->>'number', p_doc->>'revision', p_doc->>'company', p_last4)
    when 'en' then pg_catalog.format(
      'I, %s, confirm that I have read in full quote %s, revision %s, from %s, with its terms of sale. '
      'I accept it with an electronic signature by typing the code sent by SMS to the number ending in %s. '
      'With this signature the quote becomes an order.',
      p_signer, p_doc->>'number', p_doc->>'revision', p_doc->>'company', p_last4)
  end end
$function$;


do $patch$
declare
  body text;
  patch record;
begin
  for patch in select * from (values
    -- Preserve the revision fingerprints of pending reviews across the upgrade.
    ('review_line_change(text,uuid,jsonb,jsonb)', 'to_jsonb(q)', $x$to_jsonb(q) - 'paper_extras'$x$),
    ('review_initial_plan(text,uuid,jsonb,uuid)', 'to_jsonb(q)', $x$to_jsonb(q) - 'paper_extras'$x$),
    ('merge_move_digest(text,uuid)', $x$- 'paper_terms' into$x$, $x$- 'paper_terms' - 'paper_extras' into$x$),
    ('quote_prints_fixed()', 'or new.terms is distinct from old.terms',
      'or new.terms is distinct from old.terms or new.print_extras is distinct from old.print_extras'),
    ('quote_print_publish_open(uuid,uuid,uuid)', '    if hash is null then',
      $x$    if exists (select from weft.quote_prints p where p.company_id = company
        and p.id = p_print and p.quote_id = found_quote.id and weft.print_missing(company,p.terms,p.print_extras)) then
      raise exception 'Required quote texts missing' using errcode = 'P3945';
    end if;
    if hash is null then$x$),
    ('quote_fixed()', 'chosen uuid;', 'chosen uuid; pair jsonb;'),
    ('quote_fixed()', 'select p.terms into new.paper_terms', 'select p.terms, p.print_extras into new.paper_terms, new.paper_extras'),
    ('quote_fixed()', 'new.paper_terms := (select distinct p.terms from',
      'pair := (select distinct jsonb_build_array(p.terms, p.print_extras) from'),
    ('quote_fixed()', '        end if;' || chr(10) || '      exception when cardinality_violation then',
      $x$          new.paper_terms := pair->>0;
          new.paper_extras := pair->1;
        end if;
        -- A sheet already signed before the rule took effect is still an
        -- order. With no explicit choice, all published snapshots agree.
        if weft.print_missing(old.company_id,new.paper_terms,new.paper_extras)
          and not exists (select from weft.quote_prints p
            join weft.sales_print_settings s on s.company_id = p.company_id
            where p.company_id = old.company_id and p.quote_id = old.id
              and (chosen is null or p.id = chosen)
              and p.published_at < s.texts_required_since) then
          raise exception 'A new signed print is required' using errcode = 'P3946';
        end if;
      exception when cardinality_violation then$x$),
    ('quote_print_source(uuid)', '      )' || chr(10) || '        from weft.companies c',
      $x$      ) || case when found_quote.status = 'accepted' then
        coalesce(found_quote.paper_extras, (select weft.print_extras(sig.document)
          from weft.quote_signatures sig where sig.company_id = company
          and sig.id = found_quote.signature_id and sig.quote_id = found_quote.id), '{}')
        else coalesce(s.print_options, '{}') end
        from weft.companies c$x$),
    ('quote_sign_number(uuid,uuid,uuid,text)', $x$weft.quote_print_source(p_quote) - 'status';$x$,
      $x$weft.sign_document(p_quote,p_locale);
  if weft.print_missing(weft.require_company(),source->>'terms',source) then
    return jsonb_build_object('problem','missing_texts');
  end if;$x$),
    ('quote_sign_start(uuid,uuid,uuid,uuid,uuid,text,boolean,bytea,bytea,text,text)', $x$weft.quote_print_source(p_quote) - 'status';$x$,
      $x$weft.sign_document(p_quote,p_locale);
  if weft.print_missing(company,source->>'terms',source) then
    raise exception 'signature unavailable' using errcode = 'P3931', detail = 'missing_texts';
  end if;$x$),
    ('quote_sign_recheck(bytea)', $x$weft.quote_print_source(req.quote_id) - 'status';$x$,
      $x$weft.sign_document(req.quote_id,req.locale);
  if weft.print_missing(req.company_id,source->>'terms',source) then return 'missing_texts'; end if;$x$),
    ('quote_sign(uuid,uuid,uuid)', $x$weft.quote_print_source(p_quote) - 'status';$x$,
      $x$weft.sign_document(p_quote,req.locale);
  if weft.print_missing(company,source->>'terms',source) then
    raise exception 'signature unavailable' using errcode = 'P3931', detail = 'missing_texts';
  end if;$x$),
    -- Only export the accepted snapshot for quotes already visible to this
    -- person. The print settings and other languages are never consulted.
    ('person_request(uuid,text)', 'order by l.position)) || case when q.tax_snapshot',
      $x$order by l.position)) || coalesce(q.paper_extras, (
        select weft.print_extras(sig.document) from weft.quote_signatures sig
        where sig.company_id=q.company_id and sig.quote_id=q.id and sig.id=q.signature_id
      ), '{}') || case when q.tax_snapshot$x$),
    ('person_request(uuid,text)', $x$'signedAt', s.signed_at
    )
    from weft.quote_signatures s$x$, $x$'signedAt', s.signed_at
    ) || weft.print_extras(s.document)
    from weft.quote_signatures s$x$),
    ('quote_email_view(uuid)', $x$reason := 'not_published';$x$,
      $x$reason := 'not_published';
  elsif weft.print_missing(company,latest_print.terms,latest_print.print_extras) then
    reason := 'missing_texts';$x$),
    ('quote_email_begin(uuid,uuid,uuid,integer,text,text,text,text,text,uuid,bytea,bytea,text,uuid,text)',
      $x$if p_mode = 'attachment' and p.byte_size > 524288 then$x$,
      $x$if weft.print_missing(company,p.terms,p.print_extras) then
    raise exception 'quote email refused: missing_texts' using errcode = '22023';
  end if;
  if p_mode = 'attachment' and p.byte_size > 524288 then$x$)
  ) as patches(signature, needle, replacement) loop
    body := pg_get_functiondef(('weft.' || patch.signature)::regprocedure);
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected definition of %', patch.signature;
    end if;
    execute replace(body, patch.needle, patch.replacement);
  end loop;
end $patch$;
