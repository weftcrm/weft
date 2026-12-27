-- SPDX-License-Identifier: AGPL-3.0-only
-- A person cancels an order, with a written reason. The order, its number, the signed papers and
-- the payments stay as they are: one row says that the order is cancelled, and nothing takes it
-- back. The reason is free text, so it is only here. The history reads it from this row.
--
-- As with the notes of 0153, a person with an order is never erased: the order stops the request.
create table weft.order_cancellations (
  company_id uuid not null, id uuid not null default gen_random_uuid(),
  quote_id uuid not null, revision_id uuid not null,
  author uuid not null, reason text not null check (weft.quote_text(reason) and reason=btrim(reason)),
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id,id),
  -- An order is cancelled once.
  unique (company_id,quote_id),
  foreign key (company_id,quote_id) references weft.quotes(company_id,id),
  foreign key (company_id,revision_id) references weft.order_revisions(company_id,id)
);
alter table weft.order_cancellations enable row level security;
alter table weft.order_cancellations force row level security;
create policy tenant on weft.order_cancellations using (company_id=weft.current_company_id())
  with check (company_id=weft.current_company_id());
create trigger orders_fixed before update or delete on weft.order_cancellations
  for each row execute function weft.order_fixed();
create trigger orders_kept before truncate on weft.order_cancellations
  for each statement execute function weft.order_fixed();
create trigger rights_lock before insert or update or delete on weft.order_cancellations
  for each statement execute function weft.rights_write_lock();

create function weft.order_cancelled(p_quote uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.order_cancellations x
    where x.company_id=weft.require_company() and x.quote_id=p_quote)
$$;
revoke all on function weft.order_cancelled(uuid) from public;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.order.cancelled',1,'quote','{}',365,'quote','update','{lines}',true);

-- The after-sales cases of an order. A case names one revision, and the order may have had more.
create function weft.order_cases(p_quote uuid) returns setof weft.after_sales
language sql stable set search_path='' as $$
  select a.* from weft.after_sales a join weft.order_revisions r on r.company_id=a.company_id and r.id=a.order_id
    where a.company_id=weft.require_company() and r.quote_id=p_quote
$$;
revoke all on function weft.order_cases(uuid) from public;

-- The documents of the order that a supplier received, or could have received, with its name.
create function weft.order_supplier_papers(p_quote uuid) returns table(id uuid,name text)
language sql stable set search_path='' as $$
  select d.id,d.options->>'supplier' from weft.plugin_documents d
    where d.company_id=weft.require_company() and d.quote_id=p_quote and d.issued_at is not null and d.options ? 'shopLine'
  union all
  select s.id,s.recipient from weft.quote_shares s
    where s.company_id=weft.require_company() and s.quote_id=p_quote and s.line_id is not null
$$;
revoke all on function weft.order_supplier_papers(uuid) from public;

create function weft.order_suppliers(p_quote uuid) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(distinct p.name order by p.name),'[]') from weft.order_supplier_papers(p_quote) p where p.name is not null
$$;
revoke all on function weft.order_suppliers(uuid) from public;

-- The reminders that wait, a few at any moment. An act that stops them does not read the old messages.
create index web_reminders_waiting on weft.conversation_messages(company_id)
  where delivery_status='queued' and web_appointment is not null;

-- The messages of the order that nobody took for sending yet: the attempt that its letter names, by
-- its key, and the reminder of an appointment. A letter leaves only from a mailbox (0123), so this
-- holds for every channel.
create function weft.order_messages(p_quote uuid) returns setof weft.conversation_messages
language sql stable set search_path='' as $$
  select m.* from weft.conversation_messages m
    where m.company_id=weft.require_company() and m.delivery_status='queued'
      and m.thread_id=(select l.send_thread from weft.quote_letters l
        where l.company_id=weft.require_company() and l.quote_id=p_quote)
      and m.client_key=(select 'quote-letter:'||l.send_call from weft.quote_letters l
        where l.company_id=weft.require_company() and l.quote_id=p_quote)
  union all
  select m.* from weft.conversation_messages m
    where m.company_id=weft.require_company() and m.delivery_status='queued' and m.web_appointment is not null
      and m.direction='outbound' and not m.imported
      and m.web_appointment->>'id' in (select a.id::text from weft.order_cases(p_quote) a)
$$;
revoke all on function weft.order_messages(uuid) from public;

-- A letter leaves only while it still names this attempt, and its order is not cancelled. Whoever
-- hands a message to its transport asks this last. A send closed as not sent, or refused, is named
-- no more: a slow sender that goes on, or an attempt that an older version left in the queue, stops
-- here.
create function weft.letter_ended(m weft.conversation_messages) returns boolean
language sql stable set search_path='' as $$
  select m.client_key is not null and m.client_key like 'quote-letter:%' and not exists(select from weft.quote_letters l
    where l.company_id=m.company_id and 'quote-letter:'||l.send_call=m.client_key and not weft.order_cancelled(l.quote_id))
$$;
revoke all on function weft.letter_ended(weft.conversation_messages) from public;

-- A reminder written before the cancellation of its order. A visit fixed later has its own.
create function weft.order_reminder_ended(m weft.conversation_messages) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.after_sales a
    join weft.order_revisions r on r.company_id=a.company_id and r.id=a.order_id
    join weft.order_cancellations x on x.company_id=r.company_id and x.quote_id=r.quote_id and x.created_at>m.created_at
    where a.company_id=m.company_id and m.web_appointment->>'kind'='after_sales' and a.id=(m.web_appointment->>'id')::uuid)
$$;
revoke all on function weft.order_reminder_ended(weft.conversation_messages) from public;

-- What the cancellation of this order does, in figures. The digest covers all that the page
-- shows and what is behind it: every movement and plan, every case and every supplier document.
-- So a receipt and its reversal, which leave the same balance, are still a change.
create function weft.order_cancel_state(viewer uuid,q weft.quotes) returns jsonb
language plpgsql stable set search_path='' as $$
declare result jsonb; done weft.after_sales; ord weft.order_revisions; behind jsonb;
begin
  select * into ord from weft.order_revisions r where r.company_id=q.company_id and r.quote_id=q.id
    order by r.revision desc limit 1;
  select * into done from weft.order_cases(q.id) a where a.state='delivered' order by a.id limit 1;
  behind:=jsonb_build_array(
    (select jsonb_agg(jsonb_build_array(a.id,a.state,jsonb_array_length(a.history)) order by a.id) from weft.order_cases(q.id) a),
    (select jsonb_agg(e.id order by e.id) from weft.payment_events e where e.company_id=q.company_id and e.lineage=q.lineage),
    (select jsonb_agg(p.id order by p.id) from weft.order_supplier_papers(q.id) p));
  result:=jsonb_build_object('order',ord.id,'net',weft.payment_net(q.lineage)::text,
    'currency',ord.document#>>'{tax,currency}',
    'deliveries',(select count(*) from weft.order_cases(q.id) a where a.kind='delivery' and a.state in ('open','assigned','scheduled')),
    'visits',(select count(*) from weft.order_cases(q.id) a where a.kind='ticket' and a.state='scheduled'),
    'suppliers',weft.order_suppliers(q.id),'delivered',done.id is not null,
    'case',(select done.id from weft.contacts c where c.company_id=q.company_id and c.id=q.contact_id
      and weft.after_access(viewer,c,done.order_id,false,done.site_id)));
  return result||jsonb_build_object('seen',
    encode(sha256(convert_to(jsonb_build_array(result-'case',behind)::text,'UTF8')),'hex'));
end $$;
revoke all on function weft.order_cancel_state(uuid,weft.quotes) from public;

-- Null when this person cannot cancel the order, and when there is none to cancel.
create function weft.order_cancel_view(p_quote uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_full_person(); q weft.quotes;
begin
  if not weft.order_sales_on() or not weft.quote_accept_allowed(p_quote) or weft.order_cancelled(p_quote)
    or not exists(select from weft.order_revisions r where r.company_id=weft.require_company() and r.quote_id=p_quote)
    then return null; end if;
  select * into q from weft.quotes where company_id=weft.require_company() and id=p_quote;
  return weft.order_cancel_state(viewer,q);
end $$;
revoke all on function weft.order_cancel_view(uuid) from public;
grant execute on function weft.order_cancel_view(uuid) to weft_business;

create function weft.order_cancel_refuse(p_problem text) returns void
language plpgsql set search_path='' as $$
begin
  raise exception 'order cancellation refused' using errcode='P3943',detail=p_problem;
end $$;
revoke all on function weft.order_cancel_refuse(text) from public;

-- Locks, in this order: the team, the quote, the cases by id, and then what their triggers stop.
-- Payments, revisions, documents, links and cases take the lock of the team first, so each comes
-- wholly before this, and changes the digest, or wholly after, and finds the order cancelled.
create function weft.order_cancel(p_call uuid,p_quote uuid,p_seen text,p_reason text) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.team_effect(p_call,'core.order.cancelled','quote',p_quote);
  person uuid:=weft.require_web_credential(); q weft.quotes; latest weft.order_revisions; state jsonb;
  a weft.after_sales; fact uuid; op text; target uuid; kept text[];
begin
  -- A signature in progress proves a person for the signature alone.
  perform weft.signing_gate();
  if not weft.order_sales_on() then raise exception 'Sales is off' using errcode='55000'; end if;
  select * into q from weft.quotes where company_id=company and id=p_quote for update;
  if not found or not weft.quote_accept_allowed(p_quote) then
    raise exception 'quote access required' using errcode='42501'; end if;
  select * into latest from weft.order_revisions where company_id=company and quote_id=p_quote
    order by revision desc limit 1;
  if latest.id is null then perform weft.order_cancel_refuse('none'); end if;
  if weft.order_cancelled(p_quote) then perform weft.order_cancel_refuse('cancelled'); end if;
  perform from weft.after_sales x where x.company_id=company
    and x.id in (select o.id from weft.order_cases(p_quote) o) order by x.id for update;
  state:=weft.order_cancel_state(person,q);
  if state->>'delivered'='true' then perform weft.order_cancel_refuse('delivered'); end if;
  if state->>'seen' is distinct from p_seen then perform weft.order_cancel_refuse('changed'); end if;
  insert into weft.order_cancellations(company_id,quote_id,revision_id,author,reason)
    values(company,p_quote,latest.id,person,p_reason);
  -- A message that waits does not leave. One already taken has an unknown result, as always, and
  -- the sender takes it under the lock of the team too.
  update weft.conversation_messages set delivery_status='failed',web_failure='order_cancelled'
    where company_id=company and id in (select m.id from weft.order_messages(p_quote) m);
  -- A delivery that was not made ends. A ticket is of the customer and stays: only its visit goes.
  -- The triggers of the cases stop the reminders and the messages of each appointment.
  for a in select * from weft.order_cases(p_quote) x where x.kind='delivery' and x.state in ('open','assigned','scheduled')
      or x.kind='ticket' and x.state='scheduled' order by x.id loop
    if a.kind='delivery' then op:='cancel'; a.state:='cancelled';
    else op:='unschedule'; a.state:='assigned'; a.appointment:=null; end if;
    a.history:=a.history||jsonb_build_array(jsonb_build_object('state',a.state,'author',person,
      'at',clock_timestamp(),'corrected',false,'reason',p_reason,'assignee',a.assignee,'appointment',a.appointment));
    fact:=gen_random_uuid(); target:=weft.after_contact(a.contact_id);
    perform weft.open_action_attempt(fact,'user',person::text,'web','core.plugin.after_sales.changed',1,'contact',target,'plugin_actions',30);
    update weft.after_sales set state=a.state,history=a.history,appointment=a.appointment
      where company_id=company and id=a.id;
    perform weft.write_action_fact(fact,'succeeded','user',person::text,'web','core.plugin.after_sales.changed',1,'contact',target,
      jsonb_build_object('case',a.id,'operation',op,'state',a.state,'version',jsonb_array_length(a.history)));
    perform weft.close_attempt_row(fact);
  end loop;
  delete from weft.plugin_documents where company_id=company and quote_id=p_quote and issued_at is null;
  with closed as (update weft.quote_shares set revoked_at=clock_timestamp()
    where company_id=company and quote_id=p_quote and revoked_at is null returning asset_id)
  update weft.private_assets set link_hash=null,expires_at=null
    where company_id=company and id in (select asset_id from closed);
  -- No free text: a fact stays for a year and nobody can correct it.
  kept:=array[latest.id::text,latest.number,latest.revision::text,'cancelled',
    state->>'net',state->>'deliveries',state->>'visits'];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;
revoke all on function weft.order_cancel(uuid,uuid,text,text) from public;
grant execute on function weft.order_cancel(uuid,uuid,text,text) to weft_business;

-- A cancelled order takes no new case. A delivery that ended never starts again by the rules of
-- the cases.
create function weft.after_sales_order_open() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if exists(select from weft.order_revisions r join weft.order_cancellations x
      on x.company_id=r.company_id and x.quote_id=r.quote_id
      where r.company_id=new.company_id and r.id=new.order_id) then
    raise exception 'the order is cancelled' using errcode='22023'; end if;
  return new;
end $$;
revoke all on function weft.after_sales_order_open() from public;
create trigger order_open before insert on weft.after_sales
  for each row when (new.order_id is not null) execute function weft.after_sales_order_open();

-- The cancelled orders with money that a person has still to give back, among those that the
-- viewer can open: 50 at a time, the oldest cancellation first, as weft.receivables does for the
-- money to collect. The rights are the same. They are read only for the few orders that hold
-- money. The totals count every such order in the chosen shop, and the shops are all of them.
create function weft.refunds_due(shop uuid,after jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); person uuid:=weft.require_web_credential();
begin
  return (with held as materialized (
    select q.lineage root,q.id item,q.contact_id,x.revision_id latest,x.created_at,n.net
      from weft.order_cancellations x join weft.quotes q on q.company_id=tenant and q.id=x.quote_id,
        lateral (select weft.payment_net(q.lineage) net) n
      where x.company_id=tenant and n.net>0
  ), readable as materialized (
    select h.*,c.name,c.site_id,o.number,o.document#>>'{tax,currency}' as currency from held h
      join weft.contacts c on c.company_id=tenant and c.id=h.contact_id and c.merged_into is null
      join weft.order_revisions o on o.company_id=tenant and o.id=h.latest
      where not exists(select from weft.quotes l
        where l.company_id=tenant and l.lineage=h.root and weft.grant_covers(person,'quote','read','{title,lines}',
          l.id,array[c.site_id],c.assignee) is not true)
  ), chosen as materialized (
    select * from readable r where shop is null or r.site_id=shop
  ), page as (
    select * from chosen c where after is null
        or (c.created_at,c.root)>((after->>'at')::timestamptz,(after->>'root')::uuid)
      order by c.created_at,c.root limit 51
  )
  select jsonb_build_object('rows',coalesce((select jsonb_agg(jsonb_build_object('root',p.root,'item',p.item,
      'latest',p.latest,'number',p.number,'contact',p.contact_id,'name',p.name,'net',p.net::text,'currency',p.currency,
      'at',p.created_at) order by p.created_at,p.root) from page p),'[]'),
    'totals',coalesce((select jsonb_agg(jsonb_build_object('currency',s.currency,'net',s.net::text,'orders',s.orders) order by s.currency)
      from (select currency,sum(net) net,count(*) orders from chosen group by currency) s),'[]'),
    'shops',coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name) order by s.name,s.id) from weft.sites s
      where s.company_id=tenant and s.id in (select r.site_id from readable r)),'[]')));
end $$;
revoke all on function weft.refunds_due(uuid,jsonb) from public;
grant execute on function weft.refunds_due(uuid,jsonb) to weft_business;

-- A letter with an unknown result can still be closed after the cancellation. Everything else about
-- letters and links goes through quote_letter_write, which now refuses.
alter function weft.quote_letter_write(uuid,uuid) rename to quote_letter_allowed;
create function weft.quote_letter_write(p_person uuid,p_quote uuid) returns weft.quotes
language plpgsql stable security definer set search_path='' as $$
declare q weft.quotes:=weft.quote_letter_allowed(p_person,p_quote);
begin
  if weft.order_cancelled(q.id) then
    raise exception 'the order is cancelled' using errcode='P0002'; end if;
  return q;
end $$;
revoke all on function weft.quote_letter_write(uuid,uuid) from public;

-- The list of the quotes says whether the order is cancelled. The new column needs a new function.
do $patch$
declare body text:=pg_get_functiondef('weft.quotes_for(uuid)'::regprocedure); f record;
begin
  for f in select * from (values
    ('revision_of uuid, lineage uuid)','revision_of uuid, lineage uuid, order_cancelled boolean)'),
    ('q.number, q.revision, q.revision_of, q.lineage','q.number, q.revision, q.revision_of, q.lineage, weft.order_cancelled(q.id)')
  ) v(needle,replacement) loop
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in quotes_for: %',f.needle; end if;
    body:=replace(body,f.needle,f.replacement);
  end loop;
  drop function weft.quotes_for(uuid);
  execute body;
end $patch$;
revoke all on function weft.quotes_for(uuid) from public;
grant execute on function weft.quotes_for(uuid) to weft_business,weft_assistant;

-- Every other reader and writer of an order learns the new state in its own function.
do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('order_store()',$x$    if not found then raise exception 'accepted quote required' using errcode = '22023'; end if;$x$,
      $x$    if not found then raise exception 'accepted quote required' using errcode = '22023'; end if;
    if weft.order_cancelled(new.quote_id) then raise exception 'the order is cancelled' using errcode = '22023'; end if;$x$),
    ('order_view(uuid,uuid)',$x$weft.quote_accept_allowed(p_quote)
      and weft.order_sales_on()$x$,$x$weft.quote_accept_allowed(p_quote)
      and weft.order_sales_on() and not weft.order_cancelled(p_quote)$x$),
    ('order_view(uuid,uuid)',$x$jsonb_build_object('canEdit', editable,$x$,$x$jsonb_build_object('canEdit', editable,
      'cancelled',(select pg_catalog.jsonb_build_object('at',x.created_at,'by',weft.person_name_for(person,x.author),'reason',x.reason,
        'suppliers',case when weft.quote_accept_allowed(p_quote) then weft.order_suppliers(p_quote) else '[]' end)
        from weft.order_cancellations x where x.company_id=weft.require_company() and x.quote_id=p_quote),$x$),
    ('orders_for()',$x$where r.company_id=weft.require_company() and c.merged_into is null$x$,
      $x$where r.company_id=weft.require_company() and c.merged_into is null and not weft.order_cancelled(q.id)$x$),
    ('assistant_plugin_sales_rows(uuid,jsonb,text,integer,integer,uuid[])',$x$and (p_ids is null or r.id=any(p_ids))$x$,
      $x$and (p_ids is null or r.id=any(p_ids)) and not weft.order_cancelled(q.id)$x$),
    ('review_line_change(text,uuid,jsonb,jsonb)',$x$    if q.status<>'accepted' or tax is null$x$,
      $x$    if q.status<>'accepted' or weft.order_cancelled(q.id) or tax is null$x$),
    -- A part that nobody will make waits for nobody.
    ('completion_allowed(uuid)',$x$then weft.order_sales_on() and weft.quote_accept_allowed(q.id) end$x$,
      $x$then weft.order_sales_on() and weft.quote_accept_allowed(q.id) and not weft.order_cancelled(q.id) end$x$),
    ('order_production(uuid)',$x$'waiting',coalesce(waiting,'[]')$x$,
      $x$'waiting',case when weft.order_cancelled(p_quote) then '[]' else coalesce(waiting,'[]') end$x$),
    ('shop_view(weft.quotes)',$x$'ended',q.status<>'accepted' or$x$,$x$'ended',q.status<>'accepted' or weft.order_cancelled(q.id) or$x$),
    ('supplier_current(weft.plugin_documents)',$x$and q.status='accepted'$x$,$x$and q.status='accepted' and not weft.order_cancelled(q.id)$x$),
    ('document_context(uuid,weft.quotes,jsonb)',$x$  select * into strict card from weft.plugins p$x$,
      $x$  if weft.order_cancelled(q.id) then raise no_data_found; end if;
  select * into strict card from weft.plugins p$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$  if p_mode in ('list','verify') and (weft.record_web_owner(viewer)$x$,
      $x$  if p_mode in ('list','verify') and not weft.order_cancelled(q.id) and (weft.record_web_owner(viewer)$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$'orderPreview',weft.quote_sales_on() and$x$,
      $x$'orderPreview',weft.quote_sales_on() and not weft.order_cancelled(q.id) and$x$),
    ('quote_share_live(weft.quote_shares)',$x$  if q.status not in ('draft','accepted') then return false; end if;$x$,
      $x$  if q.status not in ('draft','accepted') or weft.order_cancelled(q.id) then return false; end if;$x$),
    -- The letter lets go of an attempt that did not leave. Its message ends with it, if it waits.
    ('quote_letter_release(uuid,uuid)',$x$  update weft.quote_letters
$x$,$x$  update weft.conversation_messages set delivery_status='failed'
   where company_id = p_company and thread_id = letter.send_thread
     and client_key = 'quote-letter:' || letter.send_call and delivery_status = 'queued';
  update weft.quote_letters
$x$),
    -- The last check before a transport. A letter taken before the cancellation stays uncertain.
    ('mail_claim(uuid,jsonb)',$x$and m.delivery_status='queued' and m.mail_parent is not null$x$,
      $x$and m.delivery_status='queued' and m.mail_parent is not null and not weft.letter_ended(m)$x$),
    ('mail_live(uuid,uuid)',$x$and m.delivery_status='uncertain' and weft.mail_allowed(viewer,t)$x$,
      $x$and m.delivery_status='uncertain' and not weft.letter_ended(m) and weft.mail_allowed(viewer,t)$x$),
    -- The key of a proposal is free again, so the same customer can have a new quote.
    ('quote_proposal_key(uuid,uuid,uuid[],jsonb)',$x$if latest.status='cancelled' then return$x$,
      $x$if latest.status='cancelled' or weft.order_cancelled(latest.id) then return$x$),
    -- A case that lost its appointment can get another one, and then its reminders start again for
    -- the new time. What a person had paused, or what has an unknown result, stays paused. The
    -- WhatsApp reminder of the site says one time only, so it starts from nothing: the result of the
    -- old visit stays with the old message, and the new visit has a message of its own.
    ('conversation_after_sales_trigger()',$x$    else
      perform weft.conversation_auto_enroll($x$,$x$    else
      update weft.conversation_messages set delivery_status='failed',web_failure='blocked'
        where company_id=tenant and delivery_status='queued' and id in (select e.web_message
          from weft.conversation_sequence_enrollments e where e.company_id=tenant and e.after_sales_id=new.id);
      update weft.conversation_sequence_enrollments e set state=case when e.paused_before_cancel then 'paused' else 'active' end,
        paused_before_cancel=false,stop_reason=null,web_message=null,web_at=null,web_reason=null,uncertain_step=null,
        last_error=null,current_step=1,enrolled_at=clock_timestamp(),anchor_at=new.appointment,next_due_at=new.appointment,
        revision=gen_random_uuid(),updated_at=clock_timestamp()
        where e.company_id=tenant and e.after_sales_id=new.id and not e.imported and weft.web_reminder_managed(e.sequence_id) is not null
          and (e.state in ('completed','stopped_channel') or e.state='stopped_activity' and e.stop_reason='appointment_unscheduled');
      update weft.conversation_sequence_enrollments set state=case when paused_before_cancel then 'paused' else 'active' end,
        paused_before_cancel=false,stop_reason=null,anchor_at=new.appointment,next_due_at=new.appointment,
        revision=gen_random_uuid(),updated_at=clock_timestamp()
        where company_id=tenant and after_sales_id=new.id and state='stopped_activity' and stop_reason='appointment_unscheduled'
          and trigger_kind='before_appointment' and not imported;
      perform weft.conversation_recalculate_anchor(null,new.id,new.appointment,zone);
      perform weft.conversation_auto_enroll($x$),
    ('conversation_after_sales_trigger()',$x$    perform weft.conversation_stop_anchor(null, new.id, 'appointment_unscheduled');$x$,
      $x$    update weft.conversation_sequence_enrollments set
      paused_before_cancel=(state='paused' and (web_message is null or uncertain_step is null))
      where company_id=tenant and after_sales_id=new.id and state in ('active','paused') and not imported
        and trigger_kind='before_appointment';
    perform weft.conversation_stop_anchor(null, new.id, 'appointment_unscheduled');$x$),
    -- The message of an earlier visit does not count for the new one, whatever its result.
    ('web_reminder_step(uuid,timestamp with time zone)',$x$(delivery_status='failed'$x$,
      $x$(delivery_status='failed' or e.after_sales_id is not null and created_at<e.enrolled_at$x$),
    -- The answer of the gateway can come after the visit is gone, by a cancellation or by hand,
    -- after a new one took its place, or after a person paused the reminder. It is the result of its
    -- own message, and starts nothing again.
    ('web_reminder_send(text,uuid,jsonb)',$x$and web_message=m.id for update$x$,$x$and (web_message=m.id or op='finish') for update$x$),
    ('web_reminder_send(text,uuid,jsonb)',$x$ update weft.conversation_sequence_enrollments set state='completed'$x$,
      $x$ if e.web_message is distinct from ref then return null; end if;
 update weft.conversation_sequence_enrollments set state='completed'$x$),
    ('web_reminder_send(text,uuid,jsonb)',$x$ update weft.conversation_messages set delivery_status='queued',web_attempt=null$x$,
      $x$ if e.web_message is distinct from ref or e.state<>'active' then
 update weft.conversation_messages set delivery_status='failed',web_attempt=null,
 web_failure=case when weft.order_reminder_ended(m) then 'order_cancelled'
 when e.web_message=ref and e.state='paused' then 'limit' else 'blocked' end where company_id=tenant and id=ref;
 -- The scheduler, not a person, paused it for an unknown result, which is now known.
 if e.web_message=ref and e.state='paused' and e.uncertain_step is not null then perform weft.web_reminder_stop(e.id,'limit'); end if;
 return null;
 end if;
 update weft.conversation_messages set delivery_status='queued',web_attempt=null$x$),
    ('quote_letter_close_send(uuid,uuid,uuid,text)',$x$weft.quote_letter_write(person, p_quote)$x$,$x$weft.quote_letter_allowed(person, p_quote)$x$),
    -- Nothing is left to pay. What was received is to give back, and only a return is recorded.
    ('payment_view(uuid)',$x$total := case when current_quote.status='cancelled' then 0$x$,
      $x$total := case when current_quote.status='cancelled' or weft.order_cancelled(current_quote.id) then 0$x$),
    ('payment_view(uuid)',$x$'historical',historical,'today',today$x$,
      $x$'historical',historical,'cancelled',not historical and weft.order_cancelled(current_quote.id),'today',today$x$),
    ('receivables(uuid,jsonb)',$x$    where q.company_id=tenant
    union all$x$,$x$    where q.company_id=tenant
      and not exists(select from weft.order_cancellations x where x.company_id=tenant and x.quote_id=q.id)
    union all$x$),
    ('record_history_for(text,uuid,uuid)',$x$jsonb_build_object('discount',p.d) end order by r.ord)$x$,
      $x$jsonb_build_object('discount',p.d) end||case when r.item->>'action'='core.order.cancelled' and r.item->>'outcome'='succeeded'
          then coalesce((select jsonb_build_object('reason',x.reason) from weft.order_cancellations x
            where x.company_id=weft.require_company() and x.quote_id=p_record),'{}') else '{}' end order by r.ord)$x$),
    ('person_request(uuid,text)',$x$'orderConfirmations',array($x$,$x$'orderCancellations',array(select jsonb_build_object('order',o.number,
      'reason',c.reason,'date',c.created_at)
      from weft.order_cancellations c join weft.order_revisions o on o.company_id=c.company_id and o.id=c.revision_id
      where c.company_id=tenant and c.quote_id=any(quote_ids) order by c.created_at),
    'orderConfirmations',array($x$)
  ) v(name,needle,replacement) loop
    body:=pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
