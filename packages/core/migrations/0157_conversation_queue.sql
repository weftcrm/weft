-- SPDX-License-Identifier: AGPL-3.0-only
-- Conversations as a queue: who has waited longest is first, and a message that did not leave
-- waits like a customer. The times come from the messages alone, by one rule for today's
-- messages and for those from before. The list shows no text until a person asks for it.

alter table weft.conversation_threads
  -- The first message of the customer that nobody answered. Null: the customer does not wait.
  add column queue_customer_since timestamptz,
  -- The first message to the customer that did not leave after the last one that did.
  add column queue_unsent_since timestamptz,
  -- "No reply needed": what came before does not wait any more. Without a person it is the
  -- line drawn by this migration under old failures.
  add column queue_cleared_at timestamptz,
  add column queue_cleared_by uuid references weft_auth.users(id),
  add constraint conversation_threads_cleared check(queue_cleared_by is null or queue_cleared_at is not null);
-- The list of the others: the open ones, or the archived and closed ones, from the newest.
create index conversation_threads_recent on weft.conversation_threads(company_id,(state='open'),last_message_at desc,id);
create index conversation_threads_queue on weft.conversation_threads(company_id)
  where state='open' and (queue_customer_since is not null or queue_unsent_since is not null);

-- An answer is a message that a person wrote and that left, or may have left. A reminder or a
-- step of a sequence answers nobody. A STOP asks for no answer; what the customer writes after
-- it does. A message that the customer changed after the answer waits from the change. The
-- history of another program never waits.
create function weft.conversation_queue_times(tenant uuid,thread uuid,cleared timestamptz,out customer timestamptz,out unsent timestamptz)
language sql stable set search_path='' as $$
  with m as materialized (
    select x.direction,x.delivery_status,x.created_at,least(x.sent_at,x.created_at) as shown,
      case when x.wa_changed is not null and not x.wa_removed and to_timestamp(x.wa_changed)<=now()+interval '1 minute'
        then greatest(x.created_at,to_timestamp(x.wa_changed)) else x.created_at end as arrived,
      x.direction='inbound' and c.kind='whatsapp_web' and upper(btrim(x.body))='STOP' as stop,
      x.web_enrollment is not null or x.web_appointment is not null or coalesce(x.client_key like 'seq:%',false) as automatic
    from weft.conversation_messages x join weft.conversation_channels c on c.company_id=x.company_id and c.id=x.channel_id
    where x.company_id=tenant and x.thread_id=thread and not x.imported
  ), edge as (
    select greatest(cleared,max(created_at),'-infinity') as at from m
      where stop or direction='outbound' and not automatic and delivery_status in('uncertain','sent','delivered','read')
  )
  select min(case when m.created_at>edge.at then m.shown else m.arrived end)
      filter(where m.direction='inbound' and not m.stop and m.arrived>edge.at),
    min(m.created_at) filter(where m.direction='outbound' and m.delivery_status in('failed','queued') and m.created_at>edge.at)
  from m cross join edge
$$;

create function weft.conversation_queue_refresh(tenant uuid,thread uuid) returns void
language sql set search_path='' as $$
  update weft.conversation_threads t set queue_customer_since=q.customer,queue_unsent_since=q.unsent
    from weft.conversation_threads old cross join lateral weft.conversation_queue_times(tenant,old.id,old.queue_cleared_at) q
    where old.company_id=tenant and old.id=thread and t.company_id=tenant and t.id=thread
      and (t.queue_customer_since,t.queue_unsent_since) is distinct from (q.customer,q.unsent)
      -- An erased contact is closed to every change (0124), and its conversations go away with it.
      and not exists(select from weft.contacts c where c.company_id=tenant and c.id=t.contact_id and c.erased_at is not null)
$$;

-- Every write of a message holds the lock of the team (rights_write_lock), so two messages
-- never compute the same conversation together.
create function weft.conversation_queue_message() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op<>'INSERT' and not old.imported then perform weft.conversation_queue_refresh(old.company_id,old.thread_id); end if;
  if tg_op='INSERT' and not new.imported or tg_op='UPDATE' and new.thread_id<>old.thread_id then
    perform weft.conversation_queue_refresh(new.company_id,new.thread_id);
  end if;
  return null;
end $$;
create trigger conversation_queue_message
  after insert or delete or update of delivery_status,thread_id,body,wa_changed,wa_removed on weft.conversation_messages
  for each row execute function weft.conversation_queue_message();

-- The conversations of today. Whoever waits today keeps the time of the first message without an
-- answer. A failure that nobody saw enters when it is of the last week; an older one would jump
-- to the top on the day of the update, so the line is drawn under it.
alter table weft.conversation_threads no force row level security;
alter table weft.conversation_messages no force row level security;
alter table weft.conversation_channels no force row level security;
alter table weft.contacts no force row level security;
with times as materialized (
  select t.company_id,t.id,q.customer,q.unsent,
    not t.awaiting_reply and coalesce(q.unsent<now()-interval '7 days',true) as old
  from weft.conversation_threads t cross join lateral weft.conversation_queue_times(t.company_id,t.id,null) q
  where (q.customer is not null or q.unsent is not null)
    and not exists(select from weft.contacts c where c.company_id=t.company_id and c.id=t.contact_id and c.erased_at is not null)
)
update weft.conversation_threads t set
    queue_customer_since=case when not q.old then q.customer end,
    queue_unsent_since=case when not q.old then q.unsent end,
    queue_cleared_at=case when q.old then now() end
  from times q where t.company_id=q.company_id and t.id=q.id;
alter table weft.contacts force row level security;
alter table weft.conversation_channels force row level security;
alter table weft.conversation_messages force row level security;
alter table weft.conversation_threads force row level security;

-- Whether the list of a person shows the text of the last message. No row: it does not.
create table weft.conversation_choices(
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid() primary key,
  person uuid not null references weft_auth.users(id),
  show_text boolean not null default false,
  updated_at timestamptz not null default statement_timestamp(),
  unique(company_id,id),
  unique(company_id,person)
);
alter table weft.conversation_choices enable row level security;
alter table weft.conversation_choices force row level security;
create policy conversation_choices_company on weft.conversation_choices
  using(company_id=weft.current_company_id()) with check(company_id=weft.current_company_id());

-- Each person chooses for their own list, never for the list of another.
create function weft.conversation_text_set(p_show boolean) returns void
language plpgsql security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
begin
  if p_show is null then raise exception 'missing choice' using errcode='22023'; end if;
  insert into weft.conversation_choices(company_id,person,show_text) values(company,viewer,p_show)
    on conflict(company_id,person) do update set show_text=excluded.show_text,updated_at=statement_timestamp();
end $$;

-- Whoever may answer the conversation, by the rules of the reply: the holder on a shared line,
-- the operator of a mailbox, and elsewhere whoever may write the notes of the contact. An
-- archived conversation keeps the same rule, because a reply to it is accepted too.
create function weft.conversation_may_answer(viewer uuid,t weft.conversation_threads) returns boolean
language plpgsql stable set search_path='' as $$
declare q weft.conversation_queues;
begin
  if weft.conversation_thread_visible(viewer,t) is not true then return false; end if;
  select * into q from weft.conversation_queues where company_id=t.company_id and channel_id=t.channel_id;
  if found then return coalesce(weft.queue_holder(t,q)=viewer,false); end if;
  if exists(select from weft.mailboxes where company_id=t.company_id and channel_id=t.channel_id) then return true; end if;
  if t.contact_id is null then
    return exists(select from weft.person_bundles(viewer) b where b.resource='contact' and b.operation='update' and 'notes'=any(b.fields));
  end if;
  return exists(select from weft.contacts c where c.company_id=t.company_id and c.id=weft.conversation_contact(t.contact_id)
    and weft.grant_covers(viewer,'contact','update','{notes}',c.id,array[c.site_id],c.assignee));
end $$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  select 'core.conversations.'||event,1,'user','{}',365,'user','read','{name}',false
    from unnest(array['queue.cleared','queue.restored']) event;

-- "No reply needed", and back, on an open conversation. Returns false when there is nothing to
-- change: the conversation does not wait, or somebody wrote after the choice.
create function weft.conversation_queue_clear(p_thread uuid,p_undo boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); t weft.conversation_threads;
begin
  perform weft.lock_team(company);
  select * into t from weft.conversation_threads where company_id=company and id=p_thread for update;
  if not found or t.state<>'open' or weft.conversation_may_answer(viewer,t) is not true then raise exception 'denied' using errcode='42501'; end if;
  if p_undo then
    if t.queue_cleared_by is null or exists(select from weft.conversation_messages m where m.company_id=company
      and m.thread_id=t.id and not m.imported and m.created_at>t.queue_cleared_at)
      or t.queue_customer_since is not null then return false; end if;
    update weft.conversation_threads set queue_cleared_at=null,queue_cleared_by=null where company_id=company and id=t.id;
    perform weft.conversation_queue_refresh(company,t.id);
    -- The time without an answer (S94) runs again only when a customer waits.
    update weft.conversation_threads set awaiting_reply=true
      where company_id=company and id=t.id and queue_customer_since is not null;
  else
    if t.queue_customer_since is null and t.queue_unsent_since is null then return false; end if;
    update weft.conversation_threads set queue_cleared_at=clock_timestamp(),queue_cleared_by=viewer,awaiting_reply=false
      where company_id=company and id=t.id;
    perform weft.conversation_queue_refresh(company,t.id);
  end if;
  perform weft.mail_audit(case when p_undo then 'queue.restored' else 'queue.cleared' end,t.id);
  return true;
end $$;

-- Whether this person asked not to receive messages, on this channel's own list.
create function weft.conversation_opposed(t weft.conversation_threads) returns boolean
language sql stable set search_path='' as $$
  select t.wa_peer is not null and weft.wa_opposed(t.company_id,t.wa_peer) or exists(select from weft.mail_oppositions o
    where o.company_id=t.company_id and o.address=weft.mail_suppression_key(t.company_id,t.peer_address))
$$;

-- What the list may say of one conversation. 'open': the person opens it today. 'row': the
-- person reads the name and the notes of this customer but does not follow them, so the list
-- says only that the customer waits, and the conversation stays closed. Null: nothing at all,
-- not even in a number.
create function weft.conversation_row_access(viewer uuid,t weft.conversation_threads) returns text
language plpgsql stable set search_path='' as $$
begin
  if weft.conversation_thread_visible(viewer,t) then return 'open'; end if;
  if viewer is null or t.state<>'open' or t.contact_id is null or t.web_conflict or t.queue_customer_since is null then return null; end if;
  -- A line or a mailbox that is off shows nothing to anybody.
  if not exists(select from weft.conversation_queues q join weft.wa_lines l on l.company_id=q.company_id and l.channel_id=q.channel_id
      where q.company_id=t.company_id and q.channel_id=t.channel_id and t.wa_peer is not null and weft.wa_active(l.account))
    and not (weft.mail_enabled() and exists(select from weft.mailboxes b where b.company_id=t.company_id and b.channel_id=t.channel_id))
    then return null; end if;
  if exists(select from weft.contacts c where c.company_id=t.company_id and c.id=weft.web_thread_contact(t)
    and c.site_id=any(weft.person_sites(viewer))
    and array['name','notes']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)) then return 'row'; end if;
  return null;
end $$;

-- The search of the list, by the person who writes: the name, and the address or the number that
-- the viewer reads. What the viewer does not read never decides whether a row is there.
create function weft.conversation_search_match(viewer uuid,t weft.conversation_threads,wanted text,digits text) returns boolean
language sql stable set search_path='' as $$
  select case when t.contact_id is null then
    strpos(lower(coalesce(t.peer_name,'')),wanted)>0 or strpos(lower(coalesce(t.peer_address,'')),wanted)>0
      or coalesce(strpos(regexp_replace(t.peer_phone,'[^0-9]','','g'),digits)>0,false)
  else exists(select from weft.contacts c
    -- What the search finds comes first. The rights are asked only for those few contacts.
    cross join lateral (select array(select a.kind::text from weft.contact_channels a where a.company_id=c.company_id and a.contact_id=c.id
        and (strpos(lower(a.value),wanted)>0 or a.kind='phone' and coalesce(strpos(regexp_replace(a.value,'[^0-9]','','g'),digits)>0,false)))
      ||case when strpos(lower(c.name),wanted)>0 then array['name'] else '{}' end as fields offset 0) hit
    where c.company_id=t.company_id and c.id=weft.web_thread_contact(t)
      and case when hit.fields='{}' then false else hit.fields&&weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee) end)
  end
$$;

-- The list of a person, 50 at a time and one more: first the queue from the longest wait, then
-- the others from the newest. waiting and first describe the whole queue of this person with the
-- same filters. Text and subject leave the database only when the person asked for them, and
-- only where the same person may open that message.
create function weft.conversation_queue_list(p_kind text,p_line_key text,p_search text,p_archived boolean,p_offset integer)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  with_text boolean:=coalesce((select c.show_text from weft.conversation_choices c where c.company_id=company and c.person=viewer),false);
  wanted text:=nullif(lower(btrim(p_search)),'');
  digits text:=regexp_replace(coalesce(p_search,''),'[^0-9]','','g');
  skip integer:=greatest(0,coalesce(p_offset,0));
  waiting integer;
  first timestamptz;
  picked jsonb;
  rest jsonb:='[]';
begin
  if not weft.conversations_enabled() then return null; end if;
  if length(p_search)>200 then raise exception 'search too long' using errcode='22023'; end if;
  if digits!~'^[0-9]{4,}$' then digits:=null; end if;
  if p_archived then
    waiting:=0; picked:='[]';
  else
    with q as materialized (
      select t.id,s.access,
        case when s.access='open' then least(t.queue_customer_since,t.queue_unsent_since) else t.queue_customer_since end as since
      from weft.conversation_threads t
      join weft.conversation_channels ch on ch.company_id=company and ch.id=t.channel_id
      cross join lateral (select weft.conversation_row_access(viewer,t) as access offset 0) s
      where t.company_id=company and t.state='open' and (t.queue_customer_since is not null or t.queue_unsent_since is not null)
        and (p_kind is null or ch.kind=p_kind) and (p_line_key is null or ch.line_key=p_line_key)
        and (wanted is null or weft.conversation_search_match(viewer,t,wanted,digits)) and s.access is not null
    )
    select count(*),min(q.since),
      coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'access',p.access,'since',p.since) order by p.since,p.id)
        from (select * from q order by q.since,q.id limit 51 offset skip) p),'[]')
      into waiting,first,picked from q;
  end if;
  if jsonb_array_length(picked)<51 then
    select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'access','open') order by p.last_message_at desc,p.id),'[]') into rest from (
      select t.id,t.last_message_at from weft.conversation_threads t
      join weft.conversation_channels ch on ch.company_id=company and ch.id=t.channel_id
      -- In the order of the index, so the rights are asked only until the page is full.
      where t.company_id=company and (t.state='open')=not coalesce(p_archived,false)
        and (t.state<>'open' or t.queue_customer_since is null and t.queue_unsent_since is null)
        and (p_kind is null or ch.kind=p_kind) and (p_line_key is null or ch.line_key=p_line_key)
        and (wanted is null or weft.conversation_search_match(viewer,t,wanted,digits))
        -- A conversation without a message has nothing to show.
        and exists(select from weft.conversation_messages m where m.company_id=company and m.thread_id=t.id)
        and weft.conversation_thread_visible(viewer,t)
      order by t.last_message_at desc,t.id limit 51-jsonb_array_length(picked) offset greatest(0,skip-waiting)) p;
  end if;
  return jsonb_build_object('now',now(),'timeZone',(select z.time_zone from weft.companies z where z.id=company),'showText',with_text,'waiting',waiting,'first',first,'rows',(
    select coalesce(jsonb_agg(case when r->>'access'='row' then
      -- Name, channel, wait and who follows: nothing here says that a text exists. Whoever may
      -- give a contact of the site takes this one on its page, as everywhere (0151).
      jsonb_build_object('opens',false,'since',r->'since','channelKind',ch.kind,'lineKey',ch.line_key,'channelLabel',ch.label,
        'contactId',c.id,'contactName',c.name,'follower',weft.person_name_for(viewer,c.assignee),'mine',c.assignee=viewer,
        'canGive',weft.contact_group_allowed(viewer,c.site_id))
    else jsonb_build_object('opens',true,'id',t.id,'since',r->'since','channelKind',ch.kind,'lineKey',ch.line_key,'channelLabel',ch.label,
        'contactId',c.id,
        'contactName',case when t.contact_id is null then t.peer_name
          when 'name'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)) then c.name end,
        'follower',weft.person_name_for(viewer,h.holder),
        'mine',coalesce(viewer=h.holder,false),
        'state',t.state,'customerWaits',t.queue_customer_since is not null and t.state='open',
        'unsent',case when t.queue_unsent_since is not null and t.state='open' then (select jsonb_build_object('status',m.delivery_status,'reason',m.web_failure,'at',m.created_at)
          from weft.conversation_messages m where m.company_id=company and m.thread_id=t.id and not m.imported and m.direction='outbound'
            and m.delivery_status in('failed','queued') and m.created_at>=t.queue_unsent_since order by m.created_at desc limit 1) end,
        'opposed',weft.conversation_opposed(t),
        'lastMessageAt',t.last_message_at,'lastDirection',l.direction,'lastStatus',l.delivery_status,
        'cleared',case when t.queue_cleared_by is not null and t.queue_customer_since is null and t.queue_unsent_since is null
          and t.queue_cleared_at>=l.created_at then jsonb_build_object('at',t.queue_cleared_at,'by',weft.person_name_for(viewer,t.queue_cleared_by)) end)
      ||case when with_text then jsonb_build_object(
        'text',case when s.readable then left(regexp_replace(l.body,'\s+',' ','g'),200) end,'reserved',l.id is not null and not s.readable,
        'subject',case when t.subject is not null and s.readable and not exists(select from weft.conversation_messages m where m.company_id=company and m.thread_id=t.id
          and weft.conversation_message_visible(viewer,weft.web_thread_contact(t),m.id) is not true) then t.subject end) else '{}' end
    end order by n),'[]')
    from jsonb_array_elements(picked||rest) with ordinality x(r,n)
    join weft.conversation_threads t on t.company_id=company and t.id=(r->>'id')::uuid
    join weft.conversation_channels ch on ch.company_id=company and ch.id=t.channel_id
    left join weft.contacts c on c.company_id=company and c.id=weft.web_thread_contact(t)
    -- Who follows it. An unknown sender of a mailbox belongs to its operator.
    cross join lateral (select case when t.contact_id is not null then c.assignee else coalesce(t.claimed_by,
      (select b.operator_id from weft.mailboxes b where b.company_id=company and b.channel_id=t.channel_id)) end as holder) h
    left join lateral (select m.id,m.direction,m.delivery_status,m.created_at,m.body from weft.conversation_messages m
      where r->>'access'='open' and m.company_id=company and m.thread_id=t.id order by m.sent_at desc,m.id desc limit 1) l on true
    left join lateral (select with_text and l.id is not null
      and weft.conversation_message_visible(viewer,weft.web_thread_contact(t),l.id) is true as readable) s on true));
end $$;

-- What a person may do in a conversation that they open: whether it waits, whether they may
-- answer it, "no reply needed" with its undo, and what they choose from a list instead of
-- typing an id. contacts: their own contacts with the address or the number of this sender; on a
-- line that gives no number the person types it. others: the open conversations of the same
-- number that wa_manage() would join to this one.
create function weft.conversation_thread_state(p_thread uuid,p_phone text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  t weft.conversation_threads;
  box weft.mailboxes;
begin
  select * into t from weft.conversation_threads where company_id=company and id=p_thread;
  if not found or not weft.conversations_enabled() or weft.conversation_thread_visible(viewer,t) is not true then return null; end if;
  select * into box from weft.mailboxes where company_id=company and channel_id=t.channel_id;
  return jsonb_build_object('waits',t.queue_customer_since is not null or t.queue_unsent_since is not null,
    'mayAnswer',weft.conversation_may_answer(viewer,t),'opposed',weft.conversation_opposed(t),
    'cleared',case when t.queue_cleared_by is not null and t.queue_customer_since is null and t.queue_unsent_since is null
      and not exists(select from weft.conversation_messages m where m.company_id=company and m.thread_id=t.id and not m.imported and m.created_at>t.queue_cleared_at)
      then jsonb_build_object('at',t.queue_cleared_at,'by',weft.person_name_for(viewer,t.queue_cleared_by)) end,
    'contacts',case when t.contact_id is not null then '[]'::jsonb else (select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name) order by c.name,c.id),'[]')
      from weft.contacts c where c.company_id=company and case when box.channel_id is not null then
        exists(select from weft.contact_channels a where a.company_id=company and a.contact_id=c.id and a.kind='email' and a.value=t.peer_address)
          and weft.mail_contact_ok(viewer,box.site_id,c.id,t.peer_address)
      else t.wa_peer is not null and c.id in(select x.id from weft.queue_matches(coalesce(t.peer_phone,regexp_replace(p_phone,'[^0-9]','','g'))) x)
        and weft.queue_contact(viewer,c) end) end,
    'others',(select coalesce(jsonb_agg(jsonb_build_object('id',o.id,'lastMessageAt',o.last_message_at) order by o.last_message_at desc,o.id),'[]')
      from weft.conversation_threads o where t.wa_peer is not null and t.contact_id is not null and t.state='open' and not t.web_conflict and not t.web_reviewed
        and o.company_id=company and o.channel_id=t.channel_id and o.wa_peer=t.wa_peer and o.contact_id=t.contact_id and o.id<>t.id
        and o.state='open' and not o.web_conflict and not o.web_reviewed and weft.conversation_thread_visible(viewer,o)
        and not exists(select from weft.conversation_messages m where m.company_id=company and m.thread_id=o.id and m.delivery_status in('queued','uncertain'))));
end $$;

revoke all on function weft.conversation_queue_times(uuid,uuid,timestamptz),weft.conversation_queue_refresh(uuid,uuid),
  weft.conversation_queue_message(),weft.conversation_may_answer(uuid,weft.conversation_threads),
  weft.conversation_row_access(uuid,weft.conversation_threads),weft.conversation_opposed(weft.conversation_threads),
  weft.conversation_search_match(uuid,weft.conversation_threads,text,text),
  weft.conversation_text_set(boolean),weft.conversation_queue_clear(uuid,boolean),
  weft.conversation_queue_list(text,text,text,boolean,integer),weft.conversation_thread_state(uuid,text) from public;
grant execute on function weft.conversation_text_set(boolean),weft.conversation_queue_clear(uuid,boolean),
  weft.conversation_queue_list(text,text,text,boolean,integer),weft.conversation_thread_state(uuid,text) to weft_business;
