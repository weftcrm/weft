-- SPDX-License-Identifier: AGPL-3.0-only
-- Lockout follow-ups (slice S09, after migration 0009 shipped).
--
-- 1. A write of the lock commits only when the same transaction wrote its
--    call's fact and closed its attempt. Migration 0009 told that apart by the
--    rows' xmin, which is the id of the subtransaction that wrote them: a fact
--    and a close written inside a released savepoint were refused. The receipt
--    now keeps the full id of the top-level transaction (xid8) that bound the
--    write, wrote the fact and closed the attempt, each set by the database
--    itself, and the deferred check compares those with the transaction that
--    commits. A savepoint rolled back takes its marks with it, and a fact
--    another transaction wrote marks nothing (it cannot see the receipt).
-- 2. Binding a write locks the call's attempt by its id and company first, and
--    checks the lease on the locked row by the clock of that moment: an
--    attempt whose lease ran out while the bind waited for its row is refused.
-- 3. weft.record_secret_failure locks the session that sent the wrong secret
--    itself (the session, then the person: the order every step uses), and
--    with both held checks that the session is the person's, open, and in the
--    state its check needs: a recent second factor to change the password,
--    restricted (no second factor yet) to enrol the app.

alter table weft_auth.audited_writes
  add column bound_xact xid8 not null default pg_catalog.pg_current_xact_id(),
  add column fact_xact xid8,
  add column closed_xact xid8;

-- The fact of a call with a receipt: marks the receipt with the top-level
-- transaction that wrote it. Any other fact finds no receipt and marks nothing.
create function weft_auth.mark_audited_fact() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    update weft_auth.audited_writes w
       set fact_xact = pg_catalog.pg_current_xact_id()
     where w.call_id = new.id and w.fact_xact is null;
    return null;
  end
  $$;

revoke all on function weft_auth.mark_audited_fact() from public;

create trigger audit_facts_mark_audited_write
  after insert on weft.audit_facts
  for each row execute function weft_auth.mark_audited_fact();

-- The close of an attempt with a receipt: marks the receipt the same way.
create function weft_auth.mark_audited_close() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    update weft_auth.audited_writes w
       set closed_xact = pg_catalog.pg_current_xact_id()
     where w.call_id = new.id and w.closed_xact is null;
    return null;
  end
  $$;

revoke all on function weft_auth.mark_audited_close() from public;

create trigger action_attempts_mark_audited_write
  after update of state on weft.action_attempts
  for each row
  when (old.state = 'pending' and new.state = 'reconciled')
  execute function weft_auth.mark_audited_close();

-- At commit (or when the check is made immediate): the receipt as it stands now
-- (not as it was inserted) was bound, and its call's "succeeded" fact written
-- and its attempt closed, by this top-level transaction, savepoints included;
-- the fact has the same actor, channel, action and target, and the attempt is
-- closed. Otherwise the transaction does not commit.
create or replace function weft_auth.audited_write_has_fact() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    mine xid8 := pg_catalog.pg_current_xact_id();
  begin
    if not exists (
      select from weft_auth.audited_writes w
       where w.call_id = new.call_id
         and w.bound_xact = mine
         and w.fact_xact = mine
         and w.closed_xact = mine
    ) or not exists (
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
    ) or not exists (
      select from weft.action_attempts a
       where a.id = new.call_id
         and a.company_id = new.company_id
         and a.state = 'reconciled'
    ) then
      raise exception 'a lockout change commits only with the fact of its own call, written and closed in its transaction'
        using errcode = '42501';
    end if;
    return null;
  end
  $$;

-- The xmin comparison of migration 0009 is no longer used.
drop function weft_auth.current_xmin();

-- Binds the write being made to the call `p_call_id`, as in migration 0009,
-- but locks the attempt by its id and company first and only then checks it:
-- pending, of action `p_action_id`@`p_action_version` on the target given, and
-- with a lease that has not run out by the clock of the moment the lock is
-- held. A condition in the locking read itself can be judged before the wait
-- for the row, and a lease can run out during that wait.
create or replace function weft_auth.bind_audited_write(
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
    select a.actor_kind, a.actor_name, a.via, a.state, a.lease_expires_at, a.action_id,
           a.action_version, a.target_kind, a.target_id
      into attempt
      from weft.action_attempts a
     where a.id = p_call_id and a.company_id = company
       for update;
    if p_call_id is null or not found
       or attempt.state <> 'pending'
       or attempt.lease_expires_at is null
       or attempt.lease_expires_at <= pg_catalog.clock_timestamp()
       or attempt.action_id <> p_action_id
       or attempt.action_version <> p_action_version
       or attempt.target_kind <> p_target_kind
       or attempt.target_id is distinct from p_target_id then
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

-- A wrong current password when changing it ('change_password', for the call
-- of core.password.change_refused@1), or a wrong code of the app when
-- enrolling it ('enrolment_code', core.two_factor.enrolment_refused@1), by the
-- person `p_user_id`, the target of the call, from the session with
-- `p_session_token`. The function locks that session, then the person's row,
-- whoever calls it; with both held, and by the clock of that moment, the
-- session must be the person's and open, and have passed the second factor
-- within weft_auth.recent_second_factor() to change the password, or not have
-- passed it yet to enrol the app. Otherwise this raises and nothing is
-- counted.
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
    select s.user_id, s.expires_at, s.second_factor_at into asking
      from weft_auth.sessions s
     where s.token = p_session_token
       for update;
    if not found then
      raise exception 'the session that asked is not open' using errcode = '42501';
    end if;
    perform 1 from weft_auth.users u where u.id = p_user_id for update;
    if not found then
      raise exception 'the person does not exist' using errcode = '22023';
    end if;
    if asking.user_id <> p_user_id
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
