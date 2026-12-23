-- SPDX-License-Identifier: AGPL-3.0-only
-- Numeric accounts belong exclusively to Business. A Web account is a session,
-- never a recipient or a phone number supplied in a webhook.
alter table weft.wa_lines drop constraint wa_lines_account_check,
 drop constraint wa_lines_phone_id_check,
 add constraint wa_line_namespace check (
 (account ~ '^[1-9][0-9]{0,19}$' and phone_id ~ '^[1-9][0-9]{0,19}$') or
 (account ~ '^web:[A-Za-z0-9-]{1,128}$' and phone_id ~ '^web:[1-9][0-9]{1,19}$')),
 add column web_since timestamptz, add column web_ready timestamptz,
 add column web_minute integer check(web_minute>0),
 add column web_daily integer check(web_daily>0);
alter table weft.conversation_threads add column web_conflict boolean not null default false,
 add column web_reviewed boolean not null default false,
 add column web_corrected boolean not null default false,
 add column web_cover uuid;
create unique index web_one_cover on weft.conversation_threads(company_id,web_cover)
 where web_cover is not null and state='open';
create unique index wa_one_session on weft.wa_lines(company_id,account) where account like 'web:%';
alter table weft.conversation_messages add column web_attempt timestamptz,
 add column web_failure text, add column web_appointment jsonb;
create index web_line_attempts on weft.conversation_messages(company_id,channel_id,web_attempt)
 where web_attempt is not null;

create function weft.wa_active(acct text) returns boolean language sql stable set search_path='' as $$
 select case when acct like 'web:%' then weft.conversations_enabled() and exists(
 select from weft.plugins where company_id=weft.require_company() and plugin_id='com.weft.whatsapp-web'
 and manifest->>'publisher'='weft' and state='enabled') else weft.wa_enabled() end
$$;
revoke all on function weft.wa_active(text) from public;

create function weft.web_audit(subject uuid,operation text) returns void language plpgsql set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); fact uuid:=gen_random_uuid();
begin
 perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.conversations.queue.save',1,'user',viewer,'conversation_mail',30);
 perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.conversations.queue.save',1,'user',viewer,
 jsonb_build_object('target',subject,'operation',operation));
 perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.web_audit(uuid,text) from public;

-- Use the same candidate rule in the review menu and the write path.
create function weft.web_candidate(viewer uuid,q weft.conversation_queues,c weft.contacts)
returns boolean language sql stable set search_path='' as $$
 select c.site_id=q.site_id and weft.queue_operator(c.assignee,q) and weft.queue_contact(c.assignee,c)
 and array['name','phone']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)
$$;
revoke all on function weft.web_candidate(uuid,weft.conversation_queues,weft.contacts) from public;

-- A temporary queue thread never inherits the decided contact's private messages.
-- Finish coverage on return, correction or merge. Only open threads can send.
create function weft.web_end_cover(tenant uuid,decision uuid) returns void language sql set search_path='' as $$
 with closed as (
 update weft.conversation_threads set state='archived',archived_at=now(),awaiting_reply=false
 where company_id=tenant and web_cover=decision and state='open' returning id)
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked'
 where company_id=tenant and thread_id in (select id from closed) and delivery_status='queued'
$$;
revoke all on function weft.web_end_cover(uuid,uuid) from public;

-- Coverage stays unlinked for queue access. Only person rights follow the
-- original decision, including after either thread is archived.
create function weft.web_covers(subjects uuid[]) returns uuid[] language sql stable set search_path='' as $$
 select array(select t.id from weft.conversation_threads t join weft.conversation_threads d
 on (d.company_id,d.id)=(t.company_id,t.web_cover)
 where t.company_id=weft.require_company() and d.contact_id=any(subjects))
$$;
revoke all on function weft.web_covers(uuid[]) from public;

-- Queue originals have no subject bindings of their own. Never take another
-- person's material along with the rest of the coverage conversation.
create function weft.web_cover_assets(covers uuid[],subject uuid) returns setof uuid language sql stable set search_path='' as $$
 select x.id from weft.conversation_messages m join weft.conversation_attachments x
 on (x.company_id,x.message_id)=(m.company_id,m.id)
 where m.company_id=weft.require_company() and m.thread_id=any(covers)
 and not weft.rights_shared(subject,'conversation_message',m.id)
 and not weft.rights_shared(subject,'asset',x.id)
$$;
revoke all on function weft.web_cover_assets(uuid[],uuid) from public;

-- Preserve the actual subject of a reviewed archive in list, detail and holder checks.
create function weft.web_thread_contact(t weft.conversation_threads) returns uuid language sql stable set search_path='' as $$
 select case when t.web_reviewed and t.state='archived' then t.contact_id else weft.conversation_contact(t.contact_id) end
$$;
revoke all on function weft.web_thread_contact(weft.conversation_threads) from public;

-- Only live, single-subject WhatsApp bindings can use the original contact's
-- permissions. Shared, imported and revoked records keep the ordinary checks.
create function weft.web_bound(k text,item uuid,subject uuid) returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.record_subjects s where s.company_id=weft.require_company()
 and s.kind=k and s.record_id=item and s.subject_id=subject and s.origin='whatsapp' and s.ended_at is null)
 and not weft.rights_shared(subject,k,item)
$$;
revoke all on function weft.web_bound(text,uuid,uuid) from public;

create function weft.web_asset_contact(item uuid) returns uuid language plpgsql stable set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); original record;
begin
 select t as thread,m.id as message,c as person into original from weft.conversation_attachments x
 join weft.conversation_messages m on (m.company_id,m.id)=(x.company_id,x.message_id)
 join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
 join weft.contacts c on (c.company_id,c.id)=(t.company_id,t.contact_id)
 join weft.private_assets a on (a.company_id,a.id)=(x.company_id,x.id)
 where x.company_id=weft.require_company() and x.id=item and t.web_reviewed and not m.imported
 and a.purpose='operational' and a.revoked_at is null;
 if found and weft.conversations_enabled() and weft.conversation_thread_visible(viewer,original.thread)
 and weft.web_bound('asset',item,(original.person).id)
 and weft.web_bound('conversation_message',original.message,(original.person).id)
 and 'files'=any(weft.visible_fields(viewer,'contact',(original.person).id,array[(original.person).site_id],(original.person).assignee))
 then return (original.person).id; end if;
 return null;
end $$;
revoke all on function weft.web_asset_contact(uuid) from public;

-- A contact decision must never transfer private history to a different audience.
-- Keep the old bindings, including attachment and disclosure reviews. The new
-- thread has neither a reply window nor proof of a prior inbound message.
create function weft.web_restart(prior weft.conversation_threads,pending boolean)
returns weft.conversation_threads language plpgsql set search_path='' as $$
declare fresh weft.conversation_threads;
begin
 perform weft.web_end_cover(prior.company_id,prior.id);
 update weft.conversation_threads set state='archived',archived_at=now(),awaiting_reply=false,web_conflict=false,web_corrected=not pending
 where company_id=prior.company_id and id=prior.id;
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked'
 where company_id=prior.company_id and thread_id=prior.id and delivery_status='queued';
 -- A simultaneous number conflict can already have its own pending history.
 if pending then
 select * into fresh from weft.conversation_threads where company_id=prior.company_id
 and channel_id=prior.channel_id and wa_peer=prior.wa_peer and peer_phone=prior.peer_phone
 and state='open' and web_conflict and contact_id is null;
 if found then return fresh; end if;
 end if;
 -- Use the verified number as the display label, never the previous person's name.
 insert into weft.conversation_threads(company_id,channel_id,received_by,wa_peer,peer_phone,peer_name,web_conflict,web_reviewed)
 values(prior.company_id,prior.channel_id,prior.received_by,prior.wa_peer,prior.peer_phone,prior.peer_phone,pending,not pending)
 returning * into fresh;
 return fresh;
end $$;
revoke all on function weft.web_restart(weft.conversation_threads,boolean) from public;

-- Merge and undo move phone channels before changing merged_into. Reopen review
-- in that transaction, even if the line is disabled or no message arrives.
-- This automatic hold is a policy fact, independent of the merge credential.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days)
 values('core.conversations.queue.merge_review',1,'conversation_thread','{policy}',365);
create function weft.web_merge_review() returns trigger language plpgsql set search_path='' as $$
declare prior weft.conversation_threads; fresh weft.conversation_threads;
begin
 for prior in select t.* from weft.conversation_threads t where t.company_id=new.company_id
 and t.state='open' and t.web_reviewed and t.contact_id=coalesce(old.merged_into,new.id)
 and (new.merged_into is not null or not exists(
 select from weft.queue_matches(t.peer_phone) c where c.id=t.contact_id)) for update loop
 fresh:=weft.web_restart(prior,true);
 perform weft.write_action_fact(gen_random_uuid(),'succeeded','system','policy','cli',
 'core.conversations.queue.merge_review',1,'conversation_thread',fresh.id,
 jsonb_build_object('target',fresh.id,'previous',prior.id,'operator',weft.require_person(),
 'operation',case when new.merged_into is null then 'unmergeReview' else 'mergeReview' end));
 end loop;
 return new;
end $$;
revoke all on function weft.web_merge_review() from public;
create trigger web_merge_review after update of merged_into on weft.contacts
 for each row when (new.merged_into is distinct from old.merged_into) execute function weft.web_merge_review();

-- Amend only the provider boundaries of the shared implementation. Fail the
-- migration if the expected function body changed instead of losing a guard.
do $patch$
declare r record; src text;
begin
 for r in select * from (values
 ('conversation_thread_visible(uuid,weft.conversation_threads)','not weft.wa_enabled()',
 'not exists(select from weft.wa_lines where company_id=q.company_id and channel_id=q.channel_id and weft.wa_active(account))'),
 -- A merge into another assignee's contact cannot give them the archived history.
 ('queue_holder(weft.conversation_threads,weft.conversation_queues)','weft.conversation_contact(t.contact_id)','weft.web_thread_contact(t)'),
 ('conversation_history(uuid)','weft.conversation_contact(t.contact_id)','weft.web_thread_contact(t)'),
 ('conversation_threads_list(text,text,text,uuid,integer)','weft.conversation_contact(t.contact_id)','weft.web_thread_contact(t)'),
 -- The owner can recover a reviewed history only while its holder is ineligible.
 -- Read access is not queue ownership and does not permit a send.
 ('conversation_thread_visible(uuid,weft.conversation_threads)','holder:=weft.queue_holder(thread_row,q);',
 $s$holder:=weft.queue_holder(thread_row,q);
 if holder is null and thread_row.web_reviewed and thread_row.contact_id is not null then
 return weft.conversation_owner(viewer) and weft.mail_operator(viewer,q.site_id) and exists(
 select from weft.contacts c where c.company_id=thread_row.company_id and c.id=thread_row.contact_id
 and c.site_id=any(weft.person_sites(viewer))
 and array['name','notes','phone']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee));
 end if;$s$),
 ('conversation_message_visible(uuid,uuid,uuid)','select contact is null or (',
 $s$select contact is null or exists(select from weft.conversation_messages m
 join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
 where m.company_id=weft.require_company() and m.id=message and not m.imported
 and t.web_reviewed and t.contact_id=contact and weft.web_bound('conversation_message',message,contact)
 and weft.conversation_thread_visible(viewer,t)) or ($s$),
 ('asset_visible(uuid)','return weft.asset_before_queue(p_asset);',
 $s$if weft.web_asset_contact(p_asset) is not null then return true; end if;
 return weft.asset_before_queue(p_asset);$s$),
 -- A merged contact cannot accept a new contact action. Record the operation
 -- on the Web original without attributing the access to the survivor.
 ('asset_trace(uuid,text)','for subject in with recursive path(id) as (',
 $s$if exists(select from weft.contacts c where c.company_id=weft.require_company()
 and c.id=(select weft.web_asset_contact(item)) and c.merged_into is not null) then
 perform weft.web_audit(item,'asset.'||op);
 return;
 end if;
 for subject in with recursive path(id) as ($s$),
 -- Hidden ancestors already set review in the contact tree. Check every channel
 -- within the visible branches, including empty threads and disabled providers.
 ('person_request(uuid,text)','visible uuid[];', 'visible uuid[]; covers uuid[];'),
 ('person_request(uuid,text)','excluded:=array(select v.row_id',
 $s$covers:=weft.web_covers(visible);
 review:=review or exists(select from weft.conversation_threads t
 where t.company_id=tenant and (t.contact_id=any(visible) or t.id=any(covers))
 and (t.web_corrected or (weft.conversations_enabled() and weft.conversation_thread_visible(viewer,t)) is not true))
 or exists(select from weft.conversation_messages m where m.company_id=tenant and m.thread_id=any(covers)
 and weft.rights_shared(p_subject,'conversation_message',m.id));
 excluded:=array(select v.row_id$s$),
 ('person_request(uuid,text)','where t.company_id=tenant and t.contact_id=any(visible) and weft.conversations_enabled()',
 'where t.company_id=tenant and (t.contact_id=any(visible) or t.id=any(covers)) and weft.conversations_enabled()'),
 ('person_request(uuid,text)', 'and not weft.rights_shared(t.contact_id,''conversation_message'',m.id)',
 'and not weft.rights_shared(coalesce(t.contact_id,p_subject),''conversation_message'',m.id)'),
 ('person_request(uuid,text)','review:=review or exists(select from weft.conversation_attachments x',
 $s$originals:=originals||array(select id from weft.web_cover_assets(covers,p_subject) id where weft.asset_visible(id));
 review:=review or exists(select from weft.conversation_attachments x$s$),
 ('person_request(uuid,text)','t.contact_id=any(visible) and not x.id=any(originals)',
 '(t.contact_id=any(visible) or t.id=any(covers)) and not x.id=any(originals)'),
 ('erase_subject(uuid)','declare tenant uuid:=weft.require_company();',
 'declare tenant uuid:=weft.require_company(); covers uuid[]:=weft.web_covers(array[p_subject]);'),
 ('erase_subject(uuid)','update weft.conversation_messages set body=',
 $s$with removed as (
 delete from weft.conversation_attachments where company_id=tenant
 and id in (select weft.web_cover_assets(covers,p_subject)) returning id)
 delete from weft.private_assets where company_id=tenant and id in (select id from removed);
 update weft.conversation_messages set body=$s$),
 ('erase_subject(uuid)','thread_id in(select id from weft.conversation_threads where contact_id=erase_subject.p_subject)',
 $s$(thread_id in(select id from weft.conversation_threads where contact_id=erase_subject.p_subject)
 or (thread_id=any(covers) and not weft.rights_shared(p_subject,'conversation_message',id)))$s$),
 ('erase_subject(uuid)','and contact_id=erase_subject.p_subject;', 'and (contact_id=erase_subject.p_subject or id=any(covers));'),
 ('erase_subject(uuid)','wa_peer=null','wa_peer=null,web_cover=null,web_conflict=false,web_reviewed=false,web_corrected=false'),
 ('erase_subject(uuid)','wa_template=null','wa_template=null,web_appointment=null,web_failure=null'),
 ('wa_deliver(weft.wa_events)','awaiting_reply=true where company_id=tenant and id=tid;',
 $s$awaiting_reply=true where company_id=tenant and id=tid and (item.account not like 'web:%' or state<>'archived');$s$),
 ('wa_deliver(weft.wa_events)','not weft.wa_enabled()','not weft.wa_active(item.account)'),
 ('wa_ingest(text,uuid,jsonb)','if weft.wa_deliver(item) then',
 $s$if acct like 'web:%' and ev?'inline' then
 update weft.wa_events set media_bytes=decode(ev->>'inline','base64'),payload=payload-'inline'
 where company_id=tenant and fingerprint=digest returning * into item;
 end if;
 if weft.wa_deliver(item) then$s$),
 -- If the last operator leaves, site reviewers can still open the queue and
 -- arrange coverage. They receive no claim or sending rights from this alert.
 ('wa_deliver(weft.wa_events)','if valid is null then return false; end if;',
 $s$if valid is null and item.account like 'web:%' and exists(
 select from weft.conversation_threads t where t.company_id=tenant and t.channel_id=q.channel_id
 and t.wa_peer=peer and t.peer_phone=phone and t.state='open' and (t.web_reviewed or t.web_conflict)) then
 select array_agg(distinct r.user_id) into valid from weft.user_roles r
 where r.company_id=tenant and weft.mail_operator(r.user_id,q.site_id);
 end if;
 if valid is null then return false; end if;$s$),
 ('wa_deliver(weft.wa_events)','if matches<>1 then cid:=null; end if;',
 $s$if matches<>1 then cid:=null; end if;
 if item.account like 'web:%' and (matches<>1 or ev?'review' or exists(
 select from weft.conversation_threads t where t.company_id=tenant and t.channel_id=q.channel_id
 and t.wa_peer=peer and t.peer_phone=phone and t.state='open' and
 ((t.web_reviewed and not t.web_conflict) or (t.web_conflict and t.contact_id is null))))
 then cid:=null; person:=null; end if;$s$),
 -- Route later deliveries to the exact reviewed pair, including a deliberate
 -- non-link. A duplicate contact or a changed assignee cannot pick a new thread.
 -- Only an unlinked pending pair suppresses normal matching during a hold.
 -- A message for the previous number can still belong to its linked thread.
 ('wa_deliver(weft.wa_events)','order by t.last_message_at desc limit 1;',
 $s$order by t.web_conflict desc,t.last_message_at desc limit 1;
 if item.account like 'web:%' then
 declare decision weft.conversation_threads;
 begin
 select * into decision from weft.conversation_threads t where t.company_id=tenant and t.channel_id=q.channel_id
 and t.wa_peer=peer and t.peer_phone=phone and t.state='open'
 and t.web_reviewed and not t.web_conflict and ev->>'review' is distinct from 'pending';
 if found then
 tid:=decision.id;
 recipient:=weft.queue_holder(decision,q);
 cid:=decision.contact_id;
 if cid is not null and recipient is null then
 cid:=null;
 select t.id,weft.queue_holder(t,q) into tid,recipient from weft.conversation_threads t
 where t.company_id=tenant and t.web_cover=decision.id and t.state='open';
 if not found then
 insert into weft.conversation_threads(company_id,channel_id,received_by,wa_peer,peer_phone,peer_name,web_cover)
 values(tenant,q.channel_id,valid[1],peer,phone,phone,decision.id) returning id into tid;
 end if;
 elsif cid is not null then
 perform weft.web_end_cover(tenant,decision.id);
 end if;
 end if;
 end;
 end if;$s$),
 ('wa_deliver(weft.wa_events)','and t.contact_id is not distinct from cid',
 $s$and t.web_cover is null and (item.account not like 'web:%' or t.peer_phone is not distinct from phone)
 and t.contact_id is not distinct from cid$s$),
 ('wa_deliver(weft.wa_events)','claimed_by=recipient where',
 $s$claimed_by=recipient,web_conflict=web_conflict or ev->>'review' is not distinct from 'pending' where$s$),
 ('wa_deliver(weft.wa_events)','elsif item.media_failed then','elsif item.media_failed or ev->>''skipped''=''true'' then'),
 ('wa_ingest(text,uuid,jsonb)','not weft.wa_enabled()','not weft.wa_active(acct)'),
 ('wa_credentials(text)','weft.wa_enabled()','weft.wa_active(acct)'),
 -- A manager may correct a reviewed link without acquiring the assignee's
 -- permission to read its messages. The resolve branch checks the site below.
 ('wa_manage(text,jsonb,bytea)','or weft.conversation_thread_visible(viewer,t) is not true then',
 $s$or (weft.conversation_thread_visible(viewer,t) is not true
 and (op='resolve' and t.web_reviewed) is not true) then$s$),
 ('wa_manage(text,jsonb,bytea)','if op=''oppose'' then',
 $s$if t.web_cover is not null and (op='link' or t.state<>'open') then raise insufficient_privilege; end if;
 if op='resolve' then
 if not weft.wa_active('web:') or t.state<>'open' or t.peer_phone is null
 or (t.web_conflict and t.contact_id is not null)
 or (not t.web_reviewed and not t.web_conflict)
 or weft.mail_operator(viewer,q.site_id) is not true or weft.conversation_manager(viewer) is not true
 or not exists(select from weft.wa_lines where company_id=tenant and channel_id=q.channel_id and web_since is not null)
 then raise insufficient_privilege; end if;
 -- Preserve the prior contact's history. A decision only binds the new conversation.
 update weft.conversation_threads set state='archived',archived_at=now(),web_conflict=false,web_corrected=web_reviewed
 where company_id=tenant and channel_id=t.channel_id and wa_peer=t.wa_peer and id<>t.id
 and state='open' and web_conflict and contact_id is not null;
 if t.contact_id is not null and t.contact_id is distinct from target then
 t:=weft.web_restart(t,false);
 else
 update weft.conversation_threads set web_reviewed=true,web_conflict=false
 where company_id=tenant and id=t.id;
 end if;
 perform weft.web_audit(t.id,case when target is null then 'unlinked' else 'confirmed' end);
 if target is null then return to_jsonb(t.id); end if;
 elsif op='link' and (t.web_conflict or t.web_reviewed) then raise insufficient_privilege;
 end if;
 if op='oppose' then$s$),
 ('wa_manage(text,jsonb,bytea)','elsif op=''link'' and holder=viewer and t.contact_id is null then',
 $s$elsif op='resolve' or (op='link' and holder=viewer and t.contact_id is null) then$s$),
 ('wa_manage(text,jsonb,bytea)','insert into weft.wa_numbers values',
 $s$if op='resolve' and t.contact_id=target then
 perform weft.mail_audit('queue.link',t.id,null,target);
 return to_jsonb(t.id);
 end if;
 insert into weft.wa_numbers values$s$),
 ('wa_manage(text,jsonb,bytea)','c.id=target and weft.queue_contact(viewer,c)',
 $s$c.id=target and case when op='resolve' then weft.web_candidate(viewer,q,c) else weft.queue_contact(viewer,c) end$s$),
 ('conversation_thread_read(uuid)',
 $s$from weft.queue_matches(t.peer_phone) c where weft.queue_contact(viewer,c)
 or (weft.mail_operator(viewer,q.site_id) and c.site_id=any(weft.person_sites(viewer))
 and array['name','phone']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))$s$,
 $s$from weft.queue_matches(t.peer_phone) c where case when t.web_conflict or t.web_reviewed then
 weft.mail_operator(viewer,q.site_id) and weft.web_candidate(viewer,q,c)
 else weft.queue_contact(viewer,c) or (weft.mail_operator(viewer,q.site_id) and c.site_id=any(weft.person_sites(viewer))
 and array['name','phone']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)) end$s$),
 ('wa_manage(text,jsonb,bytea)','jsonb_build_array(target)),false);',
 $s$jsonb_build_array(target)),op='resolve');$s$),
 ('wa_manage(text,jsonb,bytea)','if not found or other.state=''archived''',
 $s$if not found or t.web_reviewed or other.web_reviewed or t.web_conflict or other.web_conflict or other.state='archived'$s$),
 ('wa_manage(text,jsonb,bytea)','perform weft.mail_audit(''queue.''||op',
 $s$if op='resolve' then op:='link'; end if;
 perform weft.mail_audit('queue.'||op$s$),
 ('wa_manage(text,jsonb,bytea)','phone:=coalesce(t.peer_phone,data->>''phone'');',
 $s$if t.peer_phone is null and exists(select from weft.wa_lines where company_id=tenant and channel_id=t.channel_id and web_since is not null)
 then raise insufficient_privilege; end if;
 phone:=coalesce(t.peer_phone,data->>'phone');$s$),
 ('wa_manage(text,jsonb,bytea)','if not weft.wa_enabled() then return null; end if;',
 $s$if op in ('save','revoke','settings','export') then
 if not weft.wa_enabled() or coalesce(acct,'') like 'web:%' or coalesce(line,'') like 'web:%' then return null; end if;
 end if;$s$),
 ('wa_manage(text,jsonb,bytea)','where company_id=tenant and site_id=any','where company_id=tenant and account not like ''web:%'' and site_id=any'),
 ('wa_manage(text,jsonb,bytea)','where company_id=tenant and payload','where company_id=tenant and account not like ''web:%'' and payload'),
 ('wa_manage(text,jsonb,bytea)','from weft.wa_keys where company_id=tenant)','from weft.wa_keys where company_id=tenant and account not like ''web:%'')'),
 ('wa_dispatch(text,uuid,jsonb)','channel_id=m.channel_id;','channel_id=m.channel_id and account not like ''web:%'';'),
 ('conversation_thread_read(uuid)','holder:=weft.queue_holder(t,q);',
 $s$holder:=weft.queue_holder(t,q);
 if holder is null and t.web_reviewed and t.contact_id is not null then perform weft.web_audit(t.id,'recoveryRead'); end if;$s$),
 ('conversation_thread_read(uuid)', '''skipped'',m.mail_skipped','''webFailure'',m.web_failure,''skipped'',m.mail_skipped'),
 ('conversation_thread_read(uuid)', '''available'',holder is null','''conflict'',t.web_conflict,''reviewed'',t.web_reviewed,''unverified'',t.peer_phone is null,''cover'',t.web_cover is not null,''available'',holder is null and (not t.web_reviewed or t.contact_id is null) and (t.web_cover is null or t.state=''open'')')
 ) changes(signature,needle,replacement) loop
 src:=pg_get_functiondef(('weft.'||r.signature)::regprocedure);
 if strpos(src,r.needle)=0 then raise exception 'Missing boundary in %',r.signature; end if;
 execute replace(src,r.needle,r.replacement);
 end loop;
end $patch$;

create function weft.web_line(op text,data jsonb,cipher bytea) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
 acct text:='web:'||(data->>'session'); line text:='web:'||(data->>'phone');
 ch uuid; site uuid; people uuid[]; q weft.conversation_queues; prev weft.wa_lines;
 daily integer:=(data->>'daily')::integer;
begin
 if not weft.wa_active('web:') then return null; end if;
 if op='reviews' then
 -- Only decision metadata for linked threads outside the manager's inbox.
 return coalesce((select jsonb_agg(jsonb_build_object('thread',t.id,'line',c.label,'phone',t.peer_phone,
 'contacts',(select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'name',a.name)),'[]')
 from weft.queue_matches(t.peer_phone) a where weft.web_candidate(viewer,b,a))))
 from weft.conversation_threads t join weft.conversation_queues b using(company_id,channel_id)
 join weft.conversation_channels c on c.company_id=t.company_id and c.id=t.channel_id
 where t.company_id=tenant and t.web_reviewed and not t.web_conflict and t.contact_id is not null and t.state='open'
 and weft.mail_operator(viewer,b.site_id) and weft.conversation_thread_visible(viewer,t) is not true),'[]');
 end if;
 if not weft.conversation_owner(viewer) then return null; end if;
 if op='settings' then
 return coalesce((select jsonb_agg(jsonb_build_object('session',substr(account,5),'phone',substr(phone_id,5),
 'label',c.label,'site',q1.site_id,'operators',q1.operators,'purpose',q1.purpose,'delegated',q1.delegated,
 'ignored',(select ignored from weft.wa_keys k where k.company_id=l.company_id and k.account=l.account),
 'minute',web_minute,'daily',web_daily,'conflict',exists(
 select from weft.conversation_threads t where t.company_id=l.company_id and t.channel_id=l.channel_id and t.state='open' and t.web_conflict)))
 from weft.wa_lines l join weft.conversation_queues q1 using(company_id,channel_id)
 join weft.conversation_channels c on c.company_id=l.company_id and c.id=l.channel_id
 where l.company_id=tenant and l.web_since is not null and q1.site_id=any(weft.person_sites(viewer))),'[]');
 end if;
 perform weft.lock_team(tenant);
 perform weft.connector_owner();
 select * into prev from weft.wa_lines where company_id=tenant and account=acct;
 ch:=prev.channel_id;
 if op='control' then
 if not exists(select from weft.conversation_queues where company_id=tenant and channel_id=ch
 and site_id=any(weft.person_sites(viewer))) then raise insufficient_privilege; end if;
 if data->>'action' in ('start','logout','qr') then perform weft.web_audit(ch,data->>'action'); end if;
 if data->>'action'='ready' and prev.web_ready is null and exists(select from weft.wa_keys where company_id=tenant
 and account=acct and version=(data->>'version')::uuid) then
 update weft.wa_lines set web_ready=clock_timestamp() where company_id=tenant and channel_id=ch;
 end if;
 return to_jsonb(substr(prev.phone_id,5));
 end if;
 if op<>'save' or (data->>'minute')::integer is null then raise insufficient_privilege; end if;
 site:=(data->>'site')::uuid;
 select array_agg(distinct u::uuid) into people from jsonb_array_elements_text(data->'operators') u;
 if (site=any(weft.person_sites(viewer))) is not true or people is null then raise insufficient_privilege; end if;
 if ch is null then
 if cipher is null or data->>'ack' is distinct from 'true' then raise insufficient_privilege; end if;
 insert into weft.conversation_channels(company_id,kind,line_key,label)
 values(tenant,'whatsapp_web','web_'||replace(gen_random_uuid()::text,'-',''),data->>'label') returning id into ch;
 perform weft.web_audit(ch,'warningAccepted');
 elsif prev.phone_id is distinct from line then raise insufficient_privilege;
 end if;
 if daily is not null and daily is distinct from prev.web_daily and data->>'risk' is distinct from 'true'
 then raise insufficient_privilege; end if;
 insert into weft.conversation_queues(company_id,channel_id,site_id,operators,delegated,purpose)
 values(tenant,ch,site,people,(data->>'delegated')::boolean,nullif(data->>'purpose',''))
 on conflict(company_id,channel_id) do update set operators=excluded.operators,delegated=excluded.delegated,purpose=excluded.purpose
 where conversation_queues.site_id=excluded.site_id returning * into q;
 if not found or exists(select from unnest(people) u where weft.queue_operator(u,q) is not true)
 then raise insufficient_privilege; end if;
 insert into weft.wa_lines(company_id,channel_id,account,phone_id,web_since,web_minute,web_daily)
 values(tenant,ch,acct,line,clock_timestamp(),(data->>'minute')::integer,daily)
 on conflict(company_id,channel_id) do update set web_minute=excluded.web_minute,web_daily=excluded.web_daily;
 if cipher is not null then
 insert into weft.wa_keys(company_id,account,version,sealed) values(tenant,acct,(data->>'version')::uuid,cipher)
 on conflict(company_id,account) do update set sealed=excluded.sealed,version=excluded.version;
 end if;
 perform weft.mail_audit('queue.save',ch,q.delegated);
 if daily is distinct from prev.web_daily or prev.web_minute is distinct from (data->>'minute')::integer then
 declare fact uuid:=gen_random_uuid();
 begin
 perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.conversations.queue.save',1,'user',viewer,'conversation_mail',30);
 perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.conversations.queue.save',1,'user',viewer,
 jsonb_build_object('target',ch,'previousDaily',prev.web_daily,'daily',daily,'minute',(data->>'minute')::integer));
 perform weft.close_attempt_row(fact);
 end;
 end if;
 return to_jsonb(ch);
end $$;
revoke all on function weft.web_line(text,jsonb,bytea) from public;
grant execute on function weft.web_line(text,jsonb,bytea) to weft_business;

-- Keep the signed delivery key independently of the provider message ID.
-- Replays cannot restore an attachment after erasure.
create function weft.web_receive(acct text,ver uuid,delivery text,event jsonb,media bytea)
returns void language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); l weft.wa_lines; peer text; number text; conflict boolean:=false;
begin
 perform weft.lock_team(tenant);
 select * into strict l from weft.wa_lines where company_id=tenant and account=acct and web_since is not null;
 if not weft.wa_active(acct) or not exists(select from weft.wa_keys where company_id=tenant and account=acct and version=ver)
 then raise insufficient_privilege; end if;
 insert into weft.wa_events(company_id,fingerprint,account,phone_id,external_id)
 values(tenant,'web:'||encode(weft.wa_key(tenant,acct||':'||delivery),'hex'),acct,l.phone_id,'')
 on conflict do nothing;
 if not found then return; end if;
 event:=event||jsonb_build_object('account',acct,'line',l.phone_id);
 peer:='u:'||nullif(event->>'user',''); number:=nullif(event->>'phone','');
 if peer is not null and number is not null then
 insert into weft.wa_numbers(company_id,channel_id,identity_key,phone)
 values(tenant,l.channel_id,weft.wa_key(tenant,peer),weft.wa_key(tenant,'p:'||number)) on conflict do nothing;
 -- A reviewed pair stays separate unless a manager explicitly linked it.
 if exists(select from weft.conversation_threads t where t.company_id=tenant and t.channel_id=l.channel_id
 and t.wa_peer=peer and t.peer_phone=number and t.state='open' and t.web_reviewed
 and (t.contact_id is null or exists(select from weft.queue_matches(number) c where c.id=t.contact_id))) then
 if exists(select from weft.conversation_threads t where t.company_id=tenant and t.channel_id=l.channel_id
 and t.wa_peer=peer and t.peer_phone=number and t.state='open' and t.web_reviewed and t.contact_id is null)
 then event:=event||jsonb_build_object('review','unlinked'); end if;
 elsif exists(select from weft.conversation_threads t where t.company_id=tenant and t.state='open'
 and t.contact_id is not null and t.wa_peer=peer and (select count(*) from weft.queue_matches(number))=1
 and exists(select from weft.queue_matches(number) c where c.id<>weft.conversation_contact(t.contact_id)))
 -- A phone-only Web event stores a self-edge. Other Web senders are privacy IDs.
 -- Keep this check independent of thread and contact retention.
 or (exists(select from weft.wa_numbers n join weft.wa_lines b using(company_id,channel_id)
 where n.company_id=tenant and b.web_since is not null and n.phone=weft.wa_key(tenant,'p:'||number)
 and n.identity_key not in (n.phone,weft.wa_key(tenant,peer)))
 and not exists(select from weft.conversation_threads prior where prior.company_id=tenant and prior.state='open'
 and prior.wa_peer=peer and prior.peer_phone=number and prior.contact_id is not null)) then
 conflict:=true;
 event:=event||jsonb_build_object('review','pending');
 if not exists(select from weft.conversation_threads t where t.company_id=tenant and t.channel_id=l.channel_id
 and t.wa_peer=peer and t.state='open' and t.web_conflict) then perform weft.mail_notice('wa_waiting'); end if;
 end if;
 end if;
 if event->>'stop'='true' then
 -- A manual objection is not a provider marketing preference. A subsequent
 -- provider resume, including one from a reassigned phone, cannot remove it.
 insert into weft.wa_oppositions(company_id,identity_key,manual)
 values(tenant,weft.wa_key(tenant,coalesce(peer,'p:'||number)),true)
 on conflict(company_id,identity_key) do update set manual=true;
 end if;
 if media is not null then event:=event||jsonb_build_object('inline',encode(media,'base64')); end if;
 perform weft.wa_ingest(acct,ver,jsonb_build_array(event));
 if conflict then
 perform weft.web_end_cover(tenant,t.id) from weft.conversation_threads t where t.company_id=tenant
 and t.channel_id=l.channel_id and t.wa_peer=peer and t.state='open' and t.web_reviewed and t.contact_id is not null;
 update weft.conversation_threads t set web_conflict=true where t.company_id=tenant
 and t.state='open' and t.wa_peer=peer and t.channel_id=l.channel_id and t.contact_id is not null;
 end if;
end $$;
revoke all on function weft.web_receive(text,uuid,text,jsonb,bytea) from public;
grant execute on function weft.web_receive(text,uuid,text,jsonb,bytea) to weft_business;

-- Validate the live appointment, site and channel consent. No message content
-- or names supplied by the caller enter the template.
create function weft.web_reminder(t weft.conversation_threads,request jsonb)
returns text language plpgsql stable set search_path='' as $$
declare tenant uuid:=weft.require_company(); q weft.conversation_queues; stamp timestamptz;
 place text; org text; zone text; anchor uuid:=(request->>'id')::uuid;
begin
 select * into q from weft.conversation_queues where company_id=tenant and channel_id=t.channel_id;
 if t.web_conflict or exists(select from weft.conversation_threads pending where pending.company_id=tenant
 and pending.state='open' and pending.peer_phone=t.peer_phone and pending.web_conflict)
 or q.site_id is distinct from (request->>'site')::uuid or t.peer_phone is null
 or not exists(select from weft.plugins p where p.company_id=tenant and p.state='enabled'
 and p.manifest#>'{data,consentEvidence}' is not null and weft.consent_status(t.contact_id,p,q.purpose)='yes')
 then return null; end if;
 select c.name,s.name,coalesce(s.time_zone,c.time_zone) into org,place,zone from weft.companies c
 join weft.sites s on s.company_id=c.id where c.id=tenant and s.id=q.site_id;
 if request->>'kind'='activity' then
 select a.scheduled_at,a.time_zone into stamp,zone from weft.activities a
 join weft.contacts c on c.company_id=a.company_id and c.id=a.contact_id
 where a.company_id=tenant and a.id=anchor and a.contact_id=t.contact_id and c.site_id=q.site_id
 and a.kind in ('meeting','call') and not a.completed and a.outcome_code is null;
 elsif request->>'kind'='after_sales' then
 select appointment into stamp from weft.after_sales where company_id=tenant and id=anchor
 and contact_id=t.contact_id and site_id=q.site_id and state='scheduled';
 end if;
 if stamp is null or stamp<=clock_timestamp() or stamp is distinct from (request->>'at')::timestamptz then return null; end if;
 return case request->>'locale'
 when 'it' then format('Promemoria appuntamento presso %s (%s) il %s.',org,place,to_char(stamp at time zone zone,'DD/MM/YYYY HH24:MI'))
 when 'en' then format('Appointment reminder at %s (%s) on %s.',org,place,to_char(stamp at time zone zone,'YYYY-MM-DD HH24:MI')) end;
end $$;
revoke all on function weft.web_reminder(weft.conversation_threads,jsonb) from public;

create function weft.web_send(op text,ref uuid,args jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
 m weft.conversation_messages; t weft.conversation_threads; l weft.wa_lines; reason text;
 instant timestamptz:=clock_timestamp(); today date; cap integer; rendered text;
begin
 perform weft.lock_team(tenant);
 if op='reminder' then
 select * into strict t from weft.conversation_threads where company_id=tenant and id=ref;
 if not exists(select from weft.wa_lines where company_id=tenant and channel_id=t.channel_id and web_since is not null)
 or weft.wa_allowed(viewer,t,true) is not true then return null; end if;
 rendered:=weft.web_reminder(t,args);
 if rendered is null then return null; end if;
 insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,delivery_status,
 body,origin,label,web_appointment)
 values(tenant,t.channel_id,t.id,'outbound',viewer,'reminder:'||(args->>'id')||':'||extract(epoch from (args->>'at')::timestamptz),
 'sent',rendered,'whatsapp','uncertain',args) on conflict do nothing returning * into m;
 if not found then return null; end if;
 perform weft.bind_subjects('conversation_message',m.id,t.contact_id,jsonb_build_object('origin','whatsapp','label','uncertain','subjects',jsonb_build_array(t.contact_id)),true);
 return to_jsonb(m.id);
 end if;
 select * into m from weft.conversation_messages where company_id=tenant and id=ref and not imported
 and author_id=viewer and direction='outbound' for update;
 if not found then return null; end if;
 select * into l from weft.wa_lines where company_id=tenant and channel_id=m.channel_id and web_since is not null;
 if not found then return null; end if;
 if op='finish' and m.delivery_status='uncertain' and m.external_id is null then
 if args->>'status'='sent' then
 update weft.conversation_messages set delivery_status='sent',external_id=args->>'id' where company_id=tenant and id=ref;
 perform weft.wa_reconcile(l.channel_id,args->>'id');
 elsif args->>'status'='limited' then
 update weft.conversation_messages set delivery_status='failed',web_failure='limit' where company_id=tenant and id=ref;
 end if;
 return null;
 end if;
 if m.delivery_status<>'queued' then return null; end if;
 select * into strict t from weft.conversation_threads where company_id=tenant and id=m.thread_id;
 -- Single first-contact policy for both service messages and replies.
 if not exists(select from weft.conversation_messages where company_id=tenant and thread_id=t.id
 and channel_id=l.channel_id and direction='inbound' and not imported and not wa_removed)
 or weft.wa_allowed(viewer,t,m.web_appointment is not null) is not true
 or (m.web_appointment is not null and weft.web_reminder(t,m.web_appointment) is distinct from m.body)
 or m.attachment_file_id is not null or t.web_conflict then reason:='blocked';
 elsif op='preview' then
 return jsonb_build_object('account',l.account,'phone',substr(l.phone_id,5),'body',m.body,
 'chat',case when t.wa_peer like 'u:%' then substr(t.wa_peer,3) else t.peer_phone||'@c.us' end);
 elsif op<>'claim' or not exists(select from weft.wa_keys where company_id=tenant and account=l.account and version=(args->>'version')::uuid)
 then reason:='blocked';
 else
 if l.web_ready is null then
 update weft.wa_lines set web_ready=clock_timestamp() where company_id=tenant and channel_id=l.channel_id returning web_ready into l.web_ready;
 end if;
 instant:=clock_timestamp(); today:=(instant at time zone 'UTC')::date;
 cap:=coalesce(l.web_daily,(array[20,40,80,160,320,640,1000])[least(7,1+(today-(coalesce(l.web_ready,instant) at time zone 'UTC')::date))]);
 if (select count(*) from weft.conversation_messages where company_id=tenant and channel_id=l.channel_id
 and web_attempt>instant-interval '60 seconds')>=l.web_minute or
 (select count(*) from weft.conversation_messages where company_id=tenant and channel_id=l.channel_id
 and web_attempt>=today::timestamp at time zone 'UTC')>=cap then reason:='limit'; end if;
 end if;
 update weft.conversation_messages set delivery_status=case when reason is null then 'uncertain' else 'failed' end,
 web_attempt=case when reason is null then instant end,web_failure=reason where company_id=tenant and id=ref;
 return jsonb_build_object('claimed',reason is null);
end $$;
revoke all on function weft.web_send(text,uuid,jsonb) from public;
grant execute on function weft.web_send(text,uuid,jsonb) to weft_business;
