-- SPDX-License-Identifier: AGPL-3.0-only
-- Shared queues are opt-in. The original recipient remains historical.
create table weft.conversation_queues (
 company_id uuid not null, channel_id uuid not null, site_id uuid not null,
 operators uuid[] not null, delegated boolean not null default false,
 purpose text check(purpose ~ '^[a-z][a-z0-9_.-]{0,63}$'),
 primary key(company_id,channel_id),
 foreign key(company_id,channel_id) references weft.conversation_channels(company_id,id),
 check(not delegated or purpose is not null)
);
create table weft.wa_lines (
 company_id uuid not null,channel_id uuid not null, account text not null check(account ~ '^[1-9][0-9]{0,19}$'),
 phone_id text not null check(phone_id ~ '^[1-9][0-9]{0,19}$'),
 retention_days integer not null default 30 check(retention_days between 1 and 3650),
 primary key(company_id,channel_id),unique(company_id,phone_id),
 foreign key(company_id,channel_id) references weft.conversation_queues(company_id,channel_id)
);
create table weft.wa_keys (
 company_id uuid not null references weft.companies(id), account text not null,
 version uuid not null, ignored bigint not null default 0, oversize bigint not null default 0, sealed bytea not null, primary key(company_id,account)
);
create table weft.wa_events (
 company_id uuid not null references weft.companies(id), fingerprint text not null,
 account text not null, phone_id text not null, external_id text not null,
 payload jsonb, state text,
 media_bytes bytea, media_lease uuid, media_retry timestamptz not null default now(), media_attempts int not null default 0,
 media_failed boolean not null default false, warned_at timestamptz, created_at timestamptz not null default now(),
 primary key(company_id,fingerprint)
);
create index wa_pending on weft.wa_events(company_id,phone_id,created_at) where payload is not null;
create index wa_receipts on weft.wa_events(company_id,account,phone_id,external_id) where state is not null;
create table weft.wa_numbers (
 company_id uuid not null,channel_id uuid not null,identity_key bytea not null,phone bytea not null,
 primary key(company_id,channel_id,identity_key,phone),
 foreign key(company_id,channel_id) references weft.wa_lines(company_id,channel_id)
);
create table weft.wa_oppositions (
 company_id uuid not null references weft.companies(id),identity_key bytea not null,
 manual boolean not null default false, stopped boolean not null default false, changed bigint not null default -1,
 primary key(company_id,identity_key)
);
do $$
declare tab text;
begin
 foreach tab in array array['conversation_queues','wa_lines','wa_keys','wa_events','wa_numbers','wa_oppositions'] loop
 execute format('alter table weft.%I add column id uuid not null default gen_random_uuid(), add unique(company_id,id)',tab);
 execute format('alter table weft.%I enable row level security',tab);
 execute format('alter table weft.%I force row level security',tab);
 execute format('create policy tenant on weft.%I using(company_id=weft.current_company_id())',tab);
 end loop;
end $$;
alter table weft.conversation_threads add column claimed_by uuid references weft_auth.users(id),
 add column wa_peer text, add column wa_last timestamptz;
alter table weft.conversation_messages add column wa_media text, add column wa_template jsonb, add column wa_parent text,
 add column wa_changed bigint, add column wa_removed boolean not null default false,
 add column wa_filename text,add column wa_mime text,add column wa_lease uuid,
 add column wa_retry timestamptz not null default now(), add column wa_attempts integer not null default 0;
create index wa_downloads on weft.conversation_messages(wa_retry) where wa_media is not null;
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
 grant_resource,grant_operation,grant_fields,changes_team)
select 'core.conversations.'||event,1,'user','{}',365,'user','read','{name}',false
from unnest(array['queue.claim','queue.release','queue.assign','queue.link','queue.join','queue.save','queue.oppose']) event;

-- Case-sensitive opaque identities. Never store the sender in the suppression graph.
create function weft.wa_key(tenant uuid,peer text) returns bytea language sql immutable strict set search_path='' as $$
 select sha256(uuid_send(tenant)||convert_to(peer,'UTF8'))
$$;
create function weft.wa_related(tenant uuid,peer text) returns setof bytea language sql stable set search_path='' as $$
 with recursive ids(k) as (
 select weft.wa_key(tenant,peer) union
 select case when n.identity_key=i.k then n.phone else n.identity_key end from ids i join weft.wa_numbers n
 on n.company_id=tenant and (n.identity_key=i.k or n.phone=i.k)
 ) select k from ids
$$;
-- A newer direct resume can lift an inherited stop for this recipient only.
-- Manual objections always apply across the full set of related identities.
create function weft.wa_opposed(tenant uuid,peer text) returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.wa_oppositions o where o.company_id=tenant
 and o.identity_key in (select weft.wa_related(tenant,peer))
 and (o.manual or (o.stopped and not exists(
 select from weft.wa_oppositions direct where direct.company_id=tenant
 and direct.identity_key=weft.wa_key(tenant,peer) and not direct.stopped and direct.changed>o.changed))))
$$;
create function weft.wa_enabled() returns boolean language sql stable set search_path='' as $$
 select weft.conversations_enabled() and exists(select from weft.plugins where company_id=weft.require_company()
 and plugin_id='com.weft.whatsapp-business' and manifest->>'publisher'='weft' and state='enabled')
$$;
create function weft.queue_operator(who uuid,q weft.conversation_queues) returns boolean language sql stable set search_path='' as $$
 select coalesce(who=any(q.operators) and q.site_id=any(weft.person_sites(who))
 and exists(select from weft_auth.users where id=who and deactivated_at is null)
 and exists(select from weft.person_bundles(who) where resource='contact' and operation='read' and array['name','phone']<@fields)
 and exists(select from weft.person_bundles(who) where resource='contact' and operation='update' and 'notes'=any(fields)),false)
$$;
create function weft.queue_matches(phone text) returns setof weft.contacts language sql stable set search_path='' as $$
 select c.* from weft.contacts c where c.company_id=weft.require_company() and c.merged_into is null
 and exists(select from weft.contact_channels a where a.company_id=c.company_id and a.contact_id=c.id
 and a.kind='phone' and regexp_replace(a.value,'[^0-9]','','g')=phone)
$$;
create function weft.queue_contact(who uuid,c weft.contacts) returns boolean language sql stable set search_path='' as $$
 select c.assignee=who and c.site_id=any(weft.person_sites(who))
 and array['notes','phone','name']<@weft.visible_fields(who,'contact',c.id,array[c.site_id],who)
 and weft.grant_covers(who,'contact','update',array['notes'],c.id,array[c.site_id],who)
$$;
create function weft.queue_holder(t weft.conversation_threads,q weft.conversation_queues) returns uuid language sql stable set search_path='' as $$
 select case when t.contact_id is not null then (select c.assignee from weft.contacts c
 where c.company_id=t.company_id and c.id=weft.conversation_contact(t.contact_id)
 and weft.queue_operator(c.assignee,q) and weft.queue_contact(c.assignee,c))
 when weft.queue_operator(t.claimed_by,q) then t.claimed_by end
$$;
alter function weft.conversation_thread_visible(uuid,weft.conversation_threads) rename to conversation_before_queue;
create function weft.conversation_thread_visible(viewer uuid,thread_row weft.conversation_threads)
returns boolean language plpgsql stable set search_path='' as $$
declare q weft.conversation_queues; holder uuid;
begin
 select * into q from weft.conversation_queues where company_id=weft.require_company() and channel_id=thread_row.channel_id;
 if not found then return weft.conversation_before_queue(viewer,thread_row); end if;
 if thread_row.wa_peer is null or not weft.wa_enabled() then return false; end if;
 holder:=weft.queue_holder(thread_row,q);
 if thread_row.contact_id is not null then return coalesce(holder=viewer,false); end if;
 return (weft.queue_operator(viewer,q) and (holder is null or holder=viewer))
 or (weft.conversation_manager(viewer) and weft.mail_operator(viewer,q.site_id));
end $$;
alter function weft.conversation_thread_read(uuid) rename to conversation_before_queue_read;
revoke all on function weft.conversation_before_queue_read(uuid) from weft_business;
create function weft.conversation_thread_read(p_thread_id uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb:=weft.conversation_before_queue_read(p_thread_id); viewer uuid:=weft.require_web_credential();
 t weft.conversation_threads; q weft.conversation_queues; holder uuid;
begin
 if result is null then return null; end if;
 select * into t from weft.conversation_threads where company_id=weft.require_company() and id=p_thread_id;
 if t.wa_peer is null then return result; end if;
 result:=result||jsonb_build_object('messages',coalesce((select jsonb_agg(j||jsonb_build_object('media',m.wa_media is not null,
 'skipped',m.mail_skipped) order by n)
 from jsonb_array_elements(result->'messages') with ordinality r(j,n)
 join weft.conversation_messages m on m.company_id=t.company_id and m.thread_id=t.id and m.id=(j->>'id')::uuid),'[]'));
 select * into q from weft.conversation_queues where company_id=t.company_id and channel_id=t.channel_id;
 holder:=weft.queue_holder(t,q);
 return result||jsonb_build_object('crossSiteDuplicate',null,'queue',jsonb_build_object(
 'account',case when holder=viewer then (select account from weft.wa_lines where company_id=t.company_id and channel_id=t.channel_id) end,
 'phone',case when holder=viewer and t.contact_id is not null then t.peer_phone end,
 'available',holder is null,'mine',coalesce(holder=viewer,false),'linked',t.contact_id is not null,
 'manager',weft.mail_operator(viewer,q.site_id),'withinWindow',coalesce(t.wa_last>now()-interval '24 hours',false),
 'operators',case when weft.mail_operator(viewer,q.site_id) then q.operators end,
 'contacts',(select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name)),'[]')
 from weft.queue_matches(t.peer_phone) c where weft.queue_contact(viewer,c)
 or (weft.mail_operator(viewer,q.site_id) and c.site_id=any(weft.person_sites(viewer))
 and array['name','phone']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)))));
end $$;

alter table weft.notifications drop constraint notifications_kind,
 add constraint notifications_kind check(kind in ('task_assigned','assistant_confirmation','assistant_reuse','assistant_connected','ai_limit','mail_blocked','mail_expiring','ai_suspended','meta_request','meta_review','meta_expiring','meta_blocked','meta_queue','wa_waiting'));
alter function weft.notification_visible(uuid,weft.notifications) rename to before_queue_notice;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path='' as $$
 select case when p_notification.kind='wa_waiting' then p_notification.recipient=p_person
 else weft.before_queue_notice(p_person,p_notification) end
$$;
alter function weft.notification_view(uuid,weft.notifications) rename to before_queue_view;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path='' as $$
 select case when p_notification.kind='wa_waiting' then jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
 'createdAt',p_notification.created_at,'read',p_notification.read_at is not null)
 else weft.before_queue_view(p_person,p_notification) end where weft.notification_visible(p_person,p_notification)
$$;

create function weft.wa_reconcile(ch uuid,eid text) returns void language sql set search_path='' as $$
 update weft.conversation_messages m set delivery_status=s.status from (
 select eid as external_id,(array_agg(e.state order by array_position(array['read','delivered','failed','sent'],e.state)))[1] status
 from weft.wa_events e join weft.wa_lines l using(company_id,account,phone_id)
 where l.company_id=weft.require_company() and l.channel_id=ch and e.external_id=encode(weft.wa_key(e.company_id,eid),'hex') and e.state is not null group by e.external_id) s
 where m.company_id=weft.require_company() and m.channel_id=ch and m.external_id=s.external_id and m.direction='outbound'
$$;

create function weft.wa_deliver(item weft.wa_events) returns boolean language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); ev jsonb:=item.payload; q weft.conversation_queues; person uuid;
 phone text:=nullif(ev->>'phone',''); uid text:=nullif(ev->>'user',''); peer text;
 cid uuid; tid uuid; mid uuid; recipient uuid; moment timestamptz; matches integer; valid uuid[]; asset uuid;
begin
 select b.* into q from weft.conversation_queues b join weft.wa_lines l using(company_id,channel_id)
 join weft.conversation_channels c on c.company_id=b.company_id and c.id=b.channel_id
 where b.company_id=tenant and l.account=item.account and l.phone_id=item.phone_id and c.active;
 if not found or not weft.wa_enabled() then return false; end if;
 if ev->>'kind'='receipt' then
 update weft.wa_events set state=ev->>'state' where company_id=tenant and fingerprint=item.fingerprint;
 update weft.conversation_messages set external_id=(ev->>'id')
 where company_id=tenant and channel_id=q.channel_id and direction='outbound' and delivery_status='uncertain'
 and id::text=ev->>'correlation' and external_id is null;
 perform weft.wa_reconcile(q.channel_id,(ev->>'id'));
 return true;
 end if;
 if ev->>'kind' is distinct from 'message' or (uid is null and phone is null) then return false; end if;
 peer:=coalesce('u:'||uid,'p:'||phone);
 if phone is not null then
 insert into weft.wa_numbers values(tenant,q.channel_id,weft.wa_key(tenant,peer),weft.wa_key(tenant,'p:'||phone)) on conflict do nothing;
 end if;
 if nullif(ev->>'parentUser','') is not null then
 insert into weft.wa_numbers values(tenant,q.channel_id,weft.wa_key(tenant,peer),weft.wa_key(tenant,'u:'||(ev->>'parentUser'))) on conflict do nothing;
 end if;
 moment:=least(to_timestamp((ev->>'time')::bigint),clock_timestamp());
 if moment='epoch' then moment:=null; end if;
 if ev->>'operation' in ('edit','revoke') and ev->>'original'<>'' then
 select m.id,t.id into mid,tid from weft.conversation_messages m join weft.conversation_threads t
 on (t.company_id,t.id)=(m.company_id,m.thread_id) where m.company_id=tenant and m.channel_id=q.channel_id
 and m.external_id=ev->>'original' and m.direction='inbound' and (t.wa_peer=peer or (t.wa_peer like 'p:%' and uid is not null and weft.wa_key(tenant,t.wa_peer) in (select weft.wa_related(tenant,peer))));
 if not found then
 if ev->>'operation'='revoke' then
 -- Fence a quarantined download and keep only a tombstone until delivery.
 update weft.wa_events e set media_bytes=null,media_lease=null,media_failed=false,
 payload=(e.payload-array['name','mime','media','body'])||jsonb_build_object('body',ev->>'body','removed',true)
 where e.company_id=tenant and e.account=item.account and e.phone_id=item.phone_id and e.payload->>'kind'='message'
 and e.payload->>'id'=ev->>'original' and weft.wa_key(tenant,coalesce('u:'||nullif(e.payload->>'user',''),'p:'||nullif(e.payload->>'phone','')))
 in (select weft.wa_related(tenant,peer));
 if found then return true; end if;
 end if;
 return false;
 end if;
 update weft.conversation_messages set body=ev->>'body',wa_changed=(ev->>'time')::bigint,
 wa_removed=ev->>'operation'='revoke',wa_parent=ev->>'original',
 wa_media=case when ev->>'operation'='edit' then wa_media end,
 wa_filename=case when ev->>'operation'='edit' then wa_filename end,
 wa_mime=case when ev->>'operation'='edit' then wa_mime end,
 wa_lease=case when ev->>'operation'='edit' then wa_lease end,
 mail_skipped=case when ev->>'operation'='edit' then mail_skipped else '{}' end
 where company_id=tenant and id=mid and not wa_removed and
 (ev->>'operation'='revoke' or wa_changed is null or wa_changed<(ev->>'time')::bigint);
 if ev->>'operation'='revoke' then
 -- The unique attachment ID belongs to one message. Links and previews use that same asset.
 for asset in delete from weft.conversation_attachments where company_id=tenant and message_id=mid returning id loop
 delete from weft.private_assets where company_id=tenant and id=asset and purpose='operational';
 delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id=asset;
 end loop;
 end if;
 update weft.conversation_threads set wa_last=greatest(wa_last,moment),last_message_at=clock_timestamp(),awaiting_reply=true where company_id=tenant and id=tid;
 return true;
 end if;
 select array_agg(u) into valid from unnest(q.operators) u where weft.queue_operator(u,q);
 if valid is null then return false; end if;
 if exists(select from weft.conversation_messages where company_id=tenant and channel_id=q.channel_id and external_id=(ev->>'id')) then return true; end if;
 select count(*), (array_agg(c.assignee))[1],(array_agg(c.id))[1] into matches,person,cid from weft.queue_matches(phone) c;
 if matches<>1 then cid:=null; end if;
 if not weft.queue_operator(person,q) or exists(select from weft.queue_matches(phone) c where weft.queue_contact(person,c) is not true) then
 if matches=1 and person is not null and not exists(select from weft.notifications where company_id=tenant and kind='wa_waiting' and notifications.recipient=person and read_at is null) then
 perform weft.notification_person_lock(tenant,person);
 insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
 values(tenant,gen_random_uuid(),person,'wa_waiting',gen_random_uuid(),true,false);
 end if;
 person:=null; cid:=null;
 end if;

 select t.id,coalesce(person,weft.queue_holder(t,q)) into tid,recipient from weft.conversation_threads t
 where t.company_id=tenant and t.channel_id=q.channel_id and t.wa_peer=peer and t.state='open'
 and t.contact_id is not distinct from cid and (person is null or weft.queue_holder(t,q)=person)
 order by t.last_message_at desc limit 1;
 if tid is null then
 recipient:=person;
 insert into weft.conversation_threads(company_id,channel_id,received_by,contact_id,claimed_by,wa_peer,peer_phone,peer_name)
 values(tenant,q.channel_id,coalesce(person,valid[1]),cid,person,peer,phone,coalesce(phone,'WhatsApp')) returning id into tid;
 end if;
 update weft.conversation_threads set awaiting_reply=true,last_message_at=clock_timestamp(),wa_last=greatest(wa_last,moment),
 claimed_by=recipient where company_id=tenant and id=tid;
 insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,external_id,delivery_status,body,origin,label,sent_at,wa_media,wa_parent,wa_filename,wa_mime)
 values(tenant,q.channel_id,tid,'inbound',(ev->>'id'),'received',coalesce(nullif(ev->>'body',''),'[Media]'),'whatsapp','uncertain',
 coalesce(moment,now()),nullif(ev->>'media',''),nullif(ev->>'parent',''),ev->>'name',ev->>'mime') returning id into mid;
 if cid is not null then
 perform weft.bind_subjects('conversation_message',mid,cid,jsonb_build_object('origin','whatsapp','label','uncertain','subjects',jsonb_build_array(cid)),true);
 end if;
 if ev->>'removed'='true' then update weft.conversation_messages set wa_removed=true where company_id=tenant and id=mid; end if;
 if item.media_bytes is not null then
 perform weft.wa_store(mid,item.media_bytes,ev->>'name',ev->>'mime');
 elsif item.media_failed then
 update weft.conversation_messages set wa_media=null,wa_filename=null,wa_mime=null,mail_skipped=array[67108865::bigint]
 where company_id=tenant and id=mid;
 end if;
 update weft.conversation_sequence_enrollments set state='stopped_reply',next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()
 where company_id=tenant and thread_id=tid and state in ('active','paused');
 insert into weft.conversation_alerts(company_id,recipient_id,thread_id,unread_count)
 select tenant,u,tid,1 from unnest(case when recipient is null then valid else array[recipient] end) u
 on conflict(company_id,recipient_id,thread_id) do update set unread_count=case when weft.conversation_alerts.read_at is null then weft.conversation_alerts.unread_count+1 else 1 end,
 read_at=null,created_at=clock_timestamp();
 return true;
end $$;

create function weft.wa_ingest(acct text,ver uuid,batch jsonb) returns void language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); item weft.wa_events; ev jsonb; digest text; removal weft.wa_events; principal text; ch uuid;
begin
 perform weft.lock_team(tenant);
 if not weft.wa_enabled() or not exists(select from weft.wa_keys where company_id=tenant and account=acct and version=ver)
 then raise insufficient_privilege; end if;
 for ev in select value from jsonb_array_elements(batch) loop
 if ev->>'account' not in ('',acct) then raise insufficient_privilege; end if;
 if ev->>'kind'='oversize' then
 update weft.wa_keys set oversize=oversize+1 where company_id=tenant and account=acct;
 continue;
 end if;
 if ev->>'kind'='ignored' then
 update weft.wa_keys set ignored=ignored+1 where company_id=tenant and account=acct;
 continue;
 end if;
 if ev->>'kind' in ('stop','resume') then
 principal:=coalesce('u:'||nullif(ev->>'user',''),'p:'||nullif(ev->>'phone',''));
 if principal is null then continue; end if;
 select channel_id into ch from weft.wa_lines where company_id=tenant and account=acct and phone_id=ev->>'line';
 if found then
 insert into weft.wa_numbers select tenant,ch,weft.wa_key(tenant,principal),weft.wa_key(tenant,k)
 from unnest(array['p:'||nullif(ev->>'phone',''),'u:'||nullif(ev->>'parentUser','')]) k
 where k is not null and k<>principal on conflict do nothing;
 end if;
 -- Preserve the last preference even after resume so a replay cannot undo it.
 insert into weft.wa_oppositions as o(company_id,identity_key,stopped,changed)
 select tenant,k,ev->>'kind'='stop',case when (ev->>'time')::bigint>0 then (ev->>'time')::bigint else extract(epoch from now())::bigint end
 from (select weft.wa_key(tenant,principal) as k union
 select weft.wa_related(tenant,principal) where ev->>'kind'='stop' union
 select weft.wa_key(tenant,'p:'||(ev->>'phone')) where ev->>'phone'<>'') keys
 on conflict(company_id,identity_key) do update set stopped=excluded.stopped,changed=excluded.changed
 where excluded.changed>o.changed or (excluded.changed=o.changed and excluded.stopped);
 continue;
 end if;
 digest:=encode(sha256(convert_to(jsonb_build_array(acct,ev->>'line',ev->>'kind',ev->>'id',ev->>'state',
 case when ev->>'kind'='unprocessed' or ev->>'operation' in ('edit','revoke') then ev end)::text,'UTF8')),'hex');
 insert into weft.wa_events(company_id,fingerprint,account,phone_id,external_id,payload)
 values(tenant,digest,acct,ev->>'line',encode(weft.wa_key(tenant,ev->>'id'),'hex'),ev) on conflict do nothing returning * into item;
 if not found then continue; end if;
 if weft.wa_deliver(item) then
 update weft.wa_events set payload=null,media_bytes=null,media_lease=null where company_id=tenant and fingerprint=digest;
 elsif not exists(select from weft.wa_events where company_id=tenant and payload is not null and fingerprint<>digest and phone_id=item.phone_id and (payload->>'kind'='unprocessed')=(ev->>'kind'='unprocessed')) then
 perform weft.mail_notice('wa_waiting');
 end if;
 -- A revoke can arrive before its original. Apply it in the same commit
 -- so neither a reader nor a downloader can see the intervening content.
 if ev->>'kind'='message' and ev->>'operation' not in ('edit','revoke') then
 for removal in select * from weft.wa_events e where e.company_id=tenant and e.account=acct and e.phone_id=item.phone_id
 and e.payload->>'operation'='revoke' and e.payload->>'original'=ev->>'id' loop
 if weft.wa_deliver(removal) then
 update weft.wa_events set payload=null where company_id=tenant and fingerprint=removal.fingerprint;
 end if;
 end loop;
 end if;
 end loop;
end $$;

create function weft.wa_credentials(acct text) returns table(version uuid,sealed bytea)
language sql security definer set search_path='' as $$
 select k.version,k.sealed from weft.wa_keys k where company_id=weft.require_company() and account=acct and weft.wa_enabled()
$$;
create function weft.wa_manage(op text,data jsonb,cipher bytea) returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); ch uuid; site uuid;
 people uuid[]; acct text:=data->>'account'; line text:=data->>'line'; t weft.conversation_threads;
 q weft.conversation_queues; holder uuid; target uuid:=(data->>'target')::uuid; item weft.wa_events;
 phone text; m record; other weft.conversation_threads;
begin
 if not weft.wa_enabled() then return null; end if;
 if op='export' then
 if not weft.conversation_owner(viewer) then return null; end if;
 return (select to_jsonb(fingerprint||':'||(payload->>'payload')) from weft.wa_events
 where company_id=tenant and payload->>'kind'='unprocessed' and fingerprint>coalesce(data->>'after','')
 order by fingerprint limit 1);
 end if;
 if op='settings' then
 if not weft.conversation_owner(viewer) then return null; end if;
 return jsonb_build_object('pending',(select count(*) from weft.wa_events where company_id=tenant and payload is not null),
 'oversize',(select coalesce(sum(oversize),0) from weft.wa_keys where company_id=tenant),
 'ignored',(select coalesce(sum(ignored),0) from weft.wa_keys where company_id=tenant),
 'unprocessed',(select count(*) from weft.wa_events where company_id=tenant and payload->>'kind'='unprocessed'),
 'lines',coalesce((select jsonb_agg(jsonb_build_object('account',account,'line',phone_id,'site',site_id,'operators',operators,'delegated',delegated,'purpose',purpose,'days',retention_days))
 from weft.wa_lines join weft.conversation_queues using(company_id,channel_id) where company_id=tenant and site_id=any(weft.person_sites(viewer))),'[]'));
 end if;
 perform weft.lock_team(tenant);
 if op='revoke' then
 perform weft.connector_owner();
 update weft.conversation_queues b set delegated=false from weft.wa_lines l
 where l.company_id=tenant and l.account=acct and l.phone_id=line and b.company_id=tenant and b.channel_id=l.channel_id
 and b.site_id=any(weft.person_sites(viewer)) returning b.channel_id into ch;
 if not found then raise insufficient_privilege; end if;
 perform weft.mail_audit('queue.save',ch,false);
 return to_jsonb(ch);
 end if;
 if op='save' then
 perform weft.connector_owner();
 site:=(data->>'site')::uuid;
 select array_agg(distinct u::uuid) into people from jsonb_array_elements_text(data->'operators') u;
 if (site=any(weft.person_sites(viewer))) is not true or people is null then raise insufficient_privilege; end if;
 select channel_id into ch from weft.wa_lines where company_id=tenant and account=acct and phone_id=line;
 if ch is null then
 insert into weft.conversation_channels(company_id,kind,line_key,label) values(tenant,'whatsapp_business','wa_'||replace(gen_random_uuid()::text,'-',''),'WhatsApp '||line) returning id into ch;
 end if;
 insert into weft.conversation_queues values(tenant,ch,site,people,(data->>'delegated')::boolean,nullif(data->>'purpose',''))
 on conflict(company_id,channel_id) do update set operators=excluded.operators,delegated=excluded.delegated,purpose=excluded.purpose
 where conversation_queues.site_id=excluded.site_id returning * into q;
 if not found or exists(select from unnest(people) u where not weft.queue_operator(u,q)) then raise insufficient_privilege; end if;
 insert into weft.wa_lines(company_id,channel_id,account,phone_id,retention_days)
 values(tenant,ch,acct,line,coalesce((data->>'days')::integer,30))
 on conflict(company_id,channel_id) do update set retention_days=excluded.retention_days;
 if cipher is not null then
 insert into weft.wa_keys(company_id,account,version,sealed) values(tenant,acct,(data->>'version')::uuid,cipher)
 on conflict(company_id,account) do update set sealed=excluded.sealed,version=excluded.version;
 end if;
 perform weft.mail_audit('queue.save',ch,q.delegated);
 for item in select * from weft.wa_events where company_id=tenant and account=acct and phone_id=line and payload is not null
 and payload->>'kind'<>'unprocessed' order by created_at limit 100 loop
 if weft.wa_deliver(item) then update weft.wa_events set payload=null,media_bytes=null,media_lease=null where company_id=tenant and fingerprint=item.fingerprint; end if;
 end loop;
 return to_jsonb(ch);
 end if;
 select * into t from weft.conversation_threads where company_id=tenant and id=(data->>'thread')::uuid for update;
 if not found or t.wa_peer is null or weft.conversation_thread_visible(viewer,t) is not true then raise insufficient_privilege; end if;
 select * into q from weft.conversation_queues where company_id=tenant and channel_id=t.channel_id;
 holder:=weft.queue_holder(t,q);
 if op='oppose' then
 if holder is distinct from viewer and not weft.conversation_owner(viewer) then raise insufficient_privilege; end if;
 insert into weft.wa_oppositions(company_id,identity_key,manual) values(tenant,weft.wa_key(tenant,t.wa_peer),true)
 on conflict(company_id,identity_key) do update set manual=true;
 elsif op='claim' and holder is null and t.contact_id is null and weft.queue_operator(viewer,q) then
 target:=viewer;
 elsif op='release' and holder=viewer and t.contact_id is null then target:=null;
 elsif op='assign' and weft.mail_operator(viewer,q.site_id) and t.contact_id is null and weft.queue_operator(target,q) then null;
 elsif op='link' and holder=viewer and t.contact_id is null then
 phone:=coalesce(t.peer_phone,data->>'phone');
 if phone !~ '^[1-9][0-9]{1,19}$' or not exists(select from weft.queue_matches(phone) c where c.id=target and weft.queue_contact(viewer,c)) then raise insufficient_privilege; end if;
 insert into weft.wa_numbers values(tenant,q.channel_id,weft.wa_key(tenant,t.wa_peer),weft.wa_key(tenant,'p:'||phone)) on conflict do nothing;
 update weft.conversation_threads set contact_id=target,peer_phone=phone where company_id=tenant and id=t.id;
 for m in select id from weft.conversation_messages where company_id=tenant and thread_id=t.id loop
 perform weft.bind_subjects('conversation_message',m.id,target,jsonb_build_object('origin','whatsapp','label','uncertain','subjects',jsonb_build_array(target)),true);
 end loop;
 for m in select x.id from weft.conversation_attachments x join weft.conversation_messages msg
 on (msg.company_id,msg.id)=(x.company_id,x.message_id) where msg.company_id=tenant and msg.thread_id=t.id loop
 perform weft.bind_subjects('asset',m.id,target,jsonb_build_object('origin','whatsapp','label','uncertain','subjects',jsonb_build_array(target)),false);
 end loop;
 elsif op='join' and holder=viewer and t.contact_id is not null then
 select * into other from weft.conversation_threads where company_id=tenant and id=target and id<>t.id and channel_id=t.channel_id
 and wa_peer=t.wa_peer and contact_id=t.contact_id and weft.conversation_thread_visible(viewer,conversation_threads) for update;
 if not found or other.state='archived' or exists(select from weft.conversation_messages where company_id=tenant and thread_id=other.id and delivery_status in ('queued','uncertain')) then raise insufficient_privilege; end if;
 update weft.conversation_messages set thread_id=t.id where company_id=tenant and thread_id=other.id;
 update weft.conversation_threads set state='archived',archived_at=now() where company_id=tenant and id=other.id;
 update weft.conversation_threads set wa_last=greatest(wa_last,other.wa_last),last_message_at=greatest(last_message_at,other.last_message_at) where company_id=tenant and id=t.id;
 else raise insufficient_privilege; end if;
 if op in ('claim','release','assign') then update weft.conversation_threads set claimed_by=target where company_id=tenant and id=t.id; end if;
 perform weft.mail_audit('queue.'||op,t.id,null,target);
 return to_jsonb(t.id);
end $$;

create function weft.wa_allowed(viewer uuid,t weft.conversation_threads,initiated boolean) returns boolean language sql stable set search_path='' as $$
 with ids(k) as (select weft.wa_related(t.company_id,t.wa_peer)), subjects(id) as (
 select t.contact_id union select a.contact_id from weft.contact_channels a
 where a.company_id=t.company_id and a.kind='phone'
 and weft.wa_key(a.company_id,'p:'||regexp_replace(a.value,'[^0-9]','','g')) in (select k from ids)
 ), evidence as (
 select rs.subject_id,st.id,st.version,st.value,st.plugin,p.manifest#>'{data,consentEvidence}' as e
 from weft.record_subjects rs join weft.plugin_company_records st on st.company_id=rs.company_id and st.id=rs.record_id
 join weft.plugins p on p.company_id=st.company_id and p.id=st.plugin
 where rs.company_id=t.company_id and rs.kind='plugin' and rs.ended_at is null and rs.subject_id in (select id from subjects)
 and st.resource=p.manifest#>>'{data,consentEvidence,state}'
 )
 select t.state='open' and weft.conversation_thread_visible(viewer,t) and not weft.wa_opposed(t.company_id,t.wa_peer)
 and exists(select from weft.conversation_queues q join weft.conversation_channels c on c.company_id=q.company_id and c.id=q.channel_id
 where q.company_id=t.company_id and q.channel_id=t.channel_id and c.active and q.delegated and weft.queue_holder(t,q)=viewer
 and not exists(select from evidence where value->>(e#>>'{fields,purpose}')=q.purpose and
 (value->>(e#>>'{fields,revoked}')='true' or value->>(e#>>'{fields,revokedAt}') is not null))
 and (case when not initiated then t.wa_last>clock_timestamp()-interval '24 hours'
 else t.peer_phone is not null and exists(select from weft.queue_matches(t.peer_phone) matched where matched.id=t.contact_id) and exists(select from evidence s join weft.plugin_company_records proof on proof.company_id=t.company_id
 and proof.plugin=s.plugin and proof.record_key=s.value->>(s.e#>>'{fields,proofRef}')
 where s.subject_id=t.contact_id and weft.valid_evidence(t.contact_id,q.purpose,jsonb_build_object('state',s.id,'version',s.version,
 'proof',proof.id,'proofVersion',proof.version))) end))
$$;
create function weft.wa_prepare() returns trigger language plpgsql set search_path='' as $$
begin
 if not new.imported and exists(select from weft.wa_lines where company_id=new.company_id and channel_id=new.channel_id) then
 if new.direction='inbound' then
 if not exists(select from weft.wa_events e join weft.wa_lines l using(company_id,account,phone_id)
 where l.company_id=new.company_id and l.channel_id=new.channel_id and e.external_id=encode(weft.wa_key(e.company_id,new.external_id),'hex') and e.payload->>'kind'='message')
 then raise insufficient_privilege; end if;
 else
 if not exists(select from weft.conversation_threads t join weft.conversation_queues q using(company_id,channel_id)
 where t.company_id=new.company_id and t.id=new.thread_id and q.delegated and weft.queue_holder(t,q)=new.author_id
 and t.state='open' and weft.conversation_thread_visible(new.author_id,t)) then raise insufficient_privilege; end if;
 if new.delivery_status<>'sent' or new.client_key like 'seq:%' then raise insufficient_privilege; end if;
 new.delivery_status:='queued';
 end if;
 end if;
 return new;
end $$;
create trigger wa_prepare before insert on weft.conversation_messages for each row execute function weft.wa_prepare();
create function weft.wa_dispatch(op text,mid uuid,params jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
 t weft.conversation_threads; m weft.conversation_messages; l weft.wa_lines; f weft.files;
begin
 perform weft.lock_team(tenant);
 select * into m from weft.conversation_messages where company_id=tenant and id=mid and not imported;
 if not found then return null; end if;
 select * into l from weft.wa_lines where company_id=tenant and channel_id=m.channel_id;
 if not found then return null; end if;
 select * into t from weft.conversation_threads where company_id=tenant and id=m.thread_id;
 if op='download' and m.direction='inbound' and m.wa_media is not null and weft.conversation_thread_visible(viewer,t)
 and weft.conversation_message_visible(viewer,t.contact_id,mid)
 then return jsonb_build_object('account',l.account,'line',l.phone_id,'media',m.wa_media,'name',m.wa_filename,'mime',m.wa_mime); end if;
 if m.author_id is distinct from viewer or m.direction<>'outbound' then raise insufficient_privilege; end if;
 if op='reject' then
 update weft.conversation_messages set delivery_status='failed' where company_id=tenant and id=mid and delivery_status='queued';return null;
 end if;
 if op='finish' and m.delivery_status='uncertain' and m.external_id is null then
 update weft.conversation_messages set external_id=params->>'id',delivery_status='sent' where company_id=tenant and id=mid;
 if length(params->>'user') between 1 and 256 then
 insert into weft.wa_numbers values(tenant,l.channel_id,weft.wa_key(tenant,t.wa_peer),weft.wa_key(tenant,'u:'||(params->>'user'))) on conflict do nothing;
 end if;
 perform weft.wa_reconcile(l.channel_id,params->>'id');
 return 'true';
 end if;
 if m.attachment_file_id is not null then
 perform weft.file_contact_readable(viewer,t.contact_id);
 select * into f from weft.files where company_id=tenant and contact_id=t.contact_id and id=m.attachment_file_id
 and removed_at is null and published_at is not null;
 if not found then raise insufficient_privilege; end if;
 end if;
 if op='preview' and m.delivery_status='queued' then m.wa_template:=params->'template';
 elsif op='claim' and m.delivery_status='queued' then
 update weft.conversation_messages set delivery_status='uncertain',wa_template=params->'template' where company_id=tenant and id=mid returning * into m;
 elsif op<>'live' or m.delivery_status<>'uncertain' then return null; end if;
 if weft.wa_allowed(viewer,t,m.wa_template is not null) is not true then raise insufficient_privilege; end if;
 return jsonb_build_object('account',l.account,'line',l.phone_id,'file',case when f.id is not null then jsonb_build_object('name',f.display_name,'sha',encode(f.sha256,'hex'),'size',f.byte_size) end,'opaque',t.wa_peer like 'u:%','to',case when t.wa_peer like 'u:%' then regexp_replace(t.wa_peer,'^u:','') else t.peer_phone end,'body',m.body);
end $$;

-- The private asset service rechecks the thread when issuing and redeeming a link.
alter function weft.asset_visible(uuid) rename to asset_before_queue;
create function weft.asset_visible(p_asset uuid) returns boolean language plpgsql stable set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
 if exists(select from weft.conversation_attachments x
 join weft.conversation_messages m on (m.company_id,m.id)=(x.company_id,x.message_id)
 join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
 join weft.private_assets a on (a.company_id,a.id)=(x.company_id,x.id)
 where x.company_id=weft.require_company() and x.id=p_asset and a.revoked_at is null and a.purpose='operational'
 and not m.imported and t.contact_id is null and t.wa_peer is not null
 and weft.conversation_thread_visible(viewer,t)
 and not exists(select from weft.record_subjects where company_id=x.company_id and kind='asset' and record_id=x.id))
 then return true; end if;
 return weft.asset_before_queue(p_asset);
end $$;

create function weft.wa_attach(mid uuid,bytes bytea,filename text,mime text) returns uuid language plpgsql security definer set search_path='' as $$
begin
 perform weft.lock_team(weft.require_company());
 if exists(select from weft.conversation_messages where company_id=weft.require_company() and id=mid and direction='outbound') then
 if octet_length(bytes)>8388608 or weft.wa_dispatch('preview',mid,'{}') is null then raise insufficient_privilege; end if;
 elsif weft.wa_dispatch('download',mid,'{}') is null then raise insufficient_privilege; end if;
 return weft.wa_store(mid,bytes,filename,mime);
end $$;

create function weft.wa_store(mid uuid,bytes bytea,filename text,mime text) returns uuid language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); asset uuid:=gen_random_uuid(); cid uuid;
begin
 perform weft.lock_team(tenant);
 if octet_length(bytes) not between 1 and
 coalesce((select max_bytes from weft.asset_import_limits where company_id=tenant),67108864) then raise insufficient_privilege; end if;
 select t.contact_id into cid from weft.conversation_messages m join weft.conversation_threads t
 on (t.company_id,t.id)=(m.company_id,m.thread_id) where m.company_id=tenant and m.id=mid;
 insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,bindings)
 values(tenant,asset,'operational',mime,filename,bytes,sha256(bytes),'{}');
 insert into weft.conversation_attachments(company_id,message_id,position,id) values(tenant,mid,1,asset);
 if cid is not null then
 perform weft.bind_subjects('asset',asset,cid,jsonb_build_object('origin','whatsapp','label','uncertain','subjects',jsonb_build_array(cid)),true);
 end if;
 update weft.conversation_messages set wa_media=null,wa_lease=null,wa_filename=null,wa_mime=null where company_id=tenant and id=mid;
 return asset;
end $$;

-- A short lease fences stale workers and late downloads after deletion.
create function weft.wa_worker(ticket uuid,bytes bytea,filename text,mime text) returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); m weft.conversation_messages; l weft.wa_lines; k weft.wa_keys; cap bigint; held weft.wa_events;
begin
 perform weft.lock_team(tenant);
 if weft.wa_enabled() is not true then return null; end if;
 cap:=least(67108864,coalesce((select max_bytes from weft.asset_import_limits where company_id=tenant),67108864));
 -- Capture even when the line has no eligible operator. Only the signed event
 -- can release its bytes into a message, or expire them with the payload.
 select * into held from weft.wa_events where company_id=tenant and payload->>'kind'='message'
 and nullif(payload->>'media','') is not null and media_bytes is null and not media_failed
 and case when ticket is null then media_retry<=clock_timestamp() else media_lease=ticket end
 order by media_retry limit 1 for update;
 if found then
 if ticket is not null and bytes is not null and octet_length(bytes) between 1 and cap then
 update weft.wa_events set media_bytes=bytes,media_lease=null,payload=payload||jsonb_build_object('name',filename,'mime',mime)
 where company_id=tenant and fingerprint=held.fingerprint;
 return to_jsonb(ticket);
 end if;
 if held.created_at<=clock_timestamp()-interval '7 days' or (ticket is not null and (filename='oversize' or held.media_attempts>=16)) then
 update weft.wa_events set media_failed=true,media_lease=null where company_id=tenant and fingerprint=held.fingerprint;
 perform weft.mail_notice('wa_waiting');
 return null;
 end if;
 if ticket is not null then
 update weft.wa_events set media_lease=null,media_retry=clock_timestamp()+make_interval(mins=>least(360,2^least(held.media_attempts,9))::int)
 where company_id=tenant and fingerprint=held.fingerprint;
 return null;
 end if;
 select * into strict k from weft.wa_keys where company_id=tenant and account=held.account;
 update weft.wa_events set media_lease=gen_random_uuid(),media_attempts=media_attempts+1,media_retry=clock_timestamp()+interval '2 minutes'
 where company_id=tenant and fingerprint=held.fingerprint returning * into held;
 return jsonb_build_object('ticket',held.media_lease,'account',held.account,'line',held.phone_id,'media',held.payload->>'media',
 'name',held.payload->>'name','mime',held.payload->>'mime','version',k.version,'sealed',encode(k.sealed,'base64'),'cap',cap);
 end if;
 select * into m from weft.conversation_messages where company_id=tenant and wa_media is not null and direction='inbound' and not imported
 and case when ticket is null then wa_retry<=clock_timestamp() else wa_lease=ticket end
 order by wa_retry limit 1 for update;
 if not found then return null; end if;
 select * into strict l from weft.wa_lines where company_id=tenant and channel_id=m.channel_id;
 select * into strict k from weft.wa_keys where company_id=tenant and account=l.account;

 if ticket is not null and bytes is not null and octet_length(bytes) between 1 and cap then
 return to_jsonb(weft.wa_store(m.id,bytes,filename,mime));
 end if;
 if m.sent_at<=clock_timestamp()-interval '7 days' or (ticket is not null and (filename='oversize' or m.wa_attempts>=16)) then
 update weft.conversation_messages set wa_media=null,wa_lease=null,wa_filename=null,wa_mime=null,mail_skipped=array[cap+1] where id=m.id and company_id=tenant;
 perform weft.mail_notice('wa_waiting');
 return null;
 end if;
 if ticket is not null then
 update weft.conversation_messages set wa_lease=null,wa_retry=clock_timestamp()+make_interval(mins=>least(360,2^least(m.wa_attempts,9))::int)
 where company_id=tenant and id=m.id;
 return null;
 end if;
 update weft.conversation_messages set wa_lease=gen_random_uuid(),wa_attempts=wa_attempts+1,wa_retry=clock_timestamp()+interval '2 minutes'
 where company_id=tenant and id=m.id returning * into m;
 return jsonb_build_object('ticket',m.wa_lease,'account',l.account,'line',l.phone_id,'media',m.wa_media,
 'name',m.wa_filename,'mime',m.wa_mime,'version',k.version,'sealed',encode(k.sealed,'base64'),'cap',cap);
end $$;
grant execute on function weft.wa_worker(uuid,bytea,text,text) to weft_jobs;

-- Retry bounded batches when permissions return, even without a settings edit.
alter function weft.mail_sweep() rename to sweep_before_queue;
revoke all on function weft.sweep_before_queue() from weft_jobs;
create function weft.mail_sweep() returns void language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); item weft.wa_events;
begin
 perform weft.sweep_before_queue();
 for item in select e.* from weft.wa_events e join weft.wa_lines l using(company_id,account,phone_id)
 join weft.conversation_queues q using(company_id,channel_id)
 join weft.conversation_channels c on c.company_id=q.company_id and c.id=q.channel_id
 where e.company_id=tenant and e.payload is not null and e.payload->>'kind'<>'unprocessed' and c.active
 and exists(select from unnest(q.operators) u where weft.queue_operator(u,q)) order by e.created_at limit 50 loop
 if weft.wa_deliver(item) then update weft.wa_events set payload=null,media_bytes=null,media_lease=null where company_id=tenant and fingerprint=item.fingerprint; end if;
 end loop;
 update weft.wa_events e set payload=null,media_bytes=null,media_lease=null where company_id=tenant and payload is not null and warned_at<=now()-interval '1 day'
 and created_at+make_interval(days=>coalesce((select retention_days from weft.wa_lines l where l.company_id=tenant and l.phone_id=e.phone_id),30))<=now();
 update weft.wa_events e set warned_at=now() where company_id=tenant and payload is not null and warned_at is null
 and created_at+make_interval(days=>coalesce((select retention_days from weft.wa_lines l where l.company_id=tenant and l.phone_id=e.phone_id),30))<=now()+interval '1 day';
 if found then perform weft.mail_notice('wa_waiting'); end if;
end $$;
grant execute on function weft.mail_sweep() to weft_jobs;
-- Extend the guarded message projection and the same eraser used during restore.
-- Require the exact previous definitions at upgrade rather than silently skipping a handler.
do $rights$
declare
 projection text:=pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
 eraser text:=pg_get_functiondef('weft.erase_subject(uuid)'::regprocedure);
 marker text:=$part$jsonb_build_object('at',m.sent_at,'body',m.body)$part$;
begin
 if strpos(projection,marker)=0 or strpos(eraser,'set peer_name=null')=0 or strpos(eraser,'mail_parent=null')=0
 then raise exception 'missing person rights handler'; end if;
 execute replace(projection,marker,marker||$part$
      || case when t.wa_peer is not null and 'phone'=any(fields) then jsonb_build_object(
        'whatsapp',jsonb_build_object('sender',case when t.wa_peer like 'u:%' then regexp_replace(t.wa_peer,'^u:','') else t.peer_phone end,
          'template',m.wa_template,'opposed',weft.wa_opposed(t.company_id,t.wa_peer)))
        else '{}'::jsonb end$part$);
 execute replace(replace(eraser,'set peer_name=null','set wa_peer=null,wa_last=null,peer_name=null'),
   'mail_parent=null','wa_media=null,wa_filename=null,wa_mime=null,wa_lease=null,wa_parent=null,wa_template=null,mail_parent=null');
end $rights$;
-- Privileges
revoke all on function weft.wa_key(uuid,text) from public;
revoke all on function weft.wa_related(uuid,text) from public;
revoke all on function weft.wa_opposed(uuid,text) from public;
revoke all on function weft.wa_enabled() from public;
revoke all on function weft.queue_operator(uuid,weft.conversation_queues) from public;
revoke all on function weft.queue_matches(text) from public;
revoke all on function weft.queue_contact(uuid,weft.contacts) from public;
revoke all on function weft.queue_holder(weft.conversation_threads,weft.conversation_queues) from public;
revoke all on function weft.conversation_thread_visible(uuid,weft.conversation_threads) from public;
revoke all on function weft.conversation_thread_read(uuid) from public;
grant execute on function weft.conversation_thread_read(uuid) to weft_business;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;
revoke all on function weft.wa_reconcile(uuid,text) from public;
revoke all on function weft.wa_deliver(weft.wa_events) from public;
revoke all on function weft.wa_ingest(text,uuid,jsonb) from public;
grant execute on function weft.wa_ingest(text,uuid,jsonb) to weft_business;
revoke all on function weft.wa_credentials(text) from public;
grant execute on function weft.wa_credentials(text) to weft_business;
revoke all on function weft.wa_manage(text,jsonb,bytea) from public;
grant execute on function weft.wa_manage(text,jsonb,bytea) to weft_business;
revoke all on function weft.wa_allowed(uuid,weft.conversation_threads,boolean) from public;
revoke all on function weft.wa_prepare() from public;
revoke all on function weft.wa_dispatch(text,uuid,jsonb) from public;
grant execute on function weft.wa_dispatch(text,uuid,jsonb) to weft_business;
revoke all on function weft.asset_visible(uuid) from public;
revoke all on function weft.wa_attach(uuid,bytea,text,text) from public;
grant execute on function weft.wa_attach(uuid,bytea,text,text) to weft_business;
revoke all on function weft.wa_store(uuid,bytea,text,text) from public;
revoke all on function weft.wa_worker(uuid,bytea,text,text) from public;
revoke all on function weft.mail_sweep() from public;
