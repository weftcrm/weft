-- SPDX-License-Identifier: AGPL-3.0-only
-- Required second factor and deactivation (slice S11).
--
-- - A role may require the second factor (the code of an authenticator app,
--   S07). The ready roles "owner" and "site_manager" require it; the owner
--   role always does. The owner turns the requirement on or off for any other
--   role (core.role.second_factor_set@1).
-- - Whether a session is a full one is decided by the database, on every
--   request, from the session, the person and their roles now
--   (weft.session_standing(), weft.prove_session(),
--   weft.require_open_session()): a person who enrolled a second factor needs a
--   session that passed it, as before; a person who has not enrolled one gets a
--   full session from the password alone, unless a role of theirs requires the
--   second factor, or the session was not opened by a password (a sign-in
--   provider, when providers arrive: decision of 2026-12-07). Otherwise the
--   session is restricted, and reaches only the second-factor page, where the
--   person enrols.
-- - The owner resets the second factor of another person
--   (core.person.second_factor_reset@1): the secret and the recovery codes go,
--   and every session of the person closes. The person enrols again at the
--   next sign-in when a role of theirs requires it.
-- - The owner deactivates a person (core.person.deactivated@1) and can
--   reactivate them (core.person.reactivated@1). Deactivation closes every
--   session of the person at once and revokes any open reset link. A
--   deactivated person gets no session, no reset link, and cannot spend a link
--   issued before; every request of a session that was still open is refused,
--   since the person is checked on every request.
-- - The company always keeps an active owner who has enrolled the second
--   factor: a change that would leave none is refused.
-- - The reset, the deactivation and the reactivation raise the person's
--   credential version (0008), in the transaction of the change: a sign-in, a
--   counted failure or a reset link that read the person before it is worth
--   nothing after it, and a reset request queued before it issues no link.
-- - The changes that close every session of a person (the owner's reset and
--   deactivation here, a password reset and a change of password in
--   @weft/core) close them without waiting on a session another transaction
--   holds: under the person's row, with the credential version raised, a
--   session held elsewhere is worth nothing already. Such a session is refused
--   everywhere (it was issued under the old version) and goes when the person
--   next opens a session.
-- - Upgrading from S10: S10 let the owner role pass to a person who had not
--   enrolled. Such an owner is not refused here: their sessions are restricted,
--   so they enrol at their next request, and Settings opens for them once they
--   have. Until an owner has enrolled, every change that needs a protected
--   owner is refused (weft.require_protected_owner()), so the company fails
--   safe and the path back is the enrolment page.

-- When the person was deactivated; null while the person is active. Changed
-- only by the team functions below: no Weft role holds a privilege on it.
alter table weft_auth.users add column deactivated_at timestamptz;

-- How the session was opened: by a password, or (later) by a sign-in provider.
-- A provider never stands for the second factor. Set when the session opens,
-- never changed afterwards.
alter table weft_auth.sessions
  add column first_factor text not null default 'password',
  add constraint sessions_first_factor check (first_factor in ('password', 'provider'));

create function weft_auth.sessions_first_factor_fixed() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    if new.first_factor is distinct from old.first_factor then
      raise exception 'how a session was opened is set when it opens, never later'
        using errcode = '42501';
    end if;
    return new;
  end
  $$;

revoke all on function weft_auth.sessions_first_factor_fixed() from public;

create trigger sessions_first_factor_fixed
  before update on weft_auth.sessions
  for each row execute function weft_auth.sessions_first_factor_fixed();

-- A deactivated person gets no session, whatever opens it. The person's row is
-- locked in share mode, so a deactivation that is running either commits
-- first, and is seen here, or waits for this session, and then closes it. The
-- refusal has the code of a locked account (WFL01, migration 0009), which the
-- app answers as it answers a wrong password.
--
-- A new session also removes the person's sessions issued under an older
-- credential version: the ones a change that closes every session left open
-- because another transaction held them (see weft.team_close_sessions()).
-- Only the ones no transaction holds, without waiting, so this adds no wait.
create function weft_auth.sessions_active_person() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    perform 1 from weft_auth.users u
     where u.id = new.user_id and u.deactivated_at is null
       for share;
    if not found then
      raise exception 'the person is deactivated' using errcode = 'WFL01';
    end if;
    delete from weft_auth.sessions s
     where s.id in (
       select o.id from weft_auth.sessions o
         join weft_auth.users u on u.id = o.user_id
        where o.user_id = new.user_id and o.credential_version <> u.credential_version
          for update of o skip locked);
    return new;
  end
  $$;

revoke all on function weft_auth.sessions_active_person() from public;

create trigger sessions_active_person
  before insert on weft_auth.sessions
  for each row execute function weft_auth.sessions_active_person();

-- The mark of an enrolled person stays while the secret is stored: only the
-- owner's reset, which removes the secret first, takes it away. The runtime
-- role may set the mark (enrolment), never clear it, so a role that does not
-- require the second factor cannot be used to drop one.
create function weft_auth.users_second_factor_kept() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if old.two_factor_enabled and not new.two_factor_enabled
       and exists (select from weft_auth.two_factors f where f.user_id = new.id) then
      raise exception 'an enrolled second factor is removed only by the owner''s reset'
        using errcode = '42501';
    end if;
    return new;
  end
  $$;

revoke all on function weft_auth.users_second_factor_kept() from public;

create trigger users_second_factor_kept
  before update of two_factor_enabled on weft_auth.users
  for each row execute function weft_auth.users_second_factor_kept();

-- A deactivated person cannot set a password with a reset link, even one
-- issued before the deactivation (which revokes it in the same step).
create function weft_auth.password_resets_active_person() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if new.used_at is not null and old.used_at is null then
      perform 1 from weft_auth.users u
       where u.id = new.user_id and u.deactivated_at is null
         for share;
      if not found then
        raise exception 'the person is deactivated' using errcode = '42501';
      end if;
    end if;
    return new;
  end
  $$;

revoke all on function weft_auth.password_resets_active_person() from public;

create trigger password_resets_active_person
  before update of used_at on weft_auth.password_resets
  for each row execute function weft_auth.password_resets_active_person();

-- Whether a role requires the second factor. The ready roles say it once for
-- every company; a company's copy of a ready role starts with that value.
alter table weft_meta.ready_roles
  add column second_factor_required boolean not null default false;
update weft_meta.ready_roles
   set second_factor_required = true
 where role_key in ('owner', 'site_manager');
alter table weft_meta.ready_roles
  add constraint ready_roles_owner_second_factor
  check (role_key <> 'owner' or second_factor_required);

alter table weft.roles
  add column second_factor_required boolean not null default false;

create function weft.roles_ready_second_factor() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if new.ready_key is not null then
      select r.second_factor_required into new.second_factor_required
        from weft_meta.ready_roles r
       where r.role_key = new.ready_key;
    end if;
    return new;
  end
  $$;

revoke all on function weft.roles_ready_second_factor() from public;

create trigger roles_ready_second_factor
  before insert on weft.roles
  for each row execute function weft.roles_ready_second_factor();

-- New fields that bundles can name: whether a person is active and whether they
-- enrolled a second factor (and may have it reset); whether a role requires
-- the second factor.
insert into weft_meta.resource_fields (resource, field)
values ('user', 'active'), ('user', 'second_factor'), ('role', 'second_factor');

-- The owner reads and changes them. The bundles gain these fields and keep
-- every other one, whatever another migration added.
update weft_meta.ready_role_grants
   set fields = fields || '{active,second_factor}'::text[]
 where role_key = 'owner' and resource = 'user' and operation in ('read', 'update') and scope = 'all'
   and not (fields && '{active,second_factor}'::text[]);
update weft_meta.ready_role_grants
   set fields = fields || '{second_factor}'::text[]
 where role_key = 'owner' and resource = 'role' and operation = 'read' and scope = 'all'
   and not ('second_factor' = any (fields));
insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values ('owner', 'role', 'update', '{second_factor}', 'all');

-- Companies created before this migration: their ready roles take the
-- requirement of the ready role, and the owner role the same new fields and
-- bundle, added to what it holds. As in 0011, the owner of the tables reads the
-- companies with their policy not forced, for this step alone.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    update weft.roles r
       set second_factor_required = rr.second_factor_required
      from weft_meta.ready_roles rr
     where rr.role_key = r.ready_key;
    update weft.role_grants g
       set fields = g.fields || '{active,second_factor}'::pg_catalog.text[]
      from weft.roles r
     where r.company_id = company and r.ready_key = 'owner'
       and g.company_id = company and g.role_id = r.id
       and g.resource = 'user' and g.operation in ('read', 'update') and g.scope = 'all'
       and not (g.fields operator(pg_catalog.&&) '{active,second_factor}'::pg_catalog.text[]);
    update weft.role_grants g
       set fields = g.fields || '{second_factor}'::pg_catalog.text[]
      from weft.roles r
     where r.company_id = company and r.ready_key = 'owner'
       and g.company_id = company and g.role_id = r.id
       and g.resource = 'role' and g.operation = 'read' and g.scope = 'all'
       and not ('second_factor' = any (g.fields));
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select company, r.id, 'role', 'update', '{second_factor}', 'all'
      from weft.roles r
     where r.company_id = company and r.ready_key = 'owner'
       and not exists (
         select from weft.role_grants g
          where g.company_id = company and g.role_id = r.id and g.resource = 'role'
            and g.operation = 'update' and g.scope = 'all'
       );
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- The owner role always requires the second factor.
alter table weft.roles
  add constraint roles_owner_second_factor
  check (ready_key is distinct from 'owner' or second_factor_required);

-- The rule: whether a session needs the second factor to be a full one. A
-- person who enrolled one always needs it; so does a person a role of whom
-- requires it; and so does any session not opened by a password (a sign-in
-- provider never stands for the second factor, decision of 2026-12-07; wired
-- when providers arrive). The same rule is in src/second-factor-rule.ts, with
-- its unit test.
create function weft.second_factor_needed(
  p_enrolled boolean,
  p_role_requires boolean,
  p_first_factor text
) returns boolean
  language sql
  immutable
  set search_path = ''
  as $$
    select coalesce(p_enrolled, false)
        or coalesce(p_role_requires, true)
        or p_first_factor is distinct from 'password'
  $$;

revoke all on function weft.second_factor_needed(boolean, boolean, text) from public;

-- Whether a role of p_person requires the second factor, in the company of the
-- transaction.
create function weft.role_requires_second_factor(p_person uuid) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select exists (
      select from weft.user_roles ur
        join weft.roles r on r.company_id = ur.company_id and r.id = ur.role_id
       where ur.user_id = p_person and r.second_factor_required
    )
  $$;

revoke all on function weft.role_requires_second_factor(uuid) from public;

-- Whether a session that is open, of an active person and of the current
-- credential version, is a full one: it passed the second factor of an
-- enrolled person, or it needs none.
create function weft.session_full(
  p_person uuid,
  p_second_factor_at timestamptz,
  p_enrolled boolean,
  p_first_factor text
) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select (p_second_factor_at is not null and coalesce(p_enrolled, false))
        or not weft.second_factor_needed(
             p_enrolled, weft.role_requires_second_factor(p_person), p_first_factor)
  $$;

revoke all on function weft.session_full(uuid, timestamptz, boolean, text) from public;

-- What the session whose token is p_token is now, in the company of the
-- transaction: 'full', 'restricted' (it reaches only the second factor), or
-- null when it is no session: unknown, expired, issued under an older
-- credential version, or of a deactivated person. The app asks it on every
-- request that carries a session.
create function weft.session_standing(p_token text) returns text
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    found_session record;
  begin
    perform weft.require_company();
    select s.user_id, s.second_factor_at, s.first_factor, u.two_factor_enabled
      into found_session
      from weft_auth.sessions s
      join weft_auth.users u on u.id = s.user_id
     where p_token is not null
       and s.token = p_token
       and s.expires_at > pg_catalog.clock_timestamp()
       and s.credential_version = u.credential_version
       and u.deactivated_at is null;
    if not found then
      return null;
    end if;
    return case
      when weft.session_full(
        found_session.user_id, found_session.second_factor_at,
        found_session.two_factor_enabled, found_session.first_factor)
      then 'full'
      else 'restricted'
    end;
  end
  $$;

revoke all on function weft.session_standing(text) from public;

-- As in 0011, with the person active and the full session decided by the rule
-- above: a session that is not a full one now proves nobody.
create or replace function weft.prove_session(p_token text) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid;
    session pg_catalog.uuid;
    proven pg_catalog.uuid;
  begin
    if not exists (select from weft.companies c where c.id = company) then
      raise exception 'the company of the transaction does not exist' using errcode = '42501';
    end if;
    select s.user_id, s.id into person, session
      from weft_auth.sessions s
      join weft_auth.users u on u.id = s.user_id
     where p_token is not null
       and s.token = p_token
       and s.expires_at > pg_catalog.clock_timestamp()
       and s.credential_version = u.credential_version
       and u.deactivated_at is null
       and weft.session_full(s.user_id, s.second_factor_at, u.two_factor_enabled, s.first_factor);
    if person is null then
      raise exception 'the session does not prove a person' using errcode = '42501';
    end if;
    select p.person into proven
      from weft.session_proofs p
     where p.xact = pg_catalog.pg_current_xact_id();
    if found then
      if proven <> person then
        raise exception 'the transaction proved another person' using errcode = '42501';
      end if;
      return person;
    end if;
    -- Every transaction older than the oldest one still running has ended.
    -- Rows another transaction is removing are skipped: no proof waits.
    delete from weft.session_proofs p
     where p.id in (
       select o.id from weft.session_proofs o
        where o.xact < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())
          for update skip locked
     );
    insert into weft.session_proofs (company_id, xact, person, session_id)
    values (company, pg_catalog.pg_current_xact_id(), person, session);
    return person;
  end
  $$;

-- As in 0011, with the person active and the full session decided by the rule
-- above, by the roles of this moment: a change of the team asks it under the
-- lock of the team, so the requirement of a role cannot change meanwhile.
create or replace function weft.require_open_session() returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    person pg_catalog.uuid := weft.require_person();
    session pg_catalog.uuid;
    open_session record;
  begin
    select p.session_id into session
      from weft.session_proofs p
     where p.xact = pg_catalog.pg_current_xact_id();
    select s.second_factor_at, s.first_factor, u.two_factor_enabled into open_session
      from weft_auth.sessions s
      join weft_auth.users u on u.id = s.user_id
     where s.id = session
       and s.user_id = person
       and s.expires_at > pg_catalog.clock_timestamp()
       and s.credential_version = u.credential_version
       and u.deactivated_at is null
       for share of s, u;
    if not found or not weft.session_full(
      person, open_session.second_factor_at, open_session.two_factor_enabled,
      open_session.first_factor
    ) then
      raise exception 'the session of the person is not open any more' using errcode = '42501';
    end if;
    return person;
  end
  $$;

-- The proven person, whose session is still a full one by the rule above, or
-- a refusal (42501). It takes no lock: a read asks it inside its own statement,
-- so the check and the read see the same snapshot, and a role that starts to
-- require the second factor, or a deactivation, committed after the proof but
-- before the read is seen by both: one decision point.
create function weft.require_full_person() returns uuid
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    proven pg_catalog.uuid := weft.require_person();
  begin
    perform 1
      from weft.session_proofs p
      join weft_auth.sessions s on s.id = p.session_id
      join weft_auth.users u on u.id = s.user_id
     where p.xact = pg_catalog.pg_current_xact_id_if_assigned()
       and s.user_id = proven
       and s.expires_at > pg_catalog.clock_timestamp()
       and s.credential_version = u.credential_version
       and u.deactivated_at is null
       and weft.session_full(proven, s.second_factor_at, u.two_factor_enabled, s.first_factor);
    if not found then
      raise exception 'the session of the person is not a full one any more' using errcode = '42501';
    end if;
    return proven;
  end
  $$;

revoke all on function weft.require_full_person() from public;

-- The reads of 0011, as there, with the person's session checked again in the
-- read itself (weft.require_full_person()). The reads of the lock follow.
create or replace function weft.my_bundles()
  returns table (resource text, operation text, fields text[], scope text)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    return query select b.resource, b.operation, b.fields, b.scope
                   from weft.person_bundles(weft.require_full_person()) b;
  end
  $$;

create or replace function weft.team_members()
  returns table (
    id uuid,
    name text,
    email text,
    role_ids uuid[],
    site_ids uuid[],
    hidden text[]
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    person record;
    person_site_ids pg_catalog.uuid[];
    visible pg_catalog.text[];
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    for person in
      select u.id, u.name, u.email from weft_auth.users u order by u.name, u.id
    loop
      person_site_ids := weft.person_sites(person.id);
      visible := weft.visible_fields(viewer, 'user', person.id, person_site_ids, person.id);
      continue when pg_catalog.cardinality(visible) = 0;
      id := person.id;
      name := case when 'name' = any (visible) then person.name end;
      email := case when 'email' = any (visible) then person.email end;
      role_ids := case when 'roles' = any (visible) then (
        select coalesce(pg_catalog.array_agg(ur.role_id order by ur.role_id), '{}')
          from weft.user_roles ur where ur.user_id = person.id
      ) end;
      site_ids := case when 'sites' = any (visible) then person_site_ids end;
      select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}') into hidden
        from weft_meta.resource_fields rf
       where rf.resource = 'user' and not (rf.field = any (visible));
      return next;
    end loop;
  end
  $$;

create or replace function weft.sites_for() returns table (id uuid, name text)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    return query
      select s.id, s.name
        from weft.sites s
       where 'name' = any (weft.visible_fields(viewer, 'site', s.id, array[s.id], null))
       order by s.name, s.id;
  end
  $$;

create or replace function weft.roles_for() returns table (id uuid, ready_key text, name text)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    return query
      select r.id, r.ready_key, r.name
        from weft.roles r
        left join weft_meta.ready_roles rr on rr.role_key = r.ready_key
       where 'name' = any (weft.visible_fields(viewer, 'role', r.id, null, null))
       order by rr.position nulls last, r.name, r.id;
  end
  $$;

-- The reads of the lock of 0012_grants_followup, as there, with the person's
-- session checked again in the read itself: covers_lockout() answers
-- manages_lockout() and lockout_settings_for().
create or replace function weft.covers_lockout(p_operation text) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select weft.grant_covers(
      weft.require_full_person(), 'company', p_operation, '{lockout}', weft.require_company(),
      null, null
    )
  $$;

create or replace function weft.locked_accounts_for()
  returns table (id uuid, name text, email text, locked_until timestamptz)
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select u.id, u.name, u.email, l.locked_until
      from (select weft.require_full_person() as viewer) p
      cross join weft_auth.account_locks l
      join weft_auth.users u on u.id = l.user_id
     where l.locked_until > pg_catalog.clock_timestamp()
       and weft.grant_covers(
         p.viewer, 'user', 'read', '{name,email,lock}', u.id, weft.person_sites(u.id), u.id
       )
     order by l.locked_until, u.id
  $$;

-- The company keeps an active owner who enrolled the second factor, or the
-- change is refused (23514). Every change of the team that could take the last
-- one away asks it, under the lock of the team, after the change.
create function weft.require_protected_owner() returns void
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    if not exists (
      select from weft.user_roles ur
        join weft.roles r on r.company_id = ur.company_id and r.id = ur.role_id
        join weft_auth.users u on u.id = ur.user_id
       where r.ready_key = 'owner'
         and u.deactivated_at is null
         and u.two_factor_enabled
    ) then
      raise exception 'the company would be left without an active owner who has the second factor'
        using errcode = '23514';
    end if;
  end
  $$;

revoke all on function weft.require_protected_owner() from public;

-- As in 0011, and the company also keeps an active owner who has the second
-- factor (weft.require_protected_owner()).
create or replace function weft.team_set_roles(p_call uuid, p_person uuid, p_roles uuid[])
  returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.person.roles_set', 'user', p_person);
    wanted pg_catalog.uuid[] := weft.id_set(p_roles);
    replaced pg_catalog.text[];
  begin
    if not exists (select from weft_auth.users u where u.id = p_person) then
      raise exception 'the person does not exist' using errcode = 'P0002';
    end if;
    select coalesce(pg_catalog.array_agg(ur.role_id::pg_catalog.text order by ur.role_id), '{}')
      into replaced
      from weft.user_roles ur where ur.user_id = p_person;
    if (select pg_catalog.count(*) from weft.roles r where r.id = any (wanted))
       <> pg_catalog.cardinality(wanted) then
      raise exception 'a role does not exist' using errcode = 'P0002';
    end if;
    delete from weft.user_roles ur where ur.user_id = p_person and not (ur.role_id = any (wanted));
    insert into weft.user_roles (company_id, user_id, role_id)
    select company, p_person, r from pg_catalog.unnest(wanted) as r
    on conflict (company_id, user_id, role_id) do nothing;
    if not exists (
      select from weft.user_roles ur
        join weft.roles r on r.company_id = ur.company_id and r.id = ur.role_id
       where r.ready_key = 'owner'
    ) then
      raise exception 'the company would be left without an owner' using errcode = '23514';
    end if;
    perform weft.require_protected_owner();
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

-- The person p_person, locked for the change, or a refusal: 42501 when it is
-- the proven person (nobody does this to themselves), P0002 when there is none.
-- The sessions of the person are locked first, in the order of their ids, and
-- then the person's row: the order of every step that holds a session and then
-- the person (enrolment and the other second-factor steps, a password reset, a
-- change of password), so the two never wait on each other in opposite orders.
-- A session that opens while this waits for the row is not locked here: a step
-- may hold it and wait for the row this then holds. The change closes it with
-- weft.team_close_sessions(), which never waits on it; a session that opens
-- once the row is held waits for the change and is then refused.
create function weft.team_other_person(p_person uuid) returns weft_auth.users
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    person weft_auth.users%rowtype;
  begin
    if p_person = weft.require_person() then
      raise exception 'nobody does this to themselves' using errcode = '42501';
    end if;
    perform 1 from weft_auth.sessions s where s.user_id = p_person order by s.id for update;
    select u.* into person from weft_auth.users u where u.id = p_person for update;
    if not found then
      raise exception 'the person does not exist' using errcode = 'P0002';
    end if;
    return person;
  end
  $$;

revoke all on function weft.team_other_person(uuid) from public;

-- Closes every session of p_person that no other transaction holds, without
-- waiting: the caller holds the person's row (weft.team_other_person()) and
-- has raised the credential version. The sessions it locked first close; so
-- does one opened while it waited for the row, unless another transaction
-- holds it. That one is a step that waits for the row the caller holds:
-- waiting for it here would deadlock. It was issued under the old version, so
-- every check refuses it (weft.session_standing(), weft.prove_session(), the
-- new session of a step, weft.record_secret_failure(), and in @weft/core the
-- steps of the second factor and a change of password, with the person's row
-- held), and the person's next session removes it
-- (weft_auth.sessions_active_person()).
create function weft.team_close_sessions(p_person uuid) returns void
  language sql
  volatile
  security definer
  set search_path = ''
  as $$
    delete from weft_auth.sessions s
     where s.id in (
       select o.id from weft_auth.sessions o where o.user_id = p_person
          for update skip locked)
  $$;

revoke all on function weft.team_close_sessions(uuid) from public;

-- As in 0010_lockout_followup, and the session that asked must also have been
-- issued under the person's current credential version, checked with the
-- person's row held: a session a change left open because this step held it
-- (weft.team_close_sessions()) counts no failure once the change has
-- committed.
create or replace function weft.record_secret_failure(
  p_call_id uuid,
  p_user_id uuid,
  p_check text,
  p_session_token text
) returns table (failures integer, locked boolean)
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    asking record;
    current_version integer;
  begin
    if p_check is null or p_check not in ('change_password', 'enrolment_code')
       or p_user_id is null or p_session_token is null then
      raise exception 'a failure needs a person, the check that failed and the session'
        using errcode = '22023';
    end if;
    perform weft_auth.bind_audited_write(
      p_call_id,
      case p_check when 'change_password' then 'core.password.change_refused'
                   else 'core.two_factor.enrolment_refused' end,
      1, 'user', p_user_id);
    select s.user_id, s.expires_at, s.second_factor_at, s.credential_version into asking
      from weft_auth.sessions s
     where s.token = p_session_token
       for update;
    if not found then
      raise exception 'the session that asked is not open' using errcode = '42501';
    end if;
    select u.credential_version into current_version
      from weft_auth.users u where u.id = p_user_id for update;
    if not found then
      raise exception 'the person does not exist' using errcode = '22023';
    end if;
    if asking.user_id <> p_user_id
       or asking.credential_version <> current_version
       or asking.expires_at <= pg_catalog.clock_timestamp()
       or (p_check = 'change_password'
           and (asking.second_factor_at is null
                or asking.second_factor_at <= pg_catalog.clock_timestamp()
                                                - weft_auth.recent_second_factor()))
       or (p_check = 'enrolment_code' and asking.second_factor_at is not null) then
      raise exception 'the session that asked is not open, or not in the state its check needs'
        using errcode = '42501';
    end if;
    return query select c.failures, c.locked from weft_auth.count_failure(p_user_id, p_check) c;
  end
  $$;

-- Removes the second factor of p_person: the secret, the recovery codes and
-- the mark; raises the credential version, revokes any open reset link, and
-- closes every session of the person. Refused (P0002) for a person who has
-- enrolled none.
create function weft.team_reset_second_factor(p_call uuid, p_person uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.person.second_factor_reset', 'user', p_person);
    person weft_auth.users%rowtype := weft.team_other_person(p_person);
  begin
    if not person.two_factor_enabled
       and not exists (select from weft_auth.two_factors f where f.user_id = p_person) then
      raise exception 'the person has no second factor' using errcode = 'P0002';
    end if;
    delete from weft_auth.recovery_codes c where c.user_id = p_person;
    delete from weft_auth.two_factors f where f.user_id = p_person;
    -- The check of the mark (0007) is deferred to the commit, where it would
    -- run as the caller, which may not read the sign-in tables: it runs here.
    set constraints weft_auth.users_two_factor_needs_secret immediate;
    update weft_auth.users u
       set two_factor_enabled = false,
           credential_version = u.credential_version + 1,
           updated_at = pg_catalog.now()
     where u.id = p_person;
    set constraints weft_auth.users_two_factor_needs_secret deferred;
    perform weft.team_close_sessions(p_person);
    update weft_auth.password_resets r
       set revoked_at = pg_catalog.now()
     where r.user_id = p_person and r.used_at is null and r.revoked_at is null;
    perform weft.require_protected_owner();
  end
  $$;

revoke all on function weft.team_reset_second_factor(uuid, uuid) from public;

-- Deactivates p_person: raises the credential version, closes every session of
-- the person and revokes any open reset link, at once. Refused (23514) for a
-- person deactivated already.
create function weft.team_deactivate_person(p_call uuid, p_person uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.person.deactivated', 'user', p_person);
    person weft_auth.users%rowtype := weft.team_other_person(p_person);
  begin
    if person.deactivated_at is not null then
      raise exception 'the person is deactivated already' using errcode = '23514';
    end if;
    update weft_auth.users u
       set deactivated_at = pg_catalog.now(),
           credential_version = u.credential_version + 1,
           updated_at = pg_catalog.now()
     where u.id = p_person;
    perform weft.team_close_sessions(p_person);
    update weft_auth.password_resets r
       set revoked_at = pg_catalog.now()
     where r.user_id = p_person and r.used_at is null and r.revoked_at is null;
    perform weft.require_protected_owner();
  end
  $$;

revoke all on function weft.team_deactivate_person(uuid, uuid) from public;

-- Reactivates p_person, who signs in again with their password. The credential
-- version rises again, so a reset request queued while the person was
-- deactivated, or before, issues no link; a new one does. Refused (23514) for a
-- person who is active.
create function weft.team_reactivate_person(p_call uuid, p_person uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.person.reactivated', 'user', p_person);
    person weft_auth.users%rowtype := weft.team_other_person(p_person);
  begin
    if person.deactivated_at is null then
      raise exception 'the person is active already' using errcode = '23514';
    end if;
    update weft_auth.users u
       set deactivated_at = null,
           credential_version = u.credential_version + 1,
           updated_at = pg_catalog.now()
     where u.id = p_person;
  end
  $$;

revoke all on function weft.team_reactivate_person(uuid, uuid) from public;

-- Sets whether role p_role requires the second factor; returns the value it
-- replaced, as text, for the body of the fact. The owner role always requires
-- it (23514).
create function weft.team_set_role_second_factor(p_call uuid, p_role uuid, p_required boolean)
  returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.role.second_factor_set', 'role', p_role);
    found_role weft.roles%rowtype;
    replaced pg_catalog.text[];
  begin
    if p_required is null then
      raise exception 'the requirement is on or off' using errcode = '22023';
    end if;
    select r.* into found_role from weft.roles r where r.id = p_role for update;
    if not found then
      raise exception 'the role does not exist' using errcode = 'P0002';
    end if;
    if found_role.ready_key = 'owner' and not p_required then
      raise exception 'the owner role always requires the second factor' using errcode = '23514';
    end if;
    replaced := array[found_role.second_factor_required::pg_catalog.text];
    update weft.roles r set second_factor_required = p_required where r.id = p_role;
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

revoke all on function weft.team_set_role_second_factor(uuid, uuid, boolean) from public;

-- Whether each person is active and has a second factor, as the proven person
-- may see them: a person is listed only when a bundle of the viewer names one
-- of the two fields for them, and each value only when such a bundle names its
-- field. "required" goes with "second_factor": whether a role of the person
-- requires it.
create function weft.team_access()
  returns table (id uuid, active boolean, second_factor boolean, required boolean)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    person record;
    visible pg_catalog.text[];
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    for person in
      select u.id, u.deactivated_at, u.two_factor_enabled from weft_auth.users u order by u.id
    loop
      visible := weft.visible_fields(
        viewer, 'user', person.id, weft.person_sites(person.id), person.id);
      continue when not (visible operator(pg_catalog.&&) array['active', 'second_factor']);
      id := person.id;
      active := case when 'active' = any (visible) then person.deactivated_at is null end;
      second_factor := case when 'second_factor' = any (visible) then person.two_factor_enabled end;
      required := case when 'second_factor' = any (visible)
                       then weft.role_requires_second_factor(person.id) end;
      return next;
    end loop;
  end
  $$;

revoke all on function weft.team_access() from public;

-- Whether each role requires the second factor, for the roles whose
-- "second_factor" the proven person may read.
create function weft.role_second_factor() returns table (id uuid, required boolean)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    return query
      select r.id, r.second_factor_required
        from weft.roles r
       where 'second_factor' = any (weft.visible_fields(viewer, 'role', r.id, null, null))
       order by r.id;
  end
  $$;

revoke all on function weft.role_second_factor() from public;

-- As in 0009, for an active person only: a deactivated person is sent no link.
create or replace function weft.issue_password_reset(
  p_job_id uuid,
  p_owner text,
  p_attempt integer,
  p_reset_id uuid,
  p_token_hash bytea,
  p_valid_minutes integer,
  p_max_age_minutes integer
) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    request record;
    holder record;
    hashed bytea;
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    if p_job_id is null or p_attempt is null or p_attempt < 1
       or p_reset_id is null
       or p_token_hash is null or octet_length(p_token_hash) <> 32
       or p_valid_minutes is null or p_valid_minutes < 1 or p_valid_minutes > 1440
       or p_max_age_minutes is null or p_max_age_minutes < 1
       or pg_catalog.make_interval(mins => p_max_age_minutes) > weft_auth.lockout_retention() then
      raise exception 'a reset link needs the claimed job, an id, a token hash, a validity and an age limit'
        using errcode = '22023';
    end if;
    select j.payload, o.created_at as requested_at, o.id as outbox_id into request
      from weft.jobs j
      join weft.outbox o on o.company_id = j.company_id and o.id = j.outbox_id
     where j.id = p_job_id
       and j.company_id = weft.current_company_id()
       and j.kind = 'core.password_reset.requested'
       and j.state = 'leased' and j.lease_owner = p_owner and j.attempts = p_attempt
       and j.lease_expires_at > pg_catalog.clock_timestamp()
       for update of j;
    if not found then
      raise exception 'this claim holds no reset request' using errcode = '42501';
    end if;
    if coalesce(request.payload ->> 'email_hash', '') !~ '^[0-9a-f]{64}$'
       or coalesce(request.payload ->> 'locale', '') not in ('en', 'it')
       or coalesce(request.payload ->> 'link', '') !~ '^https?://'
       or pg_catalog.char_length(request.payload ->> 'link') > 2000 then
      raise exception 'a queued reset request needs an address hash, a language and a page'
        using errcode = '22023';
    end if;
    hashed := pg_catalog.decode(request.payload ->> 'email_hash', 'hex');
    if request.requested_at
       < pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => p_max_age_minutes) then
      return false;
    end if;
    -- Over the address's budget, or queued since the budget began without a
    -- verdict. A request from before the budget (S08) has no verdict and passes.
    if not exists (
      select from weft_auth.reset_request_events e
       where e.outbox_id = request.outbox_id and e.email_hash = hashed and e.admitted
    ) and (
      exists (select from weft_auth.reset_request_events e where e.outbox_id = request.outbox_id)
      or request.requested_at >= (select s.budget_since from weft_auth.lockout_settings s)
    ) then
      return false;
    end if;
    select u.id, u.email, u.credential_version, u.credentials_since, u.deactivated_at into holder
      from weft_auth.users u
     where pg_catalog.sha256(pg_catalog.convert_to(u.email, 'UTF8')) = hashed
       and exists (select from weft_auth.accounts a
                    where a.user_id = u.id and a.provider_id = 'credential'
                      and a.created_at <= request.requested_at)
       for update of u;
    if not found or holder.credentials_since > request.requested_at
       or holder.deactivated_at is not null then
      return false;
    end if;
    -- The wait for the person's row has no bound: a request that aged out while
    -- it waited issues nothing either.
    if request.requested_at
       < pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => p_max_age_minutes) then
      return false;
    end if;
    update weft_auth.password_resets
       set revoked_at = pg_catalog.now()
     where user_id = holder.id and used_at is null and revoked_at is null;
    insert into weft_auth.password_resets (id, user_id, token_hash, credential_version, expires_at)
    values (p_reset_id, holder.id, p_token_hash, holder.credential_version,
            pg_catalog.now() + pg_catalog.make_interval(mins => p_valid_minutes));
    perform weft.append_effect(
      'mail.password_reset.' || p_reset_id::text,
      pg_catalog.jsonb_build_object(
        'kind', 'mail', 'template', 'password_reset', 'to', holder.email,
        'reset', p_reset_id::text, 'locale', request.payload ->> 'locale',
        'link', request.payload ->> 'link'));
    return true;
  end
  $$;

-- The actions of this slice. Turning the requirement of a role on or off keeps
-- the value it replaced, so it can be put back (S19). None keeps a secret, a
-- code or an address.
insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.person.second_factor_reset', 1, 'user', '{}', null, 'user', 'update', '{second_factor}', true),
  ('core.person.deactivated', 1, 'user', '{}', null, 'user', 'update', '{active}', true),
  ('core.person.reactivated', 1, 'user', '{}', null, 'user', 'update', '{active}', true),
  ('core.role.second_factor_set', 1, 'role', '{}', 365, 'role', 'update', '{second_factor}', true);

-- weft_business reads the new fields and runs the new changes through the
-- functions above; the runtime role asks what a session is now (every request
-- that carries one). Neither holds a privilege on the new columns.
grant execute on function weft.team_access() to weft_business;
grant execute on function weft.role_second_factor() to weft_business;
grant execute on function weft.team_reset_second_factor(uuid, uuid) to weft_business;
grant execute on function weft.team_deactivate_person(uuid, uuid) to weft_business;
grant execute on function weft.team_reactivate_person(uuid, uuid) to weft_business;
grant execute on function weft.team_set_role_second_factor(uuid, uuid, boolean) to weft_business;
grant execute on function weft.session_standing(text) to weft_runtime;
