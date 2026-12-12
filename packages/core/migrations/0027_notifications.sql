-- SPDX-License-Identifier: AGPL-3.0-only
-- Notifications (S24): an in-app bell, email through the S04 outbox and
-- per-person preferences.
--
-- A notification stores ids and an event kind, never a copy of record
-- values. The bell renders its text when it is read, through the same
-- visibility checks as the agenda (weft.visible_fields and
-- weft.activity_origin_visible). A notification whose task the person can no
-- longer read, or that is no longer assigned to them, is left out as if it
-- were missing: no row, no time, no id, and its read state does not change. A
-- hidden record and a missing one look the same.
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

-- The email queued for a notification: the S04 effect that carries it (id)
-- and the notification it was queued for. The effect's payload holds neither
-- the address nor the notification: the worker asks
-- weft.notification_mail_target for both when it prepares the email, and an
-- effect with no row here sends nothing. The row goes with its notification,
-- so an email whose notification is gone is never sent.
create table weft.notification_emails (
  company_id uuid not null references weft.companies (id),
  -- The effect (weft.external_effects).
  id uuid not null primary key,
  notification uuid not null references weft.notifications (id) on delete cascade,
  constraint notification_emails_company_id_id_key unique (company_id, id),
  constraint notification_emails_notification unique (company_id, notification)
);
alter table weft.notification_emails enable row level security;
alter table weft.notification_emails force row level security;
create policy notification_emails_tenant on weft.notification_emails
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- One lock per person and company, held to the end of the transaction. The
-- decision to queue an email, the save of the person's choices and the check
-- the worker makes before it sends all take it, so they happen one after the
-- other: a choice saved while an assignment is being written waits for it,
-- and the worker's check then sees the choice. The worker holds it, after
-- the team's lock shared, from its check until it has started the driver's
-- send, never during the SMTP exchange: a save made meanwhile waits that
-- long.
create function weft.notification_person_lock(p_company uuid, p_person uuid) returns void
  language plpgsql volatile set search_path = ''
  as $$
  begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      'weft.notification_person:' || p_company::pg_catalog.text || ':' || p_person::pg_catalog.text, 0));
  end
  $$;
revoke all on function weft.notification_person_lock(uuid, uuid) from public;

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

-- Whether a notification still holds for its recipient, now: its task
-- exists, is still assigned to the recipient, and the recipient can read it.
-- Every read, every change of read state and the worker's check before an
-- email ask this first; a notification that fails it is treated as missing.
create function weft.notification_visible(p_person uuid, p_notification weft.notifications)
  returns boolean
  language sql stable set search_path = ''
  as $$
    select p_notification.kind = 'task_assigned' and p_notification.recipient = p_person
       and exists (
      select from weft.activities a
       where a.company_id = p_notification.company_id and a.id = p_notification.subject_id
         and a.assignee = p_notification.recipient
         and weft.notification_task_visible(p_person, a)
    )
  $$;
revoke all on function weft.notification_visible(uuid, weft.notifications) from public;

-- Makes the notification of a task assignment, in the transaction of the
-- write, and queues its email there too. Returns the notification id, or null
-- when nobody is notified: no acting person, the actor assigned themselves,
-- the assignee is deactivated or cannot read the task now, or both channels
-- are off. The choice is read under the person's lock, so a save of the
-- choices waits for this transaction. The email is queued only when the
-- choice says so and fewer than the hourly limit were queued for the person
-- in the last hour; two tasks are two emails, however alike. Its payload
-- carries no address, no id and no record value.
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
    effect pg_catalog.uuid;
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
    perform weft.notification_person_lock(company, recipient.id);
    select c.* into choice from weft.notification_choice(company, recipient.id, 'task_assigned') c;
    if not (choice.in_app or choice.email) then
      return null;
    end if;
    if choice.email then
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
      effect := weft.append_effect(
        'mail.notification.' || pg_catalog.gen_random_uuid()::pg_catalog.text,
        pg_catalog.jsonb_build_object(
          'kind', 'mail', 'template', 'notification', 'event', 'task_assigned'));
      insert into weft.notification_emails (company_id, id, notification)
      values (company, effect, created);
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
-- assignee) notifies them. A write that takes the task from someone removes
-- that person's notifications of it: they no longer hold. Moving tasks in a
-- merge changes no assignee.
create function weft.activities_notify() returns trigger
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    actor pg_catalog.uuid;
  begin
    if new.kind = 'task' and (tg_op = 'INSERT' or new.assignee is distinct from old.assignee) then
      if tg_op = 'UPDATE' then
        delete from weft.notifications n
         where n.company_id = old.company_id and n.kind = 'task_assigned'
           and n.subject_id = old.id and n.recipient = old.assignee;
      end if;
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

-- A removed task takes its notifications with it, and their emails.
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

-- One notification as the person sees it now, or null when it does not hold
-- for them (weft.notification_visible): its text is read here, never stored.
create function weft.notification_view(p_person uuid, p_notification weft.notifications)
  returns jsonb
  language sql stable set search_path = ''
  as $$
    select pg_catalog.jsonb_build_object(
        'id', p_notification.id, 'kind', p_notification.kind,
        'createdAt', pg_catalog.to_char(p_notification.created_at at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'read', p_notification.read_at is not null,
        'title', a.title, 'contactId', c.id,
        'contactName', case when 'name' = any (weft.visible_fields(p_person, 'contact', c.id,
          array[c.site_id], c.assignee)) then c.name end,
        'actorName', weft.person_name_for(p_person, p_notification.actor))
      from weft.activities a
      join weft.contacts c on c.company_id = a.company_id and c.id = a.contact_id
     where a.company_id = p_notification.company_id and a.id = p_notification.subject_id
       and weft.notification_visible(p_person, p_notification)
  $$;
revoke all on function weft.notification_view(uuid, weft.notifications) from public;

-- The unread entries of the bell that hold for the person now. The scan is
-- on the recipient index, and a person has at most the stored limit of rows.
create function weft.notification_unread(p_company uuid, p_person uuid) returns integer
  language sql stable set search_path = ''
  as $$
    select count(*)::pg_catalog.int4 from (
      select from weft.notifications n
       where n.company_id = p_company and n.recipient = p_person
         and n.in_bell and n.read_at is null
         and weft.notification_visible(p_person, n)
       order by n.created_at desc, n.id desc
       limit (weft.notification_limits() ->> 'stored')::pg_catalog.int4
    ) u
  $$;
revoke all on function weft.notification_unread(uuid, uuid) from public;

-- The bell of the proved person: a page of the entries that hold for them
-- now, newest first, the unread count and the company time zone to show times
-- in. An entry that does not hold is left out before the page is cut, so it
-- shows nothing at all, as a missing one. p_after is the last entry of the
-- previous page; one that is not the person's, or no longer holds, starts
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
       where n.company_id = company and n.recipient = person and n.in_bell and n.id = p_after
         and weft.notification_visible(person, n);
      after_at := coalesce(after_at, '-infinity');
    end if;
    return (
      with page as materialized (
        select n, weft.notification_view(person, n) as view from weft.notifications n
         where n.company_id = company and n.recipient = person and n.in_bell
           and (p_after is null or (n.created_at, n.id) < (after_at, p_after))
           and weft.notification_visible(person, n)
         order by n.created_at desc, n.id desc
         limit size + 1
      ), shown as (
        select p.n, p.view from page p order by (p.n).created_at desc, (p.n).id desc limit size
      )
      select pg_catalog.jsonb_build_object(
        'rows', coalesce((select pg_catalog.jsonb_agg(s.view
          order by (s.n).created_at desc, (s.n).id desc) filter (where s.view is not null)
          from shown s), '[]'::pg_catalog.jsonb),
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

-- One of the person's notifications as they see it now, changing nothing:
-- the page the link of an email opens. A notification that is not the
-- person's, a missing one and one that no longer holds all answer null. A
-- notification kept only for its email (bell off) is answered too.
create function weft.notification_entry(p_id uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
  begin
    return (select weft.notification_view(person, n) from weft.notifications n
             where n.company_id = company and n.recipient = person and n.id = p_id);
  end
  $$;
revoke all on function weft.notification_entry(uuid) from public;

-- Opens one of the person's notifications (a POST): marks it read and
-- answers the contact of its task. A notification that is not the person's,
-- a missing one and one that no longer holds all answer null and change
-- nothing, at once: the first read already asks whether it holds, so one
-- that does not never waits for its task. Then the task's row is locked, as a
-- merge, a reassignment and a removal lock it when they change it, so none of
-- them commits in between; then one statement checks the session again (it
-- may have closed while Open waited: that is 42501), checks that the
-- notification still holds, marks it read and reads the contact, all in the
-- same snapshot: the contact answered is the one the check found readable.
create function weft.notification_open(p_id uuid) returns uuid
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    subject pg_catalog.uuid;
    contact pg_catalog.uuid;
  begin
    select n.subject_id into subject from weft.notifications n
     where n.company_id = company and n.recipient = person and n.id = p_id
       and weft.notification_visible(person, n);
    if not found then
      return null;
    end if;
    perform from weft.activities a
     where a.company_id = company and a.id = subject
       for share;
    update weft.notifications n
       set read_at = coalesce(n.read_at, pg_catalog.statement_timestamp())
      from weft.activities a
     where weft.require_full_person() = person
       and n.company_id = company and n.recipient = person and n.id = p_id
       and a.company_id = company and a.id = n.subject_id
       and weft.notification_visible(person, n)
    returning a.contact_id into contact;
    return contact;
  end
  $$;
revoke all on function weft.notification_open(uuid) from public;

-- Marks one of the person's notifications read. Another person's, a missing
-- one and one that no longer holds change nothing and answer the same.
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
       and n.read_at is null and weft.notification_visible(person, n);
  end
  $$;
revoke all on function weft.notification_mark_read(uuid) from public;

-- Marks every unread notification of the person that holds for them read,
-- and answers how many. One that no longer holds keeps its state. At most the
-- stored limit of rows exists for one person.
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
     where n.company_id = company and n.recipient = person and n.read_at is null
       and weft.notification_visible(person, n);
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
-- It takes the person's lock first: an assignment being written for them
-- finishes before the save, and the worker's check before an email waits for
-- the save, so a choice saved and confirmed is the one that check reads. The
-- session is checked again once the lock is held: one closed while the save
-- waited saves nothing.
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
    perform weft.notification_person_lock(company, me);
    if weft.require_full_person() is distinct from me then
      raise exception 'the session of the person is not open any more' using errcode = '42501';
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

-- For the worker, as it prepares the email of an effect it holds: the
-- address, the language and the notification to link to, or no row when
-- nothing may be sent. The worker asks it on its own delivery connection, in
-- a transaction it keeps open until it has started the driver's send (the
-- driver may still be connecting to the relay; the SMTP exchange is not
-- waited for), so the locks taken here hold until that start. It answers only for the claim that holds the effect now,
-- as the fencing of S04 checks it (sending, this lease owner and claim
-- token, the lease not expired), checked first, again under the locks and
-- once more after the row locks, for an effect queued with a notification
-- (weft.notification_emails) and the payload weft.notify_task_assigned
-- writes, and only when, now: the notification exists and was emailed, its
-- recipient is active, still the assignee and able to read the task, and
-- still has email on. Two locks are taken before that check, in this order:
-- the team's lock, shared (every change of the team, of a record or of a
-- task takes it alone, weft.lock_team through weft.team_effect), then the
-- person's lock (a save of the choices takes it). The check is one
-- statement, so it reads one snapshot taken after both, and it locks the
-- notification's row and its link (key share), so retention, which skips a
-- locked row, cannot remove them before the driver starts: a save of the
-- choices or a change of access confirmed before it is seen, and one asked
-- after it waits for that start, then applies. Each acquisition is waited
-- for 2 seconds at most (lock_timeout): the team's lock, the person's lock,
-- the notification's row and its link, so 8 seconds in all at worst, 6 of
-- them while the team's lock is held. Past one of them the question fails
-- with 55P03 and the worker sends nothing, never retrying that effect. A
-- write of the company so waits for a delivery at most those 6 seconds plus
-- one check and the driver's start, below the 10-second statement timeout of
-- the app's pools, never for the SMTP exchange, however many emails are
-- being delivered for one person.
create function weft.notification_mail_target(p_effect uuid, p_owner text, p_claim_token uuid)
  returns table (address text, locale text, notification uuid)
  language plpgsql volatile security definer set search_path = '' set lock_timeout = '2s'
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    whom pg_catalog.uuid;
    found_address pg_catalog.text;
    found_locale pg_catalog.text;
    found_notification pg_catalog.uuid;
  begin
    perform weft.require_owner(p_owner);
    -- Whose email it is, to take their lock: nothing is answered from this read.
    select n.recipient into whom from weft.notification_emails m
      join weft.notifications n on n.company_id = m.company_id and n.id = m.notification
      join weft.external_effects e on e.company_id = m.company_id and e.id = m.id
     where m.company_id = company and m.id = p_effect
       and e.state = 'sending' and e.lease_owner = p_owner and e.claim_token = p_claim_token
       and e.lease_expires_at > pg_catalog.clock_timestamp();
    if not found then
      return;
    end if;
    perform pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('weft.team:' || company::pg_catalog.text, 0));
    perform weft.notification_person_lock(company, whom);
    -- Everything again, under the locks, in one statement, which also locks
    -- the notification's row and its link.
    select u.email::pg_catalog.text, coalesce(c.locale, 'en'), n.id
      into found_address, found_locale, found_notification
        from weft.notification_emails m
        join weft.notifications n on n.company_id = m.company_id and n.id = m.notification
        join weft.external_effects e on e.company_id = m.company_id and e.id = m.id
        join weft_auth.users u on u.id = n.recipient and u.deactivated_at is null
        cross join lateral weft.notification_choice(company, n.recipient, n.kind) c
       where m.company_id = company and m.id = p_effect and n.recipient = whom and n.emailed
         and e.state = 'sending' and e.lease_owner = p_owner and e.claim_token = p_claim_token
         and e.lease_expires_at > pg_catalog.clock_timestamp()
         and e.payload = pg_catalog.jsonb_build_object(
           'kind', 'mail', 'template', 'notification', 'event', n.kind)
         and coalesce(c.email, false)
         and weft.notification_visible(n.recipient, n)
         for key share of n, m;
    if not found then
      return;
    end if;
    -- The claim once more, in a statement of its own after those row locks:
    -- waiting for them (retention holding the row, then rolling back) may
    -- have outlasted the lease, and a row already qualified is not checked
    -- again once its lock is granted.
    perform from weft.external_effects e
     where e.company_id = company and e.id = p_effect
       and e.state = 'sending' and e.lease_owner = p_owner and e.claim_token = p_claim_token
       and e.lease_expires_at > pg_catalog.clock_timestamp();
    if not found then
      return;
    end if;
    return query select found_address, found_locale, found_notification;
  end
  $$;
revoke all on function weft.notification_mail_target(uuid, text, uuid) from public;

-- Retention for the jobs pass and the retain command: read notifications past
-- their read window and any notification past its age, a bounded batch at a
-- time, oldest first, and the hourly email counts older than an hour. A row
-- another transaction holds is skipped, never waited for: the worker's check
-- before an email holds its notification's row until it has started the
-- driver's send, so retention removes it only before that check (and then
-- nothing is sent) or after that start. A removed notification takes
-- the link to its email with it, so an email still queued for it is never
-- sent. Answers the notifications removed.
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
