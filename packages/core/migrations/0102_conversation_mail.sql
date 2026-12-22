-- SPDX-License-Identifier: AGPL-3.0-only
-- A mailbox belongs to one site. Its gateway is independent of service mail.
create table weft.mailboxes (
 company_id uuid not null, channel_id uuid not null, address text not null,
 retention_days integer not null default 30 check(retention_days between 1 and 3650),
 check(not delegated or consent_purpose is not null),
 delegated boolean not null default false, consent_purpose text check(consent_purpose ~ '^[a-z][a-z0-9_.-]{0,63}$'), operator_id uuid not null references weft_auth.users(id), site_id uuid not null,
 id uuid generated always as (channel_id) stored, unique(company_id,id),
 primary key(company_id,channel_id), unique(company_id,address),
 foreign key(company_id,channel_id) references weft.conversation_channels(company_id,id)
);
alter table weft.mailboxes enable row level security;
alter table weft.mailboxes force row level security;
create policy mailbox_company on weft.mailboxes using(company_id=weft.current_company_id());
alter table weft.connector_inbox add column mail_expiry timestamptz, add column mail_warned timestamptz,
 add column mail_failed boolean not null default false, add column mail_pending boolean not null default false;
alter table weft.conversation_messages add column mail_skipped bigint[] not null default '{}', add column mail_attachment jsonb, add column mail_parent text;

create table weft.mail_oppositions (
 company_id uuid not null references weft.companies(id), address text not null,
 id uuid not null default gen_random_uuid(), unique(company_id,id),
 primary key(company_id,address)
);
alter table weft.mail_oppositions enable row level security;
alter table weft.mail_oppositions force row level security;
create policy opposition_company on weft.mail_oppositions using(company_id=weft.current_company_id());

create function weft.mail_contact_ok(person uuid,site uuid,contact uuid,peer text) returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.contacts c join weft.contact_channels a on a.company_id=c.company_id and a.contact_id=c.id
 where c.company_id=weft.require_company() and c.id=contact and c.merged_into is null and c.assignee=person and c.site_id=site
 and a.kind='email' and a.value=peer and array['notes','email'] <@ weft.visible_fields(person,'contact',contact,array[site],person)
 and weft.grant_covers(person,'contact','update',array['notes'],contact,array[site],person))
$$;
create function weft.mail_enabled() returns boolean language sql stable set search_path='' as $$
 select weft.conversations_enabled() and exists(select from weft.plugins where company_id=weft.require_company()
 and plugin_id='com.weft.email' and manifest->>'publisher'='weft' and state='enabled')
$$;
create function weft.mail_operator(person uuid,site uuid) returns boolean language sql stable set search_path='' as $$
 select weft.conversation_manager(person) and site=any(weft.person_sites(person))
 and exists(select from weft_auth.users where id=person and deactivated_at is null)
 and exists(select from weft.person_bundles(person) where resource='contact' and operation='read' and 'name'=any(fields))
 and exists(select from weft.person_bundles(person) where resource='contact' and operation='update' and 'notes'=any(fields))
$$;
create or replace function weft.conversation_thread_visible(viewer uuid, thread_row weft.conversation_threads)
returns boolean language plpgsql stable set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  contact_row weft.contacts%rowtype;
begin
  if viewer is null then return false; end if;
  if exists(select from weft.mailboxes b where b.company_id=tenant and b.channel_id=thread_row.channel_id) then
    return weft.mail_enabled() and thread_row.received_by=viewer and exists(
      select from weft.mailboxes b where b.company_id=tenant and b.channel_id=thread_row.channel_id
        and b.operator_id=viewer and weft.mail_operator(viewer,b.site_id)
        and (thread_row.contact_id is null or weft.mail_contact_ok(viewer,b.site_id,thread_row.contact_id,thread_row.peer_address)));
  end if;
  if thread_row.contact_id is null then
    return thread_row.received_by = viewer and weft.conversation_manager(viewer) and exists(
      select from weft.person_bundles(viewer) b
      where b.resource = 'contact' and b.operation = 'read' and 'name' = any(b.fields)
    );
  end if;
  select * into contact_row from weft.contacts c
    where c.company_id=tenant and c.id=weft.conversation_contact(thread_row.contact_id);
  return found and contact_row.site_id=any(weft.person_sites(viewer)) and 'notes' = any(weft.visible_fields(
    viewer, 'contact', contact_row.id, array[contact_row.site_id], contact_row.assignee
  ));
end $$;

alter table weft.conversation_threads add column mail_verified boolean not null default false;
alter table weft.conversation_messages drop constraint conversation_messages_body_check,
 add constraint conversation_messages_body_check check(length(body)<=10000 and (imported or length(body)>0 or (origin='email' and direction='inbound')));

-- Reuse the private original service for both historical and live mail.
-- Before linking, the mailbox operator is the only subject of the access check.
alter function weft.asset_visible(uuid) rename to subject_asset_visible;
create function weft.asset_visible(p_asset uuid) returns boolean language plpgsql stable set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  if exists(select from weft.conversation_attachments x
    join weft.conversation_messages m on (m.company_id,m.id)=(x.company_id,x.message_id)
    join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
    join weft.mailboxes b on (b.company_id,b.channel_id)=(t.company_id,t.channel_id)
    join weft.private_assets a on (a.company_id,a.id)=(x.company_id,x.id)
    where x.company_id=weft.require_company() and x.id=p_asset and a.revoked_at is null
      and a.purpose='operational' and not m.imported and m.direction='inbound' and t.contact_id is null
      and weft.conversations_enabled() and weft.conversation_thread_visible(viewer,t)
      and weft.conversation_message_visible(viewer,t.contact_id,m.id)
      and not exists(select from weft.record_subjects where company_id=x.company_id and kind='asset' and record_id=x.id))
  then return true; end if;
  return weft.subject_asset_visible(p_asset);
end $$;
revoke all on function weft.asset_visible(uuid) from public;

-- Enrich only the messages returned by the restricted-history filter.
alter function weft.conversation_thread_read(uuid) rename to conversation_history;
revoke all on function weft.conversation_history(uuid) from weft_business;
create function weft.conversation_thread_read(p_thread_id uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare history jsonb:=weft.conversation_history(p_thread_id); messages jsonb; verified boolean;
begin
 if history is null then return null; end if;
 select t.mail_verified into verified from weft.conversation_threads t
 join weft.mailboxes b on (b.company_id,b.channel_id)=(t.company_id,t.channel_id)
 where t.company_id=weft.require_company() and t.id=p_thread_id;
 if not found then return history; end if;
 select coalesce(jsonb_agg(item||jsonb_build_object('mailAttachment',m.mail_attachment,'skipped',m.mail_skipped)
   order by n),'[]'::jsonb) into messages
 from jsonb_array_elements(history->'messages') with ordinality r(item,n)
 join weft.conversation_messages m on m.company_id=weft.require_company() and m.thread_id=p_thread_id and m.id=(item->>'id')::uuid;
 return history||jsonb_build_object('verified',verified,'messages',messages,'crossSiteDuplicate',null);
end $$;
revoke all on function weft.conversation_thread_read(uuid) from public;
grant execute on function weft.conversation_thread_read(uuid) to weft_business;

alter table weft.notifications drop constraint notifications_kind,
  add constraint notifications_kind check(kind in
    ('task_assigned','assistant_confirmation','assistant_reuse','assistant_connected','ai_limit','mail_blocked','mail_expiring'));

alter function weft.notification_visible(uuid,weft.notifications) rename to notification_visible_before_mail;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path='' as $$
  select case when p_notification.kind in ('mail_blocked','mail_expiring') then
    p_person=p_notification.recipient and weft.conversation_owner(p_person)
    else weft.notification_visible_before_mail(p_person,p_notification) end
$$;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;

alter function weft.notification_view(uuid,weft.notifications) rename to notification_view_before_mail;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path='' as $$
  select case when p_notification.kind in ('mail_blocked','mail_expiring') then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
      'createdAt',p_notification.created_at,'read',p_notification.read_at is not null)
    else weft.notification_view_before_mail(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;

create function weft.mail_notice(reason text) returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); person uuid; event_id uuid:=gen_random_uuid();
begin
  for person in select u.id from weft_auth.users u
    where u.deactivated_at is null and weft.conversation_owner(u.id) order by u.id
  loop
    perform weft.notification_person_lock(tenant,person);
    insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
      values(tenant,gen_random_uuid(),person,reason,event_id,true,false);
    delete from weft.notifications where company_id=tenant and id in (
      select n.id from weft.notifications n where n.company_id=tenant and n.recipient=person
      order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
  end loop;
end $$;


create function weft.mail_sweep() returns void language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
 perform weft.lock_team(tenant);
 update weft.connector_inbox set payload=''::bytea,mail_pending=false
 where company_id=tenant and mail_pending and mail_expiry<=now() and mail_warned<=now()-interval '1 day';
 update weft.connector_inbox set mail_warned=now()
 where company_id=tenant and mail_pending and mail_expiry<=now()+interval '1 day' and mail_warned is null;
 if found then perform weft.mail_notice('mail_expiring'); end if;
end $$;
revoke all on function weft.mail_notice(text),weft.mail_sweep() from public;
grant execute on function weft.mail_sweep() to weft_jobs;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
 grant_resource,grant_operation,grant_fields,changes_team)
select 'core.conversations.'||event,1,'user','{}',365,'user','read','{name}',false
from unnest(array['mailbox.saved','mail.linked','mail.verified','mail.opposed']) event;

create function weft.mail_audit(event text,target uuid,delegated boolean default null,person uuid default null)
returns void language plpgsql set search_path='' as $$
declare actor uuid:=weft.require_web_credential(); fact uuid:=gen_random_uuid(); action text:='core.conversations.'||event;
begin
 perform weft.open_action_attempt(fact,'user',actor::text,'web',action,1,'user',actor,'conversation_mail',30);
 perform weft.write_action_fact(fact,'succeeded','user',actor::text,'web',action,1,'user',actor,
   jsonb_strip_nulls(jsonb_build_object('target',target,'delegated',delegated,'operator',person)));
 perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.mail_audit(text,uuid,boolean,uuid) from public;

-- No client supplies a contact or receiving user. Resolve only known message
-- IDs on this mailbox with the same peer. Never join on subject or sender alone.
create function weft.mail_deliver(mail jsonb) returns boolean language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); box weft.mailboxes; tid uuid; mid uuid; contact uuid;
 originals bytea[]; file jsonb; bytes bytea; asset uuid; pos int:=0; maximum int;
begin
 if mail->>'kind'='unprocessed' then return false; end if;
 -- Decode fresh arrivals before taking the team lock. Replay during a
 -- configuration change already owns it.
 select array_agg(decode(item->>'data','base64') order by n) into originals
 from jsonb_array_elements(mail->'attachments') with ordinality files(item,n);
 perform weft.lock_team(tenant);
 select b.* into box from weft.mailboxes b join weft.conversation_channels c
 on (c.company_id,c.id)=(b.company_id,b.channel_id)
 where b.company_id=tenant and b.address=mail->>'to' and c.active for update of b;
 if not found or not weft.mail_enabled() then return false; end if;
 if mail->>'kind' in ('opposition','revocation') then
   insert into weft.mail_oppositions(company_id,address) values(tenant,mail->>'from') on conflict do nothing;
   return true;
 end if;
 if not weft.mail_operator(box.operator_id,box.site_id) then return false; end if;
 if mail->>'kind'='bounce' then
   update weft.conversation_messages set delivery_status='failed'
   where company_id=tenant and channel_id=box.channel_id and external_id=mail->>'id' and direction='outbound';
   return found;
 end if;
 if exists(select from weft.conversation_messages where company_id=tenant and channel_id=box.channel_id
    and external_id=mail->>'id') then return true; end if;
 select t.id,t.contact_id into tid,contact from jsonb_array_elements_text(mail->'parents') with ordinality r(ref,n)
 join weft.conversation_messages m on m.company_id=tenant and m.channel_id=box.channel_id and m.external_id=r.ref
 join weft.conversation_threads t on t.company_id=tenant and t.id=m.thread_id
 where t.mail_verified and mail->'authenticated'='true'::jsonb and t.peer_address=mail->>'from' and t.received_by=box.operator_id and t.state='open'
 order by r.n limit 1 for update of t;
 if tid is null then
   insert into weft.conversation_threads(company_id,channel_id,received_by,external_thread_id,peer_address,peer_name,subject,awaiting_reply,mail_verified)
   values(tenant,box.channel_id,box.operator_id,mail->>'id',mail->>'from',mail->>'from',mail->>'subject',true,coalesce(mail->'authenticated'='true'::jsonb,false))
   returning id into tid;
 else
   if contact is not null and not weft.mail_contact_ok(box.operator_id,box.site_id,contact,mail->>'from') then return false; end if;
   update weft.conversation_threads set awaiting_reply=true,last_message_at=clock_timestamp()
   where company_id=tenant and id=tid;
 end if;
 insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,external_id,delivery_status,body,origin,label)
 values(tenant,box.channel_id,tid,'inbound',mail->>'id','received',mail->>'body','email','uncertain')
 returning id into mid;
 if contact is not null then
   perform weft.bind_subjects('conversation_message',mid,contact,jsonb_build_object('origin','email','label','uncertain','subjects',jsonb_build_array(contact)),true);
 end if;
 maximum:=coalesce((select max_bytes from weft.asset_import_limits where company_id=tenant),67108864);
 for file in select value from jsonb_array_elements(mail->'attachments') loop
   pos:=pos+1;
   bytes:=originals[pos];
   if octet_length(bytes)>maximum then
     update weft.conversation_messages set mail_skipped=array_append(mail_skipped,octet_length(bytes)::bigint)
       where company_id=tenant and id=mid;
     continue;
   end if;
   asset:=gen_random_uuid();
   insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,bindings)
     values(tenant,asset,'operational','application/octet-stream',file->>'name',bytes,sha256(bytes),'{}');
   insert into weft.conversation_attachments(company_id,message_id,position,id) values(tenant,mid,pos,asset);
   if contact is not null then
     perform weft.bind_subjects('asset',asset,contact,jsonb_build_object('origin','email','label','uncertain','subjects',jsonb_build_array(contact)),true);
   end if;
 end loop;
 update weft.conversation_sequence_enrollments set state='stopped_reply',next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()
 where company_id=tenant and thread_id=tid and state in ('active','paused');
 insert into weft.conversation_alerts(company_id,recipient_id,thread_id,unread_count)
 values(tenant,box.operator_id,tid,1) on conflict(company_id,recipient_id,thread_id) do update
 set unread_count=case when weft.conversation_alerts.read_at is null then weft.conversation_alerts.unread_count+1 else 1 end,
 read_at=null,created_at=clock_timestamp();
 return true;
end $$;

create function weft.mail_gateway(installation uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select from weft.plugins where company_id=weft.require_company() and id=installation
 and plugin_id='com.weft.email' and manifest->>'publisher'='weft')
$$;
create or replace function weft.inbound_accept(p_reference uuid,p_action text,p_event text,p_payload bytea,p_proof bytea)
returns boolean language plpgsql security definer set search_path='' as $$
declare binding weft.inbound_keys%rowtype;
begin
 select k.* into binding
 from weft.inbound_keys k join weft.plugins p on (p.company_id,p.id)=(k.company_id,k.plugin)
 cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'connectors') d(item)
 where k.company_id=weft.require_company() and k.reference=p_reference and k.action=p_action
 and p.state='enabled' and d.item->>'id'=k.connector and d.item->'inbound' ? p_action
 and k.proof_hash=pg_catalog.sha256(p_proof)
 -- Only the mail gateway receives a normalized envelope after the HTTP
 -- byte limit. Quarantine encoding can be larger than the wire body.
 and octet_length(p_payload)>0 and (
   (k.connector='conversation_mail' and p_action='receive' and weft.mail_gateway(k.plugin))
   or octet_length(p_payload)<=(d.item->>'maxBodyKb')::integer*1024)
 for share of p,k;
 if not found then return false; end if;
 -- Failed events have a separate deduplication key so a gateway can
 -- resubmit the corrected message with its original event identifier.
 if binding.connector='conversation_mail' and p_action='receive' and weft.mail_gateway(binding.plugin)
   and p_payload in (convert_to('{"failure":413}','UTF8'),convert_to('{"failure":422}','UTF8')) then
   insert into weft.connector_inbox(company_id,plugin,connector,action,event_id,reference,payload,mail_failed)
   values(binding.company_id,binding.plugin,binding.connector,'receive_failed',p_event,binding.reference,''::bytea,true)
   on conflict (company_id,plugin,connector,action,event_id) do nothing;
   return true;
 end if;
 -- A lost acknowledgement must not cause another delivery or reveal prior event IDs.
 insert into weft.connector_inbox(company_id,plugin,connector,action,event_id,reference,payload)
 values(binding.company_id,binding.plugin,binding.connector,binding.action,p_event,binding.reference,p_payload)
 on conflict (company_id,plugin,connector,action,event_id) do nothing;
 return true;
end $$;

create function weft.mail_arrival() returns trigger language plpgsql security definer set search_path='' as $$
declare mail jsonb; days integer;
begin
 if new.connector='conversation_mail' and new.action='receive' and weft.mail_gateway(new.plugin) then
   mail:=convert_from(new.payload,'UTF8')::jsonb;
   if weft.mail_deliver(mail) then
     update weft.connector_inbox set payload=''::bytea
       where company_id=new.company_id and id=new.id;
   else
     perform weft.lock_team(new.company_id);
     if not exists(select from weft.connector_inbox where company_id=new.company_id and mail_pending
       and case when mail_pending then convert_from(payload,'UTF8')::jsonb->>'to'=mail->>'to' else false end) then
       perform weft.mail_notice('mail_blocked');
     end if;
     select retention_days into days from weft.mailboxes where company_id=new.company_id and address=mail->>'to';
     update weft.connector_inbox set mail_pending=true,mail_expiry=now()+make_interval(days=>coalesce(days,30))
       where company_id=new.company_id and id=new.id;
   end if;
 end if;
 return null;
end $$;
create trigger mail_arrival after insert on weft.connector_inbox for each row execute function weft.mail_arrival();

create function weft.mail_configure(addr text,person uuid,site uuid,allow_reply boolean,purpose text,days integer default 30) returns void language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); manager uuid:=weft.connector_owner(); ch uuid; item record;
begin
 if not weft.mail_enabled() or not weft.mail_operator(person,site) or not site=any(weft.person_sites(manager))
 or (allow_reply and purpose is null) or addr !~ '^[a-z0-9._+%''!#$&*=/^?`{|}~-]+@[a-z0-9.-]+$' then raise exception 'mailbox unavailable' using errcode='42501'; end if;
 select channel_id into ch from weft.mailboxes where company_id=tenant and address=addr and site_id=site;
 if ch is null then
   insert into weft.conversation_channels(company_id,kind,line_key,label) values(tenant,'email','mail_'||replace(gen_random_uuid()::text,'-',''), 'Email') returning id into ch;
   insert into weft.mailboxes(company_id,channel_id,address,delegated,consent_purpose,operator_id,site_id,retention_days) values(tenant,ch,addr,allow_reply,purpose,person,site,days);
 else
   update weft.mailboxes set retention_days=days,operator_id=person,delegated=allow_reply,consent_purpose=purpose where company_id=tenant and channel_id=ch;
 end if;
 perform weft.mail_audit('mailbox.saved',ch,allow_reply,person);
 for item in select id,convert_from(payload,'UTF8')::jsonb as mail from weft.connector_inbox
   where company_id=tenant and mail_pending order by received_at,id for update loop
   if item.mail->>'to'=addr and weft.mail_deliver(item.mail) then
     update weft.connector_inbox set mail_pending=false,payload=''::bytea where company_id=tenant and id=item.id;
   end if;
 end loop;
end $$;
create function weft.mail_status() returns integer language plpgsql stable security definer set search_path='' as $$
begin
 if weft.mail_enabled() and weft.conversation_owner(weft.require_web_credential()) then
   return (select count(*) from weft.connector_inbox where company_id=weft.require_company() and mail_pending);
 end if;
 return null;
end $$;
create function weft.mail_simulate(mail jsonb) returns boolean language plpgsql security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
 perform weft.lock_team(weft.require_company());
 if not exists(select from weft.mailboxes where company_id=weft.require_company() and operator_id=viewer
 and address=mail->>'to' and address like '%.test') then return false; end if;
 if mail->>'kind' not in ('message','bounce') then return false; end if;
 return weft.mail_deliver(mail);
end $$;

create function weft.mail_link(tid uuid,contact uuid) returns void language plpgsql security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); tenant uuid:=weft.require_company(); mid uuid;
begin
 perform weft.lock_team(tenant);
 perform from weft.conversation_threads t join weft.mailboxes b on b.company_id=t.company_id and b.channel_id=t.channel_id
 where t.company_id=tenant and t.id=tid and t.contact_id is null and weft.conversation_thread_visible(viewer,t)
 and weft.mail_contact_ok(viewer,b.site_id,contact,t.peer_address) for update of t;
 if not found then raise exception 'denied' using errcode='42501'; end if;
 update weft.conversation_threads set contact_id=contact,mail_verified=true where company_id=tenant and id=tid;
 for mid in select id from weft.conversation_messages where company_id=tenant and thread_id=tid loop
   perform weft.bind_subjects('conversation_message',mid,contact,jsonb_build_object('origin','email','label','uncertain','subjects',jsonb_build_array(contact)),false);
 end loop;
 for mid in select x.id from weft.conversation_attachments x join weft.conversation_messages m
   on (m.company_id,m.id)=(x.company_id,x.message_id) where m.company_id=tenant and m.thread_id=tid loop
   perform weft.bind_subjects('asset',mid,contact,jsonb_build_object('origin','email','label','uncertain','subjects',jsonb_build_array(contact)),false);
 end loop;
 perform weft.mail_audit('mail.linked',tid);
end $$;

create function weft.mail_verify(tid uuid) returns void language plpgsql security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
 perform weft.lock_team(weft.require_company());
 update weft.conversation_threads t set mail_verified=true from weft.mailboxes b
 where t.company_id=weft.require_company() and t.id=tid and (b.company_id,b.channel_id)=(t.company_id,t.channel_id)
 and not t.mail_verified and weft.conversation_thread_visible(viewer,t);
 if not found then raise exception 'denied' using errcode='42501'; end if;
 perform weft.mail_audit('mail.verified',tid);
end $$;

create function weft.mail_revoke(box uuid) returns void language plpgsql security definer set search_path='' as $$
declare manager uuid:=weft.connector_owner();
begin
 update weft.mailboxes set delegated=false where company_id=weft.require_company() and channel_id=box
   and site_id=any(weft.person_sites(manager)) and weft.mail_enabled();
 if not found then raise exception 'denied' using errcode='42501'; end if;
 perform weft.mail_audit('mailbox.saved',box,false);
end $$;

create function weft.mail_oppose(addr text) returns void language plpgsql security definer set search_path='' as $$
declare manager uuid:=weft.connector_owner(); item uuid;
begin
 if not weft.mail_enabled() then raise exception 'denied' using errcode='42501'; end if;
 insert into weft.mail_oppositions(company_id,address) values(weft.require_company(),addr)
 on conflict(company_id,address) do update set address=excluded.address returning id into item;
 perform weft.mail_audit('mail.opposed',item);
end $$;

create function weft.mail_settings() returns jsonb language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); tenant uuid:=weft.require_company();
begin
 if not weft.mail_enabled() or not weft.conversation_owner(viewer) then return null; end if;
 return jsonb_build_object('pending',weft.mail_status(),
   'failed',(select count(*) from weft.connector_inbox where company_id=tenant and mail_failed),
   'boxes',coalesce((select jsonb_agg(jsonb_build_object('id',channel_id,'address',address,'operator',operator_id,
     'site',site_id,'delegated',delegated,'consentPurpose',consent_purpose,'days',retention_days) order by address)
   from weft.mailboxes where company_id=tenant and site_id=any(weft.person_sites(viewer))),'[]'::jsonb));
end $$;
revoke all on function weft.mail_settings(),weft.mail_oppose(text),weft.mail_verify(uuid),weft.mail_revoke(uuid) from public;
grant execute on function weft.mail_settings(),weft.mail_oppose(text),weft.mail_verify(uuid),weft.mail_revoke(uuid) to weft_business;

-- A manual delivery cannot impersonate a signed arrival on a real mailbox.
alter function weft.conversation_message_receive(uuid,text,text,text,text,text,text,text,text,uuid,text,text,uuid) rename to simulation_receive;
revoke all on function weft.simulation_receive(uuid,text,text,text,text,text,text,text,text,uuid,text,text,uuid) from weft_business;
create function weft.conversation_message_receive(p_call uuid,p_kind text,p_line_key text,p_external_id text default null,
 p_peer_name text default null,p_peer_address text default null,p_peer_phone text default null,p_subject text default null,
 p_body text default '',p_contact_id uuid default null,p_origin text default null,p_label text default 'uncertain',p_attachment_file_id uuid default null)
 returns jsonb language plpgsql security definer set search_path='' as $$
begin
 if (p_kind='email' and lower(btrim(p_line_key)) like 'mail\_%') or
 (p_contact_id is not null and not exists(select from weft.contacts c where c.company_id=weft.require_company()
 and c.id=weft.conversation_contact(p_contact_id) and c.site_id=any(weft.person_sites(weft.require_web_credential())))) then
   raise exception 'denied' using errcode='42501';
 end if;
 return weft.simulation_receive($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13);
end $$;

create function weft.mail_allowed(viewer uuid,t weft.conversation_threads) returns boolean language sql stable set search_path='' as $$
 select weft.conversation_thread_visible(viewer,t) and t.state='open' and exists(
 select from weft.mailboxes b join weft.conversation_channels c on c.company_id=b.company_id and c.id=b.channel_id
 where b.company_id=weft.require_company() and b.channel_id=t.channel_id and b.delegated and b.consent_purpose is not null and t.mail_verified and c.active)
 and not exists(select from weft.mail_oppositions where company_id=t.company_id and address=t.peer_address)
 and not exists(
   select from weft.mailboxes b join weft.record_subjects rs on rs.company_id=b.company_id and rs.kind='plugin'
   join weft.plugin_company_records st on st.company_id=b.company_id and st.id=rs.record_id
   join weft.plugins p on p.company_id=b.company_id and p.id=st.plugin
   cross join lateral (select p.manifest#>'{data,consentEvidence}' as e) spec
   where b.company_id=t.company_id and b.channel_id=t.channel_id and rs.ended_at is null
   and (rs.subject_id=t.contact_id or exists(select from weft.contacts c join weft.contact_channels a
     on (a.company_id,a.contact_id)=(c.company_id,c.id)
     where c.company_id=b.company_id and c.id=rs.subject_id and c.site_id=b.site_id
       and a.kind='email' and a.value=t.peer_address))
   and st.resource=e->>'state' and (e->'purposes') ? b.consent_purpose
   and st.value->>(e#>>'{fields,purpose}')=b.consent_purpose
   and (st.value->>(e#>>'{fields,revoked}')='true' or st.value->>(e#>>'{fields,revokedAt}') is not null))
 and exists(select from weft.conversation_messages where company_id=t.company_id and thread_id=t.id and direction='inbound' and not imported)
$$;

create function weft.mail_prepare() returns trigger language plpgsql security definer set search_path='' as $$
declare t weft.conversation_threads; addr text;
begin
 if new.imported then return new; end if;
 select * into t from weft.conversation_threads where company_id=new.company_id and id=new.thread_id;
 if new.attachment_file_id is not null then
   if not exists(select from weft.files f join weft.contacts c on c.company_id=f.company_id and c.id=f.contact_id
     where f.company_id=new.company_id and f.id=new.attachment_file_id and c.id=t.contact_id and c.assignee=weft.require_web_credential()
     and c.site_id=any(weft.person_sites(c.assignee)) and f.removed_at is null and f.published_at is not null)
   then raise exception 'attachment denied' using errcode='42501'; end if;
   perform weft.file_contact_readable(weft.require_web_credential(),t.contact_id);
 end if;
 select address into addr from weft.mailboxes where company_id=new.company_id and channel_id=new.channel_id;
 if not found or new.direction='inbound' then return new; end if;
 if new.delivery_status<>'sent' or new.attachment_file_id is not null or new.client_key like 'seq:%'
 or weft.mail_allowed(weft.require_web_credential(),t) is not true then raise exception 'reply denied' using errcode='42501'; end if;
 new.mail_parent:=(select external_id from weft.conversation_messages where company_id=t.company_id and thread_id=t.id
   and direction='inbound' order by sent_at desc,id desc limit 1);
 new.external_id:='<'||new.id::text||'@'||split_part(addr,'@',2)||'>';
 new.delivery_status:='queued';
 return new;
end $$;
create trigger mail_prepare before insert on weft.conversation_messages for each row execute function weft.mail_prepare();

-- Commit the fence before transport. Only the authenticated author of a
-- recorded reply can claim its immutable recipient, body and parent once.
create function weft.mail_claim(mid uuid,attachment jsonb)
returns table(envelope jsonb,installation uuid,reference uuid,origin text,key_id text,sealed bytea)
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
begin
 perform weft.lock_team(tenant);
 return query
 with claim as (
 update weft.conversation_messages m set delivery_status='uncertain',mail_attachment=attachment
 from weft.conversation_threads t join weft.mailboxes b on b.company_id=t.company_id and b.channel_id=t.channel_id
 where m.company_id=tenant and m.id=mid and m.author_id=viewer and m.delivery_status='queued' and m.mail_parent is not null
 and t.company_id=tenant and t.id=m.thread_id and weft.mail_allowed(viewer,t)
 returning jsonb_build_object('from',b.address,'to',t.peer_address,'id',m.external_id,'parent',m.mail_parent,
 'root',t.external_thread_id,'subject',t.subject,'body',m.body,'attachment',m.mail_attachment) as data
 )
 select claim.data,k.plugin,k.id,k.origin,k.key_id,k.sealed from claim
 left join weft.connector_keys k on k.company_id=tenant and k.connector='conversation_mail' and weft.mail_gateway(k.plugin);
end $$;
create function weft.mail_finish(mid uuid) returns void language plpgsql security definer set search_path='' as $$
begin
 update weft.conversation_messages set delivery_status='sent'
 where company_id=weft.require_company() and id=mid and author_id=weft.require_web_credential() and mail_parent is not null and delivery_status='uncertain';
end $$;
revoke all on function weft.mail_contact_ok(uuid,uuid,uuid,text) from public;
revoke all on function weft.mail_enabled() from public;
revoke all on function weft.mail_operator(uuid,uuid) from public;
revoke all on function weft.mail_deliver(jsonb) from public;
revoke all on function weft.mail_arrival() from public;
revoke all on function weft.mail_allowed(uuid,weft.conversation_threads) from public;
revoke all on function weft.mail_prepare() from public;
revoke all on function weft.mail_gateway(uuid) from public;
grant execute on function weft.mail_gateway(uuid) to weft_business;
revoke all on function weft.mail_configure(text,uuid,uuid,boolean,text,integer) from public;
grant execute on function weft.mail_configure(text,uuid,uuid,boolean,text,integer) to weft_business;
revoke all on function weft.mail_status() from public;
grant execute on function weft.mail_status() to weft_business;
revoke all on function weft.mail_simulate(jsonb) from public;
grant execute on function weft.mail_simulate(jsonb) to weft_business;
revoke all on function weft.mail_link(uuid,uuid) from public;
grant execute on function weft.mail_link(uuid,uuid) to weft_business;
revoke all on function weft.conversation_message_receive(uuid,text,text,text,text,text,text,text,text,uuid,text,text,uuid) from public;
grant execute on function weft.conversation_message_receive(uuid,text,text,text,text,text,text,text,text,uuid,text,text,uuid) to weft_business;
revoke all on function weft.mail_claim(uuid,jsonb) from public;
grant execute on function weft.mail_claim(uuid,jsonb) to weft_business;
revoke all on function weft.mail_finish(uuid) from public;
grant execute on function weft.mail_finish(uuid) to weft_business;

create function weft.mail_live(mid uuid,ref uuid) returns boolean language plpgsql security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
 perform weft.lock_team(weft.require_company());
 return exists(select from weft.conversation_messages m join weft.conversation_threads t on t.company_id=m.company_id and t.id=m.thread_id
 join weft.connector_keys k on k.company_id=m.company_id and k.id=ref and k.connector='conversation_mail' and weft.mail_gateway(k.plugin)
 where m.company_id=weft.require_company() and m.id=mid and m.author_id=viewer and m.delivery_status='uncertain' and weft.mail_allowed(viewer,t));
end $$;
revoke all on function weft.mail_live(uuid,uuid) from public;
grant execute on function weft.mail_live(uuid,uuid) to weft_business;

-- Report the actual persisted state, including the interval before transport.
alter function weft.conversation_message_send(uuid,uuid,text,text,uuid) rename to conversation_record_reply;
revoke all on function weft.conversation_record_reply(uuid,uuid,text,text,uuid) from weft_business;
create function weft.conversation_message_send(p_call uuid,p_thread_id uuid,p_client_key text,p_body text,p_attachment_file_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb:=weft.conversation_record_reply(p_call,p_thread_id,p_client_key,p_body,p_attachment_file_id);
begin
 return result||jsonb_build_object('deliveryStatus',(select delivery_status from weft.conversation_messages
   where company_id=weft.require_company() and id=(result->>'messageId')::uuid));
end $$;
revoke all on function weft.conversation_message_send(uuid,uuid,text,text,uuid) from public;
grant execute on function weft.conversation_message_send(uuid,uuid,text,text,uuid) to weft_business;
