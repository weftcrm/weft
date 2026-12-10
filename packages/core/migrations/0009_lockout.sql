-- SPDX-License-Identifier: AGPL-3.0-only
-- Lockout (slice S09): failed attempts counted per account in PostgreSQL, a lock
-- after too many of them, the owner's unlock and thresholds, and a budget of
-- reset requests per address.
--
-- The window is per event (design §C.6): every failed attempt is one row with
-- the time it happened, and the count is the rows newer than the window. Rows
-- live in the database, so the count is the same for every app process and
-- survives a restart. Every change to a count happens under a row lock (the
-- person's row) or a transaction advisory lock (the address of a reset
-- request), so attempts sent at the same time are counted one after the other.
--
-- Like the rest of weft_auth, these rows are read before any company context
-- exists (sign-in has none yet) and are not business data, so they sit outside
-- the tenant policies. The runtime role reaches them only through the functions
-- below, which the actions of src/core-actions.ts call; it can read the
-- thresholds and who is locked, and nothing else.
--
-- Every function that writes here takes the id of the action call it belongs
-- to (S03), and refuses unless that call is admitted and pending, for the
-- action the function serves and its target, has no fact yet, and has made no
-- write here before: one call, one write. The write is then bound to the call
-- (a receipt in weft_auth.audited_writes, under a lock on the call's attempt):
-- the transaction commits only when this same transaction wrote the call's
-- "succeeded" fact and closed its attempt (a deferred check). So the runtime
-- role cannot count, unlock or change the thresholds outside the action
-- registry, no such change commits without its own fact, and no fact covers
-- two changes.
--
-- Counted rows and verdicts are kept for RETENTION (60 minutes, the longest
-- window an owner can set, and longer than the 30 minutes the worker accepts a
-- reset request), and only the rows inside the current window are counted.
-- Older rows are removed a bounded batch at a time by the next write, for every
-- person and address, so a person or an address that never comes back leaves
-- nothing behind for long.
--
-- What is kept, and what never is:
-- - sign_in_failures holds the person and the time of a failed check, never what
--   was typed.
-- - account_locks holds the person and the lock's times.
-- - reset_request_events holds the SHA-256 of the address, never the address.
-- - The lock notice is a mail effect (migration 0006) with the person's address,
--   as the reset mail is: the worker needs it to send the mail.

-- The thresholds of the lock: one row for the instance, which serves one
-- company. The bounds keep a lock meaningful: an owner cannot turn it off (at
-- most 10 failures, a window of at least 5 minutes, a lock of at least 5
-- minutes) or make it a way to keep someone out for long (at most 60 minutes).
-- budget_since is when the budget of reset requests began (this migration):
-- a reset request queued before it, by S08, has no verdict and is admitted
-- (weft.issue_password_reset, below).
create table weft_auth.lockout_settings (
  id boolean not null default true primary key,
  max_failures integer not null default 5,
  window_minutes integer not null default 15,
  lock_minutes integer not null default 15,
  updated_at timestamptz not null default now(),
  budget_since timestamptz not null default now(),
  constraint lockout_settings_one_row check (id),
  constraint lockout_settings_max_failures check (max_failures between 3 and 10),
  constraint lockout_settings_window_minutes check (window_minutes between 5 and 60),
  constraint lockout_settings_lock_minutes check (lock_minutes between 5 and 60)
);

insert into weft_auth.lockout_settings (id) values (true);

-- One row per failed check of a person's secret: a wrong password at sign-in,
-- a wrong current password when changing it, a wrong code of the app when
-- enrolling it. The count resets when a password opens a session (trigger
-- below), and when a lock is set or lifted.
create table weft_auth.sign_in_failures (
  id bigint generated always as identity primary key,
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  failed_at timestamptz not null default pg_catalog.clock_timestamp(),
  -- Which check failed.
  check_kind text not null,
  constraint sign_in_failures_check_kind check (
    check_kind in ('sign_in_password', 'change_password', 'enrolment_code')
  )
);

create index sign_in_failures_user on weft_auth.sign_in_failures (user_id, failed_at);
create index sign_in_failures_time on weft_auth.sign_in_failures (failed_at);

-- A locked account: no password opens a session until locked_until, and the
-- other counted checks are refused. The owner's unlock removes the row; an
-- expired row no longer locks, and the next lock replaces it. A completed
-- password reset (S08) does not remove it: the lock ends when it expires or
-- when the owner lifts it.
create table weft_auth.account_locks (
  user_id uuid not null primary key references weft_auth.users (id) on delete cascade,
  locked_at timestamptz not null,
  locked_until timestamptz not null,
  constraint account_locks_times check (locked_until > locked_at)
);

-- One row per request for a reset link, by the SHA-256 of the address, and
-- whether it was within the budget. The request does the same work either
-- way and gets the same answer; only the worker reads the verdict
-- (weft.issue_password_reset, below), so neither the answer nor the time of a
-- request tells whether the budget of the address is spent, or whether the
-- address has an account.
create table weft_auth.reset_request_events (
  id bigint generated always as identity primary key,
  email_hash bytea not null,
  requested_at timestamptz not null default pg_catalog.clock_timestamp(),
  -- The outbox row of the request (weft.outbox.id), which its job reads.
  outbox_id uuid not null,
  admitted boolean not null,
  constraint reset_request_events_hash_length check (octet_length(email_hash) = 32),
  constraint reset_request_events_outbox_key unique (outbox_id)
);

create index reset_request_events_hash on weft_auth.reset_request_events (email_hash, requested_at);
create index reset_request_events_time on weft_auth.reset_request_events (requested_at);

-- The writes of this migration's functions, one receipt for each action call:
-- the primary key refuses a second write under the same call. A receipt is
-- kept while its call could still be used, and removed with the old rows
-- (weft_auth.trim_lockout_rows) once its attempt is closed or gone.
create table weft_auth.audited_writes (
  call_id uuid not null primary key,
  company_id uuid not null,
  actor_kind text not null,
  actor_name text not null,
  via text not null,
  action_id text not null,
  action_version integer not null,
  target_kind text not null,
  target_id uuid not null,
  bound_at timestamptz not null default pg_catalog.clock_timestamp()
);

create index audited_writes_time on weft_auth.audited_writes (bound_at);

-- The id of the current transaction as a row's xmin shows it (32 bits), so a
-- check can tell a row this transaction wrote from one another committed.
create function weft_auth.current_xmin() returns text
  language sql
  volatile
  set search_path = ''
  as $$ select (pg_catalog.pg_current_xact_id()::text::bigint % 4294967296)::text $$;

revoke all on function weft_auth.current_xmin() from public;

-- At commit (or when the check is made immediate): this transaction wrote the
-- call's "succeeded" fact, with the same actor, channel, action and target
-- (weft.record_action, under the id of the call), and closed the call's
-- attempt (weft.close_action_attempt, which needs that fact). A fact committed
-- earlier, or an attempt still pending, does not do. Otherwise the transaction
-- does not commit. The company of the transaction is still set when deferred
-- checks run.
create function weft_auth.audited_write_has_fact() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    mine text := weft_auth.current_xmin();
  begin
    if not exists (
      select from weft.audit_facts f
       where f.id = new.call_id
         and f.company_id = new.company_id
         and f.outcome = 'succeeded'
         and f.actor_kind = new.actor_kind
         and f.actor_name = new.actor_name
         and f.via = new.via
         and f.action_id = new.action_id
         and f.action_version = new.action_version
         and f.target_kind = new.target_kind
         and f.target_id = new.target_id
         and f.xmin::text = mine
    ) or not exists (
      select from weft.action_attempts a
       where a.id = new.call_id
         and a.company_id = new.company_id
         and a.state = 'reconciled'
         and a.xmin::text = mine
    ) then
      raise exception 'a lockout change commits only with the fact of its own call, written and closed in its transaction'
        using errcode = '42501';
    end if;
    return null;
  end
  $$;

revoke all on function weft_auth.audited_write_has_fact() from public;

create constraint trigger audited_writes_fact
  after insert on weft_auth.audited_writes
  deferrable initially deferred
  for each row execute function weft_auth.audited_write_has_fact();

-- Binds the write being made to the call `p_call_id`: the call must be an
-- admitted, pending attempt of this company (weft.open_action_attempt, whose
-- lease has not run out), of action `p_action_id`@`p_action_version` on the
-- target given, with no fact yet and no write here before. The attempt's row
-- stays locked until the transaction ends, so no other transaction closes or
-- uses the call meanwhile. Raises otherwise. Not granted: only the functions
-- below call it.
create function weft_auth.bind_audited_write(
  p_call_id uuid,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid
) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    attempt record;
  begin
    select a.actor_kind, a.actor_name, a.via into attempt
      from weft.action_attempts a
     where a.id = p_call_id
       and a.company_id = company
       and a.state = 'pending'
       and a.lease_expires_at > pg_catalog.clock_timestamp()
       and a.action_id = p_action_id
       and a.action_version = p_action_version
       and a.target_kind = p_target_kind
       and a.target_id = p_target_id
       for update;
    if p_call_id is null or not found then
      raise exception 'this change belongs to an admitted call of its action'
        using errcode = '42501';
    end if;
    if exists (select from weft.audit_facts f where f.id = p_call_id)
       or exists (select from weft_auth.audited_writes w where w.call_id = p_call_id) then
      raise exception 'this call is recorded already, or has made its change'
        using errcode = '42501';
    end if;
    insert into weft_auth.audited_writes
      (call_id, company_id, actor_kind, actor_name, via, action_id, action_version,
       target_kind, target_id)
    values (p_call_id, company, attempt.actor_kind, attempt.actor_name, attempt.via,
            p_action_id, p_action_version, p_target_kind, p_target_id);
  end
  $$;

revoke all on function weft_auth.bind_audited_write(uuid, text, integer, text, uuid) from public;

-- How long counted failures and reset verdicts are kept, and how many old rows
-- one write removes. 60 minutes is the longest window (the bound of
-- lockout_settings) and at least the age weft.issue_password_reset accepts.
create function weft_auth.lockout_retention() returns interval
  language sql
  immutable
  set search_path = ''
  as $$ select interval '60 minutes' $$;

revoke all on function weft_auth.lockout_retention() from public;

-- Removes at most 100 failures, 100 reset verdicts and 100 receipts older than
-- the retention, of anyone: the same work for every write. A receipt goes only
-- once its attempt is closed or gone, so its call cannot be used again. Rows
-- are removed only by a write: an install with no sign-in or reset request
-- keeps them until the next one.
create function weft_auth.trim_lockout_rows(p_moment timestamptz) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    delete from weft_auth.sign_in_failures f
     where f.id in (
       select o.id from weft_auth.sign_in_failures o
        where o.failed_at <= p_moment - weft_auth.lockout_retention()
        order by o.failed_at
        limit 100
          for update skip locked);
    delete from weft_auth.reset_request_events e
     where e.id in (
       select o.id from weft_auth.reset_request_events o
        where o.requested_at <= p_moment - weft_auth.lockout_retention()
        order by o.requested_at
        limit 100
          for update skip locked);
    delete from weft_auth.audited_writes w
     where w.call_id in (
       select o.call_id from weft_auth.audited_writes o
        where o.bound_at <= p_moment - weft_auth.lockout_retention()
          and not exists (select from weft.action_attempts a
                           where a.id = o.call_id and a.state = 'pending')
        order by o.bound_at
        limit 100
          for update skip locked);
  end
  $$;

revoke all on function weft_auth.trim_lockout_rows(timestamptz) from public;

-- A password opens no session for a locked account, and a password that opens
-- one resets the count. Sessions that pass the second factor are opened by a
-- step from a session a password opened (migration 0007); they are not
-- refused here. The person's row is locked in share mode, as the check of the
-- credential version does (migration 0008), so a failure that is being counted
-- (weft_auth.count_failure, which locks the row for update) either commits
-- first, and its lock is seen here, or waits for this session. The refusal has
-- its own code, WFL01, which the app answers as it answers a wrong password.
create function weft_auth.sessions_account_lock() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if new.second_factor_at is not null then
      return new;
    end if;
    perform 1 from weft_auth.users u where u.id = new.user_id for share;
    if exists (
      select from weft_auth.account_locks l
       where l.user_id = new.user_id and l.locked_until > pg_catalog.clock_timestamp()
    ) then
      raise exception 'the account is locked after too many failed attempts'
        using errcode = 'WFL01';
    end if;
    delete from weft_auth.sign_in_failures f where f.user_id = new.user_id;
    return new;
  end
  $$;

revoke all on function weft_auth.sessions_account_lock() from public;

create trigger sessions_account_lock
  before insert on weft_auth.sessions
  for each row execute function weft_auth.sessions_account_lock();

-- Counts one failed check of `p_user_id`'s secret. With a null person (an
-- address without an account) it does the same reads and writes for nobody and
-- returns (0, false). The person's row is locked first, so failures of one
-- person, from any session or process, are counted one after the other. While
-- the account is locked nothing is counted (null, true). Otherwise the failure
-- is kept, and the failures inside the window are counted; the one that
-- reaches the threshold locks the account for the lock time, clears the count
-- and writes the mail that tells the person (an external effect, sent by the
-- worker through the allow-list of the mail driver). Returns the count and
-- whether the account is locked now. Not granted: the functions below call it.
create function weft_auth.count_failure(p_user_id uuid, p_check text)
  returns table (failures integer, locked boolean)
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    holder record;
    settings record;
    counted integer;
    moment timestamptz;
  begin
    if p_check is null
       or p_check not in ('sign_in_password', 'change_password', 'enrolment_code') then
      raise exception 'a failure needs the check that failed' using errcode = '22023';
    end if;
    select u.id, u.email into holder from weft_auth.users u where u.id = p_user_id for update;
    -- After the wait for the row: the clock of this moment, not of the start.
    moment := pg_catalog.clock_timestamp();
    perform weft_auth.trim_lockout_rows(moment);
    if exists (
      select from weft_auth.account_locks l
       where l.user_id = p_user_id and l.locked_until > moment
    ) then
      return query select null::integer, true;
      return;
    end if;
    select s.max_failures, s.window_minutes, s.lock_minutes into strict settings
      from weft_auth.lockout_settings s;
    if holder.id is not null then
      insert into weft_auth.sign_in_failures (user_id, failed_at, check_kind)
      values (holder.id, moment, p_check);
    end if;
    select count(*)::integer into counted from weft_auth.sign_in_failures f
     where f.user_id = p_user_id
       and f.failed_at > moment - pg_catalog.make_interval(mins => settings.window_minutes);
    if holder.id is null or counted < settings.max_failures then
      return query select counted, false;
      return;
    end if;
    insert into weft_auth.account_locks (user_id, locked_at, locked_until)
    values (holder.id, moment, moment + pg_catalog.make_interval(mins => settings.lock_minutes))
    on conflict (user_id) do update
      set locked_at = excluded.locked_at, locked_until = excluded.locked_until;
    delete from weft_auth.sign_in_failures f where f.user_id = holder.id;
    perform weft.append_effect(
      'mail.account_locked.' || pg_catalog.gen_random_uuid()::text,
      pg_catalog.jsonb_build_object(
        'kind', 'mail', 'template', 'account_locked', 'to', holder.email,
        'minutes', settings.lock_minutes));
    return query select counted, true;
  end
  $$;

revoke all on function weft_auth.count_failure(uuid, text) from public;

-- A wrong password at sign-in for the address with SHA-256 `p_email_hash`, for
-- the call `p_call_id` of core.sign_in.password_refused@1 (target: the
-- company). `p_user_id` and `p_credential_version` are the person with a
-- password and the generation of their credentials that the sign-in read for
-- that address before the password was checked, or both null when it read
-- none. The person's row is locked first; the failure is counted for them only
-- while they still have that address, that generation and a password, and
-- otherwise, or with no person, for nobody (weft_auth.count_failure): a sign-in
-- that overlapped a new account, a change of address or a new password counts
-- against no one. Every address does the same statements.
create function weft.record_sign_in_failure(
  p_call_id uuid,
  p_email_hash bytea,
  p_user_id uuid,
  p_credential_version integer
) returns table (failures integer, locked boolean)
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    person uuid;
  begin
    perform weft_auth.bind_audited_write(
      p_call_id, 'core.sign_in.password_refused', 1, 'company', weft.current_company_id());
    if p_email_hash is null or octet_length(p_email_hash) <> 32
       or (p_user_id is null) <> (p_credential_version is null) then
      raise exception 'a failed sign-in needs the hash of an address, and the person read for it or none'
        using errcode = '22023';
    end if;
    perform 1 from weft_auth.users u where u.id = p_user_id for update;
    select u.id into person
      from weft_auth.users u
     where u.id = p_user_id
       and u.credential_version = p_credential_version
       and pg_catalog.sha256(pg_catalog.convert_to(u.email, 'UTF8')) = p_email_hash
       and exists (select from weft_auth.accounts a
                    where a.user_id = u.id and a.provider_id = 'credential');
    return query select c.failures, c.locked
                   from weft_auth.count_failure(person, 'sign_in_password') c;
  end
  $$;

revoke all on function weft.record_sign_in_failure(uuid, bytea, uuid, integer) from public;
grant execute on function weft.record_sign_in_failure(uuid, bytea, uuid, integer) to weft_runtime;

-- How recently a session must have passed the second factor for the person to
-- change the password from it (P2 condition 7): RECENT_SECOND_FACTOR_MINUTES
-- of src/core-actions.ts, which a test keeps equal.
create function weft_auth.recent_second_factor() returns interval
  language sql
  immutable
  set search_path = ''
  as $$ select interval '15 minutes' $$;

revoke all on function weft_auth.recent_second_factor() from public;

-- A wrong current password when changing it ('change_password', for the call
-- of core.password.change_refused@1), or a wrong code of the app when
-- enrolling it ('enrolment_code', core.two_factor.enrolment_refused@1), by the
-- person `p_user_id`, the target of the call, from the session with
-- `p_session_token`. With the person's row locked, and by the clock of that
-- moment, the session must still be the person's and open, and, for a change
-- of password, have passed the second factor within
-- weft_auth.recent_second_factor(); otherwise this raises and nothing is
-- counted.
create function weft.record_secret_failure(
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
    perform 1 from weft_auth.users u where u.id = p_user_id for update;
    if not found then
      raise exception 'the person does not exist' using errcode = '22023';
    end if;
    if not exists (
      select from weft_auth.sessions s
       where s.token = p_session_token and s.user_id = p_user_id
         and s.expires_at > pg_catalog.clock_timestamp()
         and (p_check <> 'change_password'
              or s.second_factor_at > pg_catalog.clock_timestamp()
                                        - weft_auth.recent_second_factor())
    ) then
      raise exception 'the session that asked is not open, or not recent enough'
        using errcode = '42501';
    end if;
    return query select c.failures, c.locked from weft_auth.count_failure(p_user_id, p_check) c;
  end
  $$;

revoke all on function weft.record_secret_failure(uuid, uuid, text, text) from public;
grant execute on function weft.record_secret_failure(uuid, uuid, text, text) to weft_runtime;

-- The company's owner, when `p_session_token` is an open session of theirs that
-- passed the second factor; otherwise raises. Until roles arrive (S10) the
-- owner is the person the install code created (migration 0005). The session
-- is locked in share mode, so a sign-out of it waits for the caller's
-- transaction.
create function weft.require_company_owner(p_session_token text) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    found_owner uuid;
  begin
    perform weft.require_company();
    select s.user_id into found_owner
      from weft_auth.sessions s
      join weft_auth.users u on u.id = s.user_id and u.two_factor_enabled
      join weft.install_codes c
        on c.owner_user_id = s.user_id and c.used_at is not null
       and c.company_id = weft.current_company_id()
     where p_session_token is not null and s.token = p_session_token
       and s.second_factor_at is not null
       and s.expires_at > pg_catalog.clock_timestamp()
       for share of s;
    if found_owner is null then
      raise exception 'only the owner, signed in with the second factor, may do this'
        using errcode = '42501';
    end if;
    return found_owner;
  end
  $$;

revoke all on function weft.require_company_owner(text) from public;

-- The owner lifts the lock of `p_user_id` and clears the count, for the call
-- `p_call_id` of core.account.unlocked@1. The owner's session is checked
-- before and again after the wait for the person's row, by the clock of that
-- moment. Returns false, and changes nothing, when the account is not locked.
create function weft.unlock_account(p_call_id uuid, p_session_token text, p_user_id uuid)
  returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft_auth.bind_audited_write(p_call_id, 'core.account.unlocked', 1, 'user', p_user_id);
    perform weft.require_company_owner(p_session_token);
    perform 1 from weft_auth.users u where u.id = p_user_id for update;
    if not found then
      return false;
    end if;
    perform weft.require_company_owner(p_session_token);
    delete from weft_auth.account_locks l
     where l.user_id = p_user_id and l.locked_until > pg_catalog.clock_timestamp();
    if not found then
      return false;
    end if;
    delete from weft_auth.sign_in_failures f where f.user_id = p_user_id;
    return true;
  end
  $$;

revoke all on function weft.unlock_account(uuid, text, uuid) from public;
grant execute on function weft.unlock_account(uuid, text, uuid) to weft_runtime;

-- The owner sets the thresholds, for the call `p_call_id` of
-- core.lockout.settings_changed@1. The owner's session is checked before and
-- again after the wait for the row of the thresholds. Returns the values before
-- the change, for the action's fact. The bounds are the table's constraints.
create function weft.change_lockout_settings(
  p_call_id uuid,
  p_session_token text,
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
  begin
    perform weft_auth.bind_audited_write(
      p_call_id, 'core.lockout.settings_changed', 1, 'company', weft.current_company_id());
    perform weft.require_company_owner(p_session_token);
    select s.max_failures, s.window_minutes, s.lock_minutes into strict previous
      from weft_auth.lockout_settings s
       for update;
    perform weft.require_company_owner(p_session_token);
    update weft_auth.lockout_settings s
       set max_failures = p_max_failures,
           window_minutes = p_window_minutes,
           lock_minutes = p_lock_minutes,
           updated_at = pg_catalog.now();
    return query select previous.max_failures, previous.window_minutes, previous.lock_minutes;
  end
  $$;

revoke all on function weft.change_lockout_settings(uuid, text, integer, integer, integer) from public;
grant execute on function weft.change_lockout_settings(uuid, text, integer, integer, integer) to weft_runtime;

-- Queues a request for a reset link for the address with SHA-256 `p_email_hash`,
-- for the call `p_call_id` of core.password_reset.requested@2, and counts it
-- against the address's budget: at most max_failures admitted requests in the
-- window (the thresholds of the lock). A request over budget is queued all the
-- same, with its verdict kept for the worker, so it does the same work and gets
-- the same answer as one within budget. Requests for one address are counted
-- one after the other, under a transaction advisory lock keyed by the address
-- hash: no person's row is read, so the address need not have an account.
-- Returns the id of the outbox row.
create function weft.request_password_reset(
  p_call_id uuid,
  p_email_hash bytea,
  p_locale text,
  p_link text
) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    settings record;
    moment timestamptz;
    admitted_count integer;
    queued uuid;
  begin
    perform weft_auth.bind_audited_write(
      p_call_id, 'core.password_reset.requested', 2, 'company', weft.current_company_id());
    if p_email_hash is null or octet_length(p_email_hash) <> 32 then
      raise exception 'a reset request needs the hash of an address' using errcode = '22023';
    end if;
    -- The two-key form of the advisory lock, so it never meets the one-key locks
    -- of the migration runner. A shared key between two addresses only makes
    -- them wait for each other.
    perform pg_catalog.pg_advisory_xact_lock(
      1464158804,
      ('x' || pg_catalog.encode(pg_catalog.substr(p_email_hash, 1, 4), 'hex'))::bit(32)::integer);
    moment := pg_catalog.clock_timestamp();
    perform weft_auth.trim_lockout_rows(moment);
    select s.max_failures, s.window_minutes into strict settings
      from weft_auth.lockout_settings s;
    select count(*)::integer into admitted_count from weft_auth.reset_request_events e
     where e.email_hash = p_email_hash and e.admitted
       and e.requested_at > moment - pg_catalog.make_interval(mins => settings.window_minutes);
    queued := weft.append_outbox(
      'core.password_reset.requested',
      pg_catalog.jsonb_build_object(
        'email_hash', pg_catalog.encode(p_email_hash, 'hex'), 'locale', p_locale, 'link', p_link));
    insert into weft_auth.reset_request_events (email_hash, requested_at, outbox_id, admitted)
    values (p_email_hash, moment, queued, admitted_count < settings.max_failures);
    return queued;
  end
  $$;

revoke all on function weft.request_password_reset(uuid, bytea, text, text) from public;
grant execute on function weft.request_password_reset(uuid, bytea, text, text) to weft_runtime;

-- weft.issue_password_reset (migration 0008), now also refusing a request that
-- was not admitted within its address's budget, or that was queued after the
-- budget began (lockout_settings.budget_since) another way than through
-- weft.request_password_reset (an outbox row written so has no verdict). A
-- request queued before the budget began (by S08, before this migration) has
-- no verdict and is admitted. The age limit is at most the retention of the
-- verdicts, so a verdict the worker may still need is never removed. Everything
-- else is as in migration 0008.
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
    select u.id, u.email, u.credential_version, u.credentials_since into holder
      from weft_auth.users u
     where pg_catalog.sha256(pg_catalog.convert_to(u.email, 'UTF8')) = hashed
       and exists (select from weft_auth.accounts a
                    where a.user_id = u.id and a.provider_id = 'credential'
                      and a.created_at <= request.requested_at)
       for update of u;
    if not found or holder.credentials_since > request.requested_at then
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

-- The runtime role reads the thresholds (the settings page and the counted
-- checks show them) and who is locked (sign-in refuses a locked account before
-- the database must). Every change goes through the functions above.
grant select on weft_auth.lockout_settings to weft_runtime;
grant select on weft_auth.account_locks to weft_runtime;

-- The actions of this slice. A counted failure keeps a body only when it is the
-- one that locks the account ({"locked": true}); a change of the thresholds
-- keeps the values before and after. No body holds an address, a password or a
-- code. The owner's actions are carried out by the settings of Weft for the
-- owner, whose open session each one checks (weft.require_company_owner). A
-- failed sign-in targets the company: it is recorded for every address, with
-- or without an account, and the fact names no one.
--
-- core.password_reset.requested@2 is the request of S08 counted against the
-- address's budget (weft.request_password_reset). @1 keeps its meaning (a
-- request queued with no budget) for the facts that name it; the app no longer
-- calls it, and a request queued by it after this migration has no verdict, so
-- its job issues no link. Deploying this migration stops the app first: an S08
-- process left running would queue requests that issue nothing.
insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days)
values
  ('core.sign_in.password_refused', 1, 'company', '{sign_in}', 365),
  ('core.password.change_refused', 1, 'user', '{sign_in}', 365),
  ('core.password.changed', 1, 'user', '{sign_in}', null),
  ('core.two_factor.enrolment_refused', 1, 'user', '{sign_in}', 365),
  ('core.account.unlocked', 1, 'user', '{owner_settings}', null),
  ('core.lockout.settings_changed', 1, 'company', '{owner_settings}', 365),
  ('core.password_reset.requested', 2, 'company', '{sign_in}', null);
