-- SPDX-License-Identifier: AGPL-3.0-only
-- An older system does not always say who added a contact or wrote a document, which taxes were in a
-- total, or which number an order had. An import now declares each of these holes, as 0173 does for
-- the history, and Weft keeps the hole instead of a false value. Only an imported row may have it.

-- The receipt that a row names is its own: the one that has the id of that row as its target. The kind
-- of the target is not in the key. It would need a column in each table, and an id is never repeated.
alter table weft.import_records add constraint import_records_receipt unique (company_id,id,target_id);
alter table weft.notes drop constraint notes_receipt,
  add constraint notes_receipt foreign key (company_id,receipt_id,id) references weft.import_records(company_id,id,target_id);
alter table weft.activities drop constraint activities_company_id_receipt_id_fkey,
  add constraint activities_receipt foreign key (company_id,receipt_id,id) references weft.import_records(company_id,id,target_id);
alter table weft.contact_status_changes drop constraint contact_status_changes_company_id_receipt_id_fkey,
  add constraint contact_status_changes_receipt foreign key (company_id,receipt_id,id) references weft.import_records(company_id,id,target_id);

-- The contacts imported before this version keep an empty receipt: they all have their author.
alter table weft.contacts
  add column receipt_id uuid,
  add constraint contacts_receipt foreign key (company_id,receipt_id,id) references weft.import_records(company_id,id,target_id),
  alter column created_by drop not null,
  add constraint contacts_author_recorded check (created_by is not null or receipt_id is not null);

-- A label is a plain text that every reader handles: the lists, the search, a link and the PDF, whose
-- fonts have all these characters. No other space than one between two words, and nothing invisible.
create function weft.sales_label(label text) returns boolean
language sql immutable set search_path='' as $$
  select length(label) between 1 and 120 and label !~ '^ |  | $' and label ~
    '^[\u0020-\u007e\u00a1-\u00ac\u00ae-\u017f\u0386\u0388-\u038a\u038c\u038e-\u03a1\u03a3-\u03ce\u0400-\u045f\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u20ac\u2116]+$'
$$;
revoke all on function weft.sales_label(text) from public;

-- Every reader divides an amount by one hundred. The list has the currencies of today, and those that
-- the euro and others replaced, because an archive can be old.
create function weft.sales_currency(code text) returns boolean
language sql immutable set search_path='' as $$
  select code=any('{AED,AFN,ALL,AMD,ANG,AOA,ARS,AUD,AWG,AZN,BAM,BBD,BDT,BGN,BMD,BND,BOB,BRL,BSD,BTN,BWP,BYN,BZD,
    CAD,CDF,CHF,CNY,COP,CRC,CUP,CVE,CZK,DKK,DOP,DZD,EGP,ERN,ETB,EUR,FJD,FKP,GBP,GEL,GHS,GIP,GMD,GTQ,GYD,HKD,HNL,
    HTG,HUF,IDR,ILS,INR,IRR,JMD,KES,KGS,KHR,KPW,KYD,KZT,LAK,LBP,LKR,LRD,LSL,MAD,MDL,MGA,MKD,MMK,MNT,MOP,MRU,MUR,
    MVR,MWK,MXN,MYR,MZN,NAD,NGN,NIO,NOK,NPR,NZD,PAB,PEN,PGK,PHP,PKR,PLN,QAR,RON,RSD,RUB,SAR,SBD,SCR,SDG,SEK,SGD,
    SHP,SLE,SOS,SRD,SSP,STN,SVC,SYP,SZL,THB,TJS,TMT,TOP,TRY,TTD,TWD,TZS,UAH,USD,UYU,UZS,VED,VES,WST,XCD,XCG,YER,
    ZAR,ZMW,ZWG,ATS,CYP,DEM,EEK,FIM,FRF,HRK,IEP,LTL,LVL,MTL,NLG,SKK}'::text[])
$$;
revoke all on function weft.sales_currency(text) from public;

-- A label is not a number: it has a column of its own and never enters weft.document_numbers. The
-- revisions of one document share its chain key, where a label can never equal a number.
-- Older versions kept any field that they did not know. The two marks say what is really missing, and
-- the readers trust the label and the marks, never a declaration in the payload.
alter table weft.sales_revisions
  add column receipt_id uuid,
  add constraint sales_revisions_receipt foreign key (company_id,receipt_id,id) references weft.import_records(company_id,id,target_id),
  add column label text,
  alter column number drop not null,
  add column chain_key text generated always as (coalesce('0'||number,'1'||label)) stored,
  add column author_not_recorded boolean generated always as (payload->>'authorId' is null) stored,
  add column taxes_not_recorded boolean generated always as (coalesce(jsonb_typeof(payload#>'{document,money}')='object'
    and payload#>>'{document,money,vatMinor}' is null,false)) stored,
  drop constraint sales_revisions_company_id_number_revision_key,
  add constraint sales_revisions_chain unique (company_id,chain_key,revision),
  add constraint sales_revisions_name check (num_nonnulls(number,label)=1),
  add constraint sales_revisions_label check (label is null or (kind='order' and receipt_id is not null
    and weft.sales_label(label))),
  add constraint sales_revisions_author_recorded check (not author_not_recorded
    or (receipt_id is not null and payload->'authorNotRecorded'='true') is true),
  add constraint sales_revisions_taxes_recorded check (not taxes_not_recorded
    or (receipt_id is not null and payload#>'{document,money,taxesNotRecorded}'='true'
      and weft.sales_currency(payload#>>'{document,money,currency}')) is true);
create unique index sales_revisions_label_key on weft.sales_revisions(company_id,weft.document_key(label))
  where label is not null and previous_id is null;
create index sales_revisions_quote on weft.sales_revisions(company_id,quote_id) where quote_id is not null;

-- What a reader gets of an imported document, without the declarations that nobody checked.
create function weft.sales_payload(r weft.sales_revisions) returns jsonb
language sql immutable set search_path='' as $$
  select case when r.author_not_recorded then taxes else taxes-'authorNotRecorded' end from (
    select case when r.taxes_not_recorded then named else named #- '{document,money,taxesNotRecorded}' end from (
      select case when r.label is not null then r.payload else r.payload #- '{document,label}' end) a(named)) b(taxes)
$$;
revoke all on function weft.sales_payload(weft.sales_revisions) from public;

-- The currencies of one balance: of the quote or order that opens it, and of the orders of that quote.
create function weft.payment_currencies(root uuid) returns text[]
language sql stable set search_path='' as $$
  select array_agg(distinct m.payload#>>'{document,money,currency}' order by m.payload#>>'{document,money,currency}')
    from weft.sales_revisions first
    join weft.sales_revisions q on q.company_id=first.company_id and q.chain_key=first.chain_key
    cross join lateral (select q.payload union all
      select o.payload from weft.sales_revisions o where o.company_id=q.company_id and o.quote_id=q.id) m
    where first.company_id=weft.require_company() and first.id=$1 and m.payload#>>'{document,money,currency}' is not null
$$;
revoke all on function weft.payment_currencies(uuid) from public;

-- The numbers (mark 0) or the labels (mark 1) among some chain keys.
create function weft.sales_names(keys text[],mark text) returns text[]
language sql immutable set search_path='' as $$
  select case when keys is not null then array(select substr(k,2) from unnest(keys) k where left(k,1)=mark order by 1) end
$$;
revoke all on function weft.sales_names(text[],text) from public;

do $patch$
declare c record; body text; contact regprocedure:='weft.import_apply_contact(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid)';
begin
  body:=pg_get_functiondef(contact);
  if strpos(body,'p_status_id uuid DEFAULT NULL::uuid)')=0 then
    raise exception 'Unexpected arguments of import_apply_contact'; end if;
  -- The declaration is in a function of its own. The one that exists keeps its arguments, so the new
  -- code can also work on a database that does not have this version yet.
  execute replace(replace(body,'weft.import_apply_contact(','weft.import_contact_declared('),
    'p_status_id uuid DEFAULT NULL::uuid)','p_status_id uuid, p_author_not_recorded boolean)');
  execute replace(left(body,strpos(body,'AS $function$')-1),'LANGUAGE plpgsql','LANGUAGE sql')||$w$AS $function$
    select weft.import_contact_declared(p_call,p_session,p_token_hash,p_source_table,p_source_key,p_transform_version,
      p_fingerprint,p_batch_key,p_target_id,p_kind,p_name,p_source,p_address,p_site,p_assignee,p_created_by,
      p_created_at,p_email,p_phone,p_status_id,false)
  $function$$w$;

  for c in select * from (values
    ('import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean)',
$q$    if not weft.import_person_in_company(company, p_created_by, null) then$q$,
$q$    if (case when p_author_not_recorded then p_created_by is null
        else weft.import_person_in_company(company, p_created_by, null) end) is not true then$q$),
    ('import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean)',
$q$    if p_status_id is not null and not exists ($q$,
$q$    if p_batch_key is null then
      raise exception 'import_batch_key_required' using errcode = '22023';
    end if;
    if p_status_id is not null and not exists ($q$),
    -- The same entry may learn its author once. A contact that has an author keeps it, as before, and
    -- now its receipt says the same person.
    ('import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean)',
$q$             assignee = p_assignee
       where company_id = company and id = existing.target_id;
$q$,
$q$             assignee = p_assignee,
             created_by = coalesce(created_by, p_created_by)
       where company_id = company and id = existing.target_id
       returning created_by into p_created_by;
$q$),
    -- The contact names its receipt, so the receipt comes first.
    ('import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean)',
$q$    insert into weft.contacts
      (company_id, id, kind, name, source, address, site_id, assignee, created_by, created_at, status_id)
    values (
      company, p_target_id, p_kind, p_name, p_source, p_address,
      p_site, p_assignee, p_created_by, coalesce(p_created_at, now()), p_status_id
    );
$q$,
$q$    insert into weft.import_records (
      company_id, session_id, source, source_table, source_key,
      transform_version, fingerprint, target_kind, target_id,
      outcome, batch_key, last_fact_id, original_author, original_created_at
    ) values (
      company, sess.id, sess.source, p_source_table, p_source_key,
      p_transform_version, p_fingerprint, 'contact', p_target_id,
      'applied', p_batch_key, p_call, p_created_by, coalesce(p_created_at, now())
    )
    returning id into receipt_id;

    insert into weft.contacts
      (company_id, id, kind, name, source, address, site_id, assignee, created_by, created_at, status_id, receipt_id)
    values (
      company, p_target_id, p_kind, p_name, p_source, p_address,
      p_site, p_assignee, p_created_by, coalesce(p_created_at, now()), p_status_id, receipt_id
    );
$q$),
    ('import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean)',
$q$      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;

    insert into weft.import_records (
      company_id, session_id, source, source_table, source_key,
      transform_version, fingerprint, target_kind, target_id,
      outcome, batch_key, last_fact_id, original_author, original_created_at
    ) values (
      company, sess.id, sess.source, p_source_table, p_source_key,
      p_transform_version, p_fingerprint, 'contact', p_target_id,
      'applied', p_batch_key, p_call, p_created_by, coalesce(p_created_at, now())
    )
    returning id into receipt_id;
$q$,
$q$      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;
$q$),
    -- A name that is missing because the reader may not see it stays apart from one nobody wrote.
    ('record_history_before_record_ai(text,uuid,uuid)',
$q$jsonb_build_object('originalAuthorName', weft.person_name_for(viewer, src.original_author)) else '{}'::jsonb end$q$,
$q$jsonb_build_object('originalAuthorName', weft.person_name_for(viewer, src.original_author))
             when src.source is not null then '{"originalAuthorNotRecorded":true}'::jsonb else '{}'::jsonb end$q$),
    -- The digests of the merges made before this version do not know the new column.
    ('history_merge_state(uuid,uuid,uuid)',
$q$(select jsonb_agg(to_jsonb(c) order by c.id) from weft.contacts c$q$,
$q$(select jsonb_agg(to_jsonb(c) - 'receipt_id' order by c.id) from weft.contacts c$q$),

    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$  line_gross numeric := 0;
begin$q$,
$q$  line_gross numeric := 0;
  tag text := doc->>'label';
  untaxed boolean := false;
begin$q$),
    -- The same row again has its answer before every check, because an older version made other ones.
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$'sales',p_batch_key);
$q$,
$q$'sales',p_batch_key);
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if p_batch_key is not null and sess.adapter_version=1 and prior.target_kind='sales_revision'
     and prior.fingerprint=digest and prior.transform_version=1 then
    return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id,
      'lineGrossGapMinor',(select line_gross_gap::text from weft.sales_revisions
        where company_id=tenant and id=prior.target_id));
  end if;
$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind='sales_revision' and prior.fingerprint=digest and prior.transform_version=1 then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id,
        'lineGrossGapMinor',(select line_gross_gap::text from weft.sales_revisions
          where company_id=tenant and id=prior.target_id));
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
$q$,
$q$  if prior.id is not null then return jsonb_build_object('outcome','conflict'); end if;
$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true
$q$,
$q$not isfinite(instant)
     or (not weft.import_unrecorded(p_row,'authorId','authorNotRecorded')
       and weft.import_person_in_company(tenant,author,null) is not true)
$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$and length(serial) between 1 and 120 and octet_length$q$,
$q$and octet_length$q$),
    -- An order has its number, or the label that the package gives to it: never both.
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$and jsonb_typeof(doc->'terms')='string' and jsonb_typeof(doc->'number')='string'
         and jsonb_typeof(doc->'revision')='number' and yr between 1 and 9999 and seq>0
$q$,
$q$and jsonb_typeof(doc->'terms')='string' and jsonb_typeof(doc->'revision')='number'
         and case when doc ? 'label' then category='order' and jsonb_typeof(doc->'label')='string'
             and weft.sales_label(tag)
             and not doc ? 'number' and not p_row ?| array['year','sequence']
           else jsonb_typeof(doc->'number')='string' and length(serial) between 1 and 120
             and yr between 1 and 9999 and seq>0 end
$q$),
    -- A total without its taxes says only that. A rate, a net amount or a regime beside it would be
    -- a tax that somebody worked out later.
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$  if money <> 'null'::jsonb then
$q$,
$q$  if jsonb_typeof(money)='object' then
    untaxed := weft.import_unrecorded(money,'vatMinor','taxesNotRecorded');
  end if;
  if untaxed then
    if (jsonb_typeof(money->'currency')='string' and weft.sales_currency(money->>'currency')
        and money-array['currency','payableMinor','taxesNotRecorded']='{}') is not true then
      raise exception 'invalid historical total without taxes' using errcode='22023';
    end if;
    perform weft.sales_minor(money->'payableMinor');
  elsif money <> 'null'::jsonb then
$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$    if (jsonb_typeof(money->'currency')='string' and money->>'currency' ~ '^[A-Z]{3}$'
      and jsonb_typeof(money->'regime')$q$,
$q$    if (jsonb_typeof(money->'currency')='string' and weft.sales_currency(money->>'currency')
      and jsonb_typeof(money->'regime')$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$      if money='null'::jsonb or not$q$,
$q$      if money='null'::jsonb or untaxed or not$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$  if previous is null then
    insert into weft.document_counters$q$,
$q$  if previous is null and tag is not null then
    if exists(select from weft.document_numbers n where n.company_id=tenant and n.number_key=weft.document_key(tag)) then
      raise exception 'the label is the number of a document' using errcode='22023';
    end if;
  elsif previous is null then
    insert into weft.document_counters$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$and r.number=serial and r.revision<rev$q$,
$q$and r.number is not distinct from serial and r.label is not distinct from tag and r.revision<rev$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$and r.payload->'sequence'=p_row->'sequence' and r.payload->'year'=p_row->'year'$q$,
$q$and r.payload->'sequence' is not distinct from p_row->'sequence'
    and r.payload->'year' is not distinct from p_row->'year'$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$  insert into weft.sales_revisions(company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload)
    values(tenant,item,category,serial,rev,previous,linked,line_gross-gross,p_row);
$q$,''),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$returning id into receipt;
$q$,
$q$returning id into receipt;
  insert into weft.sales_revisions(company_id,id,kind,number,label,revision,previous_id,quote_id,line_gross_gap,payload,receipt_id)
    values(tenant,item,category,serial,tag,rev,previous,linked,line_gross-gross,p_row,receipt);
  -- A payment has no currency of its own: it is in the one of the documents that share the balance.
  if array_remove(weft.payment_currencies(weft.payment_history_root(item)),money->>'currency')<>'{}'
     and money->>'currency' is not null then
    raise exception 'the currency % differs from the other revisions of the same balance: %',money->>'currency',
      array_to_string(array_remove(weft.payment_currencies(weft.payment_history_root(item)),money->>'currency'),', ')
      using errcode='22023';
  end if;
$q$),

    ('sales_history(uuid,uuid,text,text,integer)',
$q$'number',r.number,'revision',r.revision)$q$,
$q$'number',r.number,'revision',r.revision)
      || case when r.label is not null then jsonb_build_object('label',r.label) else '{}' end
      || case when r.taxes_not_recorded then '{"taxesNotRecorded":true}'::jsonb else '{}' end$q$),
    ('sales_history(uuid,uuid,text,text,integer)',$q$else r.payload end$q$,$q$else weft.sales_payload(r) end$q$),
    ('sales_history(uuid,uuid,text,text,integer)',
$q$(p_number is null or r.number=p_number)$q$,$q$(p_number is null or p_number in (r.number,r.label))$q$),
    ('sales_history(uuid,uuid,text,text,integer)',
$q$or r.number>p_after_number
      or (r.number=p_after_number and$q$,
$q$or r.chain_key>p_after_number
      or (r.chain_key=p_after_number and$q$),
    ('sales_history(uuid,uuid,text,text,integer)',
$q$order by r.number,r.revision$q$,$q$order by r.chain_key,r.revision$q$),
    ('sales_buyer(weft.sales_revisions,uuid,text)',$q$x.number=r.number$q$,$q$x.chain_key=r.chain_key$q$),
    ('payment_history_root(uuid)',
$q$first.number=coalesce(q.number,r.number)$q$,$q$first.chain_key=coalesce(q.chain_key,r.chain_key)$q$),

    ('payment_view(uuid)',$q$  label text;
$q$,$q$  label text;
  tag text;
  currencies text[];
  uncounted text;
$q$),
    -- With two currencies nobody knows in which one the money came, so there is no sum to compute.
    -- An older version also took a currency without cents. Its amounts stay, and new money would get a
    -- wrong scale.
    ('payment_view(uuid)',$q$    editable := collector is not null;
$q$,$q$    currencies := weft.payment_currencies(root);
    if cardinality(currencies)>1 then total := null; currency := null; else
      if not weft.sales_currency(currencies[1]) then uncounted := currencies[1]; end if;
      currencies := null;
    end if;
    editable := collector is not null and currencies is null and uncounted is null;
$q$),
    ('payment_view(uuid)',$q$'{document,money,currency}',number
      into latest,total,currency,label from$q$,$q$'{document,money,currency}',number,r.label
      into latest,total,currency,label,tag from$q$),
    ('payment_view(uuid)',$q$array(select distinct r.number from$q$,$q$array(select distinct r.chain_key from$q$),
    ('payment_view(uuid)',$q$'contact',collector,'shared',shared,
$q$,$q$'contact',collector,'shared',weft.sales_names(shared,'0'),
$q$),
    ('payment_view(uuid)',$q$'number',coalesce(q.number,o.number,r.number),
$q$,$q$'number',coalesce(q.number,o.number,r.number),'label',r.label,
$q$),
    ('payment_view(uuid)',$q$where e.company_id=tenant and e.lineage=root),'[]'));$q$,
$q$where e.company_id=tenant and e.lineage=root),'[]'))
    || case when tag is not null then jsonb_build_object('label',tag) else '{}' end
    || case when currencies is not null then jsonb_build_object('currencies',currencies) else '{}' end
    || case when uncounted is not null then jsonb_build_object('currencyWithoutCents',uncounted) else '{}' end
    || case when cardinality(weft.sales_names(shared,'1'))>0
      then jsonb_build_object('sharedLabels',weft.sales_names(shared,'1')) else '{}' end;$q$),

    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$  snapshot := weft.payment_view(item);
$q$,$q$  snapshot := weft.payment_view(item);
  if snapshot ? 'currencies' then
    raise exception 'the revisions of this balance have more than one currency: %',
      array_to_string(array(select jsonb_array_elements_text(snapshot->'currencies')),', ') using errcode='22023'; end if;
  if snapshot ? 'currencyWithoutCents' then
    raise exception 'Weft does not count the currency of this balance in cents: %',
      snapshot->>'currencyWithoutCents' using errcode='22023'; end if;
$q$),
    ('import_payment(uuid,bytea,text,text,text,jsonb)',$q$    amount := (data->>'amount')::numeric;
$q$,$q$    if cardinality(weft.payment_currencies(root))>1 then
      raise exception 'the revisions of this balance have more than one currency: %',
        array_to_string(weft.payment_currencies(root),', ') using errcode='22023'; end if;
    if not weft.sales_currency((weft.payment_currencies(root))[1]) then
      raise exception 'Weft does not count the currency of this balance in cents: %',
        (weft.payment_currencies(root))[1] using errcode='22023'; end if;
    amount := (data->>'amount')::numeric;
$q$),

    ('receivables(uuid,jsonb)',$q$select r.id,r.kind,r.number,r.revision$q$,$q$select r.id,r.kind,r.number,r.label,r.chain_key,r.revision$q$),
    ('receivables(uuid,jsonb)',
$q$first.number=coalesce(q.number,r.number)$q$,$q$first.chain_key=coalesce(q.chain_key,r.chain_key)$q$),
    ('receivables(uuid,jsonb)',$q$o.number,false imported,null::text[] shared,$q$,
$q$o.number,null::text label,false untaxed,null::text[] currencies,false imported,null::text[] shared,$q$),
    ('receivables(uuid,jsonb)',$q$select m.root,m.id,m.id,m.number,true,$q$,
$q$select m.root,m.id,m.id,m.number,m.label,r.taxes_not_recorded,m.currencies,true,$q$),
    -- An order with two currencies stays in the list, whatever was received, and has no sum.
    ('receivables(uuid,jsonb)',$q$r.payload->>'purpose' purpose,first.id root$q$,
$q$r.payload->>'purpose' purpose,r.payload#>>'{document,money,currency}' currency,first.id root$q$),
    ('receivables(uuid,jsonb)',$q$(r.payload#>>'{document,money,payableMinor}')::numeric,
      r.payload#>>'{document,money,currency}',$q$,$q$(r.payload#>>'{document,money,payableMinor}')::numeric,
      case when m.currencies is null then m.currency end,$q$),
    ('receivables(uuid,jsonb)',$q$case when s.numbers[2] is not null then s.numbers end shared
$q$,$q$case when s.numbers[2] is not null then s.numbers end shared,
          case when s.moneys[2] is not null then s.moneys end currencies
$q$),
    ('receivables(uuid,jsonb)',$q$filter(where quote_id is not null) numbers
          from member where kind='order' group by root)$q$,
$q$filter(where kind='order' and quote_id is not null) numbers,
          array_agg(distinct currency order by currency) filter(where currency is not null) moneys from member group by root)$q$),
    ('receivables(uuid,jsonb)',$q$where b.total>n.net
$q$,$q$where b.total>n.net or b.currencies is not null
$q$),
    ('receivables(uuid,jsonb)',$q$count(*) orders from chosen group by currency)$q$,
$q$count(*) orders from chosen where currencies is null group by currency)$q$),
    ('receivables(uuid,jsonb)',$q$array_agg(distinct number order by number)$q$,$q$array_agg(distinct chain_key order by chain_key)$q$),
    ('receivables(uuid,jsonb)',$q$'imported',p.imported,'shared',p.shared,$q$,$q$'imported',p.imported,'shared',weft.sales_names(p.shared,'0'),$q$),
    ('receivables(uuid,jsonb)',$q$and e.kind='plan' order by e.recorded_at desc,e.id desc limit 1))
$q$,$q$and e.kind='plan' order by e.recorded_at desc,e.id desc limit 1))
        || case when p.label is not null then jsonb_build_object('label',p.label) else '{}' end
        || case when p.untaxed then '{"taxesNotRecorded":true}'::jsonb else '{}' end
        || case when p.currencies is not null then jsonb_build_object('currencies',p.currencies) else '{}' end
        || case when cardinality(weft.sales_names(p.shared,'1'))>0
          then jsonb_build_object('sharedLabels',weft.sales_names(p.shared,'1')) else '{}' end
$q$),

    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$'number',coalesce(r.number,h.number),$q$,
$q$'number',coalesce(r.number,h.number),'label',h.label,$q$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$null::text number from$q$,$q$null::text number,null::text label from$q$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$select contact_id,id,number from$q$,$q$select contact_id,id,number,null from$q$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$h.id,h.number
$q$,$q$h.id,h.number,h.label
$q$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$o.ord as "order",o.number
$q$,$q$o.ord as "order",o.number,o.label
$q$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$strpos(lower(o.number),lower(btrim(p_search)))>0)$q$,
$q$strpos(lower(coalesce(o.number,o.label)),lower(btrim(p_search)))>0)$q$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$order by c.name,c.id,o.number nulls first$q$,
$q$order by c.name,c.id,coalesce(o.number,o.label) nulls first$q$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)',$q$order by name,contact,number nulls first$q$,
$q$order by name,contact,coalesce(number,label) nulls first$q$),

    ('person_request(uuid,text)',$q$'revision',r.revision,'document',r.payload->'document')
$q$,$q$'revision',r.revision,'document',weft.sales_payload(r)->'document')
      || case when r.author_not_recorded then '{"authorNotRecorded":true}'::jsonb else '{}' end
$q$)
  ) v(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'Unexpected text in %: %',c.fn,c.was; end if;
    execute replace(body,c.was,c.now);
  end loop;
end $patch$;

revoke all on function weft.import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean) from public;
grant execute on function weft.import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean) to weft_business;
