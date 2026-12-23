-- SPDX-License-Identifier: AGPL-3.0-only
-- Automatic appointment reminders on WhatsApp Web (S88b). One managed
-- before_appointment sequence per site runs on the existing scheduler. A
-- reminder is the only message that may reach a person who never wrote: STOP,
-- a manual objection and a refusal or withdrawal for one purpose still win.
-- Replies keep the first-contact and 24-hour rules of web_send.

alter table weft.wa_lines add column web_reminders boolean not null default false;

-- plan_at and plan_id are the cursor of the planning pass the worker runs in
-- batches after a site's settings or lines change. Null when nothing is left.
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
 plan_at timestamptz,
 plan_id uuid,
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
 add column web_reason text check(web_reason in ('too_late','no_line','choose_line',
 'number_missing','number_invalid','number_several','number_shared','number_review',
 'opposed','refused','limit','uncertain','blocked','restored','error')),
 add column web_message uuid, add column web_at timestamptz;
alter table weft.conversation_messages add column web_enrollment uuid;
-- The contact a reminder wrote to from the shared queue. contact_id stays null,
-- so the conversation stays in the queue; web_reminder_owner says whose it is.
-- web_since is the boundary: the creation of the first reminder sent there.
-- What came before it stays what it was.
alter table weft.conversation_threads add column web_contact uuid, add column web_since timestamptz,
 add foreign key(company_id,web_contact) references weft.contacts(company_id,id);
create index web_reminder_threads on weft.conversation_threads(company_id,web_contact) where web_contact is not null;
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

-- The site of a managed reminder sequence, from the sequence row. Null for
-- every other sequence, whatever its steps hold.
create function weft.web_reminder_managed(p_sequence uuid) returns uuid language sql stable set search_path='' as $$
 select s.web_site from weft.conversation_sequences s where s.company_id=weft.require_company() and s.id=p_sequence
$$;
revoke all on function weft.web_reminder_managed(uuid) from public;

create function weft.web_reminder_zone(p_site uuid) returns text language sql stable set search_path='' as $$
 select coalesce(s.time_zone,c.time_zone) from weft.sites s join weft.companies c on c.id=s.company_id
 where s.company_id=weft.require_company() and s.id=p_site
$$;
revoke all on function weft.web_reminder_zone(uuid) from public;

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
create function weft.web_reminder_plan(p_anchor timestamptz,p_site uuid,p_step jsonb,p_now timestamptz)
returns timestamptz language plpgsql stable set search_path='' as $$
declare zone text:=weft.web_reminder_zone(p_site); low time:=(p_step#>>'{webWindow,0}')::time;
 high time:=(p_step#>>'{webWindow,1}')::time; planned timestamptz; late timestamptz;
begin
 if zone is null or low is null or high is null then return null; end if;
 planned:=weft.web_reminder_slot(p_anchor+make_interval(mins=>(p_step->>'delayMinutes')::integer),low,high,zone,'before');
 if planned>=p_now then return planned; end if;
 late:=weft.web_reminder_slot(p_now,low,high,zone,'after');
 if late<=p_anchor-interval '2 hours' then return late; end if;
 return null;
end $$;
revoke all on function weft.web_reminder_plan(timestamptz,uuid,jsonb,timestamptz) from public;

-- The scheduler computes before_appointment moments without a window. Replace
-- them for managed reminders whenever one is planned, moved or replanned.
create function weft.web_reminder_due() returns trigger language plpgsql set search_path='' as $$
declare due timestamptz; site uuid;
begin
 if new.imported or new.state<>'active' or new.anchor_at is null or new.next_due_at is null then return new; end if;
 if tg_op='UPDATE' and old.state='active' and new.anchor_at is not distinct from old.anchor_at
 and new.step_snapshot is not distinct from old.step_snapshot then return new; end if;
 -- The row's own company, so an ordinary enrollment changed outside a company
 -- transaction (maintenance, tests) passes untouched.
 select q.web_site into site from weft.conversation_sequences q where q.company_id=new.company_id and q.id=new.sequence_id;
 if site is null then return new; end if;
 due:=weft.web_reminder_plan(new.anchor_at,site,new.step_snapshot->0,clock_timestamp());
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

-- A stored name goes into the text on one line: no control, zero-width or
-- direction characters and no link. The stored name is never changed.
create function weft.web_reminder_clean(p_value text) returns text language sql immutable set search_path='' as $$
 select coalesce(nullif(left(btrim(regexp_replace(regexp_replace(regexp_replace(
 regexp_replace(coalesce(p_value,''),'[\x01-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]',' ','g'),
 '([a-z][a-z0-9+.-]*://|www\.)[^[:space:]]*','','gi'),
 '([[:alnum:]])\.([[:alpha:]]{2,})','\1 \2','g'),
 '[[:space:]]+',' ','g')),80),''),'-')
$$;
revoke all on function weft.web_reminder_clean(text) from public;

create function weft.web_reminder_text(p_site uuid,p_at timestamptz,p_locale text,p_first boolean)
returns text language sql stable set search_path='' as $$
 select case p_locale
 when 'it' then case when p_first then format('Ti scrive %s (%s).',n.company,n.site)||E'\n' else '' end
 ||format('Promemoria appuntamento presso %s (%s) il %s.',n.company,n.site,to_char(p_at at time zone n.zone,'DD/MM/YYYY HH24:MI'))
 ||E'\nRispondi STOP per non ricevere più questi messaggi.'
 when 'en' then case when p_first then format('This is %s (%s).',n.company,n.site)||E'\n' else '' end
 ||format('Appointment reminder at %s (%s) on %s.',n.company,n.site,to_char(p_at at time zone n.zone,'YYYY-MM-DD HH24:MI'))
 ||E'\nReply STOP to stop these messages.' end
 from (select weft.web_reminder_clean(c.name) company,weft.web_reminder_clean(s.name) site,coalesce(s.time_zone,c.time_zone) zone
 from weft.companies c join weft.sites s on s.company_id=c.id where c.id=weft.require_company() and s.id=p_site) n
$$;
revoke all on function weft.web_reminder_text(uuid,timestamptz,text,boolean) from public;

-- Who the appointment belongs to now, and when it is. Null when it is no
-- longer a live future appointment of the reminder's site.
create function weft.web_reminder_appointment(e weft.conversation_sequence_enrollments,out person uuid,out live timestamptz,out anchor uuid)
language plpgsql stable set search_path='' as $$
declare tenant uuid:=weft.require_company(); site uuid:=weft.web_reminder_managed(e.sequence_id);
begin
 if e.activity_id is not null then
 select k.id,a.scheduled_at,a.contact_id into person,live,anchor from weft.activities a join weft.contacts k on k.company_id=a.company_id
 and k.id=weft.conversation_contact(a.contact_id)
 where a.company_id=tenant and a.id=e.activity_id and a.kind in ('meeting','call') and not a.completed
 and a.outcome_code is null and a.receipt_id is null and weft.activity_live(a) and k.site_id=site;
 elsif e.after_sales_id is not null then
 select weft.conversation_contact(a.contact_id),a.appointment,a.contact_id into person,live,anchor from weft.after_sales a
 where a.company_id=tenant and a.id=e.after_sales_id and a.state='scheduled' and a.site_id=site;
 end if;
end $$;
revoke all on function weft.web_reminder_appointment(weft.conversation_sequence_enrollments) from public;

-- Whose a conversation is: its linked contact, else the contact a reminder
-- wrote to from the shared queue. Both follow a merge and its undo. A message
-- belongs to its bound subject, else to the owner of its conversation.
create function weft.web_reminder_owner(t weft.conversation_threads) returns uuid language sql stable set search_path='' as $$
 select coalesce(weft.web_thread_contact(t),weft.conversation_contact(t.web_contact))
$$;
revoke all on function weft.web_reminder_owner(weft.conversation_threads) from public;

-- A message of a shared reminder conversation from before its boundary: the
-- number alone never makes it the person's. An arrival sent before the
-- second of the boundary (a gateway time is in seconds) stays before it, also
-- when it was delivered later.
create function weft.web_prior(message uuid) returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.conversation_messages m join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
 where m.company_id=weft.require_company() and m.id=message and t.contact_id is null and t.web_contact is not null
 and m.web_enrollment is null and (t.web_since is null or m.created_at<t.web_since
 or m.sent_at<date_trunc('second',t.web_since)))
$$;
revoke all on function weft.web_prior(uuid) from public;

-- The person a message of a shared reminder conversation belongs to, from its
-- boundary on; null for any other message.
create function weft.web_message_contact(message uuid) returns uuid language sql stable set search_path='' as $$
 select weft.web_reminder_owner(t) from weft.conversation_messages m join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
 where m.company_id=weft.require_company() and m.id=message and t.contact_id is null and t.web_contact is not null
 and not weft.web_prior(message)
$$;
revoke all on function weft.web_message_contact(uuid) from public;

-- Who may see a reminder's person: their site, name and phone.
create function weft.web_contact_visible(viewer uuid,person uuid) returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.contacts c where c.company_id=weft.require_company() and c.id=person
 and c.site_id=any(weft.person_sites(viewer))
 and array['name','phone']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
$$;
revoke all on function weft.web_contact_visible(uuid,uuid) from public;

-- A conversation linked or reviewed by hand follows the rules of 0118 as a
-- whole: the boundary ends.
create function weft.web_boundary_end() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.contact_id is not null and old.contact_id is null) or (new.web_reviewed and not old.web_reviewed) then
 new.web_contact:=null; new.web_since:=null;
 end if;
 return new;
end $$;
revoke all on function weft.web_boundary_end() from public;
create trigger web_boundary_end before update of contact_id,web_reviewed on weft.conversation_threads
 for each row execute function weft.web_boundary_end();

-- Every number a contact has had, kept when the number changes, so a STOP of
-- an old number still holds. A merge moves no row: the merge tree finds the
-- numbers of each contact. Export lists them, erasure removes them.
create table weft.web_reminder_numbers(
 company_id uuid not null,
 contact_id uuid not null,
 phone text not null check(phone ~ '^[0-9]{8,15}$'),
 id uuid not null default gen_random_uuid(),
 primary key(company_id,contact_id,phone),
 unique(company_id,id),
 foreign key(company_id,contact_id) references weft.contacts(company_id,id) on delete cascade
);
alter table weft.web_reminder_numbers enable row level security;
alter table weft.web_reminder_numbers force row level security;
create policy tenant on weft.web_reminder_numbers using(company_id=weft.current_company_id());
-- Only the trigger below writes here, also for a channel written outside a
-- company transaction. No application role has a grant on the table.
create policy record on weft.web_reminder_numbers for insert with check(true);
insert into weft.web_reminder_numbers(company_id,contact_id,phone) select distinct a.company_id,a.contact_id,regexp_replace(a.value,'[^0-9]','','g')
 from weft.contact_channels a where a.kind='phone' and regexp_replace(a.value,'[^0-9]','','g') ~ '^[0-9]{8,15}$';

create function weft.web_reminder_number() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if new.kind='phone' and regexp_replace(new.value,'[^0-9]','','g') ~ '^[0-9]{8,15}$' then
 insert into weft.web_reminder_numbers(company_id,contact_id,phone) values(new.company_id,new.contact_id,regexp_replace(new.value,'[^0-9]','','g'))
 on conflict do nothing;
 end if;
 return new;
end $$;
revoke all on function weft.web_reminder_number() from public;
create trigger web_reminder_number after insert or update of kind,value on weft.contact_channels
 for each row execute function weft.web_reminder_number();

-- Every identifier the person has had: every number each contact of the
-- merge tree has had, and every conversation of the tree or of those numbers.
create function weft.web_reminder_ids(p_person uuid) returns setof text language sql stable set search_path='' as $$
 with tree as (select weft.consent_merge_tree(p_person) as id),
 phones as (select distinct regexp_replace(a.value,'[^0-9]','','g') as phone from weft.contact_channels a
 where a.company_id=weft.require_company() and a.kind='phone' and a.contact_id in (select id from tree)
 union select n.phone from weft.web_reminder_numbers n where n.company_id=weft.require_company() and n.contact_id in (select id from tree)),
 threads as (select t.wa_peer,t.peer_phone from weft.conversation_threads t where t.company_id=weft.require_company()
 and (t.contact_id in (select id from tree) or t.peer_phone in (select phone from phones)))
 select 'p:'||phone from phones where phone<>''
 union select wa_peer from threads where wa_peer is not null
 union select 'p:'||peer_phone from threads where peer_phone is not null
$$;
revoke all on function weft.web_reminder_ids(uuid) from public;

-- A refusal or withdrawal of any contact of the merge tree for the one checked
-- purpose, also while the consent plugin is disabled. Missing or unanswered
-- consent never blocks.
create function weft.web_reminder_refused(p_person uuid,p_purpose text) returns boolean language sql stable set search_path='' as $$
 select p_purpose is not null and (exists(select from weft.consent_refusals r where r.company_id=weft.require_company()
 and r.purpose=p_purpose and r.subject in (select weft.consent_merge_tree(p_person)))
 or exists(select from weft.plugins p cross join weft.consent_merge_tree(p_person) m(id)
 where p.company_id=weft.require_company() and p.manifest#>'{data,consentEvidence}' is not null
 and weft.consent_status(m.id,p,p_purpose) in ('no','revoked')))
$$;
revoke all on function weft.web_reminder_refused(uuid,text) from public;

-- The author of a reminder in a new or unheld shared conversation: the person
-- in charge when an operator of the line may write to the contact, otherwise
-- the first operator of the line who can see the contact's name and phone,
-- otherwise none: the line writes it. Chosen again before each send.
create function weft.web_reminder_author(c weft.contacts,q weft.conversation_queues) returns uuid language sql stable set search_path='' as $$
 select case when weft.queue_operator(c.assignee,q) and weft.queue_contact(c.assignee,c) then c.assignee else
 (select o.who from unnest(q.operators) with ordinality o(who,n)
 where weft.queue_operator(o.who,q) and c.site_id=any(weft.person_sites(o.who))
 and array['name','phone']<@weft.visible_fields(o.who,'contact',c.id,array[c.site_id],c.assignee)
 order by o.n limit 1) end
$$;
revoke all on function weft.web_reminder_author(weft.contacts,weft.conversation_queues) from public;

-- Every rule a reminder must pass, checked when it is queued and again before
-- the claim. p_create may open a first-contact conversation for a verified,
-- unique number. Returns a reason, or the line, thread, author and text.
create function weft.web_reminder_target(e weft.conversation_sequence_enrollments,p_create boolean)
returns jsonb language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); site uuid:=weft.web_reminder_managed(e.sequence_id);
 s weft.web_reminder_sites; l weft.wa_lines; q weft.conversation_queues; c weft.contacts; t weft.conversation_threads;
 person uuid; live timestamptz; numbers text[]; phone text; lines integer; purpose text; first boolean;
 author uuid; linked boolean; anchor uuid; holder uuid;
begin
 perform weft.lock_team(tenant);
 select x.person,x.live,x.anchor into person,live,anchor from weft.web_reminder_appointment(e) x;
 -- The appointment is still live, at the planned time, and still the enrolled person's.
 if live is null or live is distinct from e.anchor_at or live<=clock_timestamp()
 or person is distinct from weft.conversation_contact(e.contact_id) then return jsonb_build_object('reason','changed'); end if;
 select * into c from weft.contacts where company_id=tenant and id=person and merged_into is null and erased_at is null;
 if not found or weft.rights_pending(person) then return jsonb_build_object('reason','changed'); end if;
 select * into s from weft.web_reminder_sites where company_id=tenant and site_id=site;
 select count(*) into lines from weft.web_reminder_lines(site);
 if s.site_id is null or lines=0 then return jsonb_build_object('reason','no_line'); end if;
 select * into l from weft.web_reminder_lines(site) x where lines=1 or x.channel_id=s.channel_id;
 if not found then return jsonb_build_object('reason','choose_line'); end if;
 select * into q from weft.conversation_queues where company_id=tenant and channel_id=l.channel_id;
 -- A valid person in charge holds a new conversation; otherwise it opens in the shared queue.
 linked:=weft.queue_operator(c.assignee,q) and weft.queue_contact(c.assignee,c);
 -- Only an international number written with its country code is a verified target.
 select array_agg(distinct regexp_replace(a.value,'[^0-9]','','g')) filter (where btrim(a.value) ~ '^[+][1-9]'
 and length(regexp_replace(a.value,'[^0-9]','','g')) between 8 and 15),count(*) into numbers,lines
 from weft.contact_channels a where a.company_id=tenant and a.contact_id=person and a.kind='phone';
 if lines=0 then return jsonb_build_object('reason','number_missing'); end if;
 if numbers is null then return jsonb_build_object('reason','number_invalid'); end if;
 if cardinality(numbers)>1 then return jsonb_build_object('reason','number_several'); end if;
 phone:=numbers[1];
 if (select count(*) from weft.queue_matches(phone))<>1 then return jsonb_build_object('reason','number_shared'); end if;
 -- STOP, a manual objection and a refusal win before any conversation is
 -- opened. The identifiers cover this number and every conversation of it.
 if exists(select from weft.web_reminder_ids(person) i where weft.wa_opposed(tenant,i))
 then return jsonb_build_object('reason','opposed'); end if;
 -- Exactly one purpose: the site's reminder purpose replaces the line's.
 purpose:=coalesce(s.purpose,q.purpose);
 if weft.web_reminder_refused(person,purpose) then return jsonb_build_object('reason','refused'); end if;
 -- A pending review anywhere, another decision on the line or a conversation
 -- of another contact keeps the number under review. An arrival of nobody
 -- takes the reminder and becomes the person's.
 if exists(select from weft.conversation_threads r where r.company_id=tenant and r.state='open' and r.peer_phone=phone and r.web_conflict)
 or exists(select from weft.conversation_threads r where r.company_id=tenant and r.channel_id=l.channel_id and r.state='open'
 and r.peer_phone=phone and ((r.contact_id is null and (r.web_reviewed or r.web_cover is not null))
 or weft.web_reminder_owner(r)<>person))
 then return jsonb_build_object('reason','number_review'); end if;
 -- One open conversation per line and number: the person's linked one, else
 -- the shared one. The link and the person in charge never change here.
 select * into t from weft.conversation_threads r where r.company_id=tenant and r.channel_id=l.channel_id and r.state='open'
 and r.peer_phone=phone order by r.contact_id is null,r.last_message_at desc,r.id limit 1 for update;
 if found then
 holder:=weft.queue_holder(t,q);
 if t.contact_id is not null then
 -- A linked conversation nobody may answer gets the line's own reminder.
 author:=holder;
 elsif holder is not null then
 author:=case when array['name','phone']<@weft.visible_fields(holder,'contact',c.id,array[c.site_id],c.assignee) then holder end;
 else
 author:=weft.web_reminder_author(c,q);
 end if;
 if t.contact_id is null and t.web_contact is null then
 if not p_create then return jsonb_build_object('reason','changed'); end if;
 update weft.conversation_threads set web_contact=anchor where company_id=tenant and id=t.id returning * into t;
 end if;
 else
 if not p_create then return jsonb_build_object('reason','changed'); end if;
 author:=weft.web_reminder_author(c,q);
 insert into weft.conversation_threads(company_id,channel_id,received_by,contact_id,claimed_by,wa_peer,peer_phone,peer_name,awaiting_reply,web_contact)
 values(tenant,l.channel_id,coalesce(author,e.author_id),case when linked then person end,case when linked then author end,
 'p:'||phone,phone,phone,false,case when not linked then anchor end)
 returning * into t;
 end if;
 first:=not exists(select from weft.conversation_messages m where m.company_id=tenant and m.thread_id=t.id
 and m.direction='inbound' and not m.imported);
 return jsonb_build_object('channel',l.channel_id,'thread',t.id,'author',author,'account',l.account,'phone',substr(l.phone_id,5),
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
declare e weft.conversation_sequence_enrollments; step jsonb; at timestamptz;
begin
 select * into strict e from weft.conversation_sequence_enrollments where company_id=weft.require_company() and id=p_id;
 step:=e.step_snapshot->0;
 at:=weft.web_reminder_slot(case when p_daily then (((clock_timestamp() at time zone 'UTC')::date+1)::timestamp at time zone 'UTC')
 else clock_timestamp()+interval '1 minute' end,(step#>>'{webWindow,0}')::time,(step#>>'{webWindow,1}')::time,
 weft.web_reminder_zone(weft.web_reminder_managed(e.sequence_id)),'after');
 if at is null or at>=e.anchor_at then
 update weft.conversation_messages set delivery_status='failed',web_failure='limit'
 where company_id=e.company_id and id=e.web_message and delivery_status='queued';
 perform weft.web_reminder_stop(p_id,'limit');
 return;
 end if;
 update weft.conversation_sequence_enrollments set next_due_at=at,web_reason='limit',state='active',revision=gen_random_uuid(),updated_at=clock_timestamp()
 where company_id=e.company_id and id=p_id;
end $$;
revoke all on function weft.web_reminder_retry(uuid,boolean) from public;

-- One scheduler step for a due reminder. Returns the queued message and its
-- line, to send after the transaction commits, or null.
create function weft.web_reminder_step(p_id uuid,p_now timestamptz) returns jsonb language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); e weft.conversation_sequence_enrollments; m weft.conversation_messages;
 target jsonb; due timestamptz; person uuid; step jsonb; key text; site uuid;
begin
 perform weft.lock_team(tenant);
 select * into strict e from weft.conversation_sequence_enrollments where company_id=tenant and id=p_id;
 site:=weft.web_reminder_managed(e.sequence_id);
 -- After a merge is undone the reminder follows the appointment's person.
 select x.person into person from weft.web_reminder_appointment(e) x;
 if person is not null and person is distinct from weft.conversation_contact(e.contact_id) then
 update weft.conversation_sequence_enrollments set contact_id=person,revision=gen_random_uuid(),updated_at=p_now
 where company_id=tenant and id=e.id returning * into e;
 perform weft.conversation_sequence_audit('core.conversations.sequence.recalculated',e.id);
 end if;
 person:=weft.conversation_contact(e.contact_id);
 if exists(select from weft.contacts where company_id=tenant and id=person and erased_at is not null) then return null; end if;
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
 (step#>>'{webWindow,1}')::time,weft.web_reminder_zone(site),'after')>p_now then
 due:=weft.web_reminder_plan(e.anchor_at,site,step,p_now);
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
 -- A conversation belongs to one line, so the same conversation means the same line.
 if m.id is not null and (m.thread_id<>(target->>'thread')::uuid or m.body<>target->>'body' or m.author_id is distinct from (target->>'author')::uuid
 or m.delivery_status<>'queued') then
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked' where company_id=tenant and id=m.id and delivery_status='queued';
 m:=null;
 end if;
 if m.id is null then
 key:='reminder:'||e.id||':'||extract(epoch from e.anchor_at)::bigint||':'||left(md5((target->>'thread')||coalesce(target->>'author','line')||(target->>'body')),12);
 insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,delivery_status,
 body,origin,label,web_appointment,web_enrollment)
 values(tenant,(target->>'channel')::uuid,(target->>'thread')::uuid,'outbound',(target->>'author')::uuid,key,'sent',target->>'body','whatsapp','uncertain',
 jsonb_build_object('kind',case when e.activity_id is not null then 'activity' else 'after_sales' end,
 'id',coalesce(e.activity_id,e.after_sales_id),'site',site,'at',e.anchor_at),e.id)
 on conflict do nothing returning * into m;
 if not found then
 select * into m from weft.conversation_messages where company_id=tenant and thread_id=(target->>'thread')::uuid and client_key=key;
 if m.delivery_status<>'queued' then return null; end if;
 else
 perform weft.bind_subjects('conversation_message',m.id,person,jsonb_build_object('origin','whatsapp','label','uncertain','subjects',jsonb_build_array(person)),true);
 end if;
 end if;
 -- The lease brings an unclaimed message back if the worker stops before the claim.
 update weft.conversation_sequence_enrollments set author_id=coalesce((target->>'author')::uuid,author_id),web_message=m.id,web_at=e.anchor_at,
 next_due_at=p_now+interval '5 minutes',revision=gen_random_uuid(),updated_at=p_now where company_id=tenant and id=e.id;
 return jsonb_build_object('id',m.id,'line',target->>'channel');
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
 update weft.conversation_threads set web_since=m.created_at where company_id=tenant and id=m.thread_id
 and contact_id is null and web_contact is not null and web_since is null;
 perform weft.wa_reconcile(l.channel_id,args->>'id');
 update weft.conversation_sequence_enrollments set state='completed',next_due_at=null,last_sent_at=clock_timestamp(),web_reason=null,
 revision=gen_random_uuid(),updated_at=clock_timestamp() where company_id=tenant and id=e.id;
 perform weft.web_reminder_audit(e.id,'sent');
 elsif args->>'status'='limited' then
 -- The gateway refused before accepting the message: certainly not sent,
 -- so the attempt counts toward neither limit of the line.
 update weft.conversation_messages set delivery_status='queued',web_attempt=null where company_id=tenant and id=ref;
 perform weft.web_reminder_retry(e.id,false);
 end if;
 return null;
 end if;
 if m.delivery_status<>'queued' or e.state<>'active' then return null; end if;
 -- The worker failed before the claim: the message certainly did not go.
 if op='error' then
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked' where company_id=tenant and id=ref;
 perform weft.web_reminder_stop(e.id,'error');
 return null;
 end if;
 if op='reject' then
 perform weft.web_reminder_retry(e.id,false);
 return null;
 end if;
 target:=weft.web_reminder_target(e,false);
 if target ? 'reason' or (target->>'thread')::uuid<>m.thread_id or target->>'body'<>m.body
 or m.author_id is distinct from (target->>'author')::uuid then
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
-- time, new settings or, in a planning pass, a line that changed. The
-- enrollment follows the appointment's person. A cancelled or completed
-- appointment is stopped by the scheduler.
create function weft.web_reminder_track(p_activity uuid,p_after_sales uuid,p_replan boolean default false) returns void
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); person uuid; site uuid; anchor timestamptz; seq weft.conversation_sequences;
 c weft.contacts; e weft.conversation_sequence_enrollments; fresh uuid; moved boolean;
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
 if not found then return; end if;
 select * into e from weft.conversation_sequence_enrollments x where x.company_id=tenant and x.sequence_id=seq.id
 and (x.activity_id=p_activity or x.after_sales_id=p_after_sales) for update;
 if not found then
 -- Nobody in charge is no reason to stay silent: the author is chosen before each send.
 insert into weft.conversation_sequence_enrollments(company_id,sequence_id,contact_id,activity_id,after_sales_id,author_id,
 channel_kind,line_key,trigger_kind,anchor_at,state,current_step,next_due_at,enrolled_at,step_snapshot,name_snapshot)
 values(tenant,seq.id,person,p_activity,p_after_sales,coalesce(c.assignee,seq.updated_by),seq.channel_kind,seq.line_key,
 'before_appointment',anchor,'active',1,anchor,clock_timestamp(),seq.steps,seq.name) returning id into fresh;
 perform weft.conversation_sequence_audit('core.conversations.sequence.enrolled',fresh);
 return;
 end if;
 moved:=e.anchor_at is distinct from anchor or (e.web_at is not null and e.web_at is distinct from anchor);
 if (moved and (e.state in ('completed','paused','stopped_channel') or (e.state='stopped_activity' and e.stop_reason='appointment_passed')))
 or (p_replan and e.state='stopped_channel' and e.web_reason in ('no_line','choose_line')) then
 -- A new time is a new reminder. The previous result stays in the conversation.
 update weft.conversation_sequence_enrollments set state='active',anchor_at=anchor,current_step=1,uncertain_step=null,last_error=null,
 stop_reason=null,web_reason=null,web_message=null,contact_id=person,next_due_at=anchor,step_snapshot=seq.steps,
 revision=gen_random_uuid(),updated_at=clock_timestamp() where company_id=tenant and id=e.id;
 perform weft.conversation_sequence_audit('core.conversations.sequence.recalculated',e.id);
 elsif e.state='active' and (moved or e.step_snapshot is distinct from seq.steps or e.contact_id is distinct from person) then
 -- A reminder still to be sent takes the new time and settings.
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked'
 where company_id=tenant and id=e.web_message and delivery_status='queued';
 update weft.conversation_sequence_enrollments set anchor_at=anchor,step_snapshot=seq.steps,contact_id=person,web_message=null,
 next_due_at=coalesce(next_due_at,anchor),revision=gen_random_uuid(),updated_at=clock_timestamp() where company_id=tenant and id=e.id;
 if moved then perform weft.conversation_sequence_audit('core.conversations.sequence.recalculated',e.id); end if;
 end if;
end $$;
revoke all on function weft.web_reminder_track(uuid,uuid,boolean) from public;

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
-- The worker then plans every future appointment of the site in batches.
create function weft.web_reminder_sync(p_site uuid,p_viewer uuid) returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); s weft.web_reminder_sites; ch weft.conversation_channels;
 seq weft.conversation_sequences; plan jsonb;
begin
 select * into s from weft.web_reminder_sites where company_id=tenant and site_id=p_site for update;
 if not found then return; end if;
 select c.* into ch from weft.web_reminder_lines(p_site) x join weft.conversation_channels c on c.company_id=x.company_id and c.id=x.channel_id
 order by x.channel_id is not distinct from s.channel_id desc,x.channel_id limit 1;
 plan:=jsonb_build_array(jsonb_build_object('stepOrder',1,'delayMinutes',-s.offset_minutes,'body','','sendHourLocal',null,
 'sendHourUtc',null,'webWindow',jsonb_build_array(to_char(s.window_from,'HH24:MI'),to_char(s.window_until,'HH24:MI')),
 'webLocale',s.locale));
 select * into seq from weft.conversation_sequences where company_id=tenant and web_site=p_site for update;
 if seq.id is null then
 insert into weft.conversation_sequences(company_id,slug,name,trigger_kind,channel_kind,line_key,steps,active,created_by,updated_by,web_site)
 values(tenant,'web-reminder-'||replace(p_site::text,'-',''),'WhatsApp reminder','before_appointment','whatsapp_web',
 coalesce(ch.line_key,'web'),plan,ch.id is not null,p_viewer,p_viewer,p_site) returning * into seq;
 update weft.web_reminder_sites set sequence_id=seq.id where company_id=tenant and site_id=p_site;
 else
 update weft.conversation_sequences set steps=plan,active=ch.id is not null,line_key=coalesce(ch.line_key,line_key),
 updated_by=p_viewer,updated_at=clock_timestamp() where company_id=tenant and id=seq.id returning * into seq;
 end if;
 if seq.active then
 update weft.web_reminder_sites set plan_at='-infinity',plan_id=null where company_id=tenant and site_id=p_site;
 end if;
end $$;
revoke all on function weft.web_reminder_sync(uuid,uuid) from public;

-- One batch of a planning pass, in its own short transaction. Returns false
-- when no site has appointments left to plan. Nothing is skipped: the cursor
-- moves on by appointment time until the last future appointment.
create function weft.web_reminder_plan_batch(p_limit integer) returns boolean
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); s weft.web_reminder_sites; item record; n integer:=0;
begin
 -- Nothing to plan takes no lock, so a worker pass waits on the team lock only for its sends.
 if not exists(select from weft.web_reminder_sites where company_id=tenant and plan_at is not null) then return false; end if;
 perform weft.lock_team(tenant);
 select * into s from weft.web_reminder_sites where company_id=tenant and plan_at is not null order by site_id limit 1 for update;
 if not found then return false; end if;
 for item in select * from (
 select a.scheduled_at as at,a.id,true as activity from weft.activities a
 join weft.contacts c on c.company_id=a.company_id and c.id=weft.conversation_contact(a.contact_id)
 where a.company_id=tenant and c.site_id=s.site_id and a.kind in ('meeting','call') and not a.completed and a.outcome_code is null
 and a.receipt_id is null and a.scheduled_at>clock_timestamp()
 union all
 select a.appointment,a.id,false from weft.after_sales a where a.company_id=tenant and a.site_id=s.site_id and a.state='scheduled'
 and a.appointment>clock_timestamp()) x
 where (x.at,x.id)>(s.plan_at,coalesce(s.plan_id,'00000000-0000-0000-0000-000000000000'::uuid))
 order by x.at,x.id limit greatest(p_limit,1) loop
 if item.activity then perform weft.web_reminder_track(item.id,null,true);
 else perform weft.web_reminder_track(null,item.id,true); end if;
 n:=n+1; s.plan_at:=item.at; s.plan_id:=item.id;
 end loop;
 update weft.web_reminder_sites set plan_at=case when n<greatest(p_limit,1) then null else s.plan_at end,
 plan_id=case when n<greatest(p_limit,1) then null else s.plan_id end where company_id=tenant and site_id=s.site_id;
 return true;
end $$;
revoke all on function weft.web_reminder_plan_batch(integer) from public;
grant execute on function weft.web_reminder_plan_batch(integer) to weft_jobs;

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
 -- The defaults the form shows are the settings until the owner saves others.
 if (data->>'on')::boolean then
 insert into weft.web_reminder_sites(company_id,site_id,updated_by) values(tenant,q.site_id,viewer) on conflict do nothing;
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

-- What each appointment shows: planned, sent, uncertain or not sent, with a
-- reason code and the site time zone. Only for people who can already open
-- the appointment: the contact's activities, or the after-sales case itself.
create function weft.web_reminder_status(p_kind text,p_ids uuid[]) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); person weft.contacts; one uuid;
 e weft.conversation_sequence_enrollments; m weft.conversation_messages; seq weft.conversation_sequences; result jsonb:='{}';
 ord uuid; site uuid; open boolean;
begin
 if not weft.conversations_enabled() or p_kind not in ('activity','after_sales') then return result; end if;
 foreach one in array coalesce(p_ids,'{}') loop
 person:=null; open:=false;
 if p_kind='activity' then
 select c.* into person from weft.activities a join weft.contacts c on c.company_id=a.company_id and c.id=weft.conversation_contact(a.contact_id)
 where a.company_id=tenant and a.id=one;
 open:=person.id is not null and 'activities'=any(weft.visible_fields(viewer,'contact',person.id,array[person.site_id],person.assignee));
 else
 select a.order_id,a.site_id into ord,site from weft.after_sales a where a.company_id=tenant and a.id=one;
 select c.* into person from weft.after_sales a join weft.contacts c on c.company_id=a.company_id
 and c.id=weft.after_contact(a.contact_id) where a.company_id=tenant and a.id=one;
 open:=person.id is not null and weft.after_access(viewer,person,ord,false,site) is true;
 end if;
 if not open then continue; end if;
 select x.* into e from weft.conversation_sequence_enrollments x join weft.conversation_sequences s on s.company_id=x.company_id and s.id=x.sequence_id
 where x.company_id=tenant and s.web_site is not null and (x.activity_id=one or x.after_sales_id=one) order by x.updated_at desc limit 1;
 if not found then continue; end if;
 select * into seq from weft.conversation_sequences where company_id=tenant and id=e.sequence_id;
 select * into m from weft.conversation_messages where company_id=tenant and id=e.web_message;
 result:=result||jsonb_build_object(one::text,jsonb_build_object(
 'state',case when e.state='completed' or m.delivery_status in ('sent','delivered','read') then 'sent'
 when m.delivery_status='uncertain' or e.web_reason='uncertain' then 'uncertain'
 when e.state='active' and seq.active then 'planned' else 'not_sent' end,
 'reason',coalesce(e.web_reason,case when e.state='active' and not seq.active then 'no_line'
 when e.state='stopped_activity' then case e.stop_reason
 when 'appointment_passed' then 'passed' when 'activity_completed' then 'completed' else 'cancelled' end
 when e.state='stopped_access' then 'access' when e.state like 'stopped_%' then 'stopped' end),
 'at',case when e.state='active' then e.next_due_at else e.last_sent_at end,'appointment',e.anchor_at,
 'zone',weft.web_reminder_zone(seq.web_site)));
 end loop;
 return result;
end $$;
revoke all on function weft.web_reminder_status(text,uuid[]) from public;
grant execute on function weft.web_reminder_status(text,uuid[]) to weft_business;

-- After a restore, a reminder whose moment came before the restore, or one
-- already queued, may have gone in the lost timeline: it is never sent again
-- and shows why. A reminder waiting after a certain failure and later
-- reminders go normally. Run by replayRights with the processes stopped.
create function weft.web_reminder_restored() returns integer language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); item record; n integer:=0;
begin
 perform weft.lock_team(tenant);
 for item in select x.id,x.web_message from weft.conversation_sequence_enrollments x
 join weft.conversation_sequences s on s.company_id=x.company_id and s.id=x.sequence_id
 where x.company_id=tenant and s.web_site is not null and x.state='active'
 and (x.next_due_at<clock_timestamp() or (x.web_message is not null and x.web_reason is distinct from 'limit'))
 order by x.id for update of x loop
 update weft.conversation_messages set delivery_status='failed',web_failure='blocked'
 where company_id=tenant and id=item.web_message and delivery_status='queued';
 perform weft.web_reminder_stop(item.id,'restored');
 n:=n+1;
 end loop;
 return n;
end $$;
revoke all on function weft.web_reminder_restored() from public;

-- Amend the shared implementation at its boundaries. Fail when the expected
-- text changed instead of losing a guard. web-reminders.db.test.ts checks
-- that every amendment is still in place after the later migrations.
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
 -- Only the declared step keys: a saved sequence cannot carry reminder keys.
 ('conversation_validate_steps_for(jsonb,text)',
 $s$    order_text := step_obj->>'stepOrder';$s$,
 $s$    if exists(select from jsonb_object_keys(step_obj) k
        where k not in ('stepOrder','delayMinutes','body','sendHourUtc','sendHourLocal')) then
      raise exception 'invalid sequence step' using errcode = '22023';
    end if;
    order_text := step_obj->>'stepOrder';$s$),
 -- A managed reminder runs its own checks and sends only from the worker. The
 -- sequence row decides, never the steps.
 ('conversation_sequences_prepare(timestamp with time zone,uuid)','deliveries jsonb := ''[]'';',
 'deliveries jsonb := ''[]''; web_deliveries jsonb := ''[]''; web_item jsonb;'),
 ('conversation_sequences_prepare(timestamp with time zone,uuid)','    -- Check for any inbound reply since enrollment or last sent step.',
 $s$    if weft.web_reminder_managed(enr.sequence_id) is not null then
      if p_viewer is null then
        -- One reminder that fails, for any reason, stops alone and the pass goes on.
        begin
          web_item := weft.web_reminder_step(enr.id, run_at);
        exception when others then
          web_item := null;
          perform weft.web_reminder_stop(enr.id, 'error');
        end;
        if web_item is not null then web_deliveries := web_deliveries || jsonb_build_array(web_item); end if;
      end if;
      continue;
    end if;
    -- Check for any inbound reply since enrollment or last sent step.$s$),
 ('conversation_sequences_prepare(timestamp with time zone,uuid)','''deliveries'', deliveries,',
 '''deliveries'', deliveries, ''web'', web_deliveries,'),
 -- A moved reminder is planned inside the site window, never expired here.
 ('conversation_recalculate_anchor(uuid,uuid,timestamp with time zone,text)',
 $s$    resolved_contact := weft.conversation_contact(enr.contact_id);
    if resolved_contact is null or not weft.conversation_sequence_author_allowed(enr.author_id, resolved_contact) then$s$,
 $s$    if weft.web_reminder_managed(enr.sequence_id) is not null then
      perform weft.web_reminder_track(enr.activity_id, enr.after_sales_id);
      continue;
    end if;
    resolved_contact := weft.conversation_contact(enr.contact_id);
    if resolved_contact is null or not weft.conversation_sequence_author_allowed(enr.author_id, resolved_contact) then$s$),
 -- Only its appointment and settings plan a managed reminder again.
 ('conversation_sequence_enrollment_change(uuid,uuid,text,uuid,timestamp with time zone)',
 $s$    if enr.uncertain_step is not null then
      return jsonb_build_object('changed', false, 'reason', 'uncertain_step'$s$,
 $s$    if weft.web_reminder_managed(enr.sequence_id) is not null then
      return jsonb_build_object('changed', false, 'reason', 'cannot_resume', 'state', enr.state, 'revision', enr.revision);
    end if;
    if enr.uncertain_step is not null then
      return jsonb_build_object('changed', false, 'reason', 'uncertain_step'$s$),
 -- A reminder needs no delegated replies and goes only into a conversation of
 -- its person. The holder writes it; with no holder, an operator of the line
 -- who can see the conversation, or the line itself with no author.
 ('wa_prepare()',$s$q.delegated and weft.queue_holder(t,q)=new.author_id
 and t.state='open' and weft.conversation_thread_visible(new.author_id,t))$s$,
 $s$t.state='open' and ((q.delegated and weft.queue_holder(t,q)=new.author_id and weft.conversation_thread_visible(new.author_id,t))
 or (new.web_enrollment is not null and weft.web_reminder_owner(t)=(select weft.conversation_contact(e.contact_id)
 from weft.conversation_sequence_enrollments e where e.company_id=new.company_id and e.id=new.web_enrollment)
 and (new.author_id is null or (coalesce(weft.queue_holder(t,q),new.author_id)=new.author_id
 and weft.conversation_thread_visible(new.author_id,t))))))$s$),
 -- A shared conversation a reminder wrote to is seen only by those who may see
 -- its person. A reminder the line wrote into a linked conversation nobody
 -- holds is seen by the managers who may see the contact; nobody may answer it.
 ('conversation_thread_visible(uuid,weft.conversation_threads)',
 ' if thread_row.contact_id is not null then return coalesce(holder=viewer,false); end if;',
 $s$ if holder is null and thread_row.contact_id is not null and exists(select from weft.conversation_messages m
 where m.company_id=thread_row.company_id and m.thread_id=thread_row.id and m.web_enrollment is not null) then
 return ((weft.conversation_manager(viewer) and weft.queue_operator(viewer,q)) or weft.conversation_owner(viewer))
 and weft.web_contact_visible(viewer,weft.web_reminder_owner(thread_row));
 end if;
 if thread_row.contact_id is not null then return coalesce(holder=viewer,false); end if;
 if thread_row.web_contact is not null and not weft.web_contact_visible(viewer,weft.web_reminder_owner(thread_row))
 and not exists(select from weft.conversation_messages m where m.company_id=thread_row.company_id
 and m.thread_id=thread_row.id and weft.web_prior(m.id)) then return false; end if;$s$),
 -- From its boundary on, a shared reminder conversation shows its messages only
 -- to those who may see its person; the earlier part keeps its readers.
 ('conversation_message_visible(uuid,uuid,uuid)','select contact is null or exists(',
 'select (contact is null and (weft.web_message_contact(message) is null or weft.web_contact_visible(viewer,weft.web_message_contact(message)))) or exists('),
 -- An arrival joins a shared reminder conversation only from the number of
 -- that one person: a number now shared or now someone else's opens its own.
 ('wa_deliver(weft.wa_events)','and t.contact_id is not distinct from cid and (person is null or weft.queue_holder(t,q)=person)',
 $s$and t.contact_id is not distinct from cid and (person is null or weft.queue_holder(t,q)=person)
 and (t.web_contact is null or weft.web_reminder_owner(t)=(case when matches=1 then (select c.id from weft.queue_matches(phone) c) end))$s$),
 -- A reply to a reminder goes to the conversation the reminder wrote in and
 -- follows its rules: one open conversation for the line and the number.
 ('wa_deliver(weft.wa_events)',$s$ if tid is null then
 recipient:=person;
$s$,$s$ if tid is null and item.account like 'web:%' and matches=1 then
 select t.id,weft.queue_holder(t,q) into tid,recipient from weft.conversation_threads t
 where t.company_id=tenant and t.channel_id=q.channel_id and t.wa_peer=peer and t.peer_phone=phone and t.state='open'
 and t.web_cover is null and not t.web_conflict and weft.web_reminder_owner(t)=(select c.id from weft.queue_matches(phone) c)
 and exists(select from weft.conversation_messages m where m.company_id=tenant and m.thread_id=t.id and m.web_enrollment is not null)
 order by t.last_message_at desc limit 1;
 end if;
 if tid is null then
 recipient:=person;
$s$),
 -- Erasure, export and review take the shared conversations of the person.
 ('web_covers(uuid[])','and d.contact_id=any(subjects))',
 $s$and d.contact_id=any(subjects)) || array(select t.id from weft.conversation_threads t where t.company_id=weft.require_company()
 and t.contact_id is null and (t.web_contact=any(subjects) or weft.web_reminder_owner(t)=any(subjects)))$s$),
 -- Export, erasure and purpose erasure leave the part before the boundary.
 ('web_cover_assets(uuid[],uuid)','and not weft.rights_shared(subject,''conversation_message'',m.id)',
 'and not weft.rights_shared(subject,''conversation_message'',m.id) and not weft.web_prior(m.id)'),
 ('person_request(uuid,text)',$s$ and weft.rights_shared(p_subject,'conversation_message',m.id));$s$,
 $s$ and (weft.rights_shared(p_subject,'conversation_message',m.id) or weft.web_prior(m.id)));$s$),
 ('person_request(uuid,text)',$s$not weft.rights_shared(coalesce(t.contact_id,p_subject),'conversation_message',m.id)$s$,
 $s$not weft.rights_shared(coalesce(t.contact_id,p_subject),'conversation_message',m.id) and not weft.web_prior(m.id)$s$),
 -- An erasure that left an earlier part says that a review is needed.
 ('person_request(uuid,text)','    perform weft.rights_append(1,p_subject);',
 $s$    review:=exists(select from weft.conversation_messages m where m.company_id=tenant
      and m.thread_id=any(weft.web_covers(array[p_subject])) and weft.web_prior(m.id));
    perform weft.rights_append(1,p_subject);$s$),
 ('person_request(uuid,text)',$s$return jsonb_build_object('review',false,'calendarCopies',copies);$s$,
 $s$return jsonb_build_object('review',review,'calendarCopies',copies);$s$),
 ('erase_subject_before_purpose(uuid)',$s$not weft.rights_shared(p_subject,'conversation_message',id)))$s$,
 $s$not weft.rights_shared(p_subject,'conversation_message',id) and not weft.web_prior(id)))$s$),
 -- Reminder messages never go through the reply paths.
 ('web_send(text,uuid,jsonb)','and author_id=viewer and direction=''outbound'' for update;',
 'and author_id=viewer and direction=''outbound'' and web_enrollment is null for update;'),
 ('person_request(uuid,text)','''channel'',e.channel_kind)','''channel'',e.channel_kind,''reminder'',e.web_reason)'),
 -- The numbers kept for STOP are exported with the person's channels.
 ('person_request(uuid,text)','where company_id=tenant and contact_id=any(visible) and kind=any(fields) and not id=any(excluded)),',
 $s$where company_id=tenant and contact_id=any(visible) and kind=any(fields) and not id=any(excluded))
      ||array(select jsonb_build_object('kind','phone','value',n.phone,'earlier',true) from weft.web_reminder_numbers n
      where n.company_id=tenant and n.contact_id=any(visible) and 'phone'=any(fields) and not exists(select from weft.contact_channels a
      where a.company_id=tenant and a.contact_id=n.contact_id and a.kind='phone' and regexp_replace(a.value,'[^0-9]','','g')=n.phone)),$s$),
 -- Erasure leaves neither the appointment time nor the reason of a reminder.
 ('erase_subject_before_purpose(uuid)',$s$  update weft.deals set title='—' where company_id=tenant and contact_id=p_subject;$s$,
 $s$  update weft.conversation_sequence_enrollments set web_reason=null,web_message=null,web_at=null,anchor_at=null,next_due_at=null,
    stop_reason=case when state in ('active','paused') then 'contact_not_visible' else stop_reason end,
    state=case when state in ('active','paused') then 'stopped_access' else state end
    where company_id=tenant and contact_id=p_subject and weft.web_reminder_managed(sequence_id) is not null;
  delete from weft.web_reminder_numbers where company_id=tenant and contact_id=p_subject;
  update weft.deals set title='—' where company_id=tenant and contact_id=p_subject;$s$),
 ('erase_subject_before_purpose(uuid)','web_appointment=null,','web_appointment=null,web_enrollment=null,'),
 -- A shared conversation that also holds another person's messages keeps
 -- them, loses its link to the erased person and goes to review.
 ('erase_subject_before_purpose(uuid)',$s$external_thread_id=null,state='closed',awaiting_reply=false where company_id=tenant and (contact_id=erase_subject_before_purpose.p_subject or id=any(covers));$s$,
 $s$external_thread_id=null,state='closed',awaiting_reply=false,web_contact=null,web_since=null where company_id=tenant and (contact_id=erase_subject_before_purpose.p_subject
 or (id=any(covers) and not (web_contact is not null and exists(select from weft.conversation_messages m where m.company_id=tenant
 and m.thread_id=conversation_threads.id and (weft.rights_shared(erase_subject_before_purpose.p_subject,'conversation_message',m.id)
 or weft.web_prior(m.id))))));
  update weft.conversation_threads set web_contact=null,web_since=null,web_conflict=true where company_id=tenant and id=any(covers) and web_contact is not null;$s$),
 -- A purpose erasure of the person stops new messages in the shared
 -- conversations of their reminders, and takes the arrivals still waiting there.
 ('purpose_conversation_stop()','select t.contact_id, q.purpose into person, queue_purpose',
 'select coalesce(t.contact_id,t.web_contact), q.purpose into person, queue_purpose'),
 ('purpose_collect(uuid)','and t.contact_id=any(tree)','and (t.contact_id=any(tree) or (t.contact_id is null and t.web_contact=any(tree) and ev.created_at>=t.web_since))'),
 ('purpose_collect(uuid)','and (t.contact_id=any(tree) or t.id=any(weft.web_covers(tree)))',
 'and (t.contact_id=any(tree) or (t.id=any(weft.web_covers(tree)) and not weft.web_prior(m.id)))')
 ) changes(signature,needle,replacement) loop
 src:=pg_get_functiondef(('weft.'||r.signature)::regprocedure);
 if strpos(src,r.needle)=0 then raise exception 'Missing boundary in %',r.signature; end if;
 execute replace(src,r.needle,r.replacement);
 end loop;
end $patch$;
