-- SPDX-License-Identifier: AGPL-3.0-only
-- An older system does not always say when, how or by whom a payment was received, or whether an order
-- was paid at all. An imported payment may now leave each of these open. The balance of an imported
-- order or accepted quote may wait "to verify": it is not money to collect until a person, or the
-- import, says what was paid in all. No amount written before changes.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team) values
  ('core.payment.balance_confirmed',1,'contact','{}',365,'contact','update','{activities}',true),
  ('core.payment.balance_reopened',1,'contact','{}',365,'contact','update','{activities}',true);

-- An imported entry names its receipt. An entry that came inside the row of a document has the receipt
-- of that document. The entries imported before get theirs here, so a page can tell them apart: this is
-- the only time that the ledger is touched, and only in the new column.
alter table weft.payment_events
  add column receipt_id uuid,
  add column from_document boolean not null default false,
  add column receipt_target uuid generated always as (case when from_document then revision_id else id end) stored,
  alter column actor drop not null;
alter table weft.payment_events no force row level security;
alter table weft.import_records no force row level security;
alter table weft.payment_events disable trigger payment_fixed;
update weft.payment_events e set receipt_id=r.id from weft.import_records r
  where r.company_id=e.company_id and r.target_id=e.id and r.target_kind='payment_event';
alter table weft.payment_events enable trigger payment_fixed;
alter table weft.import_records force row level security;
alter table weft.payment_events force row level security;

alter table weft.payment_events
  drop constraint payment_events_kind_check,
  add constraint payment_events_kind_check check (kind in ('account','archive','receipt','reversal','plan','void',
    'unverified','confirmation','withdrawal')),
  drop constraint payment_events_amount_check,
  add constraint payment_events_amount_check check (amount is null or amount>0
    or (amount=0 and kind in ('confirmation','withdrawal'))),
  add constraint payment_events_receipt foreign key (company_id,receipt_id,receipt_target)
    references weft.import_records(company_id,id,target_id),
  add constraint payment_events_document check (not from_document or receipt_id is not null),
  add constraint payment_events_author_recorded check (actor is not null
    or (receipt_id is not null and input->'authorNotRecorded'='true') is true),
  add constraint payment_events_unverified check (kind<>'unverified' or receipt_id is not null),
  -- Not validated: Weft itself did not ask for the day and the means before 0160.
  add constraint payment_events_moved check (kind not in ('receipt','reversal') or receipt_id is not null
    or (input->>'means' is not null and input->>'paidOn' is not null)) not valid;
create index payment_balance on weft.payment_events(company_id,lineage) where kind in ('unverified','confirmation');

create or replace function weft.payment_net(root uuid) returns numeric
language sql stable set search_path='' as $$
  select coalesce(sum(case when kind in ('receipt','confirmation') then amount
      when kind in ('reversal','withdrawal') then -amount end),0)
  from weft.payment_events where company_id=weft.require_company() and lineage=root
$$;

-- The confirmation that holds now: the one that nobody reversed.
create function weft.balance_confirmation(root uuid) returns weft.payment_events
language sql stable set search_path='' as $$
  select c from weft.payment_events c where c.company_id=weft.require_company() and c.lineage=$1 and c.kind='confirmation'
    and not exists(select from weft.payment_events w where w.company_id=c.company_id and w.lineage=$1
      and w.kind='withdrawal' and w.input->>'movement'=c.id::text)
    order by c.recorded_at desc,c.id desc limit 1
$$;
revoke all on function weft.balance_confirmation(uuid) from public;

-- Null for a balance that nobody ever put in doubt.
create function weft.balance_state(root uuid) returns text
language sql stable set search_path='' as $$
  select case when (weft.balance_confirmation($1)).id is not null then 'confirmed'
    when exists(select from weft.payment_events e where e.company_id=weft.require_company() and e.lineage=$1
      and e.kind in ('unverified','confirmation')) then 'to_verify' end
$$;
revoke all on function weft.balance_state(uuid) from public;

-- The imported orders of one quote, which have one balance. With more than one of them nobody can tell
-- which order a payment is for, so the page and the import both refuse a word on it.
create function weft.payment_orders(root uuid) returns text[]
language sql stable set search_path='' as $$
  select array(select distinct r.chain_key from weft.sales_revisions r where r.company_id=weft.require_company()
    and r.kind='order' and r.quote_id is not null and weft.payment_history_root(r.id)=$1 order by 1)
$$;
revoke all on function weft.payment_orders(uuid) from public;

-- "Paid in all" is a statement about the whole balance. The entry carries only the part that no other
-- entry has, so what is already recorded never counts twice.
create function weft.balance_amount(root uuid,paid text) returns numeric
language plpgsql stable set search_path='' as $$
declare
  currencies text[] := weft.payment_currencies(root);
  net numeric := weft.payment_net(root);
  total numeric;
begin
  if weft.balance_state(root)='confirmed' then
    raise exception 'the balance of these documents is already confirmed' using errcode='22023'; end if;
  if cardinality(weft.payment_orders(root))>1 then
    raise exception 'several orders share this balance, so it cannot be confirmed' using errcode='22023'; end if;
  if (paid ~ '^(0|[1-9][0-9]{0,29})$') is not true then
    raise exception 'invalid amount paid in all' using errcode='22023'; end if;
  select (r.payload#>>'{document,money,payableMinor}')::numeric into total from weft.sales_revisions r
    where r.company_id=weft.require_company() and weft.payment_history_root(r.id)=root
    order by (r.kind='order') desc,r.revision desc,r.id limit 1;
  if (total is not null and cardinality(currencies)=1 and weft.sales_currency(currencies[1])) is not true then
    raise exception 'the total of this document is not known, so its balance cannot be confirmed' using errcode='22023'; end if;
  if paid::numeric<net then
    raise exception 'more is already recorded than the amount paid in all' using errcode='22023'; end if;
  if paid::numeric>greatest(total,net) then
    raise exception 'payment exceeds balance' using errcode='22023'; end if;
  return paid::numeric-net;
end $$;
revoke all on function weft.balance_amount(uuid,text) from public;

-- The day and the means of an imported payment: missing when nobody knows them, never a wrong one.
create function weft.import_moved(data jsonb) returns boolean
language plpgsql stable set search_path='' as $$
begin
  if (coalesce(data->'means','null') in ('null','"cash"','"card"','"transfer"','"cheque"','"financing"')) is not true
    then return false; end if;
  if coalesce(data->'paidOn','null')='null' then return true; end if;
  if (jsonb_typeof(data->'paidOn')='string' and data->>'paidOn' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') is not true
    then return false; end if;
  return (data->>'paidOn')::date between '1900-01-01' and
    (select (clock_timestamp() at time zone t.time_zone)::date from weft.companies t where t.id=weft.require_company());
end $$;
revoke all on function weft.import_moved(jsonb) from public;

-- The amount of an imported entry about the balance itself. Null for the mark "to verify".
create function weft.import_balance(root uuid,data jsonb) returns numeric
language plpgsql stable set search_path='' as $$
begin
  if (data-(case data->>'kind' when 'confirmation' then '{kind,revision,createdAt,authorId,authorNotRecorded,paid,means,paidOn}'
      else '{kind,revision,createdAt,authorId,authorNotRecorded}' end)::text[]='{}' and weft.import_moved(data)) is not true then
    raise exception 'invalid balance' using errcode='22023'; end if;
  if data->>'kind'='confirmation' then return weft.balance_amount(root,data->>'paid'); end if;
  if weft.balance_state(root)='confirmed' then
    raise exception 'the balance of these documents is already confirmed' using errcode='22023'; end if;
  return null;
end $$;
revoke all on function weft.import_balance(uuid,jsonb) from public;

do $patch$
declare c record; body text;
begin
  for c in select * from (values
    ('payment_due(uuid)',$q$case e.kind when 'receipt' then e.amount when 'reversal' then -e.amount end$q$,
$q$case when e.kind in ('receipt','confirmation') then e.amount
        when e.kind in ('reversal','withdrawal') then -e.amount end$q$),

    ('import_payment(uuid,bytea,text,text,text,jsonb)',$q$  receipt uuid;
  saved uuid;$q$,$q$  receipt uuid;
  saved uuid := gen_random_uuid();$q$),
    ('import_payment(uuid,bytea,text,text,text,jsonb)',
$q$    or author is null or weft.import_person_in_company(tenant,author,null) is not true
$q$,
$q$    or (not weft.import_unrecorded(data,'authorId','authorNotRecorded')
      and weft.import_person_in_company(tenant,author,null) is not true)
$q$),
    ('import_payment(uuid,bytea,text,text,text,jsonb)',
$q$(op in ('receipt','reversal','void','plan') and data->>'amount' ~ '^[1-9][0-9]{0,29}$') is not true$q$,
$q$(op in ('unverified','confirmation') or (op in ('receipt','reversal','void','plan')
        and data->>'amount' ~ '^[1-9][0-9]{0,29}$')) is not true$q$),
    ('import_payment(uuid,bytea,text,text,text,jsonb)',$q$    amount := (data->>'amount')::numeric;
$q$,
$q$    if op in ('unverified','confirmation') then amount := weft.import_balance(root,data);
    else amount := (data->>'amount')::numeric; end if;
    if op in ('receipt','reversal') then
      if not weft.import_moved(data) then
        raise exception 'invalid day or means of a historic payment' using errcode='22023'; end if;
      -- Whoever confirmed the balance counted the old payments: one more would count twice.
      if weft.balance_state(root)='confirmed' then
        raise exception 'the balance of these documents is already confirmed' using errcode='22023'; end if;
    end if;
$q$),
    -- The entry names its receipt, so the receipt comes first.
    ('import_payment(uuid,bytea,text,text,text,jsonb)',
$q$  insert into weft.payment_events(company_id,request_id,actor,recorded_at,lineage,revision_id,kind,account_id,amount,input)
    values(tenant,gen_random_uuid(),author,instant,root,revision,op,account,amount,data) returning id into saved;
$q$,''),
    ('import_payment(uuid,bytea,text,text,text,jsonb)',$q$      'applied',sess.batch_key,author,instant) returning id into receipt;
$q$,
$q$      'applied',sess.batch_key,author,instant) returning id into receipt;
  insert into weft.payment_events(company_id,id,request_id,actor,recorded_at,lineage,revision_id,kind,account_id,amount,input,receipt_id)
    values(tenant,saved,gen_random_uuid(),author,instant,root,revision,op,account,amount,data,receipt);
$q$),

    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',$q$  untaxed boolean := false;
begin$q$,$q$  untaxed boolean := false;
  entry jsonb;
begin$q$),
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$values(tenant,item,category,serial,tag,rev,previous,linked,line_gross-gross,p_row,receipt);$q$,
$q$values(tenant,item,category,serial,tag,rev,previous,linked,line_gross-gross,p_row-'balance',receipt);$q$),
    -- What is known of the money can come with the document. It is an entry of the ledger as any other.
    ('import_sales_revision(uuid,bytea,text,text,text,jsonb)',
$q$      using errcode='22023';
  end if;
  return jsonb_build_object('outcome','applied','targetId',item$q$,
$q$      using errcode='22023';
  end if;
  if p_row ? 'balance' then
    entry := case when p_row->'balance'='"to_verify"' then
        jsonb_build_object('kind','unverified','createdAt',p_row->'createdAt','authorNotRecorded',true)
      when jsonb_typeof(p_row->'balance')='object' and not p_row->'balance' ?| array['kind','revision']
        then '{"kind":"confirmation"}'::jsonb||(p_row->'balance') end;
    author := (entry->>'authorId')::uuid;
    instant := (entry->>'createdAt')::timestamptz;
    if (isfinite(instant) and (weft.import_unrecorded(entry,'authorId','authorNotRecorded')
        or weft.import_person_in_company(tenant,author,null))) is not true then
      raise exception 'invalid balance' using errcode='22023'; end if;
    insert into weft.payment_events(company_id,request_id,actor,recorded_at,lineage,revision_id,kind,amount,input,receipt_id,from_document)
      values(tenant,gen_random_uuid(),author,instant,weft.payment_history_root(item),item,entry->>'kind',
        weft.import_balance(weft.payment_history_root(item),entry),entry,receipt,true);
  end if;
  return jsonb_build_object('outcome','applied','targetId',item$q$),

    -- An imported quote alone takes money as an order does, once its balance was declared: the import
    -- says with it that the quote was accepted.
    ('payment_collector(uuid,uuid)',$q$max(weft.sales_buyer(r,o.id,o.name)) buyer
$q$,$q$max(weft.sales_buyer(r,o.id,o.name)) buyer,bool_or(r.kind='quote') quoted,
      bool_and(r.payload->>'purpose'='operational' and weft.balance_state(weft.payment_history_root(r.id)) is not null) declared
$q$),
    ('payment_collector(uuid,uuid)',$q$weft.after_access_rights($1,c,$2,true,c.site_id)
$q$,$q$weft.after_access_rights($1,c,case when not p.quoted then $2 end,true,c.site_id)
      and (not p.quoted or (p.declared and weft.subjects_visible($1,'sales_revision',$2)
        and weft.grant_covers($1,'quote','read','{title,lines}',$2,array[c.site_id],c.assignee)))
$q$),
    -- Without a known total nothing can be recorded, but a confirmation that holds can still be reversed.
    ('payment_collector(uuid,uuid)',$q$and r.payload#>>'{document,money,payableMinor}' is not null group by 1$q$,
$q$and (r.payload#>>'{document,money,payableMinor}' is not null
        or (weft.balance_confirmation(weft.payment_history_root(r.id))).id is not null) group by 1$q$),
    -- Nobody takes money, or a word on it, for a contact whose data were erased.
    ('payment_collector(uuid,uuid)',$q$having bool_and((weft.after_access_rights($q$,
$q$having bool_and((c.erased_at is null and weft.after_access_rights($q$),
    ('claim_historic_payment(uuid,uuid,uuid,jsonb)',$q$action_id='core.payment.historic_recorded' for update$q$,
$q$action_id in ('core.payment.historic_recorded','core.payment.balance_confirmed','core.payment.balance_reopened') for update$q$),
    -- A second person who confirms the same amount finds it done, as one who sends the form twice. The
    -- form is as good as one that writes: on the last revision, whose total is known.
    ('claim_historic_payment(uuid,uuid,uuid,jsonb)',$q$    raise exception 'payment conflict';
  end if;
$q$,$q$    raise exception 'payment conflict';
  end if;
  if data->>'kind'='confirmation' and (snapshot->>'editable')::boolean and snapshot->>'total' is not null
    and data->>'revision'=snapshot->>'latest' and data->>'paid'=snapshot->>'net' then
    prior := weft.balance_confirmation((snapshot->>'lineage')::uuid);
    if prior.input->>'paid'=data->>'paid' then return prior.id; end if;
  end if;
$q$),

    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$  saved uuid;
begin$q$,$q$  saved uuid;
  held weft.payment_events;
begin$q$),
    -- The reversal of a confirmation has its own admission. All the rest needs an open balance and a total.
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$(snapshot->>'editable')::boolean
$q$,$q$case when op='withdrawal' then snapshot ? 'withdrawable'
      else (snapshot->>'editable')::boolean and snapshot->>'total' is not null end
$q$),
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$team_effect(p_call,'core.payment.historic_recorded',$q$,
$q$team_effect(p_call,case op when 'confirmation' then 'core.payment.balance_confirmed'
    when 'withdrawal' then 'core.payment.balance_reopened' else 'core.payment.historic_recorded' end,$q$),
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$  if (op in ('receipt','reversal') and data->>'amount'$q$,
$q$  held := weft.balance_confirmation(root);
  if op='confirmation' then
    if data-'{kind,revision,confirmed,paid}'::text[]<>'{}' then raise exception 'invalid movement'; end if;
    if snapshot->>'balance' is null then raise exception 'nothing to verify'; end if;
    amount := weft.balance_amount(root,data->>'paid');
  elsif op='withdrawal' then
    if data-'{kind,revision,confirmed,movement}'::text[]<>'{}' then raise exception 'invalid movement'; end if;
    -- The whole entry, also when it is zero. The balance is again as nobody had confirmed it.
    if (data->>'movement'=held.id::text) is not true then raise exception 'stale payment'; end if;
    amount := held.amount;
  elsif (op in ('receipt','reversal') and data->>'amount'$q$),
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$  amount := (data->>'amount')::numeric;
  if op='receipt' then room := (snapshot->>'total')::numeric-net;
  else$q$,$q$  if op in ('receipt','reversal') then amount := (data->>'amount')::numeric; end if;
  if op in ('confirmation','withdrawal') then room := amount;
  elsif op='receipt' then
    if snapshot->>'balance'='to_verify' then raise exception 'balance to verify'; end if;
    room := (snapshot->>'total')::numeric-net;
  else$q$),
    -- The part that the confirmation added goes only with the confirmation.
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$select least(net,e.amount$q$,
$q$select least(net-coalesce(held.amount,0),e.amount$q$),

    ('payment_view(uuid)',$q$'paidOn',e.input->'paidOn','movement',e.input->'movement','reason',e.input->'reason')
$q$,$q$'paidOn',e.input->'paidOn','movement',e.input->'movement','reason',e.input->'reason')
      || case when e.receipt_id is not null and e.kind in ('receipt','reversal') and e.input->>'paidOn' is null
        then '{"dateNotRecorded":true}'::jsonb else '{}' end
      || case when e.actor is null then '{"authorNotRecorded":true}'::jsonb else '{}' end
      || case when e.kind='confirmation' then jsonb_build_object('paid',e.input->'paid','imported',e.receipt_id is not null) else '{}' end
$q$),
    ('payment_view(uuid)',$q$array(select distinct r.chain_key from weft.sales_revisions r where r.company_id=tenant and r.kind='order'
      and r.quote_id is not null and weft.payment_history_root(r.id)=root order by 1)$q$,$q$weft.payment_orders(root)$q$),
    -- A second order can arrive after the confirmation. It closes the balance, but what a person said by
    -- mistake can still be taken back, by who manages the balance on each of its documents.
    ('payment_view(uuid)',$q$collector := weft.payment_collector(person,latest); end if;
$q$,$q$collector := weft.payment_collector(person,latest);
    elsif weft.balance_state(root)='confirmed' and not exists(select from (select distinct on (r.chain_key) r.id
        from weft.sales_revisions r where r.company_id=tenant and weft.payment_history_root(r.id)=root
        order by r.chain_key,r.revision desc) d where weft.payment_collector(person,d.id) is null)
      then collector := weft.payment_collector(person,latest); end if;
$q$),
    ('payment_view(uuid)',$q$and currencies is null and uncounted is null;$q$,
$q$and currencies is null and uncounted is null and shared is null;$q$),
    -- A confirmed balance is to verify again while the last revision has no known total.
    ('payment_view(uuid)',$q$    || case when tag is not null then$q$,
$q$    || case when historical and weft.balance_state(root) is not null then jsonb_build_object('balance',
      case when total is null and currencies is null then 'to_verify' else weft.balance_state(root) end) else '{}' end
    || case when historical and collector is not null and weft.balance_state(root)='confirmed'
      then '{"withdrawable":true}'::jsonb else '{}' end
    || case when tag is not null then$q$),

    ('receivables(uuid,jsonb)',$q$  ), balance as materialized ($q$,
$q$  ), marks as materialized (
    select e.lineage root,weft.balance_state(e.lineage) state from weft.payment_events e
      where e.company_id=tenant and e.kind in ('unverified','confirmation') group by e.lineage
  ), balance as materialized ($q$),
    ('receivables(uuid,jsonb)',$q$to_char(o.created_at at time zone t.time_zone,'YYYY-MM-DD') as day$q$,
$q$to_char(o.created_at at time zone t.time_zone,'YYYY-MM-DD') as day,null::text state,false quoted$q$),
    ('receivables(uuid,jsonb)',$q$case when m.currencies is null then m.currency end,r.payload#>>'{document,date}'$q$,
$q$case when m.currencies is null then m.currency end,r.payload#>>'{document,date}',
      case when m.state='confirmed' and m.currencies is null and r.payload#>>'{document,money,payableMinor}' is null
        then 'to_verify' else m.state end,m.kind='quote'$q$),
    ('receivables(uuid,jsonb)',$q$select distinct on (m.root) m.*,$q$,$q$select distinct on (m.root) m.*,k.state,$q$),
    -- An imported quote without an order is here only when its balance was declared.
    ('receivables(uuid,jsonb)',$q$from member group by root) s using(root)
        where m.kind='order' order by m.root,m.revision desc,m.id) m$q$,
$q$from member group by root) s using(root)
          left join marks k using(root)
        where m.kind='order' or k.state is not null order by m.root,(m.kind='order') desc,m.revision desc,m.id) m$q$),
    ('receivables(uuid,jsonb)',$q$where b.total>n.net or b.currencies is not null$q$,
$q$where b.total>n.net or b.currencies is not null or b.state='to_verify'$q$),
    ('receivables(uuid,jsonb)',$q$select * from chosen c where after is null or (coalesce(c.due,'infinity'),c.day,c.root)
        >(coalesce((after->>'due')::date,'infinity'),after->>'day',(after->>'root')::uuid)
      order by coalesce(c.due,'infinity'),c.day,c.root limit 51
  )$q$,$q$select * from chosen c where c.state is distinct from 'to_verify' and (after->>'root' is null
        or (coalesce(c.due,'infinity'),c.day,c.root)
          >(coalesce((after->>'due')::date,'infinity'),after->>'day',(after->>'root')::uuid))
      order by coalesce(c.due,'infinity'),c.day,c.root limit 51
  ), doubt as (
    select * from chosen c where c.state='to_verify' and (after#>>'{verify,root}' is null
        or (c.day,c.root)>(after#>>'{verify,day}',(after#>>'{verify,root}')::uuid))
      order by c.day,c.root limit 51
  )$q$),
    ('receivables(uuid,jsonb)',$q$          then jsonb_build_object('sharedLabels',weft.sales_names(p.shared,'1')) else '{}' end
        order by coalesce(p.due,'infinity'),p.day,p.root) from page p),'[]'),
$q$,$q$          then jsonb_build_object('sharedLabels',weft.sales_names(p.shared,'1')) else '{}' end
        || case when p.quoted then '{"quote":true}'::jsonb else '{}' end
        order by coalesce(p.due,'infinity'),p.day,p.root) from page p),'[]'),
    -- No amount due: nobody knows it yet.
    'toVerify',jsonb_build_object('count',(select count(*) from chosen where state='to_verify'),
      'rows',coalesce((select jsonb_agg(jsonb_build_object('root',p.root,'item',p.item,'latest',p.latest,'number',p.number,
        'imported',true,'shared',weft.sales_names(p.shared,'0'),'contact',p.contact,'name',p.name,'total',p.total::text,
        'net',p.net::text,'currency',p.currency,'day',p.day)
        || case when p.label is not null then jsonb_build_object('label',p.label) else '{}' end
        || case when p.untaxed then '{"taxesNotRecorded":true}'::jsonb else '{}' end
        || case when p.currencies is not null then jsonb_build_object('currencies',p.currencies) else '{}' end
        || case when cardinality(weft.sales_names(p.shared,'1'))>0
          then jsonb_build_object('sharedLabels',weft.sales_names(p.shared,'1')) else '{}' end
        || case when p.quoted then '{"quote":true}'::jsonb else '{}' end
        order by p.day,p.root) from doubt p),'[]')),
$q$),
    ('receivables(uuid,jsonb)',$q$from chosen where currencies is null group by currency$q$,
$q$from chosen where currencies is null and state is distinct from 'to_verify' group by currency$q$),

    ('person_request(uuid,text)',
$q$'means',e.input->'means','date',e.input->'paidOn','firstDue',e.input->'firstDue','reason',e.input->'reason')
$q$,
$q$'means',e.input->'means','date',e.input->'paidOn','firstDue',e.input->'firstDue','reason',e.input->'reason')
      || case when e.receipt_id is not null and e.kind in ('receipt','reversal') and e.input->>'paidOn' is null
        then '{"dateNotRecorded":true}'::jsonb else '{}' end
      || case when e.actor is null then '{"authorNotRecorded":true}'::jsonb else '{}' end
      || case when e.kind='confirmation' then jsonb_build_object('paid',e.input->'paid') else '{}' end
$q$)
  ) v(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'Unexpected text in %: %',c.fn,c.was; end if;
    execute replace(body,c.was,c.now);
  end loop;
end $patch$;
