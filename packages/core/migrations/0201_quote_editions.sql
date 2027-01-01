-- SPDX-License-Identifier: AGPL-3.0-only
-- Optional, company-wide scope. A key survives a provider going offline.
-- Only extending the scope is supported. There is no default approval.
create table weft.quote_edition_profiles (
  company_id uuid primary key references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  kinds text[] not null check (cardinality(kinds) > 0 and array_position(kinds,null) is null),
  scope_revision integer not null check (scope_revision > 0),
  counter integer not null check (counter >= scope_revision),
  unique (company_id,id)
);

-- Append-only history. The LAST decision for a language is the head, even
-- when it clears an approval. Never search backwards for a matching text.
create table weft.quote_edition_decisions (
  company_id uuid not null,
  profile uuid not null,
  locale text not null check (locale in ('it','en')),
  counter integer not null,
  scope_revision integer not null,
  kinds text[] not null,
  id uuid not null default gen_random_uuid(),
  previous uuid,
  reason text not null check (reason in ('scope','approve','revoke','settings')),
  reviewed jsonb,
  actor uuid not null,
  action_call uuid not null,
  decided_at timestamptz not null default clock_timestamp(),
  primary key (company_id,profile,locale,counter),
  unique (company_id,id),
  unique (company_id,profile,locale,id),
  unique (company_id,action_call,locale),
  foreign key (company_id,profile) references weft.quote_edition_profiles(company_id,id),
  foreign key (company_id,profile,locale,previous)
    references weft.quote_edition_decisions(company_id,profile,locale,id),
  check ((reason = 'approve') = (reviewed is not null))
);

alter table weft.quote_prints add column edition jsonb;

-- Keep the chosen publication after its one-use upload receipt is gone.
-- The authorized sale purge removes the print and this reference together.
create table weft.quote_paper_editions (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  quote_id uuid not null,
  print_id uuid not null,
  profile uuid not null,
  locale text not null,
  approval uuid not null,
  primary key (company_id,quote_id),
  unique (company_id,id),
  foreign key (company_id,quote_id) references weft.quotes(company_id,id),
  foreign key (company_id,print_id) references weft.quote_prints(company_id,id),
  foreign key (company_id,profile,locale,approval)
    references weft.quote_edition_decisions(company_id,profile,locale,id)
);

do $security$
declare rel text;
begin
  foreach rel in array array['quote_edition_profiles','quote_edition_decisions','quote_paper_editions'] loop
    execute format('alter table weft.%I enable row level security',rel);
    execute format('alter table weft.%I force row level security',rel);
    execute format('create policy %I on weft.%I using (company_id = weft.current_company_id())
      with check (company_id = weft.current_company_id())',rel || '_tenant',rel);
    execute format('create trigger no_truncate before truncate on weft.%I
      for each statement execute function weft.quote_refuse_truncate()',rel);
  end loop;
end $security$;

create function weft.quote_edition_fixed() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_table_name = 'quote_paper_editions' and tg_op = 'DELETE' then
    if weft.sale_purge_allows_quote(old.company_id,old.quote_id) then return old; end if;
  end if;
  raise exception 'An edition decision is fixed' using errcode = '22023';
end $$;
revoke all on function weft.quote_edition_fixed() from public;
create trigger edition_fixed before update or delete on weft.quote_edition_decisions
  for each row execute function weft.quote_edition_fixed();
create trigger edition_fixed before update or delete on weft.quote_paper_editions
  for each row execute function weft.quote_edition_fixed();

-- Use separate statements after taking the team lock. A transaction-level
-- snapshot cannot see a change that committed while the caller waited.
create function weft.quote_edition_lock(t uuid, parent_locked boolean default false) returns void
language plpgsql volatile set search_path = '' as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Quote writes need read committed' using errcode = '25001';
  end if;
  if parent_locked then
    if not pg_try_advisory_xact_lock(hashtextextended('weft.team:' || t::text,0)) then
      raise exception 'Retry the quote transition' using errcode = '40001';
    end if;
  else
    perform weft.lock_team(t);
  end if;
end $$;
revoke all on function weft.quote_edition_lock(uuid,boolean) from public;

create function weft.quote_edition_pair(t uuid, lang text) returns jsonb
language sql stable set search_path = '' as $$
  select case lang
    when 'it' then jsonb_build_object('terms',s.terms) || weft.print_extras(s.print_options)
    when 'en' then s.print_options->'english' end
  from weft.sales_print_settings s where s.company_id=t
$$;
revoke all on function weft.quote_edition_pair(uuid,text) from public;

create function weft.quote_edition_head(t uuid, lang text) returns weft.quote_edition_decisions
language sql stable set search_path = '' as $$
  select d.* from weft.quote_edition_profiles p
    join weft.quote_edition_decisions d on d.company_id=p.company_id and d.profile=p.id
      and d.scope_revision=p.scope_revision and d.counter<=p.counter
    where p.company_id=t and d.locale=lang order by d.counter desc limit 1
$$;
revoke all on function weft.quote_edition_head(uuid,text) from public;

create function weft.quote_edition_scope(t uuid, q uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (select from weft.quote_edition_profiles p
    join weft.quote_lines l on l.company_id=p.company_id and l.kind=any(p.kinds)
    where p.company_id=t and l.quote_id=q)
$$;
revoke all on function weft.quote_edition_scope(uuid,uuid) from public;

-- {} means ordinary. SQL NULL means covered but unavailable. JSONB string
-- equality preserves the exact stored bytes, including spaces and accents.
create function weft.quote_edition(t uuid, q uuid, lang text, doc jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  head weft.quote_edition_decisions;
  rev integer;
begin
  if not weft.quote_edition_scope(t,q) then return '{}'; end if;
  head := weft.quote_edition_head(t,lang);
  if head.reviewed is null or head.reviewed is distinct from weft.quote_edition_pair(t,lang)
    or head.reviewed is distinct from (jsonb_build_object('terms',doc->'terms') || weft.print_extras(doc))
    then return null; end if;
  select revision into rev from weft.quotes where company_id=t and id=q and status='draft';
  if not found then return null; end if;
  return jsonb_build_object('company',t,'quote',q,'revision',rev,'locale',lang,
    'profile',head.profile,'scope',head.scope_revision,'approval',head.id);
end $$;
revoke all on function weft.quote_edition(uuid,uuid,text,jsonb) from public;

create function weft.quote_edition_owner() returns uuid
language plpgsql stable set search_path = '' as $$
declare person uuid := weft.require_web_credential();
begin
  if not weft.record_web_owner(person) then
    raise exception 'Web owner required' using errcode='42501';
  end if;
  return person;
end $$;
revoke all on function weft.quote_edition_owner() from public;

create function weft.quote_edition_profile() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t uuid := weft.require_company();
begin
  perform weft.quote_edition_owner();
  return (select jsonb_build_object('id',p.id,'counter',p.counter,'scope',p.scope_revision,
    'kinds',p.kinds,'it',case when i.reviewed is not null then i.id end,
    'en',case when e.reviewed is not null then e.id end)
    from weft.quote_edition_profiles p, weft.quote_edition_head(t,'it') i,
      weft.quote_edition_head(t,'en') e where p.company_id=t);
end $$;
revoke all on function weft.quote_edition_profile() from public;
grant execute on function weft.quote_edition_profile() to weft_business;

-- The caller holds team, including for the first configuration without
-- settings. Lock affected requests in ID order through quote_sign_changed.
create function weft.quote_edition_decide(p weft.quote_edition_profiles, lang text,
  reason text, reviewed jsonb, actor uuid, action_call uuid, previous uuid) returns void
language plpgsql volatile set search_path = '' as $$
begin
  insert into weft.quote_edition_decisions(company_id,profile,locale,counter,scope_revision,
    kinds,reason,reviewed,actor,action_call,previous)
  values (p.company_id,p.id,lang,p.counter,p.scope_revision,p.kinds,reason,reviewed,actor,action_call,previous);
end $$;
revoke all on function weft.quote_edition_decide(weft.quote_edition_profiles,text,text,jsonb,uuid,uuid,uuid) from public;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.catalog.quote_editions_changed',1,'catalog','{}',365,'catalog','update','{regime}',true);

create function weft.quote_edition_change(p_call uuid, p_input jsonb) returns text[]
language plpgsql volatile security definer set search_path = '' as $$
declare
  t uuid := weft.team_effect(p_call,'core.catalog.quote_editions_changed','catalog',weft.require_company());
  person uuid := weft.quote_edition_owner();
  p weft.quote_edition_profiles;
  before_ jsonb;
  op text := p_input->>'operation';
  lang text := p_input->>'locale';
  reviewed jsonb := p_input->'reviewed';
  keys_ text[];
  kept text[];
begin
  perform weft.quote_edition_lock(t);
  if not weft.quote_sales_on() then raise exception 'Sales is off' using errcode='55000'; end if;
  if not exists (select from weft.action_attempts a where a.id=p_call and a.company_id=t
      and a.via='web' and a.connection is null and a.confirmation is null) then
    raise exception 'Web owner required' using errcode='42501';
  end if;
  before_ := weft.quote_edition_profile();
  if p_input->'counter' is distinct from coalesce(before_->'counter','0'::jsonb) then
    raise exception 'Edition profile changed' using errcode='P0004';
  end if;
  if op = 'scope' then
    keys_ := array(select distinct k from jsonb_array_elements_text(p_input->'kinds') k order by k);
    if cardinality(keys_)=0 or exists (select from unnest(keys_) k where not exists (
      select from weft.quote_line_kinds r where r.company_id=t and r.key=k)) then
      raise exception 'Registered line kinds required' using errcode='22023';
    end if;
    insert into weft.quote_edition_profiles as current_(company_id,kinds,scope_revision,counter)
      values(t,keys_,1,1)
      on conflict (company_id) do update set kinds=excluded.kinds,
        scope_revision=current_.scope_revision+1,counter=current_.counter+1
        where current_.kinds <@ excluded.kinds and current_.kinds <> excluded.kinds
      returning * into p;
    if not found then raise exception 'Only scope extensions are allowed' using errcode='22023'; end if;
    foreach lang in array array['it','en'] loop
      perform weft.quote_edition_decide(p,lang,op,null,person,p_call,(before_->>lang)::uuid);
    end loop;
    lang := null;
  elsif op in ('approve','revoke') and lang in ('it','en') and before_ is not null then
    if p_input->'expected' is distinct from before_->lang then
      raise exception 'Edition changed' using errcode='P0004';
    end if;
    if op='approve' then
      if reviewed is null or reviewed is distinct from weft.quote_edition_pair(t,lang)
        or exists (select from unnest(array['terms','privacy','termsVersion','privacyVersion']) k
          where coalesce(reviewed->>k,'') !~ '[^[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') then
        raise exception 'Review the complete current pair' using errcode='22023';
      end if;
    elsif reviewed is not null or before_->>lang is null then
      raise exception 'Current approval required' using errcode='22023';
    end if;
    update weft.quote_edition_profiles set counter=counter+1 where company_id=t returning * into p;
    perform weft.quote_edition_decide(p,lang,op,reviewed,person,p_call,(before_->>lang)::uuid);
  else
    raise exception 'Invalid edition change' using errcode='22023';
  end if;
  perform weft.quote_sign_changed(array(select r.id from weft.quote_signing_requests r
    where r.company_id=t and r.state='open' and (lang is null or r.locale=lang)
      and (r.document ? 'edition' or weft.quote_edition_scope(t,r.quote_id))));
  kept := array[op,before_::text,weft.quote_edition_profile()::text];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;
revoke all on function weft.quote_edition_change(uuid,jsonb) from public;
grant execute on function weft.quote_edition_change(uuid,jsonb) to weft_business;

-- Both settings APIs already invalidate requests. A changed pair also
-- withdraws the approval in this same transaction. Restoring words alone
-- can never restore the old head.
create function weft.quote_edition_settings(t uuid, person uuid, p_call uuid) returns void
language plpgsql volatile set search_path = '' as $$
declare
  lang text;
  head weft.quote_edition_decisions;
  p weft.quote_edition_profiles;
begin
  foreach lang in array array['it','en'] loop
    head := weft.quote_edition_head(t,lang);
    if head.reviewed is not null and head.reviewed is distinct from weft.quote_edition_pair(t,lang) then
      update weft.quote_edition_profiles set counter=counter+1 where company_id=t returning * into p;
      perform weft.quote_edition_decide(p,lang,'settings',null,person,p_call,head.id);
    end if;
  end loop;
end $$;
revoke all on function weft.quote_edition_settings(uuid,uuid,uuid) from public;

-- Signing and printing select the same language-specific source. Keep
-- ordinary documents byte compatible, including shared English settings.
create function weft.quote_edition_document(q uuid, lang text) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  doc jsonb := weft.sign_document(q,lang);
  binding jsonb := weft.quote_edition(weft.require_company(),q,lang,doc);
begin
  if binding is null then return null; end if;
  if binding = '{}' then return doc; end if;
  return doc || jsonb_build_object('edition',binding);
end $$;
revoke all on function weft.quote_edition_document(uuid,text) from public;

-- Template 3 adds the reference. The document includes the company, the
-- exact selected pair and the ordered line IDs, kinds, values and totals.
-- Exclude provider availability, which is not printed.
create function weft.quote_print_binding(doc jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select (doc->'edition') || jsonb_build_object('source',encode(sha256(convert_to(
    jsonb_build_array(3,jsonb_set(doc,'{document,lines}',coalesce((
      select jsonb_agg(line - 'known' order by pos)
      from jsonb_array_elements(doc#>'{document,lines}') with ordinality a(line,pos)
    ),'[]')))::text,'UTF8')),'hex'))
$$;
revoke all on function weft.quote_print_binding(jsonb) from public;

-- Keep the existing ordinary preview only when there is no profile. Once
-- configured, read both the scope and the source after the wait, so a line
-- leaving scope cannot turn an earlier protected preview into an ordinary one.
create function weft.quote_print_prepare(p_quote uuid,p_language text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  t uuid := weft.require_company();
  q weft.quotes;
  doc jsonb;
begin
  perform weft.quote_edition_lock(t);
  q := weft.quote_print_quote(weft.require_full_person(),p_quote);
  if not exists (select from weft.quote_edition_profiles where company_id=t) then return null; end if;
  if q.status <> 'draft' or not weft.quote_edition_scope(t,p_quote) then
    return weft.quote_print_source(p_quote);
  end if;
  doc := weft.quote_edition_document(p_quote,p_language);
  if doc is null then raise exception 'Approved edition required' using errcode='P3945'; end if;
  return doc || jsonb_build_object('status',q.status,'edition',weft.quote_print_binding(doc));
end $$;
revoke all on function weft.quote_print_prepare(uuid,text) from public;
grant execute on function weft.quote_print_prepare(uuid,text) to weft_business;

create function weft.quote_print_current(t uuid, q uuid, lang text, terms text,
  extras jsonb, template integer, binding jsonb) returns boolean
language plpgsql stable set search_path = '' as $$
declare doc jsonb;
begin
  if not weft.quote_edition_scope(t,q) then return binding is null; end if;
  if binding is null or template is distinct from 3 then return false; end if;
  doc := weft.quote_edition_document(q,lang);
  return doc is not null and doc->>'terms' is not distinct from terms
    and weft.print_extras(doc) is not distinct from extras
    and weft.quote_print_binding(doc) is not distinct from binding;
end $$;
revoke all on function weft.quote_print_current(uuid,uuid,text,text,jsonb,integer,jsonb) from public;

-- All older entry points converge on this reservation with a NULL binding.
-- Team and parent precede the file lock, also for legacy terms recovery.
do $reserve$
declare
  body text := pg_get_functiondef('weft.quote_print_reserve_texts(uuid,uuid,bytea,bigint,text,integer,text,jsonb)'::regprocedure);
  patch record;
begin
  for patch in select * from (values
    ('weft.quote_print_reserve_texts(', 'weft.quote_print_reserve_bound('),
    ('p_extras jsonb)', 'p_extras jsonb, p_edition jsonb)'),
    ('    if not weft.quote_sales_on()', $x$    perform weft.quote_edition_lock(company);
    if not weft.quote_sales_on()$x$),
    ('      perform 1 from weft.quotes q where q.company_id = company and q.id = found_quote.id for update;', ''),
    ('    -- A cancelled quote', $x$    perform 1 from weft.quotes q where q.company_id=company and q.id=p_quote for update;
    found_quote := weft.quote_print_quote(person,p_quote);
    if found_quote.status='accepted' then
      raise exception 'An accepted quote is never regenerated' using errcode='22023';
    end if;
    if weft.quote_print_current(company,p_quote,p_language,p_terms,p_extras,p_template_version,p_edition) is not true then
      raise exception 'Approved edition required' using errcode='P3945';
    end if;
    -- A cancelled quote$x$),
    ('printed_by, terms, print_extras','printed_by, terms, print_extras, edition'),
    ('person, p_terms, p_extras','person, p_terms, p_extras, p_edition'),
    ('    elsif p_terms is not null', $x$    elsif exists (select from weft.quote_prints p where p.company_id=company and p.id=existing
        and (p.edition is not null or p_edition is not null)
        and (p.edition,p.language,p.template_version,p.terms,p.print_extras,p.byte_size)
          is distinct from (p_edition,p_language,p_template_version,p_terms,p_extras,p_byte_size)) then
      raise exception 'Conflicting print reference' using errcode='P3945';
    elsif p_terms is not null$x$)
  ) as patches(needle,replacement) loop
    if array_length(string_to_array(body,patch.needle),1) is distinct from 2 then
      raise exception 'Unexpected print reservation definition: %',patch.needle;
    end if;
    body := replace(body,patch.needle,patch.replacement);
  end loop;
  execute body;
end $reserve$;
revoke all on function weft.quote_print_reserve_bound(uuid,uuid,bytea,bigint,text,integer,text,jsonb,jsonb) from public;
grant execute on function weft.quote_print_reserve_bound(uuid,uuid,bytea,bigint,text,integer,text,jsonb,jsonb) to weft_business;

create or replace function weft.quote_print_reserve_texts(p_quote uuid,p_print uuid,p_sha256 bytea,
  p_byte_size bigint,p_language text,p_template_version integer,p_terms text,p_extras jsonb)
returns table(id uuid,state text)
language sql volatile security definer set search_path = '' as $$
  select * from weft.quote_print_reserve_bound(p_quote,p_print,p_sha256,p_byte_size,p_language,
    p_template_version,p_terms,p_extras,null)
$$;

-- If a line left scope, its bound sheet still requires an explicit
-- choice and can never be used as an ordinary sheet.
create function weft.quote_edition_choice(t uuid,q uuid) returns boolean
language sql stable set search_path = '' as $$
  select weft.quote_edition_scope(t,q) or exists (select from weft.quote_prints p
    where p.company_id=t and p.quote_id=q and p.published_at is not null and p.edition is not null)
$$;
revoke all on function weft.quote_edition_choice(uuid,uuid) from public;

create function weft.quote_paper_check(t uuid,q uuid,chosen uuid) returns void
language plpgsql volatile set search_path = '' as $$
declare sheet weft.quote_prints;
begin
  if not weft.quote_edition_choice(t,q) then return; end if;
  if chosen is null then
    chosen := (select p.id from weft.quote_prints p
      where p.company_id=t and p.quote_id=q and p.published_at is not null);
  end if;
  select * into sheet from weft.quote_prints p
    where p.company_id=t and p.quote_id=q and p.id=chosen and p.published_at is not null;
  if not found or weft.quote_print_current(t,q,sheet.language,sheet.terms,
    sheet.print_extras,sheet.template_version,sheet.edition) is not true then
    raise exception 'A new signed print is required' using errcode='P3946';
  end if;
  if sheet.edition is not null then
    insert into weft.quote_paper_editions(company_id,quote_id,print_id,profile,locale,approval)
      values(t,q,sheet.id,(sheet.edition->>'profile')::uuid,sheet.language,(sheet.edition->>'approval')::uuid);
  end if;
end $$;
revoke all on function weft.quote_paper_check(uuid,uuid,uuid) from public;

create function weft.quote_signature_current(t uuid,q uuid,lang text,doc jsonb) returns boolean
language sql stable set search_path = '' as $$
  select case when doc ? 'edition' then
      doc->'edition' <> '{}'::jsonb and doc->'edition' = weft.quote_edition(t,q,lang,doc)
    else weft.quote_edition(t,q,lang,doc) = '{}'::jsonb end
$$;
revoke all on function weft.quote_signature_current(uuid,uuid,text,jsonb) from public;

-- A protected choice is a publication, even for identical bilingual text.
-- Return every candidate, including stale ones, for historical downloads.
drop function weft.quote_sheet_choices(uuid);
create function weft.quote_sheet_choices(p_quote uuid)
returns table(id uuid,printed_at timestamptz,language text,sha256 bytea,byte_size bigint,
  template_version integer,time_zone text,terms text,print_extras jsonb,edition jsonb,eligible boolean)
language plpgsql stable security definer set search_path = '' as $$
declare t uuid := weft.require_company();
begin
  perform weft.quote_print_quote(weft.require_full_person(),p_quote);
  if exists (select distinct p.terms,p.print_extras,
      case when weft.quote_edition_choice(t,p_quote) then p.id end from weft.quote_prints p
      where p.company_id=t and p.quote_id=p_quote and p.published_at is not null offset 1) then
    return query select p.id,coalesce(p.reprinted_at,p.published_at),p.language,p.sha256,
      p.byte_size,p.template_version,c.time_zone,p.terms,p.print_extras,p.edition,
      weft.quote_print_current(t,p_quote,p.language,p.terms,p.print_extras,p.template_version,p.edition)
      from weft.quote_prints p join weft.companies c on c.id=p.company_id
      where p.company_id=t and p.quote_id=p_quote and p.published_at is not null
      order by coalesce(p.reprinted_at,p.published_at) desc,p.id desc;
  end if;
exception when sqlstate 'P0002' then return;
end $$;
revoke all on function weft.quote_sheet_choices(uuid) from public;
grant execute on function weft.quote_sheet_choices(uuid) to weft_business;

do $patch$
declare
  patch record;
  body text;
begin
  for patch in select * from (values
    ('destroy_sale(text,uuid)',
      '    delete from weft.quote_prints where company_id=tenant and quote_id=any(qids);',
      $x$    delete from weft.quote_paper_editions where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_prints where company_id=tenant and quote_id=any(qids);$x$),
    ('audit_admitted_person(text,text,text,integer,text,uuid)',
      $x$  if p_action_id is distinct from 'core.contact.whatsapp_opened'$x$,
      $x$  if p_action_id='core.catalog.quote_editions_changed' then
    perform weft.quote_edition_owner();
  end if;
  if p_action_id is distinct from 'core.contact.whatsapp_opened'$x$),
    ('print_settings_change(uuid,text,text)', '    if not weft.grant_covers(',
      E'    perform weft.quote_edition_lock(company);\n    if not weft.grant_covers('),
    ('print_settings_save(uuid,text,text,jsonb)', '    if not weft.grant_covers(',
      E'    perform weft.quote_edition_lock(company);\n    if not weft.grant_covers('),
    ('print_settings_change(uuid,text,text)', '    update weft.team_effects',
      E'    perform weft.quote_edition_settings(company,person,p_call);\n    update weft.team_effects'),
    ('print_settings_save(uuid,text,text,jsonb)', '    update weft.team_effects',
      E'    perform weft.quote_edition_settings(company,person,p_call);\n    update weft.team_effects'),
    ('quote_prints_fixed()', 'or new.print_extras is distinct from old.print_extras',
      'or new.print_extras is distinct from old.print_extras or new.edition is distinct from old.edition'),
    ('quote_print_publish(uuid,uuid,uuid)', 'perform weft.lock_team(weft.require_company());',
      'perform weft.quote_edition_lock(weft.require_company());'),
    ('quote_print_publish_open(uuid,uuid,uuid)', '    update weft.quote_prints p' || chr(10) || '       set published_at',
      $x$    if not exists (select from weft.quote_prints p where p.company_id=company and p.quote_id=p_quote
        and p.id=p_print and p.sha256=hash and weft.quote_print_current(company,p_quote,p.language,
          p.terms,p.print_extras,p.template_version,p.edition)) then
      raise exception 'Approved edition required' using errcode='P3945';
    end if;
    update weft.quote_prints p
       set published_at$x$),
    ('quote_fixed()', '      if new.signature_id is not null then',
      $x$      perform weft.quote_edition_lock(old.company_id,true);
      if new.signature_id is not null then$x$),
    ('quote_fixed()', '        return new;',
      $x$        if not exists (select from weft.quote_signatures s
          join weft.quote_signing_requests r on r.company_id=s.company_id and r.id=s.request_id
            and r.quote_id=s.quote_id and r.revision=s.revision and r.salesperson=s.salesperson
            and r.locale=s.locale and r.document=s.document and r.document_digest=s.document_digest
          where s.company_id=old.company_id and s.quote_id=old.id and s.revision=old.revision
            and s.salesperson=new.accepted_by and s.id=new.signature_id
            and weft.quote_signature_current(s.company_id,s.quote_id,s.locale,s.document)) then
          raise exception 'signature unavailable' using errcode='P3931',detail='changed';
        end if;
        return new;$x$),
    ('quote_fixed()', '      exception when cardinality_violation then',
      $x$        perform weft.quote_paper_check(old.company_id,old.id,chosen);
      exception when cardinality_violation then$x$),
    -- Token-only calls hold the request, never wait on team behind it.
    -- All head/scope writers must close that request before committing.
    ('quote_sign_live(weft.quote_signing_requests)', '  return coalesce(',
      $x$  if weft.quote_signature_current(req.company_id,req.quote_id,req.locale,req.document) is not true then
    return 'changed';
  end if;
  return coalesce($x$),
    ('quote_sign_number(uuid,uuid,uuid,text)', 'weft.sign_document(p_quote,p_locale);',
      $x$weft.quote_edition_document(p_quote,p_locale);
  if source is null then return jsonb_build_object('problem','missing_texts'); end if;$x$),
    ('quote_sign_start(uuid,uuid,uuid,uuid,uuid,text,boolean,bytea,bytea,text,text)',
      '  if p_locale is null', E'  perform weft.quote_edition_lock(company);\n  if p_locale is null'),
    ('quote_sign_start(uuid,uuid,uuid,uuid,uuid,text,boolean,bytea,bytea,text,text)',
      'weft.sign_document(p_quote,p_locale);',
      $x$weft.quote_edition_document(p_quote,p_locale);
  if source is null then
    raise exception 'signature unavailable' using errcode='P3931',detail='missing_texts';
  end if;$x$),
    ('quote_sign_recheck(bytea)', 'weft.sign_document(req.quote_id,req.locale);',
      'weft.quote_edition_document(req.quote_id,req.locale);'),
    ('quote_sign_recheck(bytea)', $x$then return 'missing_texts'; end if;
  if source is null$x$, $x$then problem := 'missing_texts';
  elsif source is null$x$),
    ('quote_sign(uuid,uuid,uuid)', '  person := weft.require_full_person();',
      E'  perform weft.quote_edition_lock(company);\n  person := weft.require_full_person();'),
    ('quote_sign(uuid,uuid,uuid)', 'weft.sign_document(p_quote,req.locale);',
      $x$weft.quote_edition_document(p_quote,req.locale);
  if source is null or source is distinct from req.document then
    raise exception 'signature unavailable' using errcode='P3931',detail='changed';
  end if;$x$)
  ) as patches(signature,needle,replacement) loop
    body := pg_get_functiondef(('weft.' || patch.signature)::regprocedure);
    if array_length(string_to_array(body,patch.needle),1) is distinct from 2 then
      raise exception 'Unexpected definition of % for %',patch.signature,patch.needle;
    end if;
    execute replace(body,patch.needle,patch.replacement);
  end loop;
end $patch$;
