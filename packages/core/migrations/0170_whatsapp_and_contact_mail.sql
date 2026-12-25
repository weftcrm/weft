-- SPDX-License-Identifier: AGPL-3.0-only
-- A person opens WhatsApp from the card of a contact. Weft only knows that they opened it, so
-- the trace says that and no more. It holds no number, and it is a fact: nothing undoes it.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  values('core.contact.whatsapp_opened',1,'contact','{}',null,'contact','update','{phone}',true);

-- Who reads the phone number and may change the contact in any way. The registry names the phone,
-- so the history shows the trace only to a person who reads the number.
-- Inside weft.audit_admitted, which first refuses an assistant (0053).
alter function weft.audit_admitted_person(text,text,text,integer,text,uuid) rename to audit_admitted_before_whatsapp;
create function weft.audit_admitted_person(p_actor_kind text,p_actor_name text,p_action_id text,p_action_version integer,
  p_target_kind text,p_target_id uuid) returns weft_meta.actions language plpgsql stable set search_path='' as $$
declare registered weft_meta.actions; person uuid;
begin
  if p_action_id is distinct from 'core.contact.whatsapp_opened' then
    return weft.audit_admitted_before_whatsapp($1,$2,$3,$4,$5,$6);
  end if;
  registered:=weft.audit_registered($1,$2,$3,$4,$5,$6);
  person:=weft.proven_person();
  if person::text is distinct from p_actor_name or not exists(select from weft.contacts c
      where c.company_id=weft.require_company() and c.id=p_target_id and c.merged_into is null and c.erased_at is null
        and 'phone'=any(weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee))
        and exists(select from weft_meta.resource_fields f where f.resource='contact'
          and weft.grant_covers(person,'contact','update',array[f.field],c.id,array[c.site_id],c.assignee))) then
    raise exception 'the person does not follow the contact' using errcode='42501';
  end if;
  return registered;
end $$;

-- True for a new trace. False when this person left one on this contact in the last two minutes:
-- then the call goes away, so a second click leaves nothing. The lock of the team puts two clicks
-- one after the other.
create function weft.contact_whatsapp_opened(p_call uuid,p_contact uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare company uuid:=weft.require_company(); person uuid:=weft.require_web_credential();
begin
  perform weft.lock_team(company);
  if exists(select from weft.audit_facts f where f.company_id=company and f.target_kind='contact' and f.target_id=p_contact
      and f.action_id='core.contact.whatsapp_opened' and f.outcome='succeeded' and f.actor_name=person::text
      and f.occurred_at>clock_timestamp()-interval '2 minutes') then
    delete from weft.action_attempts a where a.company_id=company and a.id=p_call and a.state='pending'
      and a.actor_name=person::text and a.action_id='core.contact.whatsapp_opened' and a.target_id=p_contact;
    if not found then raise exception 'the call is not one of this person' using errcode='42501'; end if;
    return false;
  end if;
  perform weft.team_effect(p_call,'core.contact.whatsapp_opened','contact',p_contact);
  return true;
end $$;

revoke all on function weft.audit_admitted_person(text,text,text,integer,text,uuid),
  weft.contact_whatsapp_opened(uuid,uuid) from public;
grant execute on function weft.contact_whatsapp_opened(uuid,uuid) to weft_business;

-- The export of a person says when somebody opened WhatsApp from their card, with the name that the
-- reader may read. The facts expire after a year. The erasure needs nothing more: a trace has no
-- body, and the contact that it points to keeps nothing of the person.
do $patch$
declare body text:=pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
  needle constant text:='''holders'',weft.holder_export(visible,viewer),';
begin
  if (length(body)-length(replace(body,needle,'')))/length(needle)<>1 then
    raise exception 'Unexpected text in person_request'; end if;
  execute replace(body,needle,needle||$x$
    'whatsapp',array(select jsonb_build_object('at',f.occurred_at,'by',weft.person_name_for(viewer,f.actor_name::uuid))
      from weft.audit_facts f where f.company_id=tenant and f.target_kind='contact' and f.target_id=any(visible)
        and f.action_id='core.contact.whatsapp_opened' and f.outcome='succeeded' order by f.occurred_at,f.id),$x$);
end $patch$;

-- One more choice of the person: an email for a new contact or request from Meta and the website.
-- The bell shows these notices anyway, so only the email is a choice. Off at first, as for a task.
create or replace function weft.notification_defaults() returns table(kind text,in_app boolean,email boolean)
language sql immutable set search_path='' as $$
  values('task_assigned'::text,true,false),('new_contact',true,false)
$$;
alter table weft.notification_preferences drop constraint notification_preferences_kind,
  add constraint notification_preferences_kind check(kind in ('task_assigned','new_contact'));
-- web_booking is a booking that has no appointment yet (0165): it follows the same choice.
create or replace function weft.notification_choice(p_company uuid,p_person uuid,p_kind text)
returns table(in_app boolean,email boolean,locale text) language sql stable set search_path='' as $$
  select coalesce(p.in_app,d.in_app),coalesce(p.email,d.email),p.locale
    from weft.notification_defaults() d
    left join weft.notification_preferences p on p.company_id=p_company and p.person=p_person and p.kind=d.kind
    where d.kind=case when p_kind in ('meta_request','meta_queue','web_request','web_queue','web_booking')
      then 'new_contact' else p_kind end
$$;

-- Queues the email of a notice, when its person wants one and is inside the hourly limit of every
-- email. The caller holds the lock of the person. One email that has not left yet is enough.
create function weft.notice_mail(p_notice uuid) returns void language plpgsql set search_path='' as $$
declare company uuid:=weft.require_company(); n weft.notifications; effect uuid;
begin
  select * into n from weft.notifications where company_id=company and id=p_notice;
  if not found or (select c.email from weft.notification_choice(company,n.recipient,n.kind) c) is not true
    or exists(select from weft.notification_emails m
      join weft.external_effects e on e.company_id=m.company_id and e.id=m.id
      where m.company_id=company and m.notification=n.id and e.state in ('pending','sending')) then return; end if;
  delete from weft.notification_mail_sent where company_id=company and recipient=n.recipient
    and sent_at<=statement_timestamp()-interval '1 hour';
  if (select count(*) from weft.notification_mail_sent where company_id=company and recipient=n.recipient)
    >=(weft.notification_limits()->>'emailsPerHour')::int then return; end if;
  delete from weft.notification_emails where company_id=company and notification=n.id;
  update weft.notifications set emailed=true where company_id=company and id=n.id;
  insert into weft.notification_mail_sent(company_id,id,recipient) values(company,gen_random_uuid(),n.recipient);
  effect:=weft.append_effect('mail.notification.'||gen_random_uuid(),
    jsonb_build_object('kind','mail','template','notification','event',n.kind));
  insert into weft.notification_emails(company_id,id,notification) values(company,effect,n.id);
end $$;
revoke all on function weft.notice_mail(uuid) from public;

-- The notice of the queue keeps its row, so the link of an email that has left still opens it.
create or replace function weft.meta_notice(recipient_id uuid,event text,subject uuid) returns void
language plpgsql set search_path='' as $$
declare t uuid:=weft.require_company(); notice uuid;
begin
  perform weft.notification_person_lock(t,recipient_id);
  if event='meta_queue' then
    update weft.notifications set created_at=statement_timestamp(),read_at=null,subject_id=subject
      where company_id=t and recipient=recipient_id and kind=event returning id into notice;
  end if;
  if notice is null then
    insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
      values(t,gen_random_uuid(),recipient_id,event,subject,true,false) returning id into notice;
  end if;
  perform weft.notice_mail(notice);
  delete from weft.notifications where company_id=t and id in (
    select n.id from weft.notifications n where n.company_id=t and n.recipient=recipient_id
    order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
end $$;
-- A request that carries a booking queues no email here: weft.web_appoint decides, later in the
-- same transaction, so one booking has one email for a person and takes one place of their hour.
do $patch$
declare body text:=pg_get_functiondef('weft.web_notice(uuid,text,uuid)'::regprocedure);
  needle constant text:='p_subject, true, false);';
begin
  if (length(body)-length(replace(body,needle,'')))/length(needle)<>1 then
    raise exception 'Unexpected text in web_notice'; end if;
  execute replace(replace(body,needle,'p_subject, true, false) returning id into notice;
  if not (p_kind in (''web_request'',''web_queue'') and exists(select from weft.web_bookings b
      where b.company_id = company and b.request = p_subject)) then
    perform weft.notice_mail(notice);
  end if;'),'company uuid := weft.require_company();','company uuid := weft.require_company(); notice uuid;');
end $patch$;

-- What a person chose for a visit that the website booked: an email when they asked for one about
-- the tasks or about the new contacts. The event names the choice that the email speaks about.
create function weft.visit_choice(p_company uuid,p_person uuid)
returns table(in_app boolean,email boolean,locale text,event text) language sql stable set search_path='' as $$
  select t.in_app,t.email or c.email,coalesce(t.locale,c.locale),
      case when t.email then 'task_assigned' else 'web_booking' end
    from weft.notification_choice(p_company,p_person,'task_assigned') t
    cross join weft.notification_choice(p_company,p_person,'new_contact') c
$$;
-- The choice that the last check reads for a notice.
create function weft.notice_choice(n weft.notifications)
returns table(email boolean,locale text,visit boolean) language plpgsql stable set search_path='' as $$
begin
  if n.kind='task_assigned' and n.actor is null and exists(select from weft.web_bookings b
      where b.company_id=n.company_id and b.activity=n.subject_id) then
    return query select v.email,v.locale,true from weft.visit_choice(n.company_id,n.recipient) v;
  else
    return query select c.email,c.locale,false from weft.notification_choice(n.company_id,n.recipient,n.kind) c;
  end if;
end $$;
revoke all on function weft.visit_choice(uuid,uuid),weft.notice_choice(weft.notifications) from public;
do $patch$
declare c record; body text;
begin
  for c in select * from (values
    -- Only a visit from the website has nobody who gave it (0165).
    ('notify_task_assigned(weft.activities,uuid)','    effect pg_catalog.uuid;','    effect pg_catalog.uuid;
    event pg_catalog.text := ''task_assigned'';'),
    ('notify_task_assigned(weft.activities,uuid)','    if not (choice.in_app or choice.email) then','    if p_actor is null then
      select v.* into choice from weft.visit_choice(company, recipient.id) v;
      event := choice.event;
    end if;
    if not (choice.in_app or choice.email) then'),
    ('notify_task_assigned(weft.activities,uuid)','''event'', ''task_assigned''','''event'', event'),
    ('notification_mail_target(uuid,text,uuid)','weft.notification_choice(company, n.recipient, n.kind) c','weft.notice_choice(n) c'),
    ('notification_mail_target(uuid,text,uuid)','''event'', n.kind)','''event'',
             case when c.visit and e.payload ->> ''event'' = ''web_booking'' then ''web_booking'' else n.kind end)'),
    -- Without a choice for the tasks, the visit has an email and no notice in the bell: the notice
    -- of the request stays there, as before.
    ('web_appoint(uuid)','n.subject_id = p_request and n.recipient = taker;','n.subject_id = p_request and n.recipient = taker
          and exists (select from weft.notification_choice(company, taker, ''task_assigned'') t where t.in_app or t.email);')
  ) v(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'Unexpected text in %: %',c.fn,c.was; end if;
    execute replace(body,c.was,c.now);
  end loop;
end $patch$;

-- Whether the process that sends has a mail service, as it said last. It says it at its start and
-- every five minutes, and a restored copy forgets it.
create table weft.mail_service (
  company_id uuid primary key references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  works boolean not null,
  seen timestamptz not null,
  unique (company_id, id)
);
alter table weft.mail_service enable row level security;
alter table weft.mail_service force row level security;
create policy mail_service_tenant on weft.mail_service
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());
create function weft.report_mail_service(p_works boolean) returns void
language sql security definer set search_path='' as $$
  insert into weft.mail_service(company_id,works,seen) values(weft.require_company(),p_works,clock_timestamp())
    on conflict(company_id) do update set works=excluded.works,seen=excluded.seen
$$;
-- Null when nobody said it in the last fifteen minutes.
alter function weft.notification_preferences_for() rename to notification_preferences_before_mail;
create function weft.notification_preferences_for() returns jsonb
language sql stable security definer set search_path='' as $$
  select weft.notification_preferences_before_mail()||jsonb_build_object('mail',(select s.works from weft.mail_service s
    where s.company_id=weft.require_company() and s.seen>clock_timestamp()-interval '15 minutes'))
$$;
revoke all on function weft.report_mail_service(boolean),weft.notification_preferences_for() from public;
revoke all on function weft.notification_preferences_before_mail() from weft_business;
grant execute on function weft.report_mail_service(boolean) to weft_jobs;
grant execute on function weft.notification_preferences_for() to weft_business;
