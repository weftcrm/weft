-- SPDX-License-Identifier: AGPL-3.0-only
-- An imported order can take payments. They go on the row that already holds its imported
-- movements: the first revision of its imported quote or, without a quote, of the order. So
-- every revision, and the quote, read the same balance. A new payment or reversal says how and
-- on which day the money moved. No row written before changes.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team) values
  ('core.payment.historic_recorded',1,'contact','{}',365,'contact','update','{activities}',true);

create function weft.payment_today(contact uuid) returns date
language sql stable set search_path='' as $$
  select (clock_timestamp() at time zone coalesce(s.time_zone,t.time_zone))::date from weft.contacts c
    join weft.sites s on s.company_id=c.company_id and s.id=c.site_id join weft.companies t on t.id=c.company_id
    where c.company_id=weft.require_company() and c.id=$1
$$;
revoke all on function weft.payment_today(uuid) from public;

-- The ledger never changes, so an entry holds only values from closed lists: free text could
-- name a person whom nobody could erase from it any more.
create function weft.payment_entry(data jsonb,today date,more text[]) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if (data->>'means' in ('cash','card','transfer','cheque','financing')
    and data->>'paidOn' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    and data-('{kind,revision,amount,confirmed,means,paidOn}'||more)='{}'::jsonb) is not true then return false; end if;
  return (data->>'paidOn')::date between '2020-01-01' and today;
end $$;
revoke all on function weft.payment_entry(jsonb,date,text[]) from public;

-- The document of an imported order names its buyer only as printed text, and the name of a contact
-- can be corrected. So the link of a contact that had the printed name says it: it stays the buyer.
alter table weft.record_subjects add column buyer boolean not null default false;

create function weft.sales_buyer_kept() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  update weft.record_subjects s set buyer=true from weft.sales_revisions r
    where s.company_id=new.company_id and s.subject_id=new.id and s.kind='sales_revision' and not s.buyer
      and r.company_id=s.company_id and r.id=s.record_id
      and lower(btrim(old.name))=lower(btrim(r.payload#>>'{document,contact}'));
  return null;
end $$;
revoke all on function weft.sales_buyer_kept() from public;
create trigger sales_buyer_kept after update of name on weft.contacts for each row
  when (old.name is distinct from new.name and new.erased_at is null) execute function weft.sales_buyer_kept();

-- 2 for the contact that has the printed name, 1 for one that had it, on any revision of the
-- same number, and 0 for the others.
create function weft.sales_buyer(r weft.sales_revisions,contact uuid,name text) returns integer
language sql stable set search_path='' as $$
  select case when lower(btrim($3))=lower(btrim(r.payload#>>'{document,contact}')) then 2
    when exists(select from weft.record_subjects s join weft.sales_revisions x on x.company_id=s.company_id and x.id=s.record_id
        join weft.contacts c on c.company_id=s.company_id and c.id=s.subject_id and c.erased_at is null
      where s.company_id=r.company_id and s.subject_id=$2 and s.kind='sales_revision' and s.buyer and x.number=r.number) then 1
    else 0 end
$$;
revoke all on function weft.sales_buyer(weft.sales_revisions,uuid,text) from public;

-- The contact whose history names a payment on this imported order: the buyer that the document
-- prints, otherwise the first one. Null when the person may not record it. Every contact of the
-- order must admit the person, as for its after-sales cases, and as a quote that they may change.
create function weft.payment_collector(person uuid,item uuid) returns uuid
language sql stable set search_path='' as $$
  with people as (
    select weft.after_contact(o.id) live,
      max(weft.sales_buyer(r,o.id,o.name)) buyer
    from weft.sales_revisions r
      join weft.record_subjects s on s.company_id=r.company_id and s.kind='sales_revision' and s.record_id=r.id
      join weft.contacts o on o.company_id=s.company_id and o.id=s.subject_id
    where r.company_id=weft.require_company() and r.id=$2 and weft.quote_sales_on()
      and r.payload#>>'{document,money,payableMinor}' is not null group by 1
  )
  select (array_agg(c.id order by p.buyer desc,c.id))[1] from people p
    left join weft.contacts c on c.company_id=weft.require_company() and c.id=p.live
    having bool_and((weft.after_access_rights($1,c,$2,true,c.site_id)
      and weft.grant_covers($1,'quote','update','{lines}',$2,array[c.site_id],c.assignee)) is true)
$$;
revoke all on function weft.payment_collector(uuid,uuid) from public;

create function weft.claim_historic_payment(p_call uuid,item uuid,request uuid,data jsonb) returns uuid
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  person uuid := weft.require_web_credential();
  prior weft.payment_events%rowtype;
  attempt weft.action_attempts%rowtype;
  snapshot jsonb;
begin
  select * into strict attempt from weft.action_attempts where company_id=tenant and id=p_call
    and actor_name=person::text and state='pending' and payment_request is null
    and action_id='core.payment.historic_recorded' for update;
  perform weft.match_attempt(attempt);
  perform weft.lock_team(tenant);
  snapshot := weft.payment_view(item);
  if (snapshot->>'historical')::boolean is not true then raise exception 'payment denied' using errcode='42501'; end if;
  select * into prior from weft.payment_events where company_id=tenant and request_id=request;
  if found then
    if prior.actor=person and prior.input=data and prior.lineage::text=snapshot->>'lineage' then return prior.id; end if;
    raise exception 'payment conflict';
  end if;
  if exists(select from weft.action_attempts where company_id=tenant and state='pending' and payment_request=request)
    then raise exception 'payment pending' using errcode='P7901'; end if;
  update weft.action_attempts set payment_request=request where id=p_call;
  return null;
end $$;

create function weft.post_historic_payment(p_call uuid,item uuid,request uuid,data jsonb) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  person uuid := weft.require_web_credential();
  snapshot jsonb;
  op text := data->>'kind';
  root uuid;
  amount numeric;
  net numeric;
  room numeric;
  saved uuid;
begin
  -- Every writer of the ledger takes this lock, so the balance read here is still true below.
  perform weft.lock_team(tenant);
  snapshot := weft.payment_view(item);
  if ((snapshot->>'historical')::boolean and (snapshot->>'editable')::boolean
    and data->'confirmed'='true'::jsonb and octet_length(data::text)<=2048) is not true then
    raise exception 'payment denied' using errcode='42501'; end if;
  perform weft.team_effect(p_call,'core.payment.historic_recorded','contact',(snapshot->>'contact')::uuid);
  if not exists(select from weft.action_attempts where id=p_call and payment_request=request)
    then raise exception 'unclaimed payment'; end if;
  if data->>'revision' is distinct from snapshot->>'latest' then raise exception 'stale payment'; end if;
  root := (snapshot->>'lineage')::uuid;
  net := (snapshot->>'net')::numeric;
  if (op in ('receipt','reversal') and data->>'amount' ~ '^[1-9][0-9]{0,29}$' and weft.payment_entry(data,
    (snapshot->>'today')::date,case op when 'reversal' then '{movement,reason}'::text[] else '{}' end)) is not true
    then raise exception 'invalid movement'; end if;
  amount := (data->>'amount')::numeric;
  if op='receipt' then room := (snapshot->>'total')::numeric-net;
  else
    if (data->>'reason' in ('mistake','refund','uncleared')) is not true then raise exception 'invalid reason'; end if;
    -- What is left of the payment, and never more than what is left of all of them: an imported
    -- reversal names no payment.
    select least(net,e.amount-coalesce((select sum(b.amount) from weft.payment_events b where b.company_id=tenant
        and b.lineage=root and b.kind='reversal' and b.input->>'movement'=e.id::text),0)) into room
      from weft.payment_events e where e.company_id=tenant and e.lineage=root and e.kind='receipt'
        and e.id::text=data->>'movement';
  end if;
  if (amount<=room) is not true then raise exception 'payment exceeds balance'; end if;
  perform weft.disk_admits('upload');
  insert into weft.payment_events(company_id,request_id,actor,lineage,revision_id,kind,amount,input)
    values(tenant,request,person,root,(snapshot->>'latest')::uuid,op,amount,data) returning id into saved;
  update weft.team_effects set previous=array[op,snapshot->>'latest'] where id=p_call;
  return array[saved::text,op,snapshot->>'latest'];
end $$;
revoke all on function weft.claim_historic_payment(uuid,uuid,uuid,jsonb),
  weft.post_historic_payment(uuid,uuid,uuid,jsonb) from public;
grant execute on function weft.claim_historic_payment(uuid,uuid,uuid,jsonb),
  weft.post_historic_payment(uuid,uuid,uuid,jsonb) to weft_business;

do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('payment_view(uuid)','  label text;','  label text;
  today date;
  collector uuid;
  shared text[];'),
    ('payment_view(uuid)',$x$    label := source->>'number';$x$,$x$    label := source->>'number';
    today := weft.payment_today(current_quote.contact_id);$x$),
    -- Orders that share an imported quote share its movements, but the total is that of one order.
    ('payment_view(uuid)',$x$order by (kind='order') desc, revision desc,id limit 1;$x$,
      $x$order by (kind='order') desc, revision desc,id limit 1;
    shared := array(select distinct r.number from weft.sales_revisions r where r.company_id=tenant and r.kind='order'
      and r.quote_id is not null and weft.payment_history_root(r.id)=root order by 1);
    if cardinality(shared)<2 then shared := null; collector := weft.payment_collector(person,latest); end if;
    editable := collector is not null;
    today := weft.payment_today(collector);$x$),
    ('payment_view(uuid)',$x$'historical',historical,$x$,
      $x$'historical',historical,'today',today,'contact',collector,'shared',shared,$x$),
    ('payment_view(uuid)',$x$'date',e.recorded_at)$x$,$x$'date',e.recorded_at,'means',e.input->'means',
      'paidOn',e.input->'paidOn','movement',e.input->'movement','reason',e.input->'reason')$x$),
    ('post_payment(uuid,uuid,uuid,jsonb)',$x$      amount := (data->>'amount')::numeric;$x$,
      $x$      if weft.payment_entry(data,(snapshot->>'today')::date,'{account}') is not true then
        raise exception 'invalid movement'; end if;
      amount := (data->>'amount')::numeric;$x$),
    ('person_request(uuid,text)',$x$'kind',e.kind,'amount',e.amount::text)$x$,
      $x$'kind',e.kind,'amount',e.amount::text,
      'means',e.input->'means','date',e.input->'paidOn','reason',e.input->'reason')$x$)
  ) v(name,needle,replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
