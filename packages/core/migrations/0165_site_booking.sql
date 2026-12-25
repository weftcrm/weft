-- SPDX-License-Identifier: AGPL-3.0-only
-- The website of a site reads the free hours and books one. The booking is certain when the
-- website has its answer: the hour is held here, under the lock of the team, before anybody
-- looks for the contact. The worker makes the contact and the appointment afterwards, so
-- neither the answer nor its time says who is in the contacts.

-- By video, or not. Only a meeting can be by video. Weft makes no link for it.
alter table weft.activities add column video boolean not null default false,
  add constraint activities_video check (not video or kind = 'meeting');
-- Whether the website of the site offers a visit by video.
alter table weft.site_booking add column video boolean not null default false;
-- What the website asked in the last minute, and the bookings that the limit of the day refused.
alter table weft.web_keys add column asked integer not null default 0, add column asked_at timestamptz,
  add column unbooked integer not null default 0, add column unbooked_at timestamptz;

-- One row for each booking; id is its number, the same in every answer. 'held' waits for the
-- worker, 'booked' has its appointment, 'stuck' could not have one and holds the hour until a
-- person decides, 'freed' holds nothing. After an erasure only the hour stays, for the answer
-- to a late repeat.
create table weft.web_bookings (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  request uuid not null,
  site_id uuid not null,
  made timestamptz not null,
  starts timestamptz not null,
  local timestamp not null,
  zone text not null,
  minutes integer not null,
  video boolean not null,
  person uuid references weft_auth.users,
  state text not null default 'held' check (state in ('held', 'booked', 'stuck', 'freed')),
  reason text check (reason in ('past', 'closed', 'person', 'access', 'failed')),
  activity uuid,
  primary key (company_id, id), unique (company_id, request),
  foreign key (company_id, request) references weft.web_requests (company_id, id),
  foreign key (company_id, site_id) references weft.sites (company_id, id),
  foreign key (company_id, activity) references weft.activities (company_id, id) on delete set null (activity),
  check ((state = 'stuck') = (reason is not null)), check (state = 'freed' or person is not null)
);
create index web_bookings_site on weft.web_bookings (company_id, site_id, made);
create index web_bookings_person on weft.web_bookings (company_id, person, starts) where state in ('held', 'stuck');
create index web_bookings_activity on weft.web_bookings (company_id, activity) where activity is not null;
alter table weft.web_bookings enable row level security;
alter table weft.web_bookings force row level security;
create policy web_company on weft.web_bookings using (company_id = weft.current_company_id());

-- A request that is emptied, by an erasure or by the review of a restore, gives its hour back.
create function weft.web_booking_free() returns trigger language plpgsql set search_path = '' as $$
begin
  update weft.web_bookings b set state = 'freed', reason = null, person = null, activity = null
    where b.company_id = new.company_id and b.request = new.id;
  delete from weft.notifications n where n.company_id = new.company_id and n.kind = 'web_booking' and n.subject_id = new.id;
  return null;
end $$;
create trigger web_booking_free after update of details on weft.web_requests
  for each row when (new.details is null) execute function weft.web_booking_free();

insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days,
  grant_resource, grant_operation, grant_fields, changes_team)
values ('core.contact.booking_settled', 1, 'contact', '{}', 365, 'contact', 'update', '{activities}', true);

do $$
declare c record; body text;
begin
  -- The free hours with the people who are free. The list and the booking read this one text.
  body := pg_get_functiondef('weft.site_free_hours(uuid,date,integer,timestamptz)'::regprocedure);
  for c in select * from (values
    ('FUNCTION weft.site_free_hours(', 'FUNCTION weft.site_free_visits('),
    ('RETURNS TABLE(starts timestamp with time zone, local text)', 'RETURNS TABLE(starts timestamp with time zone, local text, free uuid[])'),
    ('    ), open as (', $x$      union all
      -- An hour that the website booked and that has no appointment yet.
      select k.person, k.starts, k.starts + make_interval(mins => k.minutes) from weft.web_bookings k
       where k.company_id = company and k.person in (select p.id from people p) and k.state in ('held', 'stuck')
    ), open as ($x$),
    ($x$'YYYY-MM-DD"T"HH24:MI') from visits v
$x$, $x$'YYYY-MM-DD"T"HH24:MI'), f.free from visits v
     cross join lateral (select array_agg(p.id) as free from people p where not exists (select from busy x where x.person = p.id
         and x.since < v.since + make_interval(mins => b.minutes) and x.until > v.since)) f
$x$),
    ($x$and exists (select from people p where not exists (select from busy x where x.person = p.id
         and x.since < v.since + make_interval(mins => b.minutes) and x.until > v.since))
$x$, $x$-- A booking whose person is gone, or has a calendar that is not read yet, keeps the place of
       -- one of the others: before the worker runs, and then until somebody decides.
       and cardinality(f.free) > (select count(*) from weft.web_bookings k where k.company_id = company
         and k.site_id = p_site and k.state in ('held', 'stuck') and k.person not in (select p.id from people p)
         and k.starts < v.since + make_interval(mins => b.minutes) and k.starts + make_interval(mins => k.minutes) > v.since)
$x$)) v(was, now) loop
    if length(body) - length(replace(body, c.was, '')) <> length(c.was) then
      raise exception 'unexpected definition of the free hours: %', c.was; end if;
    body := replace(body, c.was, c.now);
  end loop;
  execute body;

  for c in select * from (values
    ('site_hours_saved(uuid)', $x$'receivers', b.receivers,$x$, $x$'receivers', b.receivers, 'video', b.video,$x$),
    ('team_set_site_hours(uuid,uuid,text,jsonb)', 'days_ahead, receivers)', 'days_ahead, receivers, video)'),
    ('team_set_site_hours(uuid,uuid,text,jsonb)', $x$(p_data ->> 'daysAhead')::integer, chosen)$x$,
      $x$(p_data ->> 'daysAhead')::integer, chosen, coalesce((p_data ->> 'video')::boolean, false))$x$),
    ('team_set_site_hours(uuid,uuid,text,jsonb)', 'receivers = excluded.receivers;', 'receivers = excluded.receivers, video = excluded.video;'),
    -- An appointment that is not by video keeps the digest of before, so what was done before
    -- this migration can still be undone.
    ('history_task_state(uuid,uuid)', $x$to_jsonb(a) - 'revision'$x$, $x$to_jsonb(a) - (case when a.video then '{revision}' else '{revision,video}' end)::text[]$x$),
    ('merge_move_digest(text,uuid)', $x$pg_catalog.to_jsonb(a) - 'revision'$x$,
      $x$pg_catalog.to_jsonb(a) - (case when a.video then '{revision}' else '{revision,video}' end)::pg_catalog.text[]$x$),
    ('activity_projection(weft.activities,uuid,text)', 'weft.activity_projection_details(p_activity,p_person,p_contact_name) ||', $x$weft.activity_projection_details(p_activity,p_person,p_contact_name) ||
 case when p_activity.kind='meeting' then jsonb_build_object('video',p_activity.video) else '{}'::jsonb end ||
 case when p_activity.kind='meeting' and exists(select from weft.web_bookings k where k.company_id=p_activity.company_id
   and k.activity=p_activity.id) then '{"website":true}'::jsonb else '{}'::jsonb end ||$x$),
    -- A person changes an appointment to one by video, and back.
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)', $x$'cancel','close','undo')$x$, $x$'cancel','close','undo','video','shop')$x$),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)', $x$(null::weft.activities,change.before_row);$x$,
      $x$(null::weft.activities,change.before_row);
    replacement.video:=coalesce(replacement.video,false);$x$),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)', $x$    replacement.calendar_cancelled:=true;
$x$, $x$    replacement.calendar_cancelled:=true;
  elsif p_operation in('video','shop') then
    if prior.kind<>'meeting' then raise exception 'activity target denied' using errcode='42501'; end if;
    replacement.video:=p_operation='video';
$x$),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)', '(replacement.scheduled_at,replacement.outcome_code,', '(replacement.scheduled_at,replacement.video,replacement.outcome_code,'),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)', '(prior.scheduled_at,prior.outcome_code,', '(prior.scheduled_at,prior.video,prior.outcome_code,'),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)', 'update weft.activities a set assignee=replacement.assignee,', 'update weft.activities a set assignee=replacement.assignee,video=replacement.video,'),
    -- What was deleted before this migration comes back in the shop.
    ('contact_change_task(uuid,uuid,text,uuid,uuid,text,text,uuid)', $x$nullif(change.before_row, 'null'::jsonb));$x$, $x$nullif(change.before_row, 'null'::jsonb));
        if replacement.id is not null then replacement.video := coalesce(replacement.video, false); end if;$x$),
    ('person_request(uuid,text)', $x$'calendarCancelled',a.calendar_cancelled,$x$, $x$'calendarCancelled',a.calendar_cancelled,'video',a.video,$x$),
    ('person_request(uuid,text)', $x$'request',w.details)$x$, $x$'request',w.details,'booking',(select jsonb_build_object('number',b.id,
        'start',weft.web_moment(b.starts,b.zone),'minutes',b.minutes,'video',b.video,'state',b.state)
        from weft.web_bookings b where b.company_id=w.company_id and b.request=w.id))$x$),
    ('web_requests_for(uuid)', $x$'details', w.details)$x$, $x$'details', w.details, 'booking', (
        select jsonb_build_object('id', b.id, 'state', b.state, 'reason', b.reason, 'at', b.starts, 'zone', b.zone,
          'minutes', b.minutes, 'video', b.video) from weft.web_bookings b where b.company_id = company and b.request = w.id))$x$),
    ('site_keys_for()', $x$'waiting', (select min$x$, $x$'bookings', jsonb_build_object(
        'today', (select count(*) from weft.web_bookings b where b.company_id = company and b.site_id = s.id and b.made >= weft.web_today(s.id)),
        'stuck', (select count(*) from weft.web_bookings b where b.company_id = company and b.site_id = s.id and b.state = 'stuck'),
        'refused', coalesce((select k.unbooked from weft.web_keys k where k.company_id = company and k.site_id = s.id
          and k.unbooked_at >= weft.web_today(s.id)), 0)),
      'waiting', (select min$x$),
    -- The new contact of a booking belongs to who receives the visit.
    ('web_deliver(weft.web_requests)', 'agent := k.agent;', $x$agent := coalesce((select b.person from weft.web_bookings b where b.company_id = r.company_id
      and b.request = r.id and weft.meta_agent(b.person, r.site_id)), k.agent);$x$),
    ('web_deliver(weft.web_requests)', '  return true;', $x$  perform weft.web_appoint(r.id);
  return true;$x$),
    -- The website has no person to name.
    ('notify_task_assigned(weft.activities,uuid)', 'if p_actor is null or', $x$if p_actor is null and not exists (select from weft.web_bookings b
         where b.company_id = p_task.company_id and b.activity = p_task.id) or$x$),
    ('task_notification_view(uuid,weft.notifications)', $x$jsonb_build_object('activity',$x$,
      $x$jsonb_build_object('website',p_notification.actor is null and exists(select from weft.web_bookings b
        where b.company_id=p_notification.company_id and b.activity=p_notification.subject_id),'activity',$x$),
    ('notification_visible(uuid,weft.notifications)', $x$('web_request','web_queue','web_review')$x$, $x$('web_request','web_queue','web_review','web_booking')$x$),
    ('notification_visible(uuid,weft.notifications)', $x$case p_notification.kind when 'web_request'$x$, $x$case p_notification.kind when 'web_booking' then weft.meta_manager(p_person, w.site_id)
              and exists (select from weft.web_bookings b where b.company_id = w.company_id and b.request = w.id and b.state = 'stuck')
            when 'web_request'$x$),
    ('notification_view(uuid,weft.notifications)', $x$'web_review','web_limit')$x$, $x$'web_review','web_limit','web_booking')$x$),
    ('notification_view(uuid,weft.notifications)', $x$p_notification.read_at is not null)$x$, $x$p_notification.read_at is not null)
      || case when p_notification.kind = 'web_booking' then (select jsonb_build_object('at', b.starts, 'zone', b.zone)
        from weft.web_bookings b where b.company_id = p_notification.company_id and b.request = p_notification.subject_id) else '{}' end$x$),
    ('notification_open(uuid)', $x$('web_request','web_queue','web_review')$x$, $x$('web_request','web_queue','web_review','web_booking')$x$)
  ) v(fn, was, now) loop
    body := pg_get_functiondef(('weft.' || c.fn)::regprocedure);
    if length(body) - length(replace(body, c.was, '')) <> length(c.was) then
      raise exception 'unexpected definition of %: %', c.fn, c.was; end if;
    execute replace(body, c.was, c.now);
  end loop;

  -- The reminder says when the appointment is by video. It promises no link.
  body := pg_get_functiondef('weft.web_reminder_text(uuid,timestamptz,text,boolean)'::regprocedure);
  for c in select * from (values
    ('p_first boolean)', 'p_first boolean, p_video boolean)'),
    ($x$'Promemoria appuntamento presso %s (%s) il %s.'$x$, $x$case when p_video then 'Promemoria appuntamento in video con %s (%s) il %s.' else 'Promemoria appuntamento presso %s (%s) il %s.' end$x$),
    ($x$'Appointment reminder at %s (%s) on %s.'$x$, $x$case when p_video then 'Reminder of your video appointment with %s (%s) on %s.' else 'Appointment reminder at %s (%s) on %s.' end$x$)
  ) v(was, now) loop
    if length(body) - length(replace(body, c.was, '')) <> length(c.was) then
      raise exception 'unexpected text of the reminder: %', c.was; end if;
    body := replace(body, c.was, c.now);
  end loop;
  execute body;
  body := pg_get_functiondef('weft.web_reminder_target(weft.conversation_sequence_enrollments,boolean)'::regprocedure);
  if strpos(body, 'weft.web_reminder_text(site,e.anchor_at,s.locale,first)') = 0 then raise exception 'unexpected reminder'; end if;
  execute replace(body, 'weft.web_reminder_text(site,e.anchor_at,s.locale,first)', $x$weft.web_reminder_text(site,e.anchor_at,s.locale,first,
 exists(select from weft.activities v where v.company_id=tenant and v.id=e.activity_id and v.video))$x$);
  drop function weft.web_reminder_text(uuid, timestamptz, text, boolean);

  body := pg_get_constraintdef((select oid from pg_constraint
    where conname = 'notifications_kind' and conrelid = 'weft.notifications'::regclass));
  if strpos(body, '''web_limit''::text') = 0 then raise exception 'missing notice kinds'; end if;
  alter table weft.notifications drop constraint notifications_kind;
  execute 'alter table weft.notifications add constraint notifications_kind '
    || replace(body, '''web_limit''::text', '''web_limit''::text, ''web_booking''::text');
end $$;

create or replace function weft.site_free_hours(p_site uuid, p_from date, p_days integer, p_now timestamptz)
returns table (starts timestamptz, local text) language sql stable set search_path = '' as $$
  select f.starts, f.local from weft.site_free_visits(p_site, p_from, p_days, p_now) f order by f.starts
$$;

-- The moment that the bookings are compared with. The tests put a fixed one here.
create function weft.web_now() returns timestamptz language sql volatile set search_path = '' as $$ select clock_timestamp() $$;

-- An hour with its distance from UTC: the hour that comes twice in autumn is written in two ways.
create function weft.web_moment(p_at timestamptz, p_zone text) returns text language sql stable set search_path = '' as $$
  select to_char(p_at at time zone p_zone, 'YYYY-MM-DD"T"HH24:MI:SS') || case when d.away < interval '0' then '-' else '+' end
    || to_char(case when d.away < interval '0' then -d.away else d.away end, 'HH24:MI')
  from (select (p_at at time zone p_zone) - (p_at at time zone 'UTC') as away) d
$$;

create function weft.web_booking_answer(b weft.web_bookings) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('answer', 'booked', 'booking', b.id, 'start', weft.web_moment(b.starts, b.zone), 'zone', b.zone,
    'minutes', b.minutes, 'shop', s.name, 'place', case when b.video then 'video' else 'shop' end)
  from weft.sites s where s.company_id = b.company_id and s.id = b.site_id
$$;

-- Counts one question of a website, in its own transaction and before its body is read. Null is
-- every key that does not open. At most 120 in a minute for a site.
create function weft.web_ask(p_key bytea) returns text language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company(); k weft.web_keys; fresh boolean;
begin
  select * into k from weft.web_keys x where x.company_id = company and x.active
    and (x.digest = p_key or x.old_digest = p_key and x.old_until > clock_timestamp()) for update;
  if not found then return null; end if;
  fresh := k.asked_at is null or k.asked_at < clock_timestamp() - interval '1 minute';
  if not fresh and k.asked >= 120 then return 'minute'; end if;
  update weft.web_keys x set asked = case when fresh then 1 else x.asked + 1 end,
      asked_at = case when fresh then clock_timestamp() else x.asked_at end,
      used_at = case when k.digest = p_key and (fresh or x.used_at is null) then clock_timestamp() else x.used_at end
    where x.company_id = company and x.site_id = k.site_id;
  return 'open';
end $$;

-- The free hours for a website. A site without hours answers as one where all is taken.
create function weft.web_slots(p_key bytea, p_from date, p_days integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare company uuid := weft.require_company(); site weft.sites; zone text; b weft.site_booking; hours jsonb;
begin
  select s.* into site from weft.web_keys x join weft.sites s on s.company_id = x.company_id and s.id = x.site_id
    where x.company_id = company and x.active and (x.digest = p_key or x.old_digest = p_key and x.old_until > clock_timestamp());
  if not found then return null; end if;
  zone := coalesce(site.time_zone, (select c.time_zone from weft.companies c where c.id = company));
  select * into b from weft.site_booking x where x.company_id = company and x.site_id = site.id;
  select jsonb_agg(weft.web_moment(f.starts, zone) order by f.starts) into hours
    from weft.site_free_visits(site.id, coalesce(p_from, (weft.web_now() at time zone zone)::date), p_days, weft.web_now()) f;
  return jsonb_build_object('shop', site.name, 'zone', zone, 'minutes', case when hours is not null then b.minutes end,
    'places', case when hours is null then '[]' when b.video then '["shop","video"]' else '["shop"]' end::jsonb,
    'hours', coalesce(hours, '[]'));
end $$;

-- Books an hour. Every answer depends on the hours and on what this website sent before, never
-- on the contacts. The lock of the team puts the bookings and the appointments of the people
-- one after the other, so of two visitors for one place one finds it taken.
create function weft.web_book(p_key bytea, p_number uuid, p_content bytea, p_details jsonb, p_start timestamptz, p_video boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  company uuid := weft.require_company(); instant timestamptz := weft.web_now();
  k weft.web_keys; seen weft.web_requests; b weft.web_bookings; s weft.site_booking; f record;
  zone text; mark bytea; answer text; chosen uuid; person uuid;
begin
  -- Without a lock: the lock of the team comes before the one of the key, everywhere.
  if not exists (select from weft.web_keys x where x.company_id = company and x.active
    and (x.digest = p_key or x.old_digest = p_key and x.old_until > clock_timestamp())) then return null; end if;
  perform weft.lock_team(company);
  select * into k from weft.web_keys x where x.company_id = company and x.active
    and (x.digest = p_key or x.old_digest = p_key and x.old_until > clock_timestamp()) for update;
  if not found then return null; end if;
  mark := sha256(convert_to(company || ':web:' || k.site_id || ':' || p_number, 'UTF8'));
  select * into seen from weft.web_requests w where w.company_id = company and w.number = mark;
  if found then
    select * into b from weft.web_bookings x where x.company_id = company and x.request = seen.id;
    return case when seen.content = p_content then weft.web_booking_answer(b) else '{"answer":"different"}' end;
  end if;

  select coalesce(x.time_zone, c.time_zone) into strict zone from weft.sites x join weft.companies c on c.id = x.company_id
    where x.company_id = company and x.id = k.site_id;
  select * into s from weft.site_booking x where x.company_id = company and x.site_id = k.site_id;
  if p_video and s.video is not true then return '{"answer":"place"}'; end if;
  if p_start is null or p_start <= instant or p_start > instant + interval '62 days' then return '{"answer":"taken"}'; end if;
  select x.* into f from weft.site_free_visits(k.site_id, (p_start at time zone zone)::date, 1, instant) x where x.starts = p_start;
  if not found then return '{"answer":"taken"}'; end if;

  -- Two to come for one phone number or address. An appointment that the shop cancelled, closed
  -- or moved counts as it is now.
  if (select count(*) from weft.web_bookings x join weft.web_requests w on w.company_id = company and w.id = x.request
      left join weft.activities a on a.company_id = company and a.id = x.activity
      where x.company_id = company and x.site_id = k.site_id
        and case when x.state in ('held', 'stuck') then x.starts > instant
          else a.scheduled_at > instant and a.outcome_code is null and weft.activity_live(a) end
        and (weft.duplicate_phone_key(w.details ->> 'phone') = weft.duplicate_phone_key(p_details ->> 'phone')
          or w.details ->> 'email' = p_details ->> 'email')) >= 2 then
    return '{"answer":"person"}';
  end if;
  if (select count(*) from weft.web_bookings x where x.company_id = company and x.site_id = k.site_id
      and x.made > instant - interval '24 hours') >= 30 then
    if k.unbooked_at is null or k.unbooked_at < weft.web_today(k.site_id) then
      update weft.web_keys x set unbooked = 1, unbooked_at = clock_timestamp() where x.company_id = company and x.site_id = k.site_id;
      for person in select weft.web_managers(k.site_id) loop perform weft.web_notice(person, 'web_limit', k.site_id); end loop;
    else
      update weft.web_keys x set unbooked = least(x.unbooked + 1, 1000) where x.company_id = company and x.site_id = k.site_id;
    end if;
    return '{"answer":"day"}';
  end if;
  answer := weft.web_receive(p_key, p_number, p_content, p_details);
  if answer is distinct from 'received' then return jsonb_build_object('answer', answer); end if;

  -- Who follows the new contacts of the website, then who has fewer appointments on that day.
  select p.id into chosen from unnest(f.free) as p(id) order by p.id is not distinct from k.agent desc,
    (select count(*) from weft.activities a where a.company_id = company and a.assignee = p.id and a.kind = 'meeting'
      and a.scheduled_local::date = f.local::date and weft.activity_live(a))
    + (select count(*) from weft.web_bookings x where x.company_id = company and x.person = p.id and x.state in ('held', 'stuck')
      and x.local::date = f.local::date), p.id limit 1;
  insert into weft.web_bookings (company_id, request, site_id, made, starts, local, zone, minutes, video, person)
    select company, w.id, k.site_id, instant, p_start, f.local::timestamp, zone, s.minutes, p_video, chosen
      from weft.web_requests w where w.company_id = company and w.number = mark
    returning * into strict b;
  return weft.web_booking_answer(b);
end $$;

-- The appointment of a booking, when its request has a contact. The person who already follows
-- the contact takes the visit when they receive bookings and are free. A booking that cannot
-- have its appointment keeps the hour, and the people responsible hear of it.
create function weft.web_appoint(p_request uuid) returns void language plpgsql set search_path = '' as $$
declare
  company uuid := weft.require_company(); b weft.web_bookings; c weft.contacts; a weft.activities;
  taker uuid; manager uuid; why text;
begin
  perform weft.lock_team(company);
  select * into b from weft.web_bookings x where x.company_id = company and x.request = p_request and x.state = 'held' for update;
  if not found then return; end if;
  select x.* into strict c from weft.web_requests w join weft.contacts x on x.company_id = w.company_id and x.id = w.contact
    where w.company_id = company and w.id = p_request;
  -- The booking does not count against itself while this looks for who is free.
  update weft.web_bookings x set state = 'freed' where x.company_id = company and x.id = b.id;
  taker := case when exists (select from weft.site_free_visits(b.site_id, b.local::date, 1, b.made) f
    where f.starts = b.starts and c.assignee = any (f.free)) then c.assignee else b.person end;
  update weft.web_bookings x set state = 'held' where x.company_id = company and x.id = b.id;
  why := case when b.starts <= weft.web_now() then 'past'
    when not exists (select from weft.site_hours h where h.company_id = company and h.site_id = b.site_id
      and (h.day = b.local::date or h.weekday = extract(isodow from b.local) and not exists (select from weft.site_hours x
        where x.company_id = company and x.site_id = b.site_id and x.day = b.local::date))
      and b.local >= b.local::date + h.opens and b.local + make_interval(mins => b.minutes) <= b.local::date + h.closes) then 'closed'
    when taker not in (select weft.site_people(b.site_id)) then 'person' end;
  if why is null then
    begin
      insert into weft.activities (company_id, id, contact_id, origin_id, kind, title, assignee, created_by,
          scheduled_at, scheduled_local, time_zone, video)
        values (company, gen_random_uuid(), c.id, c.id, 'meeting', 'Website', taker, taker, b.starts, b.local, b.zone, b.video)
        returning * into a;
      if weft.notification_task_visible(taker, a) is not true then raise exception 'hidden contact' using errcode = 'WFB01'; end if;
      update weft.web_bookings x set state = 'booked', activity = a.id, person = taker where x.company_id = company and x.id = b.id;
      -- One notice for one booking.
      if weft.notify_task_assigned(a, null) is not null then
        delete from weft.notifications n where n.company_id = company and n.kind = 'web_request' and n.subject_id = p_request and n.recipient = taker;
      end if;
    exception when others then
      -- What passes by itself is for the next run of the worker, as for the rest of the request.
      if sqlstate like '40%' or sqlstate like '53%' or sqlstate = '55P03' then raise; end if;
      why := case when sqlstate = 'WFB01' then 'access' else 'failed' end;
      if why = 'failed' then raise warning 'a booking of a website has no appointment: %', sqlstate; end if;
    end;
  end if;
  if why is not null then
    update weft.web_bookings x set state = 'stuck', reason = why where x.company_id = company and x.id = b.id;
    for manager in select weft.web_managers(b.site_id) loop perform weft.web_notice(manager, 'web_booking', p_request); end loop;
  end if;
end $$;

-- A person decides about a booking without appointment: a colleague receives it, or its hour is
-- free again.
create function weft.contact_settle_booking(p_call uuid, p_contact uuid, p_booking uuid, p_assignee uuid) returns text[]
language plpgsql security definer set search_path = '' as $$
declare
  company uuid := weft.team_effect(p_call, 'core.contact.booking_settled', 'contact', p_contact);
  person uuid := weft.require_full_person(); b weft.web_bookings; a weft.activities; kept text[];
begin
  select x.* into b from weft.web_bookings x join weft.web_requests w on w.company_id = company and w.id = x.request
    where x.company_id = company and x.id = p_booking and x.state = 'stuck' and weft.meta_contact(w.contact, w.site_id) = p_contact
    for update of x;
  if not found then raise exception 'the booking was decided already' using errcode = '55000'; end if;
  if p_assignee is not null then
    if not weft.activity_assignee_allowed(person, p_assignee) then
      raise exception 'the colleague cannot follow it' using errcode = '55006'; end if;
    insert into weft.activities (company_id, id, contact_id, origin_id, kind, title, assignee, created_by,
        scheduled_at, scheduled_local, time_zone, video)
      values (company, p_call, p_contact, p_contact, 'meeting', 'Website', p_assignee, person, b.starts, b.local, b.zone, b.video)
      returning * into a;
    if weft.appointment_receiver_allowed(person, p_assignee, a) is not true then
      raise exception 'the colleague cannot follow it' using errcode = '55006'; end if;
  end if;
  update weft.web_bookings x set state = case when p_assignee is null then 'freed' else 'booked' end, reason = null,
    activity = a.id, person = coalesce(p_assignee, x.person) where x.company_id = company and x.id = b.id;
  delete from weft.notifications n where n.company_id = company and n.kind = 'web_booking' and n.subject_id = b.request;
  kept := array[b.id::text, weft.web_moment(b.starts, b.zone), coalesce(p_assignee::text, '')];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return kept;
end $$;

revoke all on function weft.site_free_visits(uuid,date,integer,timestamptz), weft.web_reminder_text(uuid,timestamptz,text,boolean,boolean),
  weft.web_booking_free(), weft.web_now(), weft.web_moment(timestamptz,text), weft.web_booking_answer(weft.web_bookings),
  weft.web_appoint(uuid), weft.web_ask(bytea), weft.web_slots(bytea,date,integer),
  weft.web_book(bytea,uuid,bytea,jsonb,timestamptz,boolean), weft.contact_settle_booking(uuid,uuid,uuid,uuid) from public;
grant execute on function weft.web_ask(bytea), weft.web_slots(bytea,date,integer),
  weft.web_book(bytea,uuid,bytea,jsonb,timestamptz,boolean), weft.contact_settle_booking(uuid,uuid,uuid,uuid) to weft_business;
