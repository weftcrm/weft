-- SPDX-License-Identifier: AGPL-3.0-only
-- Who still has to pay. A plan can say when its first instalment is due. The others follow on
-- the same day of each month, or on the last day of a shorter one. No row written before
-- changes: a plan without a date has no date, and Weft never works one out from the order.
create function weft.plan_date(value jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if value='null'::jsonb then return true; end if;
  if (jsonb_typeof(value)='string' and value#>>'{}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') is not true then return false; end if;
  return (value#>>'{}')::date between '2000-01-01' and '2099-12-31';
end $$;
revoke all on function weft.plan_date(jsonb) from public;

-- The day of the oldest instalment that the money received after the last plan does not cover.
-- Null without an agreed date, and when the plan is paid but the order has grown since.
create function weft.payment_due(root uuid) returns date
language sql stable set search_path='' as $$
  select case when paid.net<p.amount then ((p.input->>'firstDue')::date
      + make_interval(months=>least(div(greatest(paid.net,0),div(p.amount,p.count)),p.count-1)::integer))::date end
  from (select *,(e.input->>'count')::numeric count from weft.payment_events e
      where e.company_id=weft.require_company() and e.lineage=$1 and e.kind='plan'
      order by e.recorded_at desc,e.id desc limit 1) p,
    lateral (select coalesce(sum(case e.kind when 'receipt' then e.amount when 'reversal' then -e.amount end),0) net
      from weft.payment_events e where e.company_id=p.company_id and e.lineage=$1
        and (e.recorded_at,e.id)>(p.recorded_at,p.id)) paid
$$;
revoke all on function weft.payment_due(uuid) from public;

-- The orders that are still to be paid, among those that the person can open: one row for each
-- balance of weft.payment_view, 50 at a time, the oldest agreed date first and then the orders
-- without a date. The totals count every row that the person can open, in the chosen shop.
create function weft.receivables(shop uuid,after jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  person uuid := weft.require_web_credential();
begin
  return (with recursive member as materialized (
    select r.id,r.kind,r.number,r.revision,r.quote_id,r.payload->>'purpose' purpose,first.id root from weft.sales_revisions r
      left join weft.sales_revisions q on q.company_id=tenant and q.id=r.quote_id
      join weft.sales_revisions first on first.company_id=tenant and first.previous_id is null
        and first.number=coalesce(q.number,r.number)
      where r.company_id=tenant
  ), balance as materialized (
    -- An accepted quote is fixed and the last of its lineage, so its order is the current one.
    select q.lineage root,q.id item,o.id latest,o.number,false imported,null::text[] shared,
      weft.payment_total(o.document) total,o.document#>>'{tax,currency}' as currency,
      to_char(o.created_at at time zone t.time_zone,'YYYY-MM-DD') as day
    from weft.quotes q join weft.companies t on t.id=tenant
      join lateral (select * from weft.order_revisions o where o.company_id=tenant and o.quote_id=q.id
        order by o.revision desc limit 1) o on true
    where q.company_id=tenant
    union all
    select m.root,m.id,m.id,m.number,true,m.shared,(r.payload#>>'{document,money,payableMinor}')::numeric,
      r.payload#>>'{document,money,currency}',r.payload#>>'{document,date}'
    from (select distinct on (m.root) m.*,case when s.numbers[2] is not null then s.numbers end shared
        from member m join (select root,array_agg(distinct number order by number) filter(where quote_id is not null) numbers
          from member where kind='order' group by root) s using(root)
        where m.kind='order' order by m.root,m.revision desc,m.id) m
      join weft.sales_revisions r on r.company_id=tenant and r.id=m.id
  ), unpaid as materialized (
    select b.*,n.net from balance b,lateral (select weft.payment_net(b.root) net) n where b.total>n.net
  ), given as materialized (
    select record_id id from weft.record_shares where company_id=tenant and user_id=person
  ), near as materialized (
    -- What the rights look at in a contact: its shop, whether it is the person's own, a merge, a share.
    select c.id,c.merged_into,c.name,c.site_id,
        row(c.site_id,c.assignee is not distinct from person,c.merged_into is null,g.id)::text look
      from weft.contacts c left join given g on g.id=c.id where c.company_id=tenant
  ), related as (
    select s.record_id record,s.subject_id origin,s.restricted,s.ended_at is null live,n.*
      from weft.record_subjects s join near n on n.id=s.subject_id where s.company_id=tenant and s.kind='sales_revision'
    union
    select r.record,r.origin,r.restricted,r.live,n.* from related r join near n on n.id=r.merged_into
  ), quotes as materialized (
    select q.id,q.lineage root,row(n.look,g.id)::text look from weft.quotes q
      join near n on n.id=q.contact_id left join given g on g.id=q.id where q.company_id=tenant
  ), sales as materialized (
    select m.id,m.root,row(m.purpose,g.id,array_agg(distinct row(r.look,r.restricted,r.live)::text))::text look
      from member m left join related r on r.record=m.id left join given g on g.id=m.id group by m.id,m.root,m.purpose,g.id
  ), rights as materialized (
    -- The rules of the pages decide, once for all the documents that look the same to them.
    -- To resolve the rights of each order takes minutes when there are thousands.
    select k.look,(c.merged_into is null and weft.grant_covers(person,'quote','read','{title,lines}',
        q.id,array[c.site_id],c.assignee)) is true opens
      from (select distinct on (look) id,look from quotes order by look,id) k
      join weft.quotes q on q.company_id=tenant and q.id=k.id
      join weft.contacts c on c.company_id=tenant and c.id=q.contact_id
    union all
    select k.look,exists(select from weft.sales_history(k.id,null))
      from (select distinct on (look) id,look from sales order by look,id) k
  ), readable as materialized (
    select u.*,n.id contact,n.name,array[n.site_id] sites from unpaid u
      join weft.quotes q on q.company_id=tenant and q.id=u.item join near n on n.id=q.contact_id
      where not u.imported and u.root in (select d.root from quotes d join rights r using(look)
        group by d.root having bool_and(r.opens))
    union all
    select u.*,p.contact,p.name,p.sites from unpaid u
      join (select b.record,(array_agg(b.id order by b.buyer desc,b.id))[1] contact,
          (array_agg(b.name order by b.buyer desc,b.id))[1] as name,array_agg(b.site_id) sites
        from (select r.record,r.id,r.name,r.site_id,
              max(weft.sales_buyer(d,o.id,o.name)) buyer
            from related r join near o on o.id=r.origin join weft.sales_revisions d on d.company_id=tenant and d.id=r.record
            where r.merged_into is null group by 1,2,3,4) b group by 1) p on p.record=u.latest
      where u.imported and u.root in (select d.root from sales d join rights r using(look)
        group by d.root having bool_and(r.opens))
  ), chosen as materialized (
    select r.*,weft.payment_due(r.root) due from readable r where shop is null or shop=any(r.sites)
  ), page as (
    select * from chosen c where after is null or (coalesce(c.due,'infinity'),c.day,c.root)
        >(coalesce((after->>'due')::date,'infinity'),after->>'day',(after->>'root')::uuid)
      order by coalesce(c.due,'infinity'),c.day,c.root limit 51
  ) select jsonb_build_object(
    'rows',coalesce((select jsonb_agg(jsonb_build_object('root',p.root,'item',p.item,'latest',p.latest,'number',p.number,
        'imported',p.imported,'shared',p.shared,'contact',p.contact,'name',p.name,'total',p.total::text,'net',p.net::text,
        'currency',p.currency,'day',p.day,'due',p.due,'late',coalesce(p.due<weft.payment_today(p.contact),false),
        'plan',(select (e.input->>'count')::integer from weft.payment_events e where e.company_id=tenant and e.lineage=p.root
          and e.kind='plan' order by e.recorded_at desc,e.id desc limit 1))
        order by coalesce(p.due,'infinity'),p.day,p.root) from page p),'[]'),
    'totals',coalesce((select jsonb_agg(jsonb_build_object('currency',s.currency,'due',s.due::text,'orders',s.orders) order by s.currency)
      from (select currency,sum(total-net) due,count(*) orders from chosen group by currency) s),'[]'),
    'shops',coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name) order by s.name,s.id) from weft.sites s
      where s.company_id=tenant and (s.id=shop and s.id=any(weft.person_sites(person))
        or s.id in (select unnest(sites) from readable))),'[]'),
    -- It says only that the person does not read everything, never which order or shop.
    'partial',weft.grant_covers(person,'quote','read','{title,lines}',null,null,null) is not true
      or exists(select from weft.sites s where s.company_id=tenant and s.id<>all(weft.person_sites(person)))
      or exists(select from weft.record_subjects s join weft.contacts c on c.company_id=tenant and c.id=s.subject_id
        where s.company_id=tenant and s.kind='sales_revision' and s.restricted and s.ended_at is null and c.assignee is distinct from person)));
end $$;
revoke all on function weft.receivables(uuid,jsonb) from public;
grant execute on function weft.receivables(uuid,jsonb) to weft_business;

do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('payment_view(uuid)',$x$'count',e.input->'count',$x$,$x$'count',e.input->'count','firstDue',e.input->'firstDue',$x$),
    -- A new plan always says its date, or that there is none yet.
    ('post_payment(uuid,uuid,uuid,jsonb)',$x$if op='plan' and $x$,$x$if op='plan' and weft.plan_date(data->'firstDue') and $x$),
    ('import_payment(uuid,bytea,text,text,text,jsonb)',$x$then raise exception 'invalid plan'; end if;$x$,
      $x$then raise exception 'invalid plan'; end if;
    if data?'firstDue' and (op='plan' and weft.plan_date(data->'firstDue')) is not true
      then raise exception 'invalid plan'; end if;$x$),
    ('person_request(uuid,text)',$x$'date',e.input->'paidOn',$x$,$x$'date',e.input->'paidOn','firstDue',e.input->'firstDue',$x$)
  ) v(name,needle,replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
