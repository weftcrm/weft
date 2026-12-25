-- SPDX-License-Identifier: AGPL-3.0-only
-- The opening hours of each site, who receives its bookings, and one reading of its free hours.
-- Nothing here is open to the public: the reading has no grant, and only the settings page of a
-- signed-in person calls it.

create table weft.site_booking (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  site_id uuid not null,
  minutes integer not null check (minutes between 5 and 480),
  gap integer not null check (gap between 0 and 240),
  notice integer not null check (notice between 0 and 43200),
  -- Google events are read for 90 days (calendar.ts): beyond them a person only looks free.
  days_ahead integer not null check (days_ahead between 1 and 60),
  receivers uuid[] not null check (cardinality(receivers) <= 50 and array_position(receivers, null) is null),
  primary key (company_id, id), unique (company_id, site_id),
  foreign key (company_id, site_id) references weft.sites (company_id, id)
);
-- An interval of a weekday (1 is Monday), or of one date. A date replaces its weekday, and a date
-- without hours is a day closed.
create table weft.site_hours (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  site_id uuid not null,
  weekday smallint check (weekday between 1 and 7),
  day date check (day between '1900-01-01' and '9998-12-31'),
  opens time,
  closes time,
  primary key (company_id, id),
  foreign key (company_id, site_id) references weft.site_booking (company_id, site_id),
  check ((weekday is null) <> (day is null)),
  check ((opens is null) = (closes is null) and (opens is not null or day is not null)),
  check (opens < closes)
);
create index site_hours_site on weft.site_hours (company_id, site_id);
alter table weft.site_booking enable row level security;
alter table weft.site_booking force row level security;
create policy site_booking_company on weft.site_booking using (company_id = weft.current_company_id());
alter table weft.site_hours enable row level security;
alter table weft.site_hours force row level security;
create policy site_hours_company on weft.site_hours using (company_id = weft.current_company_id());

insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days,
  grant_resource, grant_operation, grant_fields, changes_team)
values ('core.site.hours_set', 1, 'site', '{}', 365, 'site', 'update', '{name}', true);

-- The settings of a site as they were saved, or null. The same settings give the same text.
create function weft.site_hours_saved(p_site uuid) returns jsonb
  language sql stable set search_path = ''
  as $$
    select jsonb_build_object('minutes', b.minutes, 'gap', b.gap, 'notice', b.notice,
      'daysAhead', b.days_ahead, 'receivers', b.receivers,
      'hours', coalesce((select jsonb_agg(jsonb_build_object('weekday', h.weekday, 'day', h.day,
          'opens', to_char(h.opens, 'HH24:MI'), 'closes', to_char(h.closes, 'HH24:MI'))
          order by h.weekday, h.day, h.opens)
        from weft.site_hours h where h.company_id = b.company_id and h.site_id = b.site_id), '[]'))
      from weft.site_booking b where b.company_id = weft.require_company() and b.site_id = p_site
  $$;
revoke all on function weft.site_hours_saved(uuid) from public;

create function weft.site_hours_mark(p_saved jsonb) returns text
  language sql immutable set search_path = ''
  as $$ select encode(sha256(convert_to(coalesce(p_saved::text, ''), 'UTF8')), 'hex') $$;
revoke all on function weft.site_hours_mark(jsonb) from public;

-- Who may receive the bookings of a site: the active people who work there now.
create function weft.site_people(p_site uuid) returns setof uuid
  language sql stable set search_path = ''
  as $$
    select u.id from weft.user_sites us join weft_auth.users u on u.id = us.user_id
     where us.company_id = weft.require_company() and us.site_id = p_site and u.deactivated_at is null
  $$;
revoke all on function weft.site_people(uuid) from public;

-- The free hours of a site, at most 31 days for each call. Every answer holds hours only, and an
-- error names nothing. A site that is unknown or has no hours answers as one with nothing free.
-- p_now is the moment of the question.
create function weft.site_free_hours(p_site uuid, p_from date, p_days integer, p_now timestamptz)
  returns table (starts timestamptz, local text)
  language plpgsql stable set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    b weft.site_booking;
    zone pg_catalog.text;
    today pg_catalog.date;
    first_day pg_catalog.date;
    last_day pg_catalog.date;
    lengths pg_catalog.jsonb;
  begin
    if (p_days between 1 and 31 and p_from between date '1900-01-01' and date '9998-01-01' and p_now is not null) is not true then
      raise exception 'invalid period' using errcode = '22023';
    end if;
    select * into b from weft.site_booking x where x.company_id = company and x.site_id = p_site;
    if not found then return; end if;
    select coalesce(s.time_zone, c.time_zone) into strict zone
      from weft.sites s join weft.companies c on c.id = s.company_id
     where s.company_id = company and s.id = p_site;
    today := (p_now at time zone zone)::date;
    first_day := greatest(p_from, today);
    last_day := least(p_from + p_days - 1, today + b.days_ahead);
    lengths := coalesce((select h.settings -> 'minutes' from weft.calendar_history h
      where h.company_id = company and h.operation = 'settings' order by h.seq desc limit 1),
      '{"call":30,"ticket":60,"delivery":60,"meeting":60}');
    return query
    with accounts as materialized (
      select a.person, a.window_day, a.links, a.private_events from weft.calendar_accounts a
       where a.company_id = company and a.person = any (b.receivers) and a.sealed is not null
    ), people as materialized (
      -- A calendar that is connected and not read yet says nothing: its person is not offered.
      select p.id from weft.site_people(p_site) as p(id)
       where p.id = any (b.receivers)
         and not exists (select from accounts a where a.person = p.id and a.window_day is null)
    ), linked as materialized (
      -- The real length of an appointment, when it was changed in Google.
      select (l.value ->> 'item')::uuid as item,
        make_interval(secs => ((l.value ->> 'end')::float8 - (l.value ->> 'start')::float8) / 1000) as lasts
        from accounts a cross join lateral jsonb_each(a.links) l
       where l.value ->> 'actual' = 'true' and l.value ->> 'state' is distinct from 'retired'
    ), busy as materialized (
      -- An appointment has no length of its own: a meeting lasts as a visit of its site.
      select a.assignee as person, a.scheduled_at as since, a.scheduled_at + coalesce(l.lasts,
          make_interval(mins => coalesce(case when a.kind = 'meeting' then v.minutes end,
            (lengths ->> a.kind)::integer))) as until
        from weft.activities a
        join weft.contacts c on c.company_id = a.company_id and c.id = a.contact_id
        left join weft.site_booking v on v.company_id = c.company_id and v.site_id = c.site_id
        left join linked l on l.item = a.id
       where a.company_id = company and a.assignee in (select p.id from people p)
         and a.kind in ('meeting', 'call') and a.outcome_code is null and weft.activity_live(a)
         and a.scheduled_local::date between first_day - 8 and last_day + 1
      union all
      select a.assignee, a.appointment, a.appointment
          + coalesce(l.lasts, make_interval(mins => (lengths ->> a.kind)::integer))
        from weft.after_sales a left join linked l on l.item = a.id
       where a.company_id = company and a.assignee in (select p.id from people p)
         and a.state = 'scheduled' and a.appointment between first_day - 8 and last_day + 2
      union all
      select a.person,
          coalesce(to_timestamp((e.value ->> 'start')::float8 / 1000),
            (e.value ->> 'date')::timestamp at time zone zone),
          coalesce(to_timestamp((e.value ->> 'end')::float8 / 1000),
            coalesce((e.value ->> 'until')::timestamp, (e.value ->> 'date')::timestamp + interval '1 day')
              at time zone zone)
        from accounts a cross join lateral jsonb_each(a.private_events) e
       where e.value ->> 'free' is distinct from 'true'
    ), open as (
      select d.day + h.opens as opens, d.day + h.closes as closes
        from (select first_day + n as day from generate_series(0, last_day - first_day) n) d
        join weft.site_hours h on h.company_id = company and h.site_id = p_site and h.opens is not null
         and (h.day = d.day or h.weekday = extract(isodow from d.day) and not exists (
           select from weft.site_hours x
            where x.company_id = company and x.site_id = p_site and x.day = d.day))
    ), visits as materialized (
      -- An hour that the change of the clock skips has no instant, and one that it repeats has one.
      select weft.activity_instant(t.wall, zone) as since, t.wall, o.closes at time zone zone as closes
        from open o
        cross join lateral (select o.opens + make_interval(mins => n) as wall
          from generate_series(0, (extract(epoch from o.closes - o.opens) / 60)::integer - b.minutes,
            b.minutes + b.gap) n) t
    )
    select v.since, to_char(v.wall, 'YYYY-MM-DD"T"HH24:MI') from visits v
     where v.since >= p_now + make_interval(mins => b.notice)
       and v.since + make_interval(mins => b.minutes) <= v.closes
       and exists (select from people p where not exists (select from busy x where x.person = p.id
         and x.since < v.since + make_interval(mins => b.minutes) and x.until > v.since))
     order by v.since;
  end
  $$;
revoke all on function weft.site_free_hours(uuid, date, integer, timestamptz) from public;

-- The opening hours of the sites that the reader may change, with the reason when nothing is free.
create function weft.site_hours_for() returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    viewer pg_catalog.uuid := weft.require_full_person();
  begin
    return coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'zone', z.zone, 'mark', weft.site_hours_mark(z.saved),
          'saved', z.saved, 'today', z.today,
          'people', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', n.name) order by n.name, p.id)
            from weft.site_people(s.id) as p(id)
            cross join lateral (select weft.person_name_for(viewer, p.id) as name) n), '[]'),
          'problem', case
            when not exists (select from weft.site_hours h where h.company_id = company and h.site_id = s.id
              and h.opens is not null) then 'hours'
            when not exists (select from weft.site_people(s.id) as p(id), weft.site_booking b
              where b.company_id = company and b.site_id = s.id and p.id = any (b.receivers)) then 'people'
            end,
          'late', exists (select from weft.calendar_accounts a join weft.site_booking b
              on b.company_id = a.company_id and b.site_id = s.id and a.person = any (b.receivers)
            where a.company_id = company and a.person in (select weft.site_people(s.id))
              and (a.revoked or a.sealed is not null and (a.window_day is null or a.error_since is not null))),
          'next', coalesce((select f.local from weft.site_free_hours(s.id, z.today, 31, statement_timestamp()) f limit 1),
            (select f.local from weft.site_free_hours(s.id, z.today + 31, 31, statement_timestamp()) f limit 1)))
        order by s.name, s.id)
        from weft.sites s join weft.companies c on c.id = s.company_id
        cross join lateral (select coalesce(s.time_zone, c.time_zone) as zone,
          (statement_timestamp() at time zone coalesce(s.time_zone, c.time_zone))::date as today,
          weft.site_hours_saved(s.id) as saved) z
       where s.company_id = company
         and weft.grant_covers(viewer, 'site', 'update', '{name}', s.id, array[s.id], null)), '[]');
  end
  $$;
revoke all on function weft.site_hours_for() from public;
grant execute on function weft.site_hours_for() to weft_business;

-- Replaces the settings of a site, under the lock of the team. p_mark is what the person saw: when
-- the settings are no longer those, or a person chosen no longer works there, nothing is written
-- (WFH01). The fact keeps the settings before and after.
create function weft.team_set_site_hours(p_call uuid, p_site uuid, p_mark text, p_data jsonb) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.site.hours_set', 'site', p_site);
    before pg_catalog.jsonb := weft.site_hours_saved(p_site);
    chosen pg_catalog.uuid[] := weft.id_set(array(
      select jsonb_array_elements_text(p_data -> 'receivers')::uuid));
    kept pg_catalog.text[];
  begin
    if p_mark is distinct from weft.site_hours_mark(before)
       or exists (select from unnest(chosen) as p(id) where p.id not in (select weft.site_people(p_site))) then
      raise exception 'the opening hours changed after this change was made from them' using errcode = 'WFH01';
    end if;
    insert into weft.site_booking as b (company_id, site_id, minutes, gap, notice, days_ahead, receivers)
    values (company, p_site, (p_data ->> 'minutes')::integer, (p_data ->> 'gap')::integer,
      (p_data ->> 'notice')::integer, (p_data ->> 'daysAhead')::integer, chosen)
    on conflict (company_id, site_id) do update set minutes = excluded.minutes, gap = excluded.gap,
      notice = excluded.notice, days_ahead = excluded.days_ahead, receivers = excluded.receivers;
    delete from weft.site_hours h where h.company_id = company and h.site_id = p_site;
    insert into weft.site_hours (company_id, site_id, weekday, day, opens, closes)
    select company, p_site, h.weekday, h.day, h.opens, h.closes
      from jsonb_to_recordset(p_data -> 'hours') as h(weekday smallint, day date, opens time, closes time);
    if (select count(*) from weft.site_hours h where h.company_id = company and h.site_id = p_site) > 500
       or exists (
         select from weft.site_hours x join weft.site_hours y on y.company_id = company and y.site_id = p_site
            and y.id > x.id and (y.weekday = x.weekday or y.day = x.day)
          where x.company_id = company and x.site_id = p_site
            and (x.opens is null or y.opens is null or x.opens < y.closes and y.opens < x.closes)) then
      raise exception 'the hours of a day overlap' using errcode = '22023';
    end if;
    kept := array[coalesce(before::text, 'null'), weft.site_hours_saved(p_site)::text];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.team_set_site_hours(uuid, uuid, text, jsonb) from public;
grant execute on function weft.team_set_site_hours(uuid, uuid, text, jsonb) to weft_business;
