-- SPDX-License-Identifier: AGPL-3.0-only
-- Historical orders need no synthetic acceptance. Each immutable document
-- owns its original amounts, line IDs and versioned per-side snapshots.
alter table weft.record_subjects drop constraint record_subjects_kind_check;
alter table weft.record_subjects add constraint record_subjects_kind_check
  check (kind in ('note','activity','record','plugin','asset','sales_revision'));

create table weft.sales_revisions (
  company_id uuid not null references weft.companies(id),
  id uuid primary key,
  kind text not null check (kind in ('quote','order')),
  number text not null,
  revision integer not null check (revision between 1 and 9999),
  previous_id uuid,
  quote_id uuid,
  line_gross_gap numeric,
  payload jsonb not null check ((payload->>'purpose' in ('operational','consent')) is true),
  unique(company_id,id),
  unique(company_id,number,revision),
  unique(company_id,previous_id),
  foreign key(company_id,previous_id) references weft.sales_revisions(company_id,id),
  foreign key(company_id,quote_id) references weft.sales_revisions(company_id,id)
);
alter table weft.sales_revisions enable row level security;
alter table weft.sales_revisions force row level security;
create policy sales_revisions_tenant on weft.sales_revisions
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());
create trigger sales_revisions_fixed before update or delete or truncate on weft.sales_revisions
  for each statement execute function weft.order_fixed();

create function weft.sales_bps(value jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(value)='number' then
    value::numeric between 0 and 10000 and trunc(value::numeric)=value::numeric
    else false end
$$;
revoke all on function weft.sales_bps(jsonb) from public;

create function weft.sales_minor(value jsonb) returns numeric
language plpgsql immutable set search_path = '' as $$
begin
  if (jsonb_typeof(value)='string' and (value #>> '{}') ~ '^-?[0-9]{1,30}$') is not true then
    raise exception 'invalid historical minor amount' using errcode='22023';
  end if;
  return (value #>> '{}')::numeric;
end $$;
revoke all on function weft.sales_minor(jsonb) from public;

create function weft.import_sales_revision(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_row jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  author uuid := (p_row->>'authorId')::uuid;
  instant timestamptz := (p_row->>'createdAt')::timestamptz;
  item uuid := gen_random_uuid();
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  receipt uuid;
  doc jsonb := p_row->'document';
  serial text := doc->>'number';
  category text := p_row->>'kind';
  previous uuid := (p_row->>'previousId')::uuid;
  linked uuid := (p_row->>'quoteId')::uuid;
  seq integer := (p_row->>'sequence')::integer;
  yr integer := (p_row->>'year')::integer;
  rev integer := (doc->>'revision')::integer;
  line jsonb;
  money jsonb := doc->'money';
  rate jsonb;
  net numeric := 0;
  vat numeric := 0;
  gross numeric;
  due numeric;
  line_gross numeric := 0;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'sales',p_batch_key);
  if p_batch_key is null or sess.adapter_version <> 1
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true
     or (jsonb_typeof(doc->'lines')='array' and jsonb_array_length(doc->'lines') between 1 and 500
         and length(serial) between 1 and 120 and octet_length(p_row::text)<=1048576
         and isfinite((doc->>'date')::date)
         and jsonb_typeof(doc->'title')='string' and jsonb_typeof(doc->'contact')='string'
         and jsonb_typeof(doc->'company'->'name')='string' and jsonb_typeof(doc->'company'->'details')='string'
         and jsonb_typeof(doc->'terms')='string' and jsonb_typeof(doc->'number')='string'
         and jsonb_typeof(doc->'revision')='number' and yr between 1 and 9999 and seq>0
         and jsonb_typeof(money) in ('object','null')) is not true then
    raise exception 'invalid sales revision' using errcode='22023';
  end if;
  if money <> 'null'::jsonb then
    if (jsonb_typeof(money->'currency')='string' and money->>'currency' ~ '^[A-Z]{3}$'
      and jsonb_typeof(money->'regime')='string' and btrim(money->>'regime')<>''
      and jsonb_typeof(money->'version')='string' and btrim(money->>'version')<>''
      and money->>'rule' in ('none','before_tax','after_tax')
      and weft.sales_bps(money->'discountBps')
      and jsonb_typeof(money->'rates')='array'
      and jsonb_typeof(money->'legalNotes')='array') is not true then
      raise exception 'invalid historical tax regime or document discount' using errcode='22023';
    end if;
    for rate in select value from jsonb_array_elements(money->'rates') loop
      if not weft.sales_bps(rate->'rateBps') then
        raise exception 'invalid historical tax rate' using errcode='22023';
      end if;
      net := net + weft.sales_minor(rate->'netMinor');
      vat := vat + weft.sales_minor(rate->'vatMinor');
    end loop;
    gross := weft.sales_minor(money->'grossMinor');
    due := weft.sales_minor(money->'payableMinor');
    -- Final discounts already reduced the frozen taxable and VAT amounts.
    if net <> weft.sales_minor(money->'netMinor') or vat <> weft.sales_minor(money->'vatMinor')
       or net+vat <> due or (due <> gross and (money->>'rule'<>'after_tax'
         or (money->>'discountBps')::numeric=0 or due not between least(0,gross) and greatest(0,gross))) then
      raise exception 'inconsistent historical totals' using errcode='22023';
    end if;
  end if;
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind='sales_revision' and prior.fingerprint=digest and prior.transform_version=1 then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id,
        'lineGrossGapMinor',(select line_gross_gap::text from weft.sales_revisions
          where company_id=tenant and id=prior.target_id));
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
  perform weft.disk_admits('upload');
  if (select count(distinct value->>'id') from jsonb_array_elements(doc->'lines'))
       <> jsonb_array_length(doc->'lines') then
    raise exception 'missing or duplicate line' using errcode='22023';
  end if;
  for line in select value from jsonb_array_elements(doc->'lines') loop
    if (length(line->>'id') between 1 and 120 and length(line->>'text') between 1 and 4000
        and jsonb_typeof(line->'text')='string' and jsonb_typeof(line->'quantity')='number'
        and jsonb_typeof(line->'money') in ('object','null')
        and (line->>'quantity')::integer > 0 and jsonb_typeof(line->'extensions')='array'
        and (select count(distinct e->>'side') from jsonb_array_elements(line->'extensions') e)
          = jsonb_array_length(line->'extensions')
        and not exists(select from jsonb_array_elements(line->'extensions') e where
          (length(e->>'side') between 1 and 80 and length(e->>'schema') between 1 and 120
          and length(e->>'reference') between 1 and 120 and length(e->>'text') between 1 and 4000
          and jsonb_typeof(e->'data')='object') is not true)) is not true then
      raise exception 'invalid sales line' using errcode='22023';
    end if;
    if line->'money' <> 'null'::jsonb then
      if money='null'::jsonb or not weft.sales_bps(line->'money'->'rateBps')
        or not weft.sales_bps(line->'money'->'discountBps')
        or jsonb_typeof(line->'money'->'vatIncluded') is distinct from 'boolean' then
        raise exception 'invalid historical line rate, discount or VAT mode' using errcode='22023';
      end if;
      perform weft.sales_minor(line->'money'->'unitMinor'), weft.sales_minor(line->'money'->'netMinor');
      line_gross := line_gross + weft.sales_minor(line->'money'->'grossMinor');
    end if;
  end loop;
  perform weft.bind_subjects('sales_revision',item,null,jsonb_build_object(
    'origin','sales','subjects',p_row->'subjects','label',p_row->>'purpose'),true);
  if previous is null then
    insert into weft.document_counters(company_id,kind,year,last_seq) values(tenant,category,yr,seq)
      on conflict (company_id,kind,year) do update set last_seq=greatest(weft.document_counters.last_seq,excluded.last_seq);
    insert into weft.document_numbers(company_id,number_key,number,kind,document_id)
      values(tenant,weft.document_key(serial),serial,category,item);
  elsif not exists(select from weft.sales_revisions r where r.company_id=tenant and r.id=previous
    and r.kind=category and r.number=serial and r.revision<rev and r.payload->'subjects'=p_row->'subjects'
    and r.payload->'sequence'=p_row->'sequence' and r.payload->'year'=p_row->'year'
    and r.payload->'quoteId' is not distinct from p_row->'quoteId') then
    raise exception 'invalid previous revision' using errcode='22023';
  end if;
  if linked is not null and (category <> 'order' or not exists(
    select from weft.sales_revisions r where r.company_id=tenant and r.id=linked and r.kind='quote'
      and r.payload->'subjects'=p_row->'subjects' and jsonb_typeof(p_row->'evidence')='string' and length(btrim(p_row->>'evidence'))>0)) then
    raise exception 'undocumented link' using errcode='22023';
  end if;
  insert into weft.sales_revisions(company_id,id,kind,number,revision,previous_id,quote_id,line_gross_gap,payload)
    values(tenant,item,category,serial,rev,previous,linked,line_gross-gross,p_row);
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,1,digest,'sales_revision',item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt,'lineGrossGapMinor',(line_gross-gross)::text);
end $$;

-- Never expose a list entry, preview or copy on a partial grant.
create function weft.sales_history(p_id uuid, p_contact uuid, p_number text default null,
  p_after_number text default null, p_after_revision integer default null) returns setof jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer uuid := weft.require_web_credential();
  tenant uuid := weft.require_company();
begin
  return query select case when p_id is null then
    jsonb_build_object('id',r.id,'kind',r.kind,'number',r.number,'revision',r.revision)
    else r.payload end
  from weft.sales_revisions r
  where r.company_id=tenant and (p_id is null or r.id=p_id)
    and r.payload->>'purpose'='operational'
    and (p_number is null or r.number=p_number)
    and (p_after_number is null or r.number>p_after_number
      or (r.number=p_after_number and r.revision<p_after_revision))
    and weft.subjects_visible(viewer,'sales_revision',r.id)
    and (with recursive chain as (
      select c.id,c.merged_into,c.assignee,c.site_id
      from weft.record_subjects s join weft.contacts c on c.company_id=s.company_id and c.id=s.subject_id
      where s.company_id=tenant and s.kind='sales_revision' and s.record_id=r.id
      union
      select c.id,c.merged_into,c.assignee,c.site_id from chain
        join weft.contacts c on c.company_id=tenant and c.id=chain.merged_into
    )
    select bool_and((site_id=any(weft.person_sites(viewer))
        and weft.grant_covers(viewer,'quote','read','{title,lines}',r.id,array[site_id],assignee)) is true)
      and (p_contact is null or bool_or(id=p_contact and merged_into is null)) from chain) is true
  order by r.number,r.revision desc limit 51;
end $$;

revoke all on function weft.sales_history(uuid,uuid,text,text,integer) from public;
grant execute on function weft.sales_history(uuid,uuid,text,text,integer) to weft_business;
revoke all on function weft.import_sales_revision(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb) from public;
grant execute on function weft.import_sales_revision(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb) to weft_business;
