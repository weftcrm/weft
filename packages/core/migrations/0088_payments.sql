-- SPDX-License-Identifier: AGPL-3.0-only
-- Roll out the owner grant to existing companies as well as future ones.
insert into weft_meta.resource_fields (resource, field)
values ('company', 'bank_accounts');

update weft_meta.ready_role_grants
   set fields = fields || array['bank_accounts']
 where role_key = 'owner'
   and resource = 'company'
   and operation in ('read', 'update')
   and scope = 'all';

do $$
declare
  prior text := pg_catalog.current_setting('weft.company_id', true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies loop
    perform pg_catalog.set_config('weft.company_id', company::text, true);
    update weft.role_grants g
       set fields = g.fields || array['bank_accounts']
      from weft.roles r
     where r.company_id = company
       and r.ready_key = 'owner'
       and g.role_id = r.id
       and g.resource = 'company'
       and g.operation in ('read', 'update')
       and g.scope = 'all';
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(prior, ''), true);
  alter table weft.companies force row level security;
end
$$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team) values
  ('core.payment.recorded',1,'quote','{}',365,'quote','update','{lines}',true),
  ('core.bank_account.added',1,'company','{}',365,'company','update','{bank_accounts}',true),
  ('core.bank_account.archived',1,'company','{}',365,'company','update','{bank_accounts}',true);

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
      and (case when current_order.id is null then current_quote.status in ('draft','cancelled') else weft.order_sales_on() end);
    if current_order.id is not null then
      source := source || jsonb_build_object('document',current_order.document,'number',current_order.number,
        'revision',current_order.revision);
    end if;
    total := case when current_quote.status='cancelled' then 0 else coalesce(weft.payment_total(source->'document'),0) end;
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
  return jsonb_build_object('lineage',root,'latest',latest,'number',label,'total',total::text,'currency',currency,
    'net',weft.payment_net(root)::text,'editable',editable,'historical',historical,
    'owner',not historical and weft.payment_owner(person),'source',source,
    'accounts',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'details',a.input->>'details',
      'active',a.input->>'archived' is distinct from 'true' and not exists(select from weft.payment_events h where h.company_id=tenant and h.account_id=a.id and h.kind='archive'))
      order by a.recorded_at) from weft.payment_events a where a.company_id=tenant and a.kind='account'
      and (a.input->>'archived' is distinct from 'true' or exists(select from weft.payment_events e where e.lineage=root and e.account_id=a.id))),'[]'),
    'events',coalesce((select jsonb_agg(jsonb_build_object('id',e.id,'kind',e.kind,'revision',e.revision_id,
      'author',weft.person_name_for(person,e.actor),'number',coalesce(q.number,o.number,r.number),
      'revisionNumber',coalesce(q.revision,o.revision,r.revision),
      'amount',e.amount::text,'count',e.input->'count','account',e.account_id,'date',e.recorded_at)
      order by e.recorded_at,e.id) from weft.payment_events e
      left join weft.quotes q on q.company_id=tenant and q.id=e.revision_id
      left join weft.order_revisions o on o.company_id=tenant and o.id=e.revision_id
      left join weft.sales_revisions r on r.company_id=tenant and r.id=e.revision_id
      where e.company_id=tenant and e.lineage=root),'[]'));
end $$;

-- Claim a request in the same transaction that opens its attempt. A concurrent
-- retry waits outside the transaction so it cannot block the first writer.
alter table weft.action_attempts add column payment_request uuid;
create unique index payment_pending on weft.action_attempts(company_id,payment_request)
  where state='pending' and payment_request is not null;

create function weft.claim_payment(p_call uuid,item uuid,request uuid,data jsonb) returns uuid
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  person uuid := weft.require_web_credential();
  prior weft.payment_events%rowtype;
  root uuid;
  attempt weft.action_attempts%rowtype;
begin
  select * into strict attempt from weft.action_attempts where company_id=tenant and id=p_call
    and actor_name=person::text and state='pending' and payment_request is null
    and action_id in ('core.payment.recorded','core.bank_account.added','core.bank_account.archived') for update;
  perform weft.match_attempt(attempt);
  perform weft.lock_team(tenant);
  select * into prior from weft.payment_events where company_id=tenant and request_id=request;
  if found then
    perform weft.quote_print_quote(person,item);
    if attempt.action_id='core.payment.recorded' then
      select lineage into strict root from weft.quotes where company_id=tenant and id=item;
    elsif not weft.payment_owner(person) then raise exception 'owner required' using errcode='42501';
    end if;
    if prior.actor=person and prior.input=data and prior.lineage is not distinct from root then return prior.id; end if;
    raise exception 'payment conflict';
  end if;
  if exists(select from weft.action_attempts where company_id=tenant and state='pending' and payment_request=request)
    then raise exception 'payment pending' using errcode='P7901'; end if;
  update weft.action_attempts set payment_request=request where id=p_call;
  return null;
end $$;

create function weft.post_payment(p_call uuid,item uuid, request uuid, data jsonb) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  person uuid := weft.require_web_credential();
  root uuid;
  snapshot jsonb;
  kept text[];
  op text := data->>'kind';
  account uuid := (data->>'account')::uuid;
  amount numeric;
  net numeric;
  remaining numeric;
  saved uuid;
begin
  if op in ('account','archive') then
    perform weft.team_effect(p_call,case when op='account' then 'core.bank_account.added'
      else 'core.bank_account.archived' end,'company',tenant);
  else
    select lineage into strict root from weft.quotes where company_id=tenant and id=item;
    perform weft.team_effect(p_call,'core.payment.recorded','quote',root);
  end if;
  if not exists(select from weft.action_attempts where id=p_call and payment_request=request)
    then raise exception 'unclaimed payment'; end if;
  perform 1 from weft.quotes where company_id=tenant and id=item for update;
  if not found or weft.quote_sales_on() is not true or data->'confirmed' is distinct from 'true'::jsonb
    or octet_length(data::text)>2048 then raise exception 'payment denied' using errcode='42501'; end if;
  snapshot := weft.payment_view(item);
  if snapshot is null then raise exception 'payment denied' using errcode='42501'; end if;
  if op in ('account','archive') then
    if not weft.payment_owner(person) then raise exception 'owner required' using errcode='42501'; end if;
  else
    select lineage into root from weft.quotes where company_id=tenant and id=item and status in ('draft','accepted','cancelled');
    if root is null or (snapshot->>'editable')::boolean is not true
       or data->>'revision' is distinct from snapshot->>'latest' then raise exception 'stale payment'; end if;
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
  kept := case when root is null then array[coalesce(account,saved)::text]
    else array[op,amount::text,snapshot->>'latest'] end;
  update weft.team_effects set previous=kept where id=p_call;
  return array[saved::text] || kept;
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
    if revision is not null or account is not null or (data?'archived' and jsonb_typeof(data->'archived')<>'boolean') or (jsonb_typeof(data->'details')='string'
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
  weft.payment_history_root(uuid),weft.payment_view(uuid),weft.claim_payment(uuid,uuid,uuid,jsonb),weft.post_payment(uuid,uuid,uuid,jsonb),
  weft.import_payment(uuid,bytea,text,text,text,jsonb) from public;
grant execute on function weft.payment_view(uuid),weft.claim_payment(uuid,uuid,uuid,jsonb),weft.post_payment(uuid,uuid,uuid,jsonb),
  weft.import_payment(uuid,bytea,text,text,text,jsonb) to weft_business;
