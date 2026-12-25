-- SPDX-License-Identifier: AGPL-3.0-only
-- Writing first to a contact. Nothing here allows a message: weft.wa_allowed() decides as it
-- does for the approved template of an old conversation, before the conversation exists, when
-- it opens and again when the message leaves.

-- The number to write to on one line of WhatsApp Business, or why there is none.
create function weft.conversation_start_check(viewer uuid,c weft.contacts,q weft.conversation_queues,out phone text,out reason text)
language plpgsql stable set search_path='' as $$
declare t weft.conversation_threads; number text; stopped boolean:=false;
begin
  if not weft.wa_enabled() or not q.delegated or not exists(select from weft.conversation_channels ch
    where ch.company_id=q.company_id and ch.id=q.channel_id and ch.active) then reason:='off'; return; end if;
  if weft.queue_operator(viewer,q) is not true then reason:='line'; return; end if;
  if weft.queue_contact(viewer,c) is not true then reason:='follow'; return; end if;
  for number in select distinct regexp_replace(a.value,'[^0-9]','','g') from weft.contact_channels a
    where a.company_id=c.company_id and a.contact_id=c.id and a.kind='phone' order by 1 loop
    continue when number!~'^[1-9][0-9]{1,19}$';
    -- The conversation as it would be. No row is written to ask.
    t:=jsonb_populate_record(null::weft.conversation_threads,jsonb_build_object('company_id',c.company_id,'channel_id',q.channel_id,
      'contact_id',c.id,'state','open','wa_peer','p:'||number,'peer_phone',number,'web_conflict',false,'web_reviewed',false));
    if weft.wa_allowed(viewer,t,true) then phone:=number; reason:=null; return; end if;
    stopped:=stopped or weft.wa_opposed(c.company_id,t.wa_peer);
    reason:='consent';
  end loop;
  if reason is null then reason:='phone'; elsif stopped then reason:='opposed'; end if;
end $$;

-- The channels for writing first to a contact, each with its number or one reason. A mailbox
-- and WhatsApp Web only answer (0102, 0118), so they are closed for everybody. thread: the
-- open conversation of this contact on that channel, when the person opens it. After a merge
-- the conversations of the absorbed contact belong to the one that stays.
create function weft.conversation_start_for(p_contact uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); c weft.contacts;
begin
  if not weft.conversations_enabled() then return null; end if;
  select * into c from weft.contacts where company_id=company and id=p_contact and merged_into is null and erased_at is null;
  if not found or (c.site_id=any(weft.person_sites(viewer))
    and 'name'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))) is not true then return null; end if;
  return jsonb_build_object('contactId',c.id,'contactName',c.name,'channels',(
    select coalesce(jsonb_agg(jsonb_build_object('channelId',ch.id,'channelKind',ch.kind,'lineKey',ch.line_key,'channelLabel',ch.label,
      'phone',s.phone,'reason',case when b.channel_id is not null then 'mail' when l.account like 'web:%' then 'web' else s.reason end,
      'thread',(select t.id from weft.conversation_threads t where t.company_id=company and t.channel_id=ch.id and t.state='open' and weft.web_thread_contact(t)=c.id
        and weft.conversation_thread_visible(viewer,t) order by t.last_message_at desc,t.id limit 1)) order by ch.kind,ch.label,ch.id),'[]')
    from weft.conversation_channels ch
    left join weft.mailboxes b on b.company_id=company and b.channel_id=ch.id
    left join weft.wa_lines l on l.company_id=company and l.channel_id=ch.id
    left join weft.conversation_queues q on q.company_id=company and q.channel_id=ch.id and l.account not like 'web:%'
    left join lateral (select k.phone,k.reason from weft.conversation_start_check(viewer,c,q) k where q.channel_id is not null) s on true
    where ch.company_id=company and (b.channel_id is not null and weft.mail_enabled() or l.channel_id is not null and weft.wa_active(l.account))));
end $$;

-- Opens the conversation, or gives the one that is open. The message is a separate step, with
-- its own checks and its own trace.
create function weft.conversation_start(p_contact uuid,p_channel uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  c weft.contacts; q weft.conversation_queues; t weft.conversation_threads; number text;
begin
  perform weft.lock_team(company);
  select * into c from weft.contacts where company_id=company and id=p_contact and merged_into is null and erased_at is null;
  if found then
    select b.* into q from weft.conversation_queues b join weft.wa_lines l on l.company_id=b.company_id and l.channel_id=b.channel_id
      where b.company_id=company and b.channel_id=p_channel and l.account not like 'web:%';
    if found then select k.phone into number from weft.conversation_start_check(viewer,c,q) k; end if;
  end if;
  if number is null then raise exception 'denied' using errcode='42501'; end if;
  select * into t from weft.conversation_threads x where x.company_id=company and x.channel_id=q.channel_id
    and x.wa_peer='p:'||number and x.state='open' and weft.web_thread_contact(x)=c.id and weft.conversation_thread_visible(viewer,x) order by x.last_message_at desc,x.id limit 1;
  if not found then
    insert into weft.conversation_threads(company_id,channel_id,received_by,contact_id,claimed_by,wa_peer,peer_phone,peer_name)
      values(company,q.channel_id,viewer,c.id,viewer,'p:'||number,number,number) returning * into t;
  end if;
  return t.id;
end $$;

revoke all on function weft.conversation_start_check(uuid,weft.contacts,weft.conversation_queues),
  weft.conversation_start_for(uuid),weft.conversation_start(uuid,uuid) from public;
grant execute on function weft.conversation_start_for(uuid),weft.conversation_start(uuid,uuid) to weft_business;
