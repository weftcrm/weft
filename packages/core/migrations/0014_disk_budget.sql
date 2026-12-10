-- SPDX-License-Identifier: AGPL-3.0-only
-- The disk budget of an installed instance (slice S13, OC6 = A).
--
-- - One row, weft_meta.disk_budget, holds the cap (5 GB when installed), the
--   reserved margin above it (250 MB) and the alert threshold (4 GB until the
--   measurement sends the server's own setting), and the latest measurement:
--   the bytes of the images, the build cache, the database, the files and the
--   logs of the instance, and the free bytes of its disk. The measurement is
--   made on the server, outside the app (deploy/test-server/weft-disk.sh), and
--   written with weft.record_disk_measurement(), which none of the app's roles
--   (weft_runtime, weft_business, weft_jobs) may call: the server's script
--   calls it as the superuser of the database container. weft_migrator, which
--   runs the migrations, owns it as it owns every object they create, so that
--   role and the superuser are the exceptions.
-- - From the latest measurement, weft.disk_status() says where the instance
--   stands: "unmeasured", "ok", "alert" (at or above the alert threshold),
--   "full" (at or above the cap, or once it was: see below), "beyond_reserve"
--   (at or above the cap plus the reserved margin), or "stale" (the latest
--   measurement is older than 15 minutes, three rounds of the server's timer:
--   a measurement that fails, or stops, is not taken as room to grow).
-- - A managed budget (a server installed by deploy/test-server/install.sh,
--   which calls weft.manage_disk_budget() before the app starts) needs a
--   measurement before anything grows: unmeasured, it is "stale" too. A
--   budget nobody manages (development, tests) is "unmeasured" and admits
--   everything until a first measurement.
-- - The refusal is held: the first measurement at or above the cap records
--   when the cap was reached (cap_reached_at), and the instance stays "full"
--   from then on, whatever a later measurement says, until the owner
--   authorises a larger cap. Freeing space alone does not end it.
-- - This is an admission policy on sampled measurements, not a byte limit on
--   the disk. It refuses new records, uploads and sessions from the latest
--   measurement; it does not bound the bytes the database (its WAL included)
--   or the logs write between two measurements (every 5 minutes), nor does
--   the reserved margin: the logs are bounded only per container, by Docker's
--   rotation (3 files of 10 MB).
-- - weft.disk_admits() refuses growth: when the instance is full or its
--   measurement is stale, new records and uploads ("record", "upload") are
--   refused with SQLSTATE WFD01 (full) or WFD03 (stale); sign-in
--   and what it needs ("sign_in": sessions, the second factor, password
--   resets, the install code and the first owner) go on inside the reserved
--   margin, and beyond it are refused too, with WFD02. Reads are never
--   refused. The owner's authorisation of a larger cap ("authorise") is
--   always admitted, so the owner can always end the refusal.
-- - Every action's attempt (weft.action_attempts) and every new session
--   (weft_auth.sessions) passes that check in the database. The action
--   registry asks first (weft.disk_admits_action()), so a refused call is
--   denied before it opens an attempt and leaves no fact.
-- - The cap changes only by core.disk.cap_authorised@1: a person in their own
--   name, whose one bundle updates the field "disk_cap" of the company (the
--   ready role "owner" has it). It only raises the cap, never past what the
--   disk holds less the reserved margin (the used bytes plus the free bytes
--   of the latest measurement, minus the margin, so the margin stays free on
--   the disk), and its fact keeps the cap it replaced. It ends the held
--   refusal. Nothing else, and no measurement, changes the cap.

-- 1. The budget and the latest measurement: one row for the instance.
create table weft_meta.disk_budget (
  id boolean primary key default true,
  cap_bytes bigint not null default 5000000000,
  reserve_bytes bigint not null default 250000000,
  alert_bytes bigint not null default 4000000000,
  measured_at timestamptz,
  used_bytes bigint,
  images_bytes bigint,
  build_cache_bytes bigint,
  database_bytes bigint,
  files_bytes bigint,
  logs_bytes bigint,
  free_bytes bigint,
  cap_changed_at timestamptz,
  cap_reached_at timestamptz,
  managed boolean not null default false,
  constraint disk_budget_one_row check (id),
  constraint disk_budget_cap check (cap_bytes > 0),
  constraint disk_budget_reserve check (reserve_bytes >= 0),
  constraint disk_budget_alert check (alert_bytes > 0 and alert_bytes < cap_bytes),
  constraint disk_budget_measurement check (
    (measured_at is null) = (used_bytes is null)
    and (used_bytes is null or (
      images_bytes >= 0 and build_cache_bytes >= 0 and database_bytes >= 0
      and files_bytes >= 0 and logs_bytes >= 0 and free_bytes >= 0
      and used_bytes = images_bytes + build_cache_bytes + database_bytes + files_bytes + logs_bytes
    ))
  )
);

insert into weft_meta.disk_budget (id) values (true);

-- Bytes as decimal gigabytes, as the messages show them: 5000000000 is "5.00 GB".
create function weft.disk_gb(p_bytes bigint) returns text
  language sql
  immutable
  set search_path = ''
  as $$
    select pg_catalog.to_char(p_bytes / 1000000000.0, 'FM999999990.00') || ' GB'
  $$;

revoke all on function weft.disk_gb(bigint) from public;

-- How old the latest measurement may be before it no longer admits growth:
-- three rounds of the server's timer (weft-disk.timer, every 5 minutes).
create function weft.disk_stale_after() returns interval
  language sql
  immutable
  set search_path = ''
  as $$ select interval '15 minutes' $$;

revoke all on function weft.disk_stale_after() from public;

-- Where the instance stands, from the latest measurement, the held refusal
-- and the age of the measurement.
create function weft.disk_status(b weft_meta.disk_budget) returns text
  language sql
  stable
  set search_path = ''
  as $$
    select case
      when b.used_bytes is null then case when b.managed then 'stale' else 'unmeasured' end
      when b.used_bytes >= b.cap_bytes + b.reserve_bytes then 'beyond_reserve'
      when b.used_bytes >= b.cap_bytes or b.cap_reached_at is not null then 'full'
      when b.measured_at < pg_catalog.now() - weft.disk_stale_after() then 'stale'
      when b.used_bytes >= b.alert_bytes then 'alert'
      else 'ok'
    end
  $$;

revoke all on function weft.disk_status(weft_meta.disk_budget) from public;

-- Refuses growth of kind p_kind that the latest measurement does not allow:
-- "record" and "upload" once the instance is full (WFD01) or while its
-- measurement is stale (WFD03), "sign_in" beyond
-- the reserved margin (WFD02). "authorise" is always admitted. Reads never
-- come here.
create function weft.disk_admits(p_kind text) returns void
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    b weft_meta.disk_budget%rowtype;
    status pg_catalog.text;
  begin
    if p_kind is null or p_kind not in ('record', 'upload', 'sign_in', 'authorise') then
      raise exception 'unknown kind of growth' using errcode = '22023';
    end if;
    select * into b from weft_meta.disk_budget;
    status := weft.disk_status(b);
    if status = 'beyond_reserve' and p_kind <> 'authorise' then
      raise exception using
        errcode = 'WFD02',
        message = pg_catalog.format(
          'the disk cap and its reserved margin are used up: Weft uses %s, its cap is %s and the margin %s',
          weft.disk_gb(b.used_bytes), weft.disk_gb(b.cap_bytes), weft.disk_gb(b.reserve_bytes)),
        hint = 'Nothing that grows is accepted, sign-in included, until the owner authorises a larger cap. Reads still work.';
    end if;
    if status = 'full' and p_kind in ('record', 'upload') then
      raise exception using
        errcode = 'WFD01',
        message = pg_catalog.format(
          'the disk cap is reached: Weft uses %s of its cap of %s',
          weft.disk_gb(b.used_bytes), weft.disk_gb(b.cap_bytes)),
        hint = 'New records and uploads are refused until the owner authorises a larger cap, even once space is freed. Reads and sign-in still work.';
    end if;
    if status = 'stale' and p_kind in ('record', 'upload') then
      raise exception using
        errcode = 'WFD03',
        message = pg_catalog.format(
          'the disk needs a fresh measurement: the server has made none in the last %s minutes',
          (pg_catalog.date_part('epoch', weft.disk_stale_after()) / 60)::pg_catalog.int4),
        hint = 'New records and uploads are refused until the server measures the disk. The disk cap is not the cause. Reads and sign-in still work.';
    end if;
  end
  $$;

revoke all on function weft.disk_admits(text) from public;

-- The kind of growth a call of action p_action_id is: "authorise" for the
-- owner's authorisation of a larger cap, "sign_in" for signing in and what it
-- needs, and for the two changes that shut a person out (deactivation, and the
-- reset of their second factor), so the owner can still stop an account at the
-- cap; "record" for everything else, any future action included.
create function weft.disk_kind(p_action_id text) returns text
  language sql
  immutable
  set search_path = ''
  as $$
    select case
      when p_action_id = 'core.disk.cap_authorised' then 'authorise'
      when p_action_id in (
        'core.system.installed',
        'core.install_code.issued',
        'core.owner.created',
        'core.sign_in.password_refused',
        'core.two_factor.enrolled',
        'core.two_factor.verified',
        'core.two_factor.recovery_used',
        'core.two_factor.code_refused',
        'core.two_factor.enrolment_refused',
        'core.password_reset.requested',
        'core.password_reset.completed',
        'core.password.change_refused',
        'core.password.changed',
        'core.account.unlocked',
        'core.person.deactivated',
        'core.person.second_factor_reset'
      ) then 'sign_in'
      else 'record'
    end
  $$;

revoke all on function weft.disk_kind(text) from public;

-- The registry asks this before it admits a call of p_action_id (audit.ts).
create function weft.disk_admits_action(p_action_id text) returns void
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select weft.disk_admits(weft.disk_kind(p_action_id))
  $$;

revoke all on function weft.disk_admits_action(text) from public;

-- 2. The checks in the database, whatever path writes.
create function weft.disk_admits_attempt() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.disk_admits(weft.disk_kind(new.action_id));
    return new;
  end
  $$;

revoke all on function weft.disk_admits_attempt() from public;

create trigger action_attempts_disk
  before insert on weft.action_attempts
  for each row execute function weft.disk_admits_attempt();

create function weft.disk_admits_session() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.disk_admits('sign_in');
    return new;
  end
  $$;

revoke all on function weft.disk_admits_session() from public;

create trigger sessions_disk
  before insert on weft_auth.sessions
  for each row execute function weft.disk_admits_session();

-- 3. The measurement, from the server's script only (as the superuser of the
-- database container): none of the app's roles may call it, only its owner
-- weft_migrator and the superuser. p_alert is the server's
-- alert threshold; the cap is never taken from the server. A measurement at or
-- above the cap holds the refusal (cap_reached_at) until an authorisation.
-- Returns where the instance stands after it.
create function weft.record_disk_measurement(
  p_images bigint,
  p_build_cache bigint,
  p_database bigint,
  p_files bigint,
  p_logs bigint,
  p_free bigint,
  p_alert bigint
) returns text
  language plpgsql
  volatile
  set search_path = ''
  as $$
  declare
    b weft_meta.disk_budget%rowtype;
  begin
    if pg_catalog.num_nulls(p_images, p_build_cache, p_database, p_files, p_logs, p_free, p_alert) > 0
       or least(p_images, p_build_cache, p_database, p_files, p_logs, p_free) < 0 then
      raise exception 'a measurement needs every part, none negative' using errcode = '22023';
    end if;
    select * into b from weft_meta.disk_budget for update;
    if p_alert <= 0 or p_alert >= b.cap_bytes then
      raise exception using
        errcode = '22023',
        message = pg_catalog.format(
          'the alert threshold must be above 0 and below the cap of %s', weft.disk_gb(b.cap_bytes));
    end if;
    update weft_meta.disk_budget d
       set measured_at = pg_catalog.clock_timestamp(),
           images_bytes = p_images,
           build_cache_bytes = p_build_cache,
           database_bytes = p_database,
           files_bytes = p_files,
           logs_bytes = p_logs,
           free_bytes = p_free,
           used_bytes = p_images + p_build_cache + p_database + p_files + p_logs,
           alert_bytes = p_alert,
           cap_reached_at = case
             when d.cap_reached_at is null
                  and p_images + p_build_cache + p_database + p_files + p_logs >= d.cap_bytes
               then pg_catalog.clock_timestamp()
             else d.cap_reached_at
           end
     returning d.* into b;
    return weft.disk_status(b);
  end
  $$;

revoke all on function weft.record_disk_measurement(bigint, bigint, bigint, bigint, bigint, bigint, bigint) from public;

-- A managed budget: the server's install marks it before the app starts, as
-- the superuser of the database container; none of the app's roles may call
-- it, only its owner weft_migrator and the superuser. From then on, nothing
-- grows without a recent measurement.
create function weft.manage_disk_budget() returns void
  language sql
  volatile
  set search_path = ''
  as $$
    update weft_meta.disk_budget set managed = true
  $$;

revoke all on function weft.manage_disk_budget() from public;

-- 4. The owner's authorisation of a larger cap, on S10's grants.
insert into weft_meta.resource_fields (resource, field) values ('company', 'disk_cap');

-- The owner reads the budget and authorises a larger cap. No other ready role
-- does. [proposal, as the other bundles]
update weft_meta.ready_role_grants
   set fields = fields || '{disk_cap}'::text[]
 where role_key = 'owner' and resource = 'company' and operation in ('read', 'update')
   and scope = 'all' and not ('disk_cap' = any (fields));

-- The companies that exist get the same field on the bundles of their ready
-- role "owner", with the policy of the companies not forced for this copy
-- alone, as in 0011 and 0012.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    update weft.role_grants g
       set fields = g.fields || '{disk_cap}'::pg_catalog.text[]
      from weft.roles r
     where r.company_id = company and r.ready_key = 'owner'
       and g.company_id = company and g.role_id = r.id
       and g.resource = 'company' and g.operation in ('read', 'update') and g.scope = 'all'
       and not ('disk_cap' = any (g.fields));
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.disk.cap_authorised', 1, 'company', '{}', 365, 'company', 'update', '{disk_cap}', true);

-- Whether one bundle of the proven person's roles covers p_operation of the
-- field "disk_cap" of the company.
create function weft.covers_disk_cap(p_operation text) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select weft.grant_covers(
      weft.require_person(), 'company', p_operation, '{disk_cap}', weft.require_company(), null, null
    )
  $$;

revoke all on function weft.covers_disk_cap(text) from public;

-- Whether the proven person may authorise a larger cap: the settings page asks
-- it to decide what to show; every authorisation is checked again.
create function weft.manages_disk_cap() returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select weft.covers_disk_cap('update')
  $$;

revoke all on function weft.manages_disk_cap() from public;

-- The budget and the latest measurement, for a proven person whose bundle
-- reads them; refuses (42501) anyone else.
create function weft.disk_budget_for()
  returns table (
    status text,
    cap_bytes bigint,
    reserve_bytes bigint,
    alert_bytes bigint,
    measured_at timestamptz,
    used_bytes bigint,
    images_bytes bigint,
    build_cache_bytes bigint,
    database_bytes bigint,
    files_bytes bigint,
    logs_bytes bigint,
    free_bytes bigint,
    cap_changed_at timestamptz
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    if not weft.covers_disk_cap('read') then
      raise exception 'no single bundle of the person''s roles reads the disk budget'
        using errcode = '42501';
    end if;
    return query
      select weft.disk_status(b), b.cap_bytes, b.reserve_bytes, b.alert_bytes, b.measured_at,
             b.used_bytes, b.images_bytes, b.build_cache_bytes, b.database_bytes, b.files_bytes,
             b.logs_bytes, b.free_bytes, b.cap_changed_at
        from weft_meta.disk_budget b;
  end
  $$;

revoke all on function weft.disk_budget_for() from public;

-- core.disk.cap_authorised@1: raises the cap to p_cap inside its admitted call
-- (weft.team_effect(): the team's lock, the call checked again, and a change
-- that commits only with the call's fact). Refuses a cap that is not larger
-- (23514), larger than 1000 GB (22023), on a managed budget without a recent
-- measurement (23514), or larger than the disk holds by the latest
-- measurement less the reserved margin (23514). It ends the held
-- refusal. Returns the cap it replaced, which the fact keeps.
create function weft.authorise_disk_cap(p_call uuid, p_cap bigint) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.disk.cap_authorised', 'company', weft.require_company());
    b weft_meta.disk_budget%rowtype;
    replaced pg_catalog.text[];
  begin
    select * into b from weft_meta.disk_budget for update;
    if p_cap is null or p_cap <= b.cap_bytes then
      raise exception using
        errcode = '23514',
        message = pg_catalog.format(
          'an authorisation only raises the cap, which is %s', weft.disk_gb(b.cap_bytes));
    end if;
    if p_cap > 1000000000000 then
      raise exception 'a cap is at most 1000 GB' using errcode = '22023';
    end if;
    if b.managed and (b.used_bytes is null
                      or b.measured_at < pg_catalog.now() - weft.disk_stale_after()) then
      raise exception using
        errcode = '23514',
        message = pg_catalog.format(
          'the disk has no recent measurement: an authorisation needs one from the last %s minutes',
          (pg_catalog.date_part('epoch', weft.disk_stale_after()) / 60)::pg_catalog.int4);
    end if;
    if b.used_bytes is not null and p_cap > b.used_bytes + b.free_bytes - b.reserve_bytes then
      raise exception using
        errcode = '23514',
        message = pg_catalog.format(
          'the disk has no room for a cap of %s: Weft uses %s, %s are free and the margin of %s stays free',
          weft.disk_gb(p_cap), weft.disk_gb(b.used_bytes), weft.disk_gb(b.free_bytes),
          weft.disk_gb(b.reserve_bytes));
    end if;
    replaced := array[b.cap_bytes::pg_catalog.text];
    update weft_meta.disk_budget d
       set cap_bytes = p_cap, cap_changed_at = pg_catalog.clock_timestamp(), cap_reached_at = null;
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

revoke all on function weft.authorise_disk_cap(uuid, bigint) from public;

-- 5. Grants. Every Weft role that admits calls asks the check first; the
-- business role reads the budget and authorises a larger cap for a person.
grant execute on function weft.disk_admits(text) to weft_runtime, weft_business, weft_jobs;
grant execute on function weft.disk_admits_action(text) to weft_runtime, weft_business, weft_jobs;
grant execute on function weft.manages_disk_cap() to weft_business;
grant execute on function weft.disk_budget_for() to weft_business;
grant execute on function weft.authorise_disk_cap(uuid, bigint) to weft_business;
