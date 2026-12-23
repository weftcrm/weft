-- SPDX-License-Identifier: AGPL-3.0-only
-- Automatic appointment reminders on WhatsApp Web (S88b). One managed
-- before_appointment sequence per site runs on the existing scheduler. A
-- reminder is the only message that may reach a person who never wrote: STOP,
-- a manual objection and a refusal or withdrawal for one purpose still win.
-- Replies keep the first-contact and 24-hour rules of web_send.

alter table weft.wa_lines add column web_reminders boolean not null default false;

create table weft.web_reminder_sites (
 company_id uuid not null references weft.companies(id),
 id uuid not null default gen_random_uuid(),
 site_id uuid not null,
 channel_id uuid,
 offset_minutes integer not null default 1440 check(offset_minutes between 120 and 10080),
 window_from time not null default '09:00',
 window_until time not null default '19:00',
 locale text not null default 'it' check(locale in ('it','en')),
 purpose text check(purpose ~ '^[a-z][a-z0-9_.-]{0,63}$'),
 sequence_id uuid,
 updated_by uuid not null references weft_auth.users(id),
 updated_at timestamptz not null default clock_timestamp(),
 primary key(company_id,site_id),
 unique(company_id,id),
 foreign key(company_id,site_id) references weft.sites(company_id,id),
 foreign key(company_id,channel_id) references weft.conversation_queues(company_id,channel_id),
 foreign key(company_id,sequence_id) references weft.conversation_sequences(company_id,id),
 check(window_from<window_until)
);
alter table weft.web_reminder_sites enable row level security;
alter table weft.web_reminder_sites force row level security;
create policy tenant on weft.web_reminder_sites using(company_id=weft.current_company_id());

alter table weft.conversation_sequences add column web_site uuid;
create unique index web_reminder_sequence on weft.conversation_sequences(company_id,web_site) where web_site is not null;
-- web_reason holds the plain reason code for the appointment view. web_at is
-- the appointment time of the last planned message, web_message that message.
alter table weft.conversation_sequence_enrollments
 add column web_reason text check(web_reason in ('too_late','no_line','choose_line','operator',
 'number_missing','number_invalid','number_several','number_shared','number_review',
 'opposed','refused','limit','uncertain','blocked')),
 add column web_message uuid, add column web_at timestamptz;
alter table weft.conversation_messages add column web_enrollment uuid;
create index web_reminder_messages on weft.conversation_messages(company_id,web_enrollment) where web_enrollment is not null;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days)
 values('core.conversations.reminder.outcome',1,'contact','{sequence_lifecycle}',365);

-- Never message text. The reason and the line are enough to explain a result.
create function weft.web_reminder_audit(p_id uuid,p_outcome text) returns void
language plpgsql set search_path='' as $$
declare e weft.conversation_sequence_enrollments; fact uuid:=gen_random_uuid(); target uuid;
begin
 select * into strict e from weft.conversation_sequence_enrollments where company_id=weft.require_company() and id=p_id;
 target:=coalesce(weft.conversation_contact(e.contact_id),e.contact_id);
 perform weft.open_action_attempt(fact,'system','sequence_lifecycle','cli',
 'core.conversations.reminder.outcome',1,'contact',target,'sequence_lifecycle',30);
 perform weft.write_action_fact(fact,'succeeded','system','sequence_lifecycle','cli',
 'core.conversations.reminder.outcome',1,'contact',target,jsonb_build_object(
 'acting_for_user',e.author_id,'enrollment_id',e.id,'sequence_id',e.sequence_id,
 'activity_id',e.activity_id,'after_sales_id',e.after_sales_id,'anchor_at',e.anchor_at,
 'outcome',p_outcome,'reason',e.web_reason,'message_id',e.web_message));
 perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.web_reminder_audit(uuid,text) from public;

-- The latest window moment not after p_at ('before') or the earliest one not
-- before it ('after'), in the site's wall time.
create function weft.web_reminder_slot(p_at timestamptz,p_from time,p_until time,p_zone text,p_direction text)
returns timestamptz language plpgsql stable set search_path='' as $$
declare wall timestamp:=p_at at time zone p_zone; d date:=wall::date; t time:=wall::time;
begin
 if t between p_from and p_until then return p_at; end if;
 if p_direction='before' then
 return (case when t>p_until then d else d-1 end + p_until) at time zone p_zone;
 end if;
 return (case when t<p_from then d else d+1 end + p_from) at time zone p_zone;
end $$;
revoke all on function weft.web_reminder_slot(timestamptz,time,time,text,text) from public;

-- Planned moment for a reminder step, or null when it is too late. A moment
-- that already passed moves to the next window moment, at least two hours
-- before the appointment.
create function weft.web_reminder_plan(p_anchor timestamptz,p_step jsonb,p_now timestamptz)
returns timestamptz language plpgsql stable set search_path='' as $$
declare zone text; low time:=(p_step#>>'{webWindow,0}')::time; high time:=(p_step#>>'{webWindow,1}')::time;
 planned timestamptz; late timestamptz;
begin
 select coalesce(s.time_zone,c.time_zone) into zone from weft.sites s join weft.companies c on c.id=s.company_id
 where s.company_id=weft.require_company() and s.id=(p_step->>'webSite')::uuid;
 if zone is null then return null; end if;
 planned:=weft.web_reminder_slot(p_anchor+make_interval(mins=>(p_step->>'delayMinutes')::integer),low,high,zone,'before');
 if planned>=p_now then return planned; end if;
 late:=weft.web_reminder_slot(p_now,low,high,zone,'after');
 if late<=p_anchor-interval '2 hours' then return late; end if;
 return null;
end $$;
revoke all on function weft.web_reminder_plan(timestamptz,jsonb,timestamptz) from public;

-- The scheduler computes before_appointment moments without a window. Replace
-- them for reminder steps whenever a reminder is planned or moved.
create function weft.web_reminder_due() returns trigger language plpgsql set search_path='' as $$
declare due timestamptz;
begin
 if not (new.step_snapshot->0 ? 'webWindow') or new.imported or new.state<>'active' or new.anchor_at is null
 or new.next_due_at is null or (tg_op='UPDATE' and new.anchor_at is not distinct from old.anchor_at and old.state='active')
 then return new; end if;
 due:=weft.web_reminder_plan(new.anchor_at,new.step_snapshot->0,clock_timestamp());
 if due is null then
 new.state:='stopped_channel'; new.web_reason:='too_late'; new.next_due_at:=null;
 else
 new.next_due_at:=due; new.web_reason:=null;
 end if;
 return new;
end $$;
revoke all on function weft.web_reminder_due() from public;
create trigger web_reminder_due before insert or update on weft.conversation_sequence_enrollments
 for each row execute function weft.web_reminder_due();
create function weft.web_reminder_late() returns trigger language plpgsql security definer set search_path='' as $$
begin
 perform weft.web_reminder_audit(new.id,'not_sent');
 return new;
end $$;
revoke all on function weft.web_reminder_late() from public;
create trigger web_reminder_late after insert or update of web_reason on weft.conversation_sequence_enrollments
 for each row when (new.web_reason='too_late') execute function weft.web_reminder_late();

-- Only the eligible lines of one site: reminders on, paired, active, with keys.
create function weft.web_reminder_lines(p_site uuid) returns setof weft.wa_lines language sql stable set search_path='' as $$
 select l.* from weft.wa_lines l join weft.conversation_queues q using(company_id,channel_id)
 join weft.conversation_channels c on c.company_id=l.company_id and c.id=l.channel_id
 where l.company_id=weft.require_company() and q.site_id=p_site and l.web_reminders and l.web_since is not null
 and c.active and l.account like 'web:%' and weft.wa_active(l.account)
 and exists(select from weft.wa_keys k where k.company_id=l.company_id and k.account=l.account)
 order by l.channel_id
$$;
revoke all on function weft.web_reminder_lines(uuid) from public;

create function weft.web_reminder_text(p_site uuid,p_at timestamptz,p_locale text,p_first boolean)
returns text language sql stable set search_path='' as $$
 select case p_locale
 when 'it' then case when p_first then format('Ti scrive %s (%s).',c.name,s.name)||E'\n' else '' end
 ||format('Promemoria appuntamento presso %s (%s) il %s.',c.name,s.name,to_char(p_at at time zone coalesce(s.time_zone,c.time_zone),'DD/MM/YYYY HH24:MI'))
 ||E'\nRispondi STOP per non ricevere più questi messaggi.'
 when 'en' then case when p_first then format('This is %s (%s).',c.name,s.name)||E'\n' else '' end
 ||format('Appointment reminder at %s (%s) on %s.',c.name,s.name,to_char(p_at at time zone coalesce(s.time_zone,c.time_zone),'YYYY-MM-DD HH24:MI'))
 ||E'\nReply STOP to stop these messages.' end
 from weft.companies c join weft.sites s on s.company_id=c.id where c.id=weft.require_company() and s.id=p_site
$$;
revoke all on function weft.web_reminder_text(uuid,timestamptz,text,boolean) from public;

-- Every rule a reminder must pass, checked when it is planned and again before
-- the claim. p_create may open a first-contact conversation for a verified,
-- unique number. Returns a reason, or the line, thread and rendered text.
create function weft.web_reminder_target(e weft.conversation_sequence_enrollments,p_create boolean)
returns jsonb language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); step jsonb:=e.step_snapshot->0; site uuid:=(step->>'webSite')::uuid;
 s weft.web_reminder_sites; l weft.wa_lines; q weft.conversation_queues; c weft.contacts; t weft.conversation_threads;
 person uuid:=weft.conversation_contact(e.contact_id); live timestamptz; numbers text[]; phone text; lines integer;
 purpose text; first boolean;
begin
 perform weft.lock_team(tenant);
 if e.activity_id is not null then
 select a.scheduled_at into live from weft.activities a join weft.contacts k on k.company_id=a.company_id and k.id=weft.conversation_contact(a.contact_id)
 where a.company_id=tenant and a.id=e.activity_id and a.kind in ('meeting','call') and not a.completed
 and a.outcome_code is null and a.receipt_id is null and weft.activity_live(a) and k.site_id=site;
 elsif e.after_sales_id is not null then
 select a.appointment into live from weft.after_sales a where a.company_id=tenant and a.id=e.after_sales_id
 and a.state='scheduled' and a.site_id=site;
 end if;
 if live is null or live is distinct from e.anchor_at or live<=clock_timestamp() then return jsonb_build_object('reason','changed'); end if;
 select * into c from weft.contacts where company_id=tenant and id=person and merged_into is null and erased_at is null;
 if not found or weft.rights_pending(person) then return jsonb_build_object('reason','changed'); end if;
 select * into s from weft.web_reminder_sites where company_id=tenant and site_id=site;
 select count(*) into lines from weft.web_reminder_lines(site);
 if s.site_id is null or lines=0 then return jsonb_build_object('reason','no_line'); end if;
 select * into l from weft.web_reminder_lines(site) x where lines=1 or x.channel_id=s.channel_id;
 if not found then return jsonb_build_object('reason','choose_line'); end if;
 select * into q from weft.conversation_queues where company_id=tenant and channel_id=l.channel_id;
 if not (weft.queue_operator(c.assignee,q) and weft.queue_contact(c.assignee,c)) or c.assignee is distinct from e.author_id
 then return jsonb_build_object('reason','operator'); end if;
 -- Only an international number written with its country code is a verified target.
 select array_agg(distinct regexp_replace(a.value,'[^0-9]','','g')) filter (where btrim(a.value) ~ '^[+][1-9]'
 and length(regexp_replace(a.value,'[^0-9]','','g')) between 8 and 15),count(*) into numbers,lines
 from weft.contact_channels a where a.company_id=tenant and a.contact_id=person and a.kind='phone';
 if lines=0 then return jsonb_build_object('reason','number_missing'); end if;
 if numbers is null then return jsonb_build_object('reason','number_invalid'); end if;
 if cardinality(numbers)>1 then return jsonb_build_object('reason','number_several'); end if;
 phone:=numbers[1];
 if (select count(*) from weft.queue_matches(phone))<>1 then return jsonb_build_object('reason','number_shared'); end if;
 -- A pending review anywhere, another decision on the line, an unlinked
 -- arrival or the number of another contact keeps the number under review.
 if exists(select from weft.conversation_threads r where r.company_id=tenant and r.state='open' and r.peer_phone=phone and r.web_conflict)
 or exists(select from weft.conversation_threads r where r.company_id=tenant and r.channel_id=l.channel_id and r.state='open'
 and r.peer_phone=phone and (r.contact_id is null or weft.conversation_contact(r.contact_id) is distinct from person))
 then return jsonb_build_object('reason','number_review'); end if;
 select * into t from weft.conversation_threads r where r.company_id=tenant and r.channel_id=l.channel_id and r.state='open'
 and r.peer_phone=phone and weft.conversation_contact(r.contact_id)=person and r.web_cover is null and not r.web_conflict
 order by r.last_message_at desc,r.id limit 1 for update;
 if not found then
 if not p_create then return jsonb_build_object('reason','changed'); end if;
 insert into weft.conversation_threads(company_id,channel_id,received_by,contact_id,claimed_by,wa_peer,peer_phone,peer_name,awaiting_reply)
 values(tenant,l.channel_id,c.assignee,person,c.assignee,'p:'||phone,phone,phone,false) returning * into t;
 end if;
 if weft.wa_opposed(tenant,t.wa_peer) or weft.wa_opposed(tenant,'p:'||phone) then return jsonb_build_object('reason','opposed'); end if;
 -- Exactly one purpose: the site's reminder purpose replaces the line's.
 -- Missing or unanswered consent never blocks a service reminder.
 purpose:=coalesce(s.purpose,q.purpose);
 if purpose is not null and exists(select from weft.plugins p where p.company_id=tenant and p.state='enabled'
 and p.manifest#>'{data,consentEvidence}' is not null and weft.consent_status(person,p,purpose) in ('no','revoked'))
 then return jsonb_build_object('reason','refused'); end if;
 first:=not exists(select from weft.conversation_messages m where m.company_id=tenant and m.thread_id=t.id
 and m.direction='inbound' and not m.imported);
 return jsonb_build_object('channel',l.channel_id,'thread',t.id,'account',l.account,'phone',substr(l.phone_id,5),
 'chat',case when t.wa_peer like 'u:%' then substr(t.wa_peer,3) else t.peer_phone||'@c.us' end,
 'body',weft.web_reminder_text(site,e.anchor_at,s.locale,first));
end $$;
revoke all on function weft.web_reminder_target(weft.conversation_sequence_enrollments,boolean) from public;

create function weft.web_reminder_stop(p_id uuid,p_reason text) returns void language plpgsql set search_path='' as $$
begin
 update weft.conversation_sequence_enrollments set state=case when p_reason='uncertain' then 'paused' else 'stopped_channel' end,
 uncertain_step=case when p_reason='uncertain' then 1 end,last_error=case when p_reason='uncertain' then 'uncertain_step' end,
 web_reason=p_reason,next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()
 where company_id=weft.require_company() and id=p_id;
 -- The too_late trigger records that outcome itself.
 if p_reason<>'too_late' then
 perform weft.web_reminder_audit(p_id,case when p_reason='uncertain' then 'uncertain' else 'not_sent' end);
 end if;
end $$;
revoke all on function weft.web_reminder_stop(uuid,text) from public;

-- Try again only before the appointment, inside the window, and only for a
-- message that was certainly not sent.
create function weft.web_reminder_retry(p_id uuid,p_daily boolean) returns void language plpgsql set search_path='' as $$
declare e weft.conversation_sequence_enrollments; step jsonb; zone text; at timestamptz;
begin
 select * into strict e from weft.conversation_sequence_enrollments where company_id=weft.require_company() and id=p_id;
 step:=e.step_snapshot->0;
 select coalesce(s.time_zone,c.time_zone) into zone from weft.sites s join weft.companies c on c.id=s.company_id
 where s.company_id=e.company_id and s.id=(step->>'webSite')::uuid;
 at:=weft.web_reminder_slot(case when p_daily then (((clock_timestamp() at time zone 'UTC')::date+1)::timestamp at time zone 'UTC')
 else clock_timestamp()+interval '1 minute' end,(step#>>'{webWindow,0}')::time,(step#>>'{webWindow,1}')::time,zone,'after');
 if at>=e.anchor_at then
 update weft.conversation_messages set delivery_status='failed',web_failure='limit'
 where company_id=e.company_id and id=e.web_message and delivery_status='queued';
 perform weft.web_reminder_stop(p_id,'limit');
 return;
 end if;
 update weft.conversation_sequence_enrollments set next_due_at=at,web_reason='limit',state='active',revision=gen_random_uuid(),updated_at=clock_timestamp()
 where company_id=e.company_id and id=p_id;
end $$;
revoke all on function weft.web_reminder_retry(uuid,boolean) from public;

-- One scheduler step for a due reminder. Returns the queued message to send
-- after the transaction commits, or null.
create function weft.web_reminder_step(p_id uuid,p_now timestamptz) returns jsonb language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); e weft.conversation_sequence_enrollments; m weft.conversation_messages;
 target jsonb; due timestamptz; person uuid; step jsonb; key text;
begin
 perform weft.lock_team(tenant);
 select * into strict e from weft.conversation_sequence_enrollments where company_id=tenant and id=p_id;
 person:=weft.conversation_contact(e.contact_id);
 if exists(select from weft.contacts where company_id=tenant and id=person and erased_at is not null) then return null; end if;
 if not weft.conversation_sequence_author_allowed(e.author_id,person) then
 update weft.conversation_sequence_enrollments set state='stopped_access',stop_reason='contact_not_visible',last_error='access_denied',
 next_due_at=null,revision=gen_random_uuid(),updated_at=p_now where company_id=tenant and id=e.id;
 perform weft.conversation_sequence_audit('core.conversations.sequence.stopped',e.id);
 return null;
 end if;
 if e.web_message is not null then
 select * into m from weft.conversation_messages where company_id=tenant and id=e.web_message for update;
 if m.delivery_status='uncertain' then perform weft.web_reminder_stop(e.id,'uncertain'); return null; end if;
 if m.delivery_status in ('sent','delivered','read') then
 update weft.conversation_sequence_enrollments set state='completed',next_due_at=null,last_sent_at=coalesce(last_sent_at,p_now),
 revision=gen_random_uuid(),updated_at=p_now where company_id=tenant and id=e.id;
 return null;
 end if;
 end if;
 step:=e.step_snapshot->0;
 -- A late worker plans again, so the message still goes inside the window.
 if p_now>e.next_due_at+interval '15 minutes' or weft.web_reminder_slot(p_now,(step#>>'{webWindow,0}')::time,
 (step#>>'{webWindow,1}')::time,(select coalesce(s.time_zone,c.time_zone) from weft.sites s join weft.companies c on c.id=s.company_id
 where s.company_id=tenant and s.id=(step->>'webSite')::uuid),'after')>p_now then
 due:=weft.web_reminder_plan(e.anchor_at,step,p_now);
 if due is null then
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked' where company_id=tenant and id=e.web_message and delivery_status='queued';
 perform weft.web_reminder_stop(e.id,'too_late');
 return null;
 end if;
 if due>p_now then
 update weft.conversation_sequence_enrollments set next_due_at=due,revision=gen_random_uuid(),updated_at=p_now where company_id=tenant and id=e.id;
 return null;
 end if;
 end if;
 target:=weft.web_reminder_target(e,true);
 if target ? 'reason' then
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked' where company_id=tenant and id=e.web_message and delivery_status='queued';
 perform weft.web_reminder_stop(e.id,case when target->>'reason'='changed' then 'blocked' else target->>'reason' end);
 return null;
 end if;
 if m.id is not null and (m.thread_id<>(target->>'thread')::uuid or m.body<>target->>'body' or m.delivery_status<>'queued') then
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked' where company_id=tenant and id=m.id and delivery_status='queued';
 m:=null;
 end if;
 if m.id is null then
 key:='reminder:'||e.id||':'||extract(epoch from e.anchor_at)::bigint||':'||left(md5((target->>'thread')||(target->>'body')),12);
 insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,delivery_status,
 body,origin,label,web_appointment,web_enrollment)
 values(tenant,(target->>'channel')::uuid,(target->>'thread')::uuid,'outbound',e.author_id,key,'sent',target->>'body','whatsapp','uncertain',
 jsonb_build_object('kind',case when e.activity_id is not null then 'activity' else 'after_sales' end,
 'id',coalesce(e.activity_id,e.after_sales_id),'site',step->>'webSite','at',e.anchor_at),e.id)
 on conflict do nothing returning * into m;
 if not found then
 select * into m from weft.conversation_messages where company_id=tenant and thread_id=(target->>'thread')::uuid and client_key=key;
 if m.delivery_status<>'queued' then return null; end if;
 else
 perform weft.bind_subjects('conversation_message',m.id,person,jsonb_build_object('origin','whatsapp','label','uncertain','subjects',jsonb_build_array(person)),true);
 end if;
 end if;
 -- The lease brings an unclaimed message back if the worker stops before the claim.
 update weft.conversation_sequence_enrollments set web_message=m.id,web_at=e.anchor_at,next_due_at=p_now+interval '5 minutes',
 revision=gen_random_uuid(),updated_at=p_now where company_id=tenant and id=e.id;
 return jsonb_build_object('id',m.id);
end $$;
revoke all on function weft.web_reminder_step(uuid,timestamptz) from public;

-- Worker side of the send. preview and claim check every rule again. The
-- daily and per-minute limits of the line are the same as for replies.
create function weft.web_reminder_send(op text,ref uuid,args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); m weft.conversation_messages; e weft.conversation_sequence_enrollments;
 l weft.wa_lines; target jsonb; instant timestamptz; today date; cap integer; k weft.wa_keys;
begin
 perform weft.lock_team(tenant);
 select * into m from weft.conversation_messages where company_id=tenant and id=ref and web_enrollment is not null
 and not imported and direction='outbound' for update;
 if not found then return null; end if;
 select * into e from weft.conversation_sequence_enrollments where company_id=tenant and id=m.web_enrollment
 and web_message=m.id for update;
 if not found or exists(select from weft.contacts c where c.company_id=tenant and c.id=weft.conversation_contact(e.contact_id)
 and c.erased_at is not null) then return null; end if;
 select * into l from weft.wa_lines where company_id=tenant and channel_id=m.channel_id;
 if op='finish' then
 if m.delivery_status<>'uncertain' or m.external_id is not null then return null; end if;
 if args->>'status'='sent' then
 update weft.conversation_messages set delivery_status='sent',external_id=args->>'id' where company_id=tenant and id=ref;
 perform weft.wa_reconcile(l.channel_id,args->>'id');
 update weft.conversation_sequence_enrollments set state='completed',next_due_at=null,last_sent_at=clock_timestamp(),web_reason=null,
 revision=gen_random_uuid(),updated_at=clock_timestamp() where company_id=tenant and id=e.id;
 perform weft.web_reminder_audit(e.id,'sent');
 elsif args->>'status'='limited' then
 -- The gateway refused before accepting the message: certainly not sent.
 update weft.conversation_messages set delivery_status='queued' where company_id=tenant and id=ref;
 perform weft.web_reminder_retry(e.id,false);
 end if;
 return null;
 end if;
 if m.delivery_status<>'queued' or e.state<>'active' then return null; end if;
 if op='reject' then
 perform weft.web_reminder_retry(e.id,false);
 return null;
 end if;
 target:=weft.web_reminder_target(e,false);
 if target ? 'reason' or (target->>'thread')::uuid<>m.thread_id or target->>'body'<>m.body or m.channel_id<>(target->>'channel')::uuid then
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked' where company_id=tenant and id=ref;
 if target->>'reason' is distinct from 'changed' and target ? 'reason' then perform weft.web_reminder_stop(e.id,target->>'reason');
 else update weft.conversation_sequence_enrollments set web_message=null,next_due_at=clock_timestamp(),revision=gen_random_uuid()
 where company_id=tenant and id=e.id and state='active';
 end if;
 return null;
 end if;
 select * into k from weft.wa_keys where company_id=tenant and account=l.account;
 if op='preview' then
 return jsonb_build_object('account',l.account,'phone',target->>'phone','chat',target->>'chat','body',m.body,
 'version',k.version,'sealed',encode(k.sealed,'base64'));
 end if;
 if op<>'claim' or k.version is distinct from (args->>'version')::uuid then return null; end if;
 if l.web_ready is null then
 update weft.wa_lines set web_ready=clock_timestamp() where company_id=tenant and channel_id=l.channel_id returning web_ready into l.web_ready;
 end if;
 instant:=clock_timestamp(); today:=(instant at time zone 'UTC')::date;
 cap:=coalesce(l.web_daily,(array[20,40,80,160,320,640,1000])[least(7,1+(today-(coalesce(l.web_ready,instant) at time zone 'UTC')::date))]);
 if (select count(*) from weft.conversation_messages where company_id=tenant and channel_id=l.channel_id
 and web_attempt>=today::timestamp at time zone 'UTC')>=cap then
 perform weft.web_reminder_retry(e.id,true);
 return jsonb_build_object('claimed',false);
 end if;
 if (select count(*) from weft.conversation_messages where company_id=tenant and channel_id=l.channel_id
 and web_attempt>instant-interval '60 seconds')>=l.web_minute then
 perform weft.web_reminder_retry(e.id,false);
 return jsonb_build_object('claimed',false);
 end if;
 update weft.conversation_messages set delivery_status='uncertain',web_attempt=instant,web_failure=null where company_id=tenant and id=ref;
 update weft.conversation_sequence_enrollments set web_reason=null where company_id=tenant and id=e.id;
 return jsonb_build_object('claimed',true);
end $$;
revoke all on function weft.web_reminder_send(text,uuid,jsonb) from public;
grant execute on function weft.web_reminder_send(text,uuid,jsonb) to weft_jobs;

-- Plan a reminder for a live future appointment, or plan it again for a new
-- time. A cancelled or completed appointment is stopped by the scheduler.
create function weft.web_reminder_track(p_activity uuid,p_after_sales uuid) returns void
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); person uuid; site uuid; anchor timestamptz; seq weft.conversation_sequences;
 c weft.contacts; e weft.conversation_sequence_enrollments; fresh uuid;
begin
 perform weft.lock_team(tenant);
 if not weft.conversations_enabled() then return; end if;
 if p_activity is not null then
 select weft.conversation_contact(a.contact_id),a.scheduled_at into person,anchor from weft.activities a
 where a.company_id=tenant and a.id=p_activity and a.kind in ('meeting','call') and not a.completed
 and a.outcome_code is null and a.receipt_id is null and weft.activity_live(a);
 select k.site_id into site from weft.contacts k where k.company_id=tenant and k.id=person;
 else
 select weft.conversation_contact(a.contact_id),a.appointment,a.site_id into person,anchor,site from weft.after_sales a
 where a.company_id=tenant and a.id=p_after_sales and a.state='scheduled';
 end if;
 if anchor is null or anchor<=clock_timestamp() then return; end if;
 select * into seq from weft.conversation_sequences where company_id=tenant and web_site=site and active;
 if not found then return; end if;
 select * into c from weft.contacts where company_id=tenant and id=person and merged_into is null and erased_at is null;
 if not found or c.assignee is null or not weft.conversation_sequence_author_allowed(c.assignee,person) then return; end if;
 select * into e from weft.conversation_sequence_enrollments x where x.company_id=tenant and x.sequence_id=seq.id
 and (x.activity_id=p_activity or x.after_sales_id=p_after_sales) for update;
 if not found then
 insert into weft.conversation_sequence_enrollments(company_id,sequence_id,contact_id,activity_id,after_sales_id,author_id,
 channel_kind,line_key,trigger_kind,anchor_at,state,current_step,next_due_at,enrolled_at,step_snapshot,name_snapshot)
 values(tenant,seq.id,person,p_activity,p_after_sales,c.assignee,seq.channel_kind,seq.line_key,'before_appointment',anchor,'active',1,
 anchor,clock_timestamp(),seq.steps,seq.name) returning id into fresh;
 perform weft.conversation_sequence_audit('core.conversations.sequence.enrolled',fresh);
 elsif e.anchor_at is distinct from anchor or e.web_at is distinct from anchor then
 -- A new time is a new reminder. The previous result stays in the conversation.
 if e.state in ('completed','paused','stopped_channel') or (e.state='stopped_activity' and e.stop_reason='appointment_passed') then
 update weft.conversation_sequence_enrollments set state='active',anchor_at=anchor,current_step=1,uncertain_step=null,last_error=null,
 stop_reason=null,web_reason=null,web_message=null,author_id=c.assignee,next_due_at=anchor,step_snapshot=seq.steps,
 revision=gen_random_uuid(),updated_at=clock_timestamp() where company_id=tenant and id=e.id;
 perform weft.conversation_sequence_audit('core.conversations.sequence.recalculated',e.id);
 elsif e.state='active' and e.web_message is not null then
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked'
 where company_id=tenant and id=e.web_message and delivery_status='queued';
 update weft.conversation_sequence_enrollments set web_message=null where company_id=tenant and id=e.id;
 end if;
 end if;
end $$;
revoke all on function weft.web_reminder_track(uuid,uuid) from public;

create function weft.web_reminder_trigger() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if weft.current_company_id() is distinct from new.company_id then return new; end if;
 if tg_table_name='activities' then
 if new.kind in ('meeting','call') and new.receipt_id is null then perform weft.web_reminder_track(new.id,null); end if;
 else perform weft.web_reminder_track(null,new.id);
 end if;
 return new;
end $$;
revoke all on function weft.web_reminder_trigger() from public;
-- Named after the scheduler's triggers, so they run after them.
create trigger web_reminder_track after insert or update of scheduled_at,completed,outcome_code,calendar_cancelled on weft.activities
 for each row execute function weft.web_reminder_trigger();
create trigger web_reminder_track after update of state,appointment on weft.after_sales
 for each row execute function weft.web_reminder_trigger();

-- Keep the managed sequence of a site in line with its settings and lines.
-- Turning it on plans every future appointment of the site.
create function weft.web_reminder_sync(p_site uuid,p_viewer uuid) returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); s weft.web_reminder_sites; ch weft.conversation_channels;
 seq weft.conversation_sequences; was boolean; plan jsonb; item record;
begin
 select * into s from weft.web_reminder_sites where company_id=tenant and site_id=p_site for update;
 if not found then return; end if;
 select c.* into ch from weft.web_reminder_lines(p_site) x join weft.conversation_channels c on c.company_id=x.company_id and c.id=x.channel_id
 order by x.channel_id is not distinct from s.channel_id desc,x.channel_id limit 1;
 plan:=jsonb_build_array(jsonb_build_object('stepOrder',1,'delayMinutes',-s.offset_minutes,'body','','sendHourLocal',null,
 'sendHourUtc',null,'webWindow',jsonb_build_array(to_char(s.window_from,'HH24:MI'),to_char(s.window_until,'HH24:MI')),'webSite',p_site));
 select * into seq from weft.conversation_sequences where company_id=tenant and web_site=p_site for update;
 was:=coalesce(seq.active,false);
 if seq.id is null then
 insert into weft.conversation_sequences(company_id,slug,name,trigger_kind,channel_kind,line_key,steps,active,created_by,updated_by,web_site)
 values(tenant,'web-reminder-'||replace(p_site::text,'-',''),'WhatsApp reminder','before_appointment','whatsapp_web',
 coalesce(ch.line_key,'web'),plan,ch.id is not null,p_viewer,p_viewer,p_site) returning * into seq;
 update weft.web_reminder_sites set sequence_id=seq.id where company_id=tenant and site_id=p_site;
 else
 update weft.conversation_sequences set steps=plan,active=ch.id is not null,line_key=coalesce(ch.line_key,line_key),
 updated_by=p_viewer,updated_at=clock_timestamp() where company_id=tenant and id=seq.id returning * into seq;
 end if;
 if seq.active and not was then
 for item in select a.id from weft.activities a join weft.contacts c on c.company_id=a.company_id and c.id=weft.conversation_contact(a.contact_id)
 where a.company_id=tenant and c.site_id=p_site and a.kind in ('meeting','call') and not a.completed and a.outcome_code is null
 and a.receipt_id is null and a.scheduled_at>clock_timestamp() order by a.scheduled_at limit 5000 loop
 perform weft.web_reminder_track(item.id,null);
 end loop;
 for item in select a.id from weft.after_sales a where a.company_id=tenant and a.site_id=p_site and a.state='scheduled'
 and a.appointment>clock_timestamp() order by a.appointment limit 5000 loop
 perform weft.web_reminder_track(null,item.id);
 end loop;
 end if;
end $$;
revoke all on function weft.web_reminder_sync(uuid,uuid) from public;

-- Owner only, for the sites the owner manages. Operators and site managers
-- see the result on the appointment, never the switch.
create function weft.web_reminder_settings(op text,data jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); site uuid; l weft.wa_lines;
 q weft.conversation_queues; ch uuid;
begin
 if not weft.wa_active('web:') or not weft.conversation_owner(viewer) then return null; end if;
 if op='read' then
 return jsonb_build_object('lines',coalesce((select jsonb_object_agg(substr(l2.account,5),l2.web_reminders) from weft.wa_lines l2
 join weft.conversation_queues q2 using(company_id,channel_id) where l2.company_id=tenant and l2.web_since is not null
 and q2.site_id=any(weft.person_sites(viewer))),'{}'),
 'sites',coalesce((select jsonb_agg(jsonb_build_object('site',s.site_id,'line',(select substr(account,5) from weft.wa_lines w
 where w.company_id=s.company_id and w.channel_id=s.channel_id),'offset',s.offset_minutes,'from',to_char(s.window_from,'HH24:MI'),
 'until',to_char(s.window_until,'HH24:MI'),'locale',s.locale,'purpose',s.purpose) order by s.site_id)
 from weft.web_reminder_sites s where s.company_id=tenant and s.site_id=any(weft.person_sites(viewer))),'[]'));
 end if;
 perform weft.lock_team(tenant);
 if op='line' then
 select * into l from weft.wa_lines where company_id=tenant and account='web:'||(data->>'session') and web_since is not null for update;
 select * into q from weft.conversation_queues where company_id=tenant and channel_id=l.channel_id;
 if l.channel_id is null or (q.site_id=any(weft.person_sites(viewer))) is not true or jsonb_typeof(data->'on') is distinct from 'boolean'
 then raise insufficient_privilege; end if;
 if l.web_reminders is distinct from (data->>'on')::boolean then
 update weft.wa_lines set web_reminders=(data->>'on')::boolean where company_id=tenant and channel_id=l.channel_id;
 perform weft.web_audit(l.channel_id,case when (data->>'on')::boolean then 'remindersOn' else 'remindersOff' end);
 end if;
 perform weft.web_reminder_sync(q.site_id,viewer);
 return to_jsonb(l.channel_id);
 end if;
 if op<>'site' then raise insufficient_privilege; end if;
 site:=(data->>'site')::uuid;
 if (site=any(weft.person_sites(viewer))) is not true then raise insufficient_privilege; end if;
 if nullif(data->>'line','') is not null then
 select l2.channel_id into ch from weft.wa_lines l2 join weft.conversation_queues q2 using(company_id,channel_id)
 where l2.company_id=tenant and l2.account='web:'||(data->>'line') and q2.site_id=site;
 -- Never a line of another site.
 if ch is null then raise insufficient_privilege; end if;
 end if;
 insert into weft.web_reminder_sites(company_id,site_id,channel_id,offset_minutes,window_from,window_until,locale,purpose,updated_by)
 values(tenant,site,ch,coalesce((data->>'offset')::integer,1440),coalesce((data->>'from')::time,'09:00'),
 coalesce((data->>'until')::time,'19:00'),coalesce(data->>'locale','it'),nullif(btrim(coalesce(data->>'purpose','')),''),viewer)
 on conflict(company_id,site_id) do update set channel_id=excluded.channel_id,offset_minutes=excluded.offset_minutes,
 window_from=excluded.window_from,window_until=excluded.window_until,locale=excluded.locale,purpose=excluded.purpose,
 updated_by=viewer,updated_at=clock_timestamp();
 perform weft.web_audit(site,'reminderSettings');
 perform weft.web_reminder_sync(site,viewer);
 return to_jsonb(site);
end $$;
revoke all on function weft.web_reminder_settings(text,jsonb) from public;
grant execute on function weft.web_reminder_settings(text,jsonb) to weft_business;

-- What the appointment shows: planned, sent, uncertain or not sent, with a
-- reason code. Only for people who can already open the appointment.
create function weft.web_reminder_status(p_kind text,p_id uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); person weft.contacts; site uuid;
 e weft.conversation_sequence_enrollments; m weft.conversation_messages;
begin
 if not weft.conversations_enabled() then return null; end if;
 if p_kind='activity' then
 select c.* into person from weft.activities a join weft.contacts c on c.company_id=a.company_id and c.id=weft.conversation_contact(a.contact_id)
 where a.company_id=tenant and a.id=p_id;
 site:=person.site_id;
 elsif p_kind='after_sales' then
 select c.* into person from weft.after_sales a join weft.contacts c on c.company_id=a.company_id and c.id=weft.conversation_contact(a.contact_id)
 where a.company_id=tenant and a.id=p_id;
 select a.site_id into site from weft.after_sales a where a.company_id=tenant and a.id=p_id;
 end if;
 if person.id is null
 or not 'activities'=any(weft.visible_fields(viewer,'contact',person.id,array[person.site_id],person.assignee)) then return null; end if;
 select x.* into e from weft.conversation_sequence_enrollments x join weft.conversation_sequences s on s.company_id=x.company_id and s.id=x.sequence_id
 where x.company_id=tenant and s.web_site is not null and (x.activity_id=p_id or x.after_sales_id=p_id) order by x.updated_at desc limit 1;
 if not found then
 if exists(select from weft.conversation_sequences s where s.company_id=tenant and s.web_site=site and s.active) then
 return jsonb_build_object('state','not_sent','reason','unassigned');
 end if;
 return null;
 end if;
 select * into m from weft.conversation_messages where company_id=tenant and id=e.web_message;
 return jsonb_build_object('state',case when e.state='completed' or m.delivery_status in ('sent','delivered','read') then 'sent'
 when m.delivery_status='uncertain' or e.web_reason='uncertain' then 'uncertain'
 when e.state='active' then 'planned' else 'not_sent' end,
 'reason',coalesce(e.web_reason,case when e.state='stopped_activity' then case e.stop_reason
 when 'appointment_passed' then 'passed' when 'activity_completed' then 'completed' else 'cancelled' end
 when e.state='stopped_access' then 'access' when e.state like 'stopped_%' then 'stopped' end),
 'at',case when e.state='active' then e.next_due_at else e.last_sent_at end,'appointment',e.anchor_at);
end $$;
revoke all on function weft.web_reminder_status(text,uuid) from public;
grant execute on function weft.web_reminder_status(text,uuid) to weft_business;

-- Amend the shared implementation at its boundaries. Fail when the expected
-- text changed instead of losing a guard.
do $patch$
declare r record; src text;
begin
 for r in select * from (values
 -- Managed reminder sequences enroll through web_reminder_track only.
 ('conversation_auto_enroll(text,uuid,timestamp with time zone,text,uuid,uuid)',
 'where s.company_id = tenant and s.active and not s.historical and s.trigger_kind = p_trigger',
 'where s.company_id = tenant and s.active and not s.historical and s.trigger_kind = p_trigger and s.web_site is null'),
 ('conversation_sequence_save(uuid,text,text,text,text,text,jsonb,boolean,jsonb)',
 'where not weft.conversation_sequences.historical',
 'where not weft.conversation_sequences.historical and weft.conversation_sequences.web_site is null'),
 -- A reminder step runs its own checks and sends only from the worker.
 ('conversation_sequences_prepare(timestamp with time zone,uuid)','deliveries jsonb := ''[]'';',
 'deliveries jsonb := ''[]''; web_deliveries jsonb := ''[]''; web_item jsonb;'),
 ('conversation_sequences_prepare(timestamp with time zone,uuid)','    -- Check for any inbound reply since enrollment or last sent step.',
 $s$    if enr.step_snapshot->0 ? 'webWindow' then
      if p_viewer is null then
        web_item := weft.web_reminder_step(enr.id, run_at);
        if web_item is not null then web_deliveries := web_deliveries || jsonb_build_array(web_item); end if;
      end if;
      continue;
    end if;
    -- Check for any inbound reply since enrollment or last sent step.$s$),
 ('conversation_sequences_prepare(timestamp with time zone,uuid)','''deliveries'', deliveries,',
 '''deliveries'', deliveries, ''web'', web_deliveries,'),
 -- A reminder needs no delegated replies. The contact's operator still holds the thread.
 ('wa_prepare()','q.delegated and weft.queue_holder(t,q)=new.author_id',
 '(q.delegated or new.web_enrollment is not null) and weft.queue_holder(t,q)=new.author_id'),
 -- Reminder messages never go through the reply paths.
 ('web_send(text,uuid,jsonb)','and author_id=viewer and direction=''outbound'' for update;',
 'and author_id=viewer and direction=''outbound'' and web_enrollment is null for update;'),
 ('wa_dispatch(text,uuid,jsonb)','select * into m from weft.conversation_messages where company_id=tenant and id=mid and not imported;',
 'select * into m from weft.conversation_messages where company_id=tenant and id=mid and not imported and web_enrollment is null;'),
 ('person_request(uuid,text)','''channel'',e.channel_kind)','''channel'',e.channel_kind,''reminder'',e.web_reason)')
 ) changes(signature,needle,replacement) loop
 src:=pg_get_functiondef(('weft.'||r.signature)::regprocedure);
 if strpos(src,r.needle)=0 then raise exception 'Missing boundary in %',r.signature; end if;
 execute replace(src,r.needle,r.replacement);
 end loop;
end $patch$;
