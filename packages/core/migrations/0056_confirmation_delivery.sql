-- SPDX-License-Identifier: AGPL-3.0-only
-- A device is immutable. Re-enrolment replaces the id and cascades away
-- outstanding deliveries, including ones a worker is preparing.
create table weft.push_devices (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  person uuid not null references weft_auth.users(id),
  session_id uuid not null references weft_auth.sessions(id) on delete cascade,
  label text not null check (length(btrim(label)) between 1 and 60 and label !~ '[[:cntrl:]]'),
  locale text not null check (locale in ('it','en')),
  endpoint text not null check (octet_length(endpoint) <= 2048 and
    endpoint ~ '^https://(web[.]push[.]apple[.]com|fcm[.]googleapis[.]com|updates[.]push[.]services[.]mozilla[.]com)/[^[:space:]#]+$'),
  p256dh text not null check (p256dh ~ '^B[A-Za-z0-9_-]{86}$'),
  auth text not null check (auth ~ '^[A-Za-z0-9_-]{22}$'),
  created_at timestamptz not null default clock_timestamp(),
  unique(company_id,id), unique(company_id,endpoint)
);
create index push_devices_session on weft.push_devices(session_id);
create index push_devices_person on weft.push_devices(company_id,person);

create table weft.push_queue (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  confirmation uuid not null,
  device uuid not null,
  queued timestamptz not null default clock_timestamp(),
  available timestamptz not null default clock_timestamp(),
  claim uuid,
  attempts integer not null default 0 check (attempts between 0 and 2),
  unique(company_id,id), unique(company_id,confirmation,device),
  foreign key(company_id,device) references weft.push_devices(company_id,id) on delete cascade,
  foreign key(company_id,confirmation) references weft.assistant_confirmations(company_id,id) on delete cascade
);
create index push_queue_device on weft.push_queue(company_id,device);
alter table weft.push_devices enable row level security;
alter table weft.push_devices force row level security;
create policy tenant on weft.push_devices using (company_id=weft.current_company_id());
alter table weft.push_queue enable row level security;
alter table weft.push_queue force row level security;
create policy tenant on weft.push_queue using (company_id=weft.current_company_id());

-- A credential change can skip a busy session when closing sessions.
create function weft.clear_push_devices() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from weft.push_devices where person=new.id;
  return new;
end $$;
revoke all on function weft.clear_push_devices() from public;
create trigger clear_push_devices after update of credential_version,deactivated_at on weft_auth.users
  for each row when (new.credential_version<>old.credential_version or new.deactivated_at is not null)
  execute function weft.clear_push_devices();

create function weft.push_devices_for() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('id',d.id,'label',d.label,
    'current',d.session_id=(weft.current_proof()).session_id) order by d.created_at),'[]')
    from weft.push_devices d join weft_auth.sessions s on s.id=d.session_id
    where d.person=me and s.expires_at>clock_timestamp());
end $$;

create function weft.push_subscribe(p_label text,p_locale text,p_endpoint text,p_key text,p_auth text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
  proof weft.session_proofs := weft.current_proof();
  device uuid;
begin
  perform weft.require_open_session();
  perform weft.notification_person_lock(proof.company_id,me);
  delete from weft.push_devices d where d.person=me and
    (d.endpoint=p_endpoint or d.session_id=proof.session_id or
    not exists(select from weft_auth.sessions s where s.id=d.session_id and s.expires_at>clock_timestamp()));
  if (select count(*) from weft.push_devices where person=me)>=5 then
    raise exception 'device limit' using errcode='54000';
  end if;
  insert into weft.push_devices(company_id,person,session_id,label,locale,endpoint,p256dh,auth)
    values(proof.company_id,me,proof.session_id,p_label,p_locale,p_endpoint,p_key,p_auth)
    returning id into device;
  return device;
end $$;

create function weft.push_remove(p_device uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
begin
  perform weft.require_open_session();
  delete from weft.push_devices where id=p_device and person=me;
end $$;
revoke all on function weft.push_devices_for(),weft.push_subscribe(text,text,text,text,text),
  weft.push_remove(uuid) from public;
grant execute on function weft.push_devices_for(),weft.push_subscribe(text,text,text,text,text),
  weft.push_remove(uuid) to weft_business;

-- request_confirmation holds the company and recipient locks. This single
-- writer serializes capacity checks. Mail and the bell survive a full queue.
create function weft.queue_confirmation() returns trigger language plpgsql set search_path = '' as $$
declare effect uuid;
  device uuid;
  room integer := 1000-(select count(*) from weft.push_queue);
begin
  effect := weft.append_effect('mail.confirmation.'||new.id,
    '{"kind":"mail","template":"assistant_confirmation"}'::jsonb);
  insert into weft.notification_emails(company_id,id,notification) values(new.company_id,effect,new.id);
  update weft.notifications set emailed=true where id=new.id;
  for device in select d.id from weft.push_devices d join weft_auth.sessions s on s.id=d.session_id
    where d.person=new.recipient and s.expires_at>clock_timestamp() order by d.id for key share of d
  loop
    if room<=0 then
      raise log 'Weft push queue full, dropping remaining devices';
      exit;
    end if;
    insert into weft.push_queue(company_id,confirmation,device) values(new.company_id,new.subject_id,device);
    room := room-1;
  end loop;
  return new;
end $$;
revoke all on function weft.queue_confirmation() from public;
create trigger queue_confirmation after insert on weft.notifications
  for each row when (new.kind='assistant_confirmation') execute function weft.queue_confirmation();

create function weft.confirmation_mail_target(p_effect uuid,p_owner text,p_claim_token uuid)
returns table(address text,locale text,confirmation uuid)
language plpgsql security definer set search_path = '' set lock_timeout='2s' as $$
begin
  perform pg_advisory_xact_lock_shared(hashtextextended('weft.team:'||weft.require_company()::text,0));
  return query
    select u.email::text,coalesce(pref.locale,'en'),r.id
    from weft.external_effects e
    join weft.notification_emails m on m.id=e.id
    join weft.notifications n on n.id=m.notification
    join weft.assistant_confirmations r on r.id=n.subject_id and r.connection=n.connection
    join weft.assistant_connections c on c.id=r.connection and c.person=n.recipient
    join weft_auth.users u on u.id=c.person and u.deactivated_at is null
    left join weft.notification_preferences pref on pref.person=u.id and pref.kind='task_assigned'
    where e.id=p_effect and e.state='sending' and e.lease_owner=p_owner and e.claim_token=p_claim_token
      and e.lease_expires_at>clock_timestamp()
      and e.payload='{"kind":"mail","template":"assistant_confirmation"}'::jsonb
      and n.kind='assistant_confirmation' and n.emailed and weft.assistant_usable(c.id)
      and r.state='pending' and r.expires_at>clock_timestamp()
    for share of r,u,n,m;
end $$;

-- Lease only the destination host for DNS. A lost worker consumes one
-- attempt. No subscription secrets cross this boundary until dispatch.
create function weft.claim_push() returns table(token uuid,host text)
language plpgsql security definer set search_path = '' as $$
begin
  delete from weft.push_queue where id in (
    select q.id from weft.push_queue q join weft.assistant_confirmations r on r.id=q.confirmation
    where q.available<=clock_timestamp() and
      (q.attempts>=2 or r.state<>'pending' or r.expires_at<=clock_timestamp())
    limit 20 for update of q skip locked);
  return query
    with candidate as (
      select q.id,split_part(d.endpoint,'/',3) as destination
      from weft.push_queue q join weft.push_devices d on d.id=q.device
      join weft.assistant_confirmations r on r.id=q.confirmation
      where q.available<=clock_timestamp() and q.attempts<2
        and r.state='pending' and r.expires_at>clock_timestamp()
      order by q.queued,q.id limit 1 for update of q skip locked
    )
    update weft.push_queue q set claim=gen_random_uuid(),attempts=q.attempts+1,
      available=clock_timestamp()+interval '15 seconds'
    from candidate where q.id=candidate.id returning q.claim,candidate.destination;
end $$;

create function weft.push_target(p_token uuid)
returns table(endpoint text,p256dh text,auth text,locale text,confirmation uuid,ttl integer)
language plpgsql security definer set search_path = '' set lock_timeout='1s' as $$
begin
  return query
    select d.endpoint,d.p256dh,d.auth,d.locale,r.id,
      greatest(0,floor(extract(epoch from r.expires_at-clock_timestamp()))::int)
    from weft.push_queue q join weft.push_devices d on d.id=q.device
    join weft.assistant_confirmations r on r.id=q.confirmation
    join weft.assistant_connections c on c.id=r.connection and c.person=d.person
    join weft_auth.sessions s on s.id=d.session_id and s.user_id=d.person
    join weft_auth.users u on u.id=d.person and u.credential_version=s.credential_version
    where q.claim=p_token and q.available>clock_timestamp() and s.expires_at>clock_timestamp()
      and u.deactivated_at is null and weft.assistant_usable(c.id)
      and r.state='pending' and r.expires_at>clock_timestamp()
    for share of r,s,u,d,q;
end $$;

create function weft.finish_push(p_token uuid,p_retry boolean,p_gone boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_gone then
    delete from weft.push_devices where id=(select device from weft.push_queue where claim=p_token);
  elsif p_retry then
    update weft.push_queue set available=clock_timestamp()+interval '1 second',claim=null
      where claim=p_token and attempts<2;
  end if;
  delete from weft.push_queue where claim=p_token;
end $$;
revoke all on function weft.confirmation_mail_target(uuid,text,uuid),weft.claim_push(),
  weft.push_target(uuid),weft.finish_push(uuid,boolean,boolean) from public;
grant execute on function weft.confirmation_mail_target(uuid,text,uuid),weft.claim_push(),
  weft.push_target(uuid),weft.finish_push(uuid,boolean,boolean) to weft_jobs;
