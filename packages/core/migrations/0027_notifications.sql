-- SPDX-License-Identifier: AGPL-3.0-only
-- Notifications (S24): an in-app bell, email through the S04 outbox and
-- per-person preferences.
--
-- A notification stores ids and an event kind, never a copy of record
-- values. The bell renders its text when it is read, through the same
-- visibility checks as the agenda (weft.visible_fields and
-- weft.activity_origin_visible), so a person who lost access to the record
-- sees "no longer available" and never a stale value. A hidden record and a
-- missing one render the same way.
--
-- The one event of this slice is a task assignment (S18): a write that makes
-- someone the assignee of a task notifies that person, unless they made the
-- write, are deactivated, or cannot read the task at that moment.
--
-- This file grants nothing and creates no trigger, so an S23 web process and
-- an S23 worker keep accepting fresh connections and keep running while it
-- is applied. 0028_notification_grants.sql grants the functions and turns
-- the event on once those processes are replaced.

-- The limits, in one place. Every function below reads them from here and
-- src/notifications.ts mirrors them; a database test compares both.
create function weft.notification_limits() returns jsonb
  language sql immutable set search_path = ''
  as $$
    select pg_catalog.jsonb_build_object(
      -- Rows in one page of the bell.
      'page', 50,
      -- Notifications kept per person; a new one removes the oldest beyond it.
      'stored', 200,
      -- Emails queued per person in any rolling hour; beyond it the
      -- notification is still in the bell, and no email is queued.
      'emailsPerHour', 10,
      -- A read notification is removed this many days after it was read.
      'readKeepDays', 30,
      -- Any notification is removed this many days after it was made.
      'keepDays', 90,
      -- Rows one retention pass removes.
      'sweepBatch', 100
    )
  $$;
revoke all on function weft.notification_limits() from public;

-- The defaults, in one place: what a person gets before they save a choice.
-- Email is off until the person turns it on.
create function weft.notification_defaults()
  returns table (kind text, in_app boolean, email boolean)
  language sql immutable set search_path = ''
  as $$
    values ('task_assigned'::pg_catalog.text, true, false)
  $$;
revoke all on function weft.notification_defaults() from public;

-- A person's own choices, one row per event kind. Only that person writes
-- them, through weft.notification_preferences_set, which takes the person
-- from the proved session and no person id.
create table weft.notification_preferences (
  company_id uuid not null references weft.companies (id),
  id uuid not null default pg_catalog.gen_random_uuid() primary key,
  person uuid not null references weft_auth.users (id),
  kind text not null,
  in_app boolean not null,
  email boolean not null,
  -- The language of the emails.
  locale text not null,
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint notification_preferences_company_id_id_key unique (company_id, id),
  constraint notification_preferences_person_kind unique (company_id, person, kind),
  constraint notification_preferences_kind check (kind in ('task_assigned')),
  constraint notification_preferences_locale check (locale in ('en', 'it'))
);
alter table weft.notification_preferences enable row level security;
alter table weft.notification_preferences force row level security;
create policy notification_preferences_tenant on weft.notification_preferences
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- One notification: who gets it, what happened (kind) and to which record
-- (subject_id, the task), and who did it. No title, no name, no time of the
-- task: those are read at the moment the bell is.
create table weft.notifications (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  recipient uuid not null references weft_auth.users (id),
  kind text not null,
  subject_id uuid not null,
  actor uuid references weft_auth.users (id),
  created_at timestamptz not null default pg_catalog.statement_timestamp(),
  read_at timestamptz,
  -- Shown in the bell (the in-app choice when it was made).
  in_bell boolean not null,
  -- An email was queued for it (the email choice, within the hourly limit).
  emailed boolean not null,
  constraint notifications_company_id_id_key unique (company_id, id),
  constraint notifications_kind check (kind in ('task_assigned')),
  constraint notifications_channel check (in_bell or emailed),
  constraint notifications_read check (read_at is null or read_at >= created_at)
);
-- The bell and the hourly email count narrow by recipient first.
create index notifications_recipient on weft.notifications
  (company_id, recipient, created_at desc, id desc);
create index notifications_subject on weft.notifications (company_id, subject_id);
create index notifications_age on weft.notifications (company_id, created_at, id);
create index notifications_read_age on weft.notifications (company_id, read_at, id)
  where read_at is not null;
alter table weft.notifications enable row level security;
alter table weft.notifications force row level security;
create policy notifications_tenant on weft.notifications
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- The emails queued for a person in the last hour, for the hourly limit. It
-- is kept apart from the notifications, so removing a task (or undoing its
-- creation) and with it its notification never frees room for another email.
-- Rows older than an hour are removed by the next email of the person
-- and by the retention pass, so a person has at most emailsPerHour rows here.
create table weft.notification_mail_sent (
  company_id uuid not null references weft.companies (id),
  -- The notification the email was queued for.
  id uuid not null primary key,
  recipient uuid not null references weft_auth.users (id),
  sent_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint notification_mail_sent_company_id_id_key unique (company_id, id)
);
create index notification_mail_sent_recipient on weft.notification_mail_sent
  (company_id, recipient, sent_at);
create index notification_mail_sent_age on weft.notification_mail_sent (company_id, sent_at);
alter table weft.notification_mail_sent enable row level security;
alter table weft.notification_mail_sent force row level security;
create policy notification_mail_sent_tenant on weft.notification_mail_sent
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- The effective choice of a person for a kind: their saved row, else the
-- defaults. locale is null until the person saved a choice.
create function weft.notification_choice(p_company uuid, p_person uuid, p_kind text)
  returns table (in_app boolean, email boolean, locale text)
  language sql stable set search_path = ''
  as $$
    select coalesce(p.in_app, d.in_app), coalesce(p.email, d.email), p.locale
      from weft.notification_defaults() d
      left join weft.notification_preferences p
        on p.company_id = p_company and p.person = p_person and p.kind = d.kind
     where d.kind = p_kind
  $$;
revoke all on function weft.notification_choice(uuid, uuid, text) from public;

-- Whether a person can read a task now: the shared contact visibility of the
-- agenda, on the task's current contact and on its origin. No scope rule is
-- written here.
create function weft.notification_task_visible(p_person uuid, p_task weft.activities)
  returns boolean
  language sql stable set search_path = ''
  as $$
    select p_task.id is not null and p_task.kind = 'task' and exists (
      select from weft.contacts c
       where c.company_id = p_task.company_id and c.id = p_task.contact_id
         and c.merged_into is null
         and 'activities' = any (weft.visible_fields(p_person, 'contact', c.id,
           array[c.site_id], c.assignee))
    ) and weft.activity_origin_visible(p_person, p_task)
  $$;
revoke all on function weft.notification_task_visible(uuid, weft.activities) from public;

-- Whether a person can read what a notification is about, now.
create function weft.notification_visible(p_person uuid, p_notification weft.notifications)
  returns boolean
  language sql stable set search_path = ''
  as $$
    select p_notification.kind = 'task_assigned' and exists (
      select from weft.activities a
       where a.company_id = p_notification.company_id and a.id = p_notification.subject_id
         and weft.notification_task_visible(p_person, a)
    )
  $$;
revoke all on function weft.notification_visible(uuid, weft.notifications) from public;

-- Makes the notification of a task assignment, in the transaction of the
-- write, and queues its email there too. Returns the notification id, or null
-- when nobody is notified: no acting person, the actor assigned themselves,
-- the assignee is deactivated or cannot read the task now, or both channels
-- are off. The email is queued only when the person's choice says so and
-- fewer than the hourly limit were queued for them in the last hour; it
-- carries the notification id and no record value.
create function weft.notify_task_assigned(p_task weft.activities, p_actor uuid) returns uuid
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    limits pg_catalog.jsonb := weft.notification_limits();
    company pg_catalog.uuid := weft.require_company();
    recipient weft_auth.users%rowtype;
    choice record;
    queued pg_catalog.int4;
    emailed pg_catalog.bool := false;
    created pg_catalog.uuid := pg_catalog.gen_random_uuid();
  begin
    if p_actor is null or p_task.id is null or p_task.kind <> 'task'
       or p_task.company_id <> company or p_task.assignee = p_actor then
      return null;
    end if;
    select u.* into recipient from weft_auth.users u
     where u.id = p_task.assignee and u.deactivated_at is null;
    if not found or not weft.notification_task_visible(recipient.id, p_task) then
      return null;
    end if;
    select c.* into choice from weft.notification_choice(company, recipient.id, 'task_assigned') c;
    if not (choice.in_app or choice.email) then
      return null;
    end if;
    if choice.email then
      -- Two writes for the same person count one after the other.
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
        'weft.notification_mail:' || company::pg_catalog.text || ':' || recipient.id::pg_catalog.text, 0));
      delete from weft.notification_mail_sent m
       where m.company_id = company and m.recipient = recipient.id
         and m.sent_at <= pg_catalog.statement_timestamp() - interval '1 hour';
      select count(*) into queued from weft.notification_mail_sent m
       where m.company_id = company and m.recipient = recipient.id;
      emailed := queued < (limits ->> 'emailsPerHour')::pg_catalog.int4;
    end if;
    if not (choice.in_app or emailed) then
      return null;
    end if;
    insert into weft.notifications
      (company_id, id, recipient, kind, subject_id, actor, in_bell, emailed)
    values (company, created, recipient.id, 'task_assigned', p_task.id, p_actor,
            choice.in_app, emailed);
    if emailed then
      insert into weft.notification_mail_sent (company_id, id, recipient)
      values (company, created, recipient.id);
      perform weft.append_effect(
        'mail.notification.' || created::pg_catalog.text,
        pg_catalog.jsonb_build_object(
          'kind', 'mail', 'template', 'notification', 'event', 'task_assigned',
          'to', recipient.email, 'locale', coalesce(choice.locale, 'en'),
          'notification', created::pg_catalog.text));
    end if;
    -- Keep at most the stored limit for this person: the oldest go first.
    delete from weft.notifications n
     where n.company_id = company and n.id in (
       select o.id from weft.notifications o
        where o.company_id = company and o.recipient = recipient.id
        order by o.created_at desc, o.id desc
       offset (limits ->> 'stored')::pg_catalog.int4
     );
    return created;
  end
  $$;
revoke all on function weft.notify_task_assigned(weft.activities, uuid) from public;

-- The triggers of 0028 call these. A write that makes someone the assignee
-- of a task (a new task, a reassignment, an undo that restores a task or its
-- assignee) notifies them. Moving tasks in a merge changes no assignee.
create function weft.activities_notify() returns trigger
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    actor pg_catalog.uuid;
  begin
    if new.kind = 'task' and (tg_op = 'INSERT' or new.assignee is distinct from old.assignee) then
      -- A write with no proved person (the migrator, a repair by hand)
      -- notifies no one.
      actor := weft.proven_person();
      if actor is not null then
        perform weft.notify_task_assigned(new, actor);
      end if;
    end if;
    return null;
  end
  $$;
revoke all on function weft.activities_notify() from public;

-- A removed task takes its notifications with it.
create function weft.activities_forget_notifications() returns trigger
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    delete from weft.notifications n
     where n.company_id = old.company_id and n.kind = 'task_assigned' and n.subject_id = old.id;
    return null;
  end
  $$;
revoke all on function weft.activities_forget_notifications() from public;

-- One notification as the person sees it now. Its text is read here, through
-- the visibility of the task: an entry the person cannot read, and one whose
-- task is gone, are both {available: false} with no other field.
create function weft.notification_view(p_person uuid, p_notification weft.notifications)
  returns jsonb
  language sql stable set search_path = ''
  as $$
    select pg_catalog.jsonb_build_object(
      'id', p_notification.id, 'kind', p_notification.kind,
      'createdAt', pg_catalog.to_char(p_notification.created_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'read', p_notification.read_at is not null
    ) || coalesce((
      select pg_catalog.jsonb_build_object(
        'available', true, 'title', a.title, 'contactId', c.id,
        'contactName', case when 'name' = any (weft.visible_fields(p_person, 'contact', c.id,
          array[c.site_id], c.assignee)) then c.name end,
        'actorName', weft.person_name_for(p_person, p_notification.actor))
        from weft.activities a
        join weft.contacts c on c.company_id = a.company_id and c.id = a.contact_id
       where a.company_id = p_notification.company_id and a.id = p_notification.subject_id
         and weft.notification_task_visible(p_person, a)
    ), pg_catalog.jsonb_build_object('available', false))
  $$;
revoke all on function weft.notification_view(uuid, weft.notifications) from public;

-- The unread entries of the bell that the person can read now. The scan is
-- bounded by the stored limit, newest first, on the recipient index.
create function weft.notification_unread(p_company uuid, p_person uuid) returns integer
  language sql stable set search_path = ''
  as $$
    select count(*)::pg_catalog.int4 from (
      select n from weft.notifications n
       where n.company_id = p_company and n.recipient = p_person
         and n.in_bell and n.read_at is null
       order by n.created_at desc, n.id desc
       limit (weft.notification_limits() ->> 'stored')::pg_catalog.int4
    ) u where weft.notification_visible(p_person, u.n)
  $$;
revoke all on function weft.notification_unread(uuid, uuid) from public;

-- The bell of the proved person: a page of entries, newest first, the
-- unread count and the company time zone to show times in. p_after is the
-- last entry of the previous page; an entry that is not the person's starts
-- nothing (an empty page).
create function weft.notifications_for(p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    size pg_catalog.int4 := (weft.notification_limits() ->> 'page')::pg_catalog.int4;
    after_at pg_catalog.timestamptz;
  begin
    if p_after is not null then
      select n.created_at into after_at from weft.notifications n
       where n.company_id = company and n.recipient = person and n.in_bell and n.id = p_after;
      after_at := coalesce(after_at, '-infinity');
    end if;
    return (
      with page as materialized (
        select n from weft.notifications n
         where n.company_id = company and n.recipient = person and n.in_bell
           and (p_after is null or (n.created_at, n.id) < (after_at, p_after))
         order by n.created_at desc, n.id desc
         limit size + 1
      ), shown as (
        select p.n from page p order by (p.n).created_at desc, (p.n).id desc limit size
      )
      select pg_catalog.jsonb_build_object(
        'rows', coalesce((select pg_catalog.jsonb_agg(weft.notification_view(person, s.n)
          order by (s.n).created_at desc, (s.n).id desc) from shown s), '[]'::pg_catalog.jsonb),
        'next', case when (select count(*) from page) > size then
          (select (s.n).id from shown s order by (s.n).created_at, (s.n).id limit 1) end,
        'unread', weft.notification_unread(company, person),
        'timeZone', (select c.time_zone from weft.companies c where c.id = company)
      )
    );
  end
  $$;
revoke all on function weft.notifications_for(uuid) from public;

-- The unread count of the bell, for the header of every page.
create function weft.notification_unread_count() returns integer
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
  begin
    return weft.notification_unread(company, person);
  end
  $$;
revoke all on function weft.notification_unread_count() from public;

-- Opens one of the person's notifications: marks it read and answers the
-- contact of its task when the person can read the task now. A notification
-- that is not the person's, a missing one and one about a task the person
-- cannot read all answer null; only the person's own is marked read.
create function weft.notification_open(p_id uuid) returns uuid
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    found_row weft.notifications%rowtype;
    contact pg_catalog.uuid;
  begin
    update weft.notifications n
       set read_at = coalesce(n.read_at, pg_catalog.statement_timestamp())
     where n.company_id = company and n.recipient = person and n.id = p_id
     returning n.* into found_row;
    if found_row.id is null then
      return null;
    end if;
    select a.contact_id into contact from weft.activities a
     where a.company_id = company and a.id = found_row.subject_id
       and found_row.kind = 'task_assigned'
       and weft.notification_task_visible(person, a);
    return contact;
  end
  $$;
revoke all on function weft.notification_open(uuid) from public;

-- Marks one of the person's notifications read. Another person's and a
-- missing one change nothing and answer the same.
create function weft.notification_mark_read(p_id uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
  begin
    update weft.notifications n
       set read_at = pg_catalog.statement_timestamp()
     where n.company_id = company and n.recipient = person and n.id = p_id
       and n.read_at is null;
  end
  $$;
revoke all on function weft.notification_mark_read(uuid) from public;

-- Marks every unread notification of the person read. At most the stored
-- limit of rows exists for one person.
create function weft.notifications_mark_all_read() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    changed pg_catalog.int4;
  begin
    update weft.notifications n
       set read_at = pg_catalog.statement_timestamp()
     where n.company_id = company and n.recipient = person and n.read_at is null;
    get diagnostics changed = row_count;
    return changed;
  end
  $$;
revoke all on function weft.notifications_mark_all_read() from public;

-- The person's own choices, defaults filled in, and the saved email language
-- (null before the first save).
create function weft.notification_preferences_for() returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    me pg_catalog.uuid := weft.require_full_person();
  begin
    return pg_catalog.jsonb_build_object(
      'kinds', (select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'kind', d.kind, 'inApp', c.in_app, 'email', c.email) order by d.kind), '[]'::pg_catalog.jsonb)
        from weft.notification_defaults() d
        cross join lateral weft.notification_choice(company, me, d.kind) c),
      'locale', (select p.locale from weft.notification_preferences p
        where p.company_id = company and p.person = me
        order by p.updated_at desc, p.kind limit 1)
    );
  end
  $$;
revoke all on function weft.notification_preferences_for() from public;

-- Saves the person's own choice for one kind, and the email language for
-- every kind they saved. The person is the proved session: there is no way
-- to name someone else, an owner included. A value out of range is 22023.
create function weft.notification_preferences_set(
  p_kind text, p_in_app boolean, p_email boolean, p_locale text
) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    me pg_catalog.uuid := weft.require_full_person();
  begin
    if p_kind is null or p_in_app is null or p_email is null or p_locale is null
       or not exists (select from weft.notification_defaults() d where d.kind = p_kind)
       or p_locale not in ('en', 'it') then
      raise exception 'a notification choice needs a known kind, two choices and a language'
        using errcode = '22023';
    end if;
    insert into weft.notification_preferences
      (company_id, person, kind, in_app, email, locale, updated_at)
    values (company, me, p_kind, p_in_app, p_email, p_locale, pg_catalog.statement_timestamp())
    on conflict (company_id, person, kind) do update
      set in_app = excluded.in_app, email = excluded.email, locale = excluded.locale,
          updated_at = excluded.updated_at;
    update weft.notification_preferences p
       set locale = p_locale
     where p.company_id = company and p.person = me and p.locale <> p_locale;
  end
  $$;
revoke all on function weft.notification_preferences_set(text, boolean, boolean, text) from public;

-- Retention for the jobs pass: read notifications past their read window and
-- any notification past its age, a bounded batch at a time, oldest first,
-- and the hourly email counts older than an hour. A row another transaction
-- holds is skipped, never waited for. Answers the notifications removed.
create function weft.sweep_notifications() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    limits pg_catalog.jsonb := weft.notification_limits();
    batch pg_catalog.int4 := (limits ->> 'sweepBatch')::pg_catalog.int4;
    now_at pg_catalog.timestamptz := pg_catalog.statement_timestamp();
    removed pg_catalog.int4;
  begin
    with due as (
      (select n.id from weft.notifications n
        where n.company_id = company
          and n.created_at <= now_at - pg_catalog.make_interval(
            days => (limits ->> 'keepDays')::pg_catalog.int4)
        order by n.created_at, n.id limit batch)
      union
      (select n.id from weft.notifications n
        where n.company_id = company and n.read_at is not null
          and n.read_at <= now_at - pg_catalog.make_interval(
            days => (limits ->> 'readKeepDays')::pg_catalog.int4)
        order by n.read_at, n.id limit batch)
    ), held as (
      select n.id from weft.notifications n
       where n.company_id = company and n.id in (select d.id from due d)
       order by n.created_at, n.id
       limit batch
       for update skip locked
    )
    delete from weft.notifications n using held h where n.id = h.id;
    get diagnostics removed = row_count;
    delete from weft.notification_mail_sent m
     where m.company_id = company and m.id in (
       select o.id from weft.notification_mail_sent o
        where o.company_id = company and o.sent_at <= now_at - interval '1 hour'
        order by o.sent_at limit batch
        for update skip locked);
    return removed;
  end
  $$;
revoke all on function weft.sweep_notifications() from public;
