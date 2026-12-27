-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep the same immutable record and the same action. Imported orders have no native quote or
-- order revision. The first revision of the sale owns the balance, even on a linked quote.
alter table weft.order_cancellations
  alter column quote_id drop not null, alter column revision_id drop not null,
  add column sale_root uuid, add column sale_id uuid,
  add foreign key (company_id,sale_root) references weft.sales_revisions(company_id,id),
  add foreign key (company_id,sale_id) references weft.sales_revisions(company_id,id),
  add unique (company_id,sale_root),
  add check ((quote_id is null)=(revision_id is null) and (sale_root is null)=(sale_id is null)
    and (sale_id is null)<>(quote_id is null));

-- Admission and confirmation use quote rights on every customer, even for an order without
-- a recorded total. Neither implies the right to post a payment or edit an activity.
create function weft.imported_order_contact(viewer uuid,item uuid) returns uuid
language sql stable set search_path='' as $$
  select (array_agg(c.id order by weft.sales_buyer(r,b.id,b.name) desc,c.id))[1]
    from weft.sales_revisions r
    join weft.record_subjects s on s.company_id=r.company_id and s.kind='sales_revision' and s.record_id=r.id
    join weft.contacts b on b.company_id=s.company_id and b.id=s.subject_id
    left join weft.contacts c on c.company_id=b.company_id and c.id=weft.after_contact(b.id)
    where r.company_id=weft.require_company() and r.id=item and r.kind='order'
      and r.payload->>'purpose'='operational' and weft.subjects_visible(viewer,'sales_revision',item)
    having bool_and((c.id is not null and c.erased_at is null
      and weft.grant_covers(viewer,'quote','read','{title,lines}',item,array[c.site_id],c.assignee)
      and weft.grant_covers(viewer,'quote','update','{lines}',item,array[c.site_id],c.assignee)) is true)
$$;
revoke all on function weft.imported_order_contact(uuid,uuid) from public;

-- Patch only the branches that distinguish the two stores. Keep the existing locks, the checks
-- for a completed delivery, the digest, case transitions and audit receipt in one place.
do $patch$
declare f record; body text; prior text;
begin
  for f in select * from (values
    ('order_cases(uuid)',$x$and r.quote_id=p_quote$x$,$x$and r.quote_id=p_quote
  union all
  select a.* from weft.after_sales a join weft.sales_revisions r on r.company_id=a.company_id and r.id=a.order_id
    join weft.sales_revisions current on current.company_id=r.company_id and current.chain_key=r.chain_key
    where a.company_id=weft.require_company() and current.id=p_quote and current.kind='order'$x$),
    ('after_sales_order_open()',$x$r.company_id=new.company_id and r.id=new.order_id)$x$,$x$r.company_id=new.company_id and r.id=new.order_id)
    or exists(select from weft.order_cancellations x where x.company_id=new.company_id
      and x.sale_root=weft.payment_history_root(new.order_id))$x$),
    ('order_reminder_ended(weft.conversation_messages)',$x$a.id=(m.web_appointment->>'id')::uuid)$x$,$x$a.id=(m.web_appointment->>'id')::uuid)
    or exists(select from weft.after_sales a join weft.order_cancellations x on x.company_id=a.company_id
      and x.sale_root=weft.payment_history_root(a.order_id) and x.created_at>m.created_at
      where a.company_id=m.company_id and m.web_appointment->>'kind'='after_sales' and a.id=(m.web_appointment->>'id')::uuid)$x$),
    ('order_cancel_state(uuid,weft.quotes)',$x$  select * into done$x$,$x$  if ord.id is null then
    select r.id,jsonb_build_object('tax',r.payload#>'{document,money}') into ord.id,ord.document
      from weft.sales_revisions r where r.company_id=q.company_id and r.id=q.id;
  end if;
  select * into done$x$),
    ('order_cancel_view(uuid)',$x$q weft.quotes;$x$,$x$q weft.quotes; snapshot jsonb;$x$),
    ('order_cancel_view(uuid)',$x$  if not weft.order_sales_on()$x$,$x$  -- A linked quote is only another view of the balance. Never cancel it, a superseded
  -- revision, or one of several independent orders sharing an indivisible amount.
  if weft.order_sales_on() and exists(select from weft.sales_revisions r where r.company_id=weft.require_company()
      and r.id=p_quote and r.kind='order' and r.payload->>'purpose'='operational') then
    snapshot:=weft.payment_view(p_quote);
    if (snapshot->>'latest'=p_quote::text and snapshot->>'shared' is null
        and not snapshot ?| array['sharedLabels','currencies','currencyWithoutCents']
        and weft.imported_order_contact(viewer,p_quote) is not null
        and not (snapshot->>'cancelled')::boolean) is not true then return null; end if;
    q.company_id:=weft.require_company(); q.id:=p_quote; q.contact_id:=weft.imported_order_contact(viewer,p_quote);
    q.lineage:=(snapshot->>'lineage')::uuid;
    return weft.order_cancel_state(viewer,q)||jsonb_build_object('historical',true,
      'unknown',snapshot->>'total' is null or coalesce(snapshot->>'balance'='to_verify',false));
  end if;
  if not weft.order_sales_on()$x$),
    ('order_cancel(uuid,uuid,text,text)',$x$  select * into q from weft.quotes$x$,$x$  select id,coalesce(number,label),revision into latest.id,latest.number,latest.revision
    from weft.sales_revisions where company_id=company and id=p_quote and kind='order' for update;
  if found then
    state:=weft.order_cancel_view(p_quote);
    if state is null then perform weft.order_cancel_refuse('none'); end if;
  else
  select * into q from weft.quotes$x$),
    ('order_cancel(uuid,uuid,text,text)',$x$  perform from weft.after_sales$x$,$x$  end if;
  perform from weft.after_sales$x$),
    ('order_cancel(uuid,uuid,text,text)',$x$  state:=weft.order_cancel_state(person,q);$x$,$x$  if state is null then
    state:=weft.order_cancel_state(person,q);
  else
    -- A delivery may have changed while we waited for the case locks. Recheck both
    -- eligibility and the digest against the locked cases.
    state:=weft.order_cancel_view(p_quote);
    if state is null then perform weft.order_cancel_refuse('changed'); end if;
  end if;$x$),
    ('order_cancel(uuid,uuid,text,text)',$x$  insert into weft.order_cancellations(company_id,quote_id$x$,$x$  if state ? 'historical' then
    insert into weft.order_cancellations(company_id,sale_root,sale_id,author,reason)
      values(company,weft.payment_history_root(p_quote),p_quote,person,p_reason);
  else
  insert into weft.order_cancellations(company_id,quote_id$x$),
    ('order_cancel(uuid,uuid,text,text)',$x$values(company,p_quote,latest.id,person,p_reason);$x$,$x$values(company,p_quote,latest.id,person,p_reason);
  end if;$x$),
    ('payment_view(uuid)',$x$  shared text[];$x$,$x$  shared text[]; ended jsonb;$x$),
    ('payment_view(uuid)',$x$    today := weft.payment_today(collector);$x$,$x$    select jsonb_build_object('at',x.created_at,'by',weft.person_name_for(person,x.author),
      'reason',x.reason,'suppliers','[]'::jsonb) into ended from weft.order_cancellations x
      where x.company_id=tenant and x.sale_root=root;
    if ended is not null and total is not null then total:=0; end if;
    today := weft.payment_today(collector);$x$),
    ('payment_view(uuid)',$x$'cancelled',not historical$x$,$x$'cancelled',ended is not null or not historical$x$),
    ('payment_view(uuid)',$x$case when historical and weft.balance_state(root) is not null$x$,$x$case when ended is not null then jsonb_build_object('cancellation',ended,
        'unknown',total is null or coalesce(weft.balance_state(root)='to_verify',false))
      when historical and weft.balance_state(root) is not null$x$),
    ('payment_view(uuid)',$x$case when historical and collector is not null$x$,$x$case when ended is null and historical and collector is not null$x$),
    ('receivables(uuid,jsonb)',$x$and r.id=m.id
  ), unpaid$x$,$x$and r.id=m.id
      where not exists(select from weft.order_cancellations x where x.company_id=tenant and x.sale_root=m.root)
  ), unpaid$x$),
    ('refunds_due(uuid,jsonb)',$x$  ), chosen as materialized ($x$,$x$    union all
    select x.sale_root,r.id,c.id,r.id,x.created_at,weft.payment_net(x.sale_root),c.name,c.site_id,
      coalesce(r.number,r.label),v.data->>'currency'
    from weft.order_cancellations x join weft.sales_revisions r on r.company_id=x.company_id and r.id=x.sale_id
      cross join lateral (select weft.payment_view(r.id) data) v
      join weft.contacts c on c.company_id=tenant and c.id=weft.after_contact(
        (select s.subject_id from weft.record_subjects s join weft.contacts b on b.company_id=s.company_id and b.id=s.subject_id
          where s.company_id=tenant and s.kind='sales_revision' and s.record_id=r.id
          order by weft.sales_buyer(r,b.id,b.name) desc,b.id limit 1))
    where x.company_id=tenant and weft.payment_net(x.sale_root)>0 and v.data->>'currency' is not null
  ), chosen as materialized ($x$),
    ('refunds_due(uuid,jsonb)',$x$'at',p.created_at) order by$x$,$x$'at',p.created_at)||case when p.item=p.latest then '{"imported":true}'::jsonb else '{}' end order by$x$),
    ('person_request(uuid,text)',$x$'orderCancellations',array(select jsonb_build_object('order',o.number,$x$,$x$'orderCancellations',array(select jsonb_build_object('order',coalesce(o.number,r.number,r.label),$x$),
    ('person_request(uuid,text)',$x$from weft.order_cancellations c join weft.order_revisions o on o.company_id=c.company_id and o.id=c.revision_id
      where c.company_id=tenant and c.quote_id=any(quote_ids)$x$,$x$from weft.order_cancellations c left join weft.order_revisions o on o.company_id=c.company_id and o.id=c.revision_id
      left join weft.sales_revisions r on r.company_id=c.company_id and r.id=c.sale_id
      where c.company_id=tenant and (c.quote_id=any(quote_ids) or c.sale_id=any(historical))$x$),
    ('audit_admitted_s19(text,text,text,integer,text,uuid)',$x$      if registered.grant_operation = 'create' then$x$,$x$      if p_action_id='core.order.cancelled' and exists(select from weft.sales_revisions r
          where r.company_id=weft.require_company() and r.id=p_target_id and r.kind='order') then
        -- Only this action admits an imported target. The write checks all subjects again.
        select array[c.site_id],c.assignee into target_sites,target_assignee from weft.contacts c
          where c.company_id=weft.require_company() and c.id=weft.imported_order_contact(person,p_target_id);
      elsif registered.grant_operation = 'create' then$x$),
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$x$least(net-coalesce(held.amount,0),$x$,$x$least(case when snapshot->>'cancelled'='true' then net else net-coalesce(held.amount,0) end,$x$),
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$x$and e.kind='receipt'$x$,$x$and (e.kind='receipt' or (snapshot->>'cancelled'='true' and e.id=held.id))$x$),
    ('record_history_for(text,uuid,uuid)',$x$and x.quote_id=p_record$x$,$x$and (x.quote_id=p_record or x.sale_id=p_record)$x$),
    ('history_record_fields(uuid,text,uuid,boolean)',$x$when 'quote' then (select$x$,$x$when 'quote' then case when exists(
        select from weft.order_cancellations x where x.company_id=weft.require_company() and x.sale_id=p_id)
      -- The nested case matters: beside the search, the planner reads the payments of every quote first.
      then case when p_person=weft.require_full_person() and weft.payment_view(p_id) is not null
        then array['title','lines'] end else (select$x$),
    ('history_record_fields(uuid,text,uuid,boolean)',$x$where q.id = p_id and (p_merged or c.merged_into is null))$x$,$x$where q.id = p_id and (p_merged or c.merged_into is null)) end$x$)
  ) v(name,needle,replacement) loop
    if prior is distinct from f.name then
      if prior is not null then execute body; end if;
      prior:=f.name;
      body:=pg_get_functiondef(('weft.'||f.name)::regprocedure);
    end if;
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    body:=replace(body,f.needle,f.replacement);
  end loop;
  execute body;
end $patch$;
