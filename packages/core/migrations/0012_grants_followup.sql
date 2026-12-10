-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-ups of sites, roles and grants (slice S10, after migration 0011
-- shipped), and the owner's lockout settings (S09) on S10's grants.
--
-- 1. The functions of 0006 that the runtime role calls to renew, close and
--    reconcile an attempt now take only an attempt of a system component. A
--    person's attempt is renewed, ended and failed only through the functions
--    of the person (0011), and recovered, once its lease runs out, by the
--    worker (weft.reconcile_expired_attempts()). Each locks the attempt first
--    and checks its actor on the locked row, so the row it checks is the row
--    it uses. The bodies of 0006 stay as internal helpers that no role may
--    call: weft.touch_attempt_row() and weft.close_attempt_row().
-- 2. weft.fail_person_call() answers only the process that opened the call,
--    also once the call is closed. The lease of a pending attempt says which
--    process holds it, but it is cleared at the close; each person's attempt
--    now keeps, for as long as it is kept, the SHA-256 of the process name it
--    was opened with (owner_check). The process that opened the call can still
--    learn how it ended after the person's session was revoked; any other
--    caller gets one same refusal, whatever the state of the call, and also
--    for a call of the system or no call at all.
-- 3. The owner's unlock and thresholds (S09) need a grant of S10 instead of
--    the install code, and run in the owner's own name, as weft_business, for
--    the session the transaction proved: core.account.unlocked@2 needs a
--    bundle that updates the field "lock" of the person, and
--    core.lockout.settings_changed@2 one that updates the field "lockout" of
--    the company. The ready role "owner" gets both, and the bundles that read
--    them, which the owner's settings page reads through weft.manages_lockout(),
--    weft.lockout_settings_for() and weft.locked_accounts_for(). The functions
--    of 0009 that took the owner's session token from the runtime role are no
--    longer the runtime role's, and weft.require_company_owner() refuses every
--    call: the @1 actions stay registered for the facts that name them. As
--    for the changes of the team (0011), the "succeeded" fact of a @2 call is
--    written only when the same transaction made its change of the lock
--    (weft_auth.audited_writes, marked by the change itself), and the body of
--    the thresholds' fact is the one the database built from the rows it
--    read and wrote; the check at commit of 0010 refuses the change without
--    the fact. The receipt keeps that body only until the fact takes it:
--    the body is kept in the log alone, with its expiry. The @1 actions are
--    historical (weft_meta.actions.historical): the registry of the database
--    admits no new call of them, and still records a call of them that was
--    open as failed.

-- 1. Attempts of the system for the runtime role.

-- Extends the lease of a pending attempt, as weft.touch_action_attempt() did in
-- 0006, for any actor. No role may call it.
create function weft.touch_attempt_row(p_call_id uuid, p_lease_seconds integer) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_lease_seconds(p_lease_seconds);
    update weft.action_attempts
       set lease_expires_at =
         pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds)
     where id = p_call_id and state = 'pending';
    return found;
  end
  $$;

revoke all on function weft.touch_attempt_row(uuid, integer) from public;

-- Marks the attempt reconciled once its matching terminal fact exists, as
-- weft.close_action_attempt() did in 0006, for any actor. No role may call it.
create function weft.close_attempt_row(p_call_id uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    attempt weft.action_attempts%rowtype;
  begin
    perform weft.require_company();
    select * into attempt from weft.action_attempts where id = p_call_id for update;
    if not found then
      raise exception 'no such attempt' using errcode = 'P0002';
    end if;
    if not exists (
      select 1 from weft.audit_facts f
       where f.id = attempt.id
         and f.company_id = attempt.company_id
         and f.action_id = attempt.action_id
         and f.action_version = attempt.action_version
         and f.actor_kind = attempt.actor_kind
         and f.actor_name = attempt.actor_name
         and f.target_kind = attempt.target_kind
         and f.target_id = attempt.target_id
         and f.via = attempt.via
         and f.outcome in ('succeeded', 'failed')
    ) then
      raise exception 'an attempt closes only with its fact' using errcode = '42501';
    end if;
    if attempt.state = 'reconciled' then
      return;
    end if;
    update weft.action_attempts
       set state = 'reconciled', lease_owner = null, lease_expires_at = null
     where id = p_call_id and state = 'pending';
  end
  $$;

revoke all on function weft.close_attempt_row(uuid) from public;

-- Locks the attempt of call p_call_id in the company of the transaction, if
-- there is one, until the transaction ends, and returns whether there is.
-- Refuses (42501) an attempt that is not one of a system component. The check
-- reads the locked row: an attempt that another transaction commits after
-- this read is not the one the caller goes on to use, since there was none
-- (the caller stops), and the row it found cannot change while it is held.
create function weft.lock_system_attempt(p_call_id uuid) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    kind pg_catalog.text;
  begin
    select a.actor_kind into kind
      from weft.action_attempts a
     where a.id = p_call_id and a.company_id = weft.require_company()
       for update;
    if not found then
      return false;
    end if;
    if kind is distinct from 'system' then
      raise exception 'the attempt is not a call of the system' using errcode = '42501';
    end if;
    return true;
  end
  $$;

revoke all on function weft.lock_system_attempt(uuid) from public;

-- As in 0006, for the attempts of the system only: false, as before, when
-- there is no attempt to renew.
create or replace function weft.touch_action_attempt(p_call_id uuid, p_lease_seconds integer) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_lease_seconds(p_lease_seconds);
    if not weft.lock_system_attempt(p_call_id) then
      return false;
    end if;
    return weft.touch_attempt_row(p_call_id, p_lease_seconds);
  end
  $$;

-- As in 0006, for the attempts of the system only.
create or replace function weft.close_action_attempt(p_call_id uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    if not weft.lock_system_attempt(p_call_id) then
      raise exception 'no such attempt' using errcode = 'P0002';
    end if;
    perform weft.close_attempt_row(p_call_id);
  end
  $$;

-- The process that gave up a call of the system: ignores the lease.
create or replace function weft.reconcile_action_attempt(p_call_id uuid) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    if not weft.lock_system_attempt(p_call_id) then
      raise exception 'no such attempt' using errcode = 'P0002';
    end if;
    return weft.reconcile_attempt_row(p_call_id, true);
  end
  $$;

-- As in 0011, closing through the internal helper, so that the worker and the
-- functions of the person end a person's call too.
create or replace function weft.reconcile_attempt_row(p_call_id uuid, p_ignore_lease boolean) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    attempt weft.action_attempts%rowtype;
    recorded pg_catalog.text;
  begin
    perform weft.require_company();
    select * into attempt from weft.action_attempts where id = p_call_id for update;
    if not found then
      raise exception 'no such attempt' using errcode = 'P0002';
    end if;
    if attempt.state = 'reconciled' then
      -- The same details record_action checks. A mismatch is a refusal, not a guess.
      select f.outcome into recorded
        from weft.audit_facts f
       where f.id = attempt.id
         and f.company_id = attempt.company_id
         and f.action_id = attempt.action_id
         and f.action_version = attempt.action_version
         and f.actor_kind = attempt.actor_kind
         and f.actor_name = attempt.actor_name
         and f.target_kind = attempt.target_kind
         and f.target_id = attempt.target_id
         and f.via = attempt.via;
      if not found then
        raise exception 'the call is already recorded with other details' using errcode = '42501';
      end if;
      return recorded;
    end if;
    if not p_ignore_lease and attempt.lease_expires_at > pg_catalog.clock_timestamp() then
      return null;
    end if;
    recorded := weft.write_action_fact(
      attempt.id, 'failed', attempt.actor_kind, attempt.actor_name, attempt.via,
      attempt.action_id, attempt.action_version, attempt.target_kind, attempt.target_id,
      null
    );
    perform weft.close_attempt_row(p_call_id);
    return recorded;
  end
  $$;

-- As in 0011, renewing through the internal helper.
create or replace function weft.touch_person_attempt(p_call_id uuid, p_lease_seconds integer) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    person pg_catalog.text := weft.require_person()::pg_catalog.text;
  begin
    if not exists (
      select from weft.action_attempts a
       where a.id = p_call_id
         and a.company_id = weft.require_company()
         and a.actor_kind = 'user'
         and a.actor_name = person
    ) then
      raise exception 'the attempt is not one of the proven person' using errcode = '42501';
    end if;
    return weft.touch_attempt_row(p_call_id, p_lease_seconds);
  end
  $$;

-- As in 0011, closing through the internal helper.
create or replace function weft.finish_person_call(p_call_id uuid, p_body jsonb) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    person pg_catalog.text := weft.require_open_session()::pg_catalog.text;
    attempt weft.action_attempts%rowtype;
    recorded pg_catalog.text;
  begin
    select a.* into attempt
      from weft.action_attempts a
     where a.id = p_call_id
       and a.company_id = weft.require_company()
       and a.state = 'pending'
       and a.actor_kind = 'user'
       and a.actor_name = person
       for update;
    if not found then
      raise exception 'the call is not a pending call of the proven person' using errcode = '42501';
    end if;
    recorded := weft.write_action_fact(
      attempt.id, 'succeeded', attempt.actor_kind, attempt.actor_name, attempt.via,
      attempt.action_id, attempt.action_version, attempt.target_kind, attempt.target_id,
      p_body
    );
    perform weft.close_attempt_row(p_call_id);
    return recorded;
  end
  $$;

-- 2. The process that opened a person's call.

-- The SHA-256 of the process name a person's attempt was opened with. Kept
-- with the attempt, also once it is closed and its lease cleared. Null on the
-- attempts of the system, and on those of people opened before this migration,
-- whose outcome no process can ask for any more.
alter table weft.action_attempts add column owner_check bytea;

-- As in 0011, and keeps the digest of p_owner.
create or replace function weft.open_person_attempt(
  p_call_id uuid,
  p_via text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid,
  p_owner text,
  p_lease_seconds integer
) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.open_action_attempt(
      p_call_id, 'user', weft.require_person()::pg_catalog.text, p_via, p_action_id,
      p_action_version, p_target_kind, p_target_id, p_owner, p_lease_seconds
    );
    update weft.action_attempts a
       set owner_check = pg_catalog.sha256(pg_catalog.convert_to(p_owner, 'UTF8'))
     where a.id = p_call_id;
  end
  $$;

-- Ends a person's call that failed, for the process that opened it (p_owner,
-- as given to weft.open_person_attempt()): writes its "failed" fact and closes
-- the attempt, or returns the outcome already recorded. Needs no session: the
-- session may be what ended the call. Any other caller gets one same refusal
-- (42501, one message), whether the call is pending or closed, is another
-- process's, a call of the system, or no call at all: the answer does not tell
-- them apart. The process and the actor are part of the locking read.
create or replace function weft.fail_person_call(p_call_id uuid, p_owner text) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_owner(p_owner);
    perform from weft.action_attempts a
     where a.id = p_call_id
       and a.company_id = weft.require_company()
       and a.actor_kind = 'user'
       and a.owner_check = pg_catalog.sha256(pg_catalog.convert_to(p_owner, 'UTF8'))
       and (a.state <> 'pending' or a.lease_owner = p_owner)
       for update;
    if not found then
      raise exception 'the call is not one this process opened' using errcode = '42501';
    end if;
    return weft.reconcile_attempt_row(p_call_id, true);
  end
  $$;

-- 3. The owner's lockout settings on S10's grants.

-- What can be granted: whether a person's account is locked, and the
-- thresholds of the lock of the company.
insert into weft_meta.resources (resource) values ('company');

insert into weft_meta.resource_fields (resource, field)
values ('company', 'lockout'), ('user', 'lock');

-- The owner reads and lifts the lock of every person, and reads and changes the
-- thresholds. No other ready role does. [proposal, as the other bundles]
update weft_meta.ready_role_grants
   set fields = fields || '{lock}'::text[]
 where role_key = 'owner' and resource = 'user' and operation in ('read', 'update')
   and scope = 'all';

insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  ('owner', 'company', 'read', '{lockout}', 'all'),
  ('owner', 'company', 'update', '{lockout}', 'all');

-- The companies that exist get the same bundles on their ready role "owner",
-- with the policy of the companies not forced for this copy alone, as in 0011.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    update weft.role_grants g
       set fields = g.fields || '{lock}'::pg_catalog.text[]
      from weft.roles r
     where r.company_id = company and r.ready_key = 'owner'
       and g.company_id = company and g.role_id = r.id
       and g.resource = 'user' and g.operation in ('read', 'update') and g.scope = 'all'
       and not ('lock' = any (g.fields));
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select company, r.id, 'company', o.operation, '{lockout}', 'all'
      from weft.roles r
     cross join (values ('read'), ('update')) as o (operation)
     where r.company_id = company and r.ready_key = 'owner'
       and not exists (
         select from weft.role_grants x
          where x.company_id = company and x.role_id = r.id
            and x.resource = 'company' and x.operation = o.operation
       );
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- An action whose effect is a write of the lock bound to its call
-- (weft_auth.audited_writes): its "succeeded" fact is written only when this
-- transaction made that write, and with the body the write gave its receipt.
alter table weft_meta.actions
  add column changes_lockout boolean not null default false;

-- What the write of a call did: effect_made once the change happened (an
-- unlock that found no lock made none), and the body its fact must keep, as
-- the database built it from the rows it read and wrote.
alter table weft_auth.audited_writes
  add column effect_made boolean not null default false,
  add column effect_body jsonb;

-- An action kept only for the facts that name it: the registry of the database
-- admits no new call of it (weft.audit_admitted()), so no attempt opens and no
-- "succeeded" fact is written for it, while a call of it still open is still
-- recorded as failed (weft.audit_registered() alone). The two versions of S09
-- that the owner ran as the system component "owner_settings" are historical.
alter table weft_meta.actions
  add column historical boolean not null default false;

update weft_meta.actions
   set historical = true
 where (action_id, action_version) in
       (('core.account.unlocked', 1), ('core.lockout.settings_changed', 1));

-- The admission of 0011, which now refuses a historical action.
create or replace function weft.audit_admitted(
  p_actor_kind text,
  p_actor_name text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid
) returns weft_meta.actions
  language plpgsql
  stable
  set search_path = ''
  as $$
  declare
    registered weft_meta.actions%rowtype;
    person pg_catalog.uuid;
    target_sites pg_catalog.uuid[];
    target_assignee pg_catalog.uuid;
  begin
    registered := weft.audit_registered(
      p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
    );
    if registered.historical then
      raise exception 'the action is kept only for the facts that name it' using errcode = '42501';
    end if;
    if p_actor_kind = 'user' then
      person := p_actor_name::pg_catalog.uuid;
      if weft.proven_person() is distinct from person then
        raise exception 'the action does not allow this actor' using errcode = '42501';
      end if;
      select s.sites, s.assignee into target_sites, target_assignee
        from weft.record_scope(p_target_kind, p_target_id) s;
      if not weft.grant_covers(
        person, registered.grant_resource, registered.grant_operation, registered.grant_fields,
        p_target_id, target_sites, target_assignee
      ) then
        raise exception 'no single bundle of the person''s roles covers the call'
          using errcode = '42501';
      end if;
    end if;
    return registered;
  end
  $$;

-- The owner's actions, now in the owner's own name.
insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_lockout)
values
  ('core.account.unlocked', 2, 'user', '{}', null, 'user', 'update', '{lock}', true),
  ('core.lockout.settings_changed', 2, 'company', '{}', 365, 'company', 'update', '{lockout}', true);

-- The audit writer of 0011, which now also accepts the success of an action
-- that changes the lock (weft_meta.actions.changes_lockout) only with the
-- write of the lock this transaction made for the call, and only with the
-- body that write built.
create or replace function weft.write_action_fact(
  p_call_id uuid,
  p_outcome text,
  p_actor_kind text,
  p_actor_name text,
  p_via text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid,
  p_body jsonb
) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.current_company_id();
    registered weft_meta.actions%rowtype;
    recorded pg_catalog.text;
    change weft.team_effects%rowtype;
    receipt weft_auth.audited_writes%rowtype;
  begin
    if p_call_id is null or p_outcome is null or p_outcome not in ('succeeded', 'failed') then
      raise exception 'a fact needs the id of its call and an outcome, succeeded or failed'
        using errcode = '22023';
    end if;
    if p_outcome = 'succeeded' and p_actor_kind is distinct from 'user' then
      registered := weft.audit_admitted(
        p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
      );
    else
      registered := weft.audit_registered(
        p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
      );
      if p_outcome = 'succeeded'
         and weft.proven_person() is distinct from p_actor_name::pg_catalog.uuid then
        raise exception 'a person''s call is recorded only in a transaction that proved them'
          using errcode = '42501';
      end if;
      if p_actor_kind = 'user' and not exists (
        select from weft.action_attempts a
         where a.id = p_call_id
           and a.company_id = company
           and (a.state = 'pending' or p_outcome = 'failed')
           and a.actor_kind = p_actor_kind
           and a.actor_name = p_actor_name
           and a.via = p_via
           and a.action_id = p_action_id
           and a.action_version = p_action_version
           and a.target_kind = p_target_kind
           and a.target_id = p_target_id
      ) then
        raise exception 'a person''s call is recorded only with its admitted attempt'
          using errcode = '42501';
      end if;
    end if;
    if p_body is not null and (p_outcome <> 'succeeded' or registered.keep_days is null) then
      raise exception 'the action keeps no body for this call' using errcode = '42501';
    end if;
    if p_outcome = 'succeeded' and registered.changes_team then
      -- Not recorded yet, so made by this transaction: a change of a call that
      -- committed is recorded, or its transaction would not have committed.
      select e.* into change
        from weft.team_effects e
       where e.id = p_call_id
         and e.company_id = company
         and not e.recorded
         and e.actor_kind = p_actor_kind
         and e.actor_name = p_actor_name
         and e.via = p_via
         and e.action_id = p_action_id
         and e.action_version = p_action_version
         and e.target_kind = p_target_kind
         and e.target_id = p_target_id
         for update;
      if not found then
        raise exception 'the call made no change of the team in this transaction'
          using errcode = '42501';
      end if;
      if p_body is distinct from (
        case when change.previous is null then null
             else pg_catalog.jsonb_build_object('previous', pg_catalog.to_jsonb(change.previous)) end
      ) then
        raise exception 'the body of the fact is not the set the change replaced'
          using errcode = '42501';
      end if;
      update weft.team_effects e
         set recorded = true, previous = null
       where e.id = p_call_id;
    end if;

    if p_outcome = 'succeeded' and registered.changes_lockout then
      -- Bound by this transaction and not recorded yet: the write of the lock
      -- that this call made here, if it made one.
      select w.* into receipt
        from weft_auth.audited_writes w
       where w.call_id = p_call_id
         and w.company_id = company
         and w.bound_xact = pg_catalog.pg_current_xact_id()
         and w.fact_xact is null
         and w.actor_kind = p_actor_kind
         and w.actor_name = p_actor_name
         and w.via = p_via
         and w.action_id = p_action_id
         and w.action_version = p_action_version
         and w.target_kind = p_target_kind
         and w.target_id = p_target_id
         for update;
      if not found or not receipt.effect_made then
        raise exception 'the call made no change of the lock in this transaction'
          using errcode = '42501';
      end if;
      if p_body is distinct from receipt.effect_body then
        raise exception 'the body of the fact is not the change the database made'
          using errcode = '42501';
      end if;
      -- The fact keeps the body, with its expiry; the receipt keeps only its marks.
      update weft_auth.audited_writes w set effect_body = null where w.call_id = p_call_id;
    end if;

    if p_outcome = 'failed' then
      insert into weft.audit_facts
        (company_id, id, outcome, actor_kind, actor_name, via, action_id, action_version, target_kind, target_id)
      values
        (company, p_call_id, p_outcome, p_actor_kind, p_actor_name, p_via, p_action_id, p_action_version, p_target_kind, p_target_id)
      on conflict (id) do nothing;
    else
      insert into weft.audit_facts
        (company_id, id, outcome, actor_kind, actor_name, via, action_id, action_version, target_kind, target_id)
      values
        (company, p_call_id, p_outcome, p_actor_kind, p_actor_name, p_via, p_action_id, p_action_version, p_target_kind, p_target_id);
    end if;

    if p_body is not null then
      insert into weft.audit_content (company_id, fact_id, body, expires_at)
      values (
        company, p_call_id, p_body,
        ((pg_catalog.now() at time zone 'UTC') + pg_catalog.make_interval(days => registered.keep_days))
          at time zone 'UTC'
      );
    end if;

    select f.outcome into recorded
      from weft.audit_facts f
     where f.id = p_call_id
       and f.company_id = company
       and f.action_id = p_action_id
       and f.action_version = p_action_version
       and f.actor_kind = p_actor_kind
       and f.actor_name = p_actor_name
       and f.target_kind = p_target_kind
       and f.target_id = p_target_id
       and f.via = p_via;
    if not found then
      raise exception 'the call is already recorded with other details' using errcode = '42501';
    end if;
    return recorded;
  end
  $$;

-- Whether one single bundle of the proven person covers p_operation on the
-- field "lockout" of the company of the transaction.
create function weft.covers_lockout(p_operation text) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select weft.grant_covers(
      weft.require_person(), 'company', p_operation, '{lockout}', weft.require_company(), null, null
    )
  $$;

revoke all on function weft.covers_lockout(text) from public;

-- Whether the proven person may change the thresholds of the lock: the
-- settings page asks it to decide what to show; every change is checked again.
create function weft.manages_lockout() returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select weft.covers_lockout('update')
  $$;

revoke all on function weft.manages_lockout() from public;

-- The thresholds in force, for a proven person whose bundle reads them;
-- refuses (42501) anyone else.
create function weft.lockout_settings_for()
  returns table (max_failures integer, window_minutes integer, lock_minutes integer)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    if not weft.covers_lockout('read') then
      raise exception 'no single bundle of the person''s roles reads the thresholds'
        using errcode = '42501';
    end if;
    return query
      select s.max_failures, s.window_minutes, s.lock_minutes from weft_auth.lockout_settings s;
  end
  $$;

revoke all on function weft.lockout_settings_for() from public;

-- The accounts locked now, the soonest to end first: only the people a single
-- bundle of the proven person reads the name, the address and the lock of.
create function weft.locked_accounts_for()
  returns table (id uuid, name text, email text, locked_until timestamptz)
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select u.id, u.name, u.email, l.locked_until
      from (select weft.require_person() as viewer) p
      cross join weft_auth.account_locks l
      join weft_auth.users u on u.id = l.user_id
     where l.locked_until > pg_catalog.clock_timestamp()
       and weft.grant_covers(
         p.viewer, 'user', 'read', '{name,email,lock}', u.id, weft.person_sites(u.id), u.id
       )
     order by l.locked_until, u.id
  $$;

revoke all on function weft.locked_accounts_for() from public;

-- Inside the admitted call p_call_id of the proven person, whose write
-- weft_auth.bind_audited_write() has bound: under the lock of the team, the
-- person's session still open now, the call pending and theirs, and the
-- registry of the database admitting it again now. The lock of the team keeps
-- the person's roles from changing until the transaction ends. Refuses
-- (42501) anything else.
create function weft.require_person_lockout_call(p_call_id uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.text;
    attempt weft.action_attempts%rowtype;
  begin
    perform weft.lock_team(company);
    person := weft.require_open_session()::pg_catalog.text;
    select a.* into attempt
      from weft.action_attempts a
     where a.id = p_call_id
       and a.company_id = company
       and a.state = 'pending'
       and a.lease_expires_at > pg_catalog.clock_timestamp()
       and a.actor_kind = 'user'
       and a.actor_name = person;
    if not found then
      raise exception 'this change belongs to an admitted call of the proven person'
        using errcode = '42501';
    end if;
    perform weft.audit_admitted(
      attempt.actor_kind, attempt.actor_name, attempt.action_id, attempt.action_version,
      attempt.target_kind, attempt.target_id
    );
  end
  $$;

revoke all on function weft.require_person_lockout_call(uuid) from public;

-- The proven person lifts the lock of `p_user_id` and clears the count, for the
-- call `p_call_id` of core.account.unlocked@2. The call is checked before and
-- again after the wait for the person's row, by the clock of that moment.
-- Returns false, and changes nothing, when the account is not locked.
create function weft.unlock_person_account(p_call_id uuid, p_user_id uuid) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft_auth.bind_audited_write(p_call_id, 'core.account.unlocked', 2, 'user', p_user_id);
    perform weft.require_person_lockout_call(p_call_id);
    perform 1 from weft_auth.users u where u.id = p_user_id for update;
    if not found then
      return false;
    end if;
    perform weft.require_person_lockout_call(p_call_id);
    delete from weft_auth.account_locks l
     where l.user_id = p_user_id and l.locked_until > pg_catalog.clock_timestamp();
    if not found then
      return false;
    end if;
    delete from weft_auth.sign_in_failures f where f.user_id = p_user_id;
    update weft_auth.audited_writes w set effect_made = true where w.call_id = p_call_id;
    return true;
  end
  $$;

revoke all on function weft.unlock_person_account(uuid, uuid) from public;

-- The proven person sets the thresholds, for the call `p_call_id` of
-- core.lockout.settings_changed@2. The call is checked before and again after
-- the wait for the row of the thresholds. Returns the values before the
-- change, for the action's fact. The bounds are the table's constraints.
create function weft.change_person_lockout_settings(
  p_call_id uuid,
  p_max_failures integer,
  p_window_minutes integer,
  p_lock_minutes integer
) returns table (previous_max_failures integer, previous_window_minutes integer,
                previous_lock_minutes integer)
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    previous record;
    written record;
  begin
    perform weft_auth.bind_audited_write(
      p_call_id, 'core.lockout.settings_changed', 2, 'company', weft.current_company_id());
    perform weft.require_person_lockout_call(p_call_id);
    select s.max_failures, s.window_minutes, s.lock_minutes into strict previous
      from weft_auth.lockout_settings s
       for update;
    perform weft.require_person_lockout_call(p_call_id);
    update weft_auth.lockout_settings s
       set max_failures = p_max_failures,
           window_minutes = p_window_minutes,
           lock_minutes = p_lock_minutes,
           updated_at = pg_catalog.now()
    returning s.max_failures, s.window_minutes, s.lock_minutes into strict written;
    -- The body of the call's fact: the values before and after, as read and
    -- written here.
    update weft_auth.audited_writes w
       set effect_made = true,
           effect_body = pg_catalog.jsonb_build_object(
             'before', pg_catalog.jsonb_build_object(
               'maxFailures', previous.max_failures,
               'windowMinutes', previous.window_minutes,
               'lockMinutes', previous.lock_minutes),
             'after', pg_catalog.jsonb_build_object(
               'maxFailures', written.max_failures,
               'windowMinutes', written.window_minutes,
               'lockMinutes', written.lock_minutes))
     where w.call_id = p_call_id;
    return query select previous.max_failures, previous.window_minutes, previous.lock_minutes;
  end
  $$;

revoke all on function weft.change_person_lockout_settings(uuid, integer, integer, integer) from public;

-- The owner of the install code no longer acts through the runtime role.
create or replace function weft.require_company_owner(p_session_token text) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    raise exception 'the owner acts in their own name, with a grant (migration 0012)'
      using errcode = '42501';
  end
  $$;

revoke execute on function weft.unlock_account(uuid, text, uuid) from weft_runtime;
revoke execute on function weft.change_lockout_settings(uuid, text, integer, integer, integer) from weft_runtime;

grant execute on function weft.manages_lockout() to weft_business;
grant execute on function weft.lockout_settings_for() to weft_business;
grant execute on function weft.locked_accounts_for() to weft_business;
grant execute on function weft.unlock_person_account(uuid, uuid) to weft_business;
grant execute on function weft.change_person_lockout_settings(uuid, integer, integer, integer) to weft_business;
