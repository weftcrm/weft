-- SPDX-License-Identifier: AGPL-3.0-only
-- A payment belongs to the lineage. The revision is immutable evidence of where it was posted.
create table weft.payment_events (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null,
  actor uuid not null,
  recorded_at timestamptz not null default clock_timestamp(),
  lineage uuid,
  revision_id uuid,
  kind text not null check(kind in ('account','archive','receipt','reversal','plan','void')),
  account_id uuid,
  amount numeric(30,0),
  input jsonb not null,
  unique(company_id,id),
  unique(company_id,request_id),
  foreign key(company_id,account_id) references weft.payment_events(company_id,id),
  check ((kind in ('account','archive')) = (lineage is null and revision_id is null)),
  check (amount is null or amount>0)
);
create index payment_lineage on weft.payment_events(company_id,lineage,recorded_at);
create unique index payment_archive on weft.payment_events(company_id,account_id) where kind='archive';
alter table weft.payment_events enable row level security;
alter table weft.payment_events force row level security;
create policy payment_tenant on weft.payment_events using(company_id=weft.current_company_id());
create trigger payment_fixed before update or delete or truncate on weft.payment_events
  for each statement execute function weft.order_fixed();

create function weft.payment_owner(person uuid) returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.user_roles u join weft.roles r on r.company_id=u.company_id and r.id=u.role_id
    where u.company_id=weft.require_company() and u.user_id=person and r.ready_key='owner')
$$;

-- Mirror quoteDocumentOf: after-tax discounts apply once to the eligible subtotal.
create function weft.payment_total(doc jsonb) returns numeric language sql immutable set search_path='' as $$
  select coalesce(sum(gross),0)-eligible+round(eligible*(10000-(doc->>'discountBps')::numeric)/10000)
  from (select (m->>'grossMinor')::numeric gross,
    coalesce(sum((m->>'grossMinor')::numeric) filter(where coalesce(m->>'rule',doc#>>'{tax,rule}')='after_tax') over(),0) eligible
    from jsonb_array_elements(doc->'lines') l, lateral (select l->'money' m) x) amounts
  group by eligible
$$;

create function weft.payment_net(root uuid) returns numeric language sql stable set search_path='' as $$
  select coalesce(sum(case kind when 'receipt' then amount when 'reversal' then -amount end),0)
  from weft.payment_events where company_id=weft.require_company() and lineage=root
$$;

create function weft.payment_history_root(item uuid) returns uuid language sql stable set search_path='' as $$
  select first.id from weft.sales_revisions r
  left join weft.sales_revisions q on q.id=r.quote_id and q.company_id=r.company_id
  join weft.sales_revisions first on first.company_id=r.company_id and first.number=coalesce(q.number,r.number)
    and first.previous_id is null
  where r.company_id=weft.require_company() and r.id=item
$$;

create function weft.payment_view(item uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  person uuid := weft.require_web_credential();
  current_quote weft.quotes%rowtype;
  current_order weft.order_revisions%rowtype;
  root uuid;
  latest uuid;
  total numeric;
  currency text;
  editable boolean := false;
  historical boolean := false;
  source jsonb;
  label text;
begin
  select lineage into root from weft.quotes where company_id=tenant and id=item;
  if found then
    perform weft.quote_print_quote(person,item);
    select * into current_quote from weft.quotes where company_id=tenant and lineage=root order by revision desc limit 1;
    source := weft.quote_print_source(current_quote.id);
    if source is null or exists(select from weft.quotes q where q.company_id=tenant and q.lineage=root
      and weft.quote_print_source(q.id) is null) then return null; end if;
    select * into current_order from weft.order_revisions where company_id=tenant and quote_id=current_quote.id
      order by revision desc limit 1;
    latest := coalesce(current_order.id,current_quote.id);
    editable := weft.quote_sales_on() and weft.quote_accept_allowed(current_quote.id)
      and (case when current_order.id is null then current_quote.status='draft' else weft.order_sales_on() end);
    if current_order.id is not null then
      source := source || jsonb_build_object('document',current_order.document,'number',current_order.number,
        'revision',current_order.revision);
    end if;
    total := coalesce(weft.payment_total(source->'document'),0);
    currency := source#>>'{document,tax,currency}';
    label := source->>'number';
  else
    historical := true;
    root := weft.payment_history_root(item);
    if root is null then return null; end if;
    -- All related revisions must still be visible, including the linked quote.
    if exists(select from weft.sales_revisions r where r.company_id=tenant
      and weft.payment_history_root(r.id)=root and not exists(select from weft.sales_history(r.id,null)))
      then return null; end if;
    select id,(payload#>>'{document,money,payableMinor}')::numeric,payload#>>'{document,money,currency}',number
      into latest,total,currency,label from weft.sales_revisions r where company_id=tenant
      and weft.payment_history_root(r.id)=root order by (kind='order') desc, revision desc,id limit 1;
  end if;
  return jsonb_build_object('latest',latest,'number',label,'total',total::text,'currency',currency,
    'net',weft.payment_net(root)::text,'editable',editable,'historical',historical,
    'owner',not historical and weft.payment_owner(person),'source',source,
    'accounts',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'details',a.input->>'details',
      'active',a.input->>'archived' is distinct from 'true' and not exists(select from weft.payment_events h where h.company_id=tenant and h.account_id=a.id and h.kind='archive'))
      order by a.recorded_at) from weft.payment_events a where a.company_id=tenant and a.kind='account'
      and (a.input->>'archived' is distinct from 'true' or exists(select from weft.payment_events e where e.lineage=root and e.account_id=a.id))),'[]'),
    'events',coalesce((select jsonb_agg(jsonb_build_object('id',e.id,'kind',e.kind,'revision',e.revision_id,
      'amount',e.amount::text,'count',e.input->'count','account',e.account_id,'date',e.recorded_at)
      order by e.recorded_at,e.id) from weft.payment_events e where e.company_id=tenant and e.lineage=root),'[]'));
end $$;

create function weft.post_payment(item uuid, request uuid, data jsonb) returns uuid
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  person uuid := weft.require_web_credential();
  root uuid;
  snapshot jsonb;
  prior weft.payment_events%rowtype;
  op text := data->>'kind';
  account uuid := (data->>'account')::uuid;
  amount numeric;
  net numeric;
  remaining numeric;
  saved uuid;
begin
  perform weft.lock_team(tenant);
  perform 1 from weft.quotes where company_id=tenant and id=item for update;
  if not found or weft.quote_sales_on() is not true or data->'confirmed' is distinct from 'true'::jsonb
    or octet_length(data::text)>2048 then raise exception 'payment denied' using errcode='42501'; end if;
  snapshot := weft.payment_view(item);
  if snapshot is null then raise exception 'payment denied' using errcode='42501'; end if;
  if op in ('account','archive') then
    if not weft.payment_owner(person) then raise exception 'owner required' using errcode='42501'; end if;
  else
    select lineage into root from weft.quotes where company_id=tenant and id=item and status in ('draft','accepted');
    if root is null or (snapshot->>'editable')::boolean is not true
       or data->>'revision' is distinct from snapshot->>'latest' then raise exception 'stale payment'; end if;
  end if;
  select * into prior from weft.payment_events where company_id=tenant and request_id=request;
  if found then
    if prior.actor=person and prior.input=data and prior.lineage is not distinct from root then return prior.id; end if;
    raise exception 'payment conflict';
  end if;
  if account is not null and not exists(select from jsonb_array_elements(snapshot->'accounts') a
    where a->>'id'=account::text and a->>'active'='true') then raise exception 'invalid account'; end if;
  if op='account' then
    if account is not null or (jsonb_typeof(data->'details')='string' and length(btrim(data->>'details')) between 1 and 200
      and data->>'details' !~ '[[:cntrl:]]' and not data?'archived') is not true then raise exception 'invalid details'; end if;
  elsif op='archive' then
    if account is null then raise exception 'missing account'; end if;
  else
    net := (snapshot->>'net')::numeric;
    remaining := (snapshot->>'total')::numeric-net;
    if op='plan' and data->>'count' ~ '^[1-9][0-9]{0,2}$' and remaining >= (data->>'count')::int then
      amount := remaining;
    elsif op in ('receipt','reversal') and data->>'amount' ~ '^[1-9][0-9]{0,29}$' then
      amount := (data->>'amount')::numeric;
      if amount > (case when op='receipt' then remaining else net end) then raise exception 'payment exceeds balance'; end if;
    else raise exception 'invalid movement'; end if;
  end if;
  perform weft.disk_admits('upload');
  insert into weft.payment_events(company_id,request_id,actor,lineage,revision_id,kind,account_id,amount,input)
    values(tenant,request,person,root,case when root is not null then (snapshot->>'latest')::uuid end,op,account,amount,data)
    returning id into saved;
  return saved;
end $$;

create function weft.import_payment(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,data jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  author uuid := (data->>'authorId')::uuid;
  instant timestamptz := (data->>'createdAt')::timestamptz;
  digest bytea := sha256(convert_to(data::text,'UTF8'));
  receipt uuid;
  saved uuid;
  root uuid;
  revision uuid := (data->>'revision')::uuid;
  account uuid := (data->>'account')::uuid;
  op text := data->>'kind';
  amount numeric;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'payments',p_batch_key);
  if p_batch_key is null or sess.adapter_version<>1 or instant is null or not isfinite(instant)
    or author is null or weft.import_person_in_company(tenant,author,null) is not true
    or octet_length(data::text)>4096 then raise exception 'invalid payment import'; end if;
  select * into prior from weft.import_records where company_id=tenant
    and source=sess.source and source_table=p_source_table and source_key=p_source_key for update;
  if found then
    if prior.target_kind='payment_event' and prior.fingerprint=digest and prior.transform_version=1 then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id);
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
  if op='account' then
    if revision is not null or account is not null or (jsonb_typeof(data->'details')='string'
      and length(btrim(data->>'details')) between 1 and 200 and data->>'details' !~ '[[:cntrl:]]') is not true
      then raise exception 'invalid account'; end if;
  else
    root := weft.payment_history_root(revision);
    if root is null or (op in ('receipt','reversal','void','plan') and data->>'amount' ~ '^[1-9][0-9]{0,29}$') is not true
      or (account is not null and not exists(select from weft.payment_events where company_id=tenant and id=account and kind='account'))
      then raise exception 'invalid historic payment'; end if;
    amount := (data->>'amount')::numeric;
    if op='plan' and (data->>'count' ~ '^[1-9][0-9]{0,2}$' and amount >= (data->>'count')::int) is not true
      then raise exception 'invalid plan'; end if;
    if op='reversal' and amount>weft.payment_net(root) then raise exception 'invalid reversal'; end if;
  end if;
  perform weft.disk_admits('upload');
  insert into weft.payment_events(company_id,request_id,actor,recorded_at,lineage,revision_id,kind,account_id,amount,input)
    values(tenant,gen_random_uuid(),author,instant,root,revision,op,account,amount,data) returning id into saved;
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,1,digest,'payment_event',saved,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',saved,'receiptId',receipt);
end $$;

revoke all on function weft.payment_owner(uuid),weft.payment_total(jsonb),weft.payment_net(uuid),
  weft.payment_history_root(uuid),weft.payment_view(uuid),weft.post_payment(uuid,uuid,jsonb),
  weft.import_payment(uuid,bytea,text,text,text,jsonb) from public;
grant execute on function weft.payment_view(uuid),weft.post_payment(uuid,uuid,jsonb),
  weft.import_payment(uuid,bytea,text,text,text,jsonb) to weft_business;
