-- SPDX-License-Identifier: AGPL-3.0-only
-- Jobs, events and effects (slice S04).
--
-- An allowed action writes a pending attempt, and commits it, before its effect.
-- The attempt names the call the audit writer would record. If the process dies,
-- or recovery of a failed call runs out of attempts, reconciliation writes exactly
-- one failed fact through weft.record_action() (which keeps a fact already stored)
-- and marks the attempt reconciled. A lease stops that from happening while the
-- effect is still open. The jobs role reconciles only an expired lease, on its
-- next pass. The runtime role can reconcile one call by id, which is how the
-- process that gave up closes it without waiting to restart.
--
-- Work the app asks for is a row in the outbox, written in the app's transaction.
-- The worker turns undispatched rows into jobs, claims one with FOR UPDATE SKIP
-- LOCKED and a persisted lease, and commits that claim before the handler runs.
-- The finish names the attempt count of that claim, so an earlier claim of the
-- same owner cannot finish a later one. A lease of 0 seconds cannot be finished;
-- the next pass sweeps it. After 5 claims a job is dead and is not claimed
-- again. Schedules fire into the same outbox: a poll that is only a little late
-- is on time (the grace), and a real miss either runs once or is skipped, per
-- schedule, then jumps in one step to the first slot after the captured clock.
-- The time zone is stored; folding it across a daylight-saving change belongs
-- to S18.
--
-- An external effect is inserted once, under its effect key. Its own committed
-- transaction marks it sending, with a lease, a claim token and the same key as
-- the provider idempotency key, before any guard or provider call. The delivery
-- session then locks that effect at session scope. The sweeper takes the same
-- lock and skips a row it cannot lock, so it cannot mark the row unknown while
-- the delivery session lives. The sweeper also needs an expired lease, and the
-- provider is entered only after the locked session read the time left on an
-- unexpired lease (hold_effect) and before that time has run out: so the row
-- cannot be unknown when the provider starts, even when the lock ends with its
-- session. sent and failed are written after that call, on that session.
-- failed means the provider proved that nothing left. A throw while the
-- database is reachable marks the row unknown. A sending row whose lease
-- expired, and whose lock is free, becomes unknown, never pending, and unknown
-- is never claimed again.
-- Resolving unknown with the provider is not this slice.
--
-- No runtime role holds a privilege on these tables. Every function below runs
-- as the owner, which forced row-level security still binds, so it sees and
-- writes only the company of the transaction. The search_path is empty.

-- Events the app committed. The worker copies each one into a job once.
create table weft.outbox (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  kind text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  dispatched_at timestamptz,
  constraint outbox_company_id_id_key unique (company_id, id),
  constraint outbox_kind check (
    kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' and length(kind) <= 120
  ),
  constraint outbox_payload check (jsonb_typeof(payload) = 'object')
);

create index outbox_pending on weft.outbox (company_id, created_at, id) where dispatched_at is null;

alter table weft.outbox enable row level security;
alter table weft.outbox force row level security;

create policy outbox_tenant on weft.outbox
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Work to do. A lease is the only claim: the owner and the expiry are stored,
-- so another process can see that the work is taken, and can take it back once
-- the lease has expired.
create table weft.jobs (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  kind text not null,
  payload jsonb not null,
  state text not null,
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  outbox_id uuid,
  last_error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint jobs_company_id_id_key unique (company_id, id),
  constraint jobs_outbox foreign key (company_id, outbox_id)
    references weft.outbox (company_id, id),
  constraint jobs_kind check (
    kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' and length(kind) <= 120
  ),
  constraint jobs_payload check (jsonb_typeof(payload) = 'object'),
  constraint jobs_state check (state in ('queued', 'leased', 'succeeded', 'failed', 'dead')),
  constraint jobs_attempts check (attempts >= 0),
  constraint jobs_lease check (
    (state = 'leased') = (lease_owner is not null and lease_expires_at is not null)
  ),
  constraint jobs_owner check (
    lease_owner is null or lease_owner ~ '^[A-Za-z0-9_.:-]{1,80}$'
  ),
  constraint jobs_finished check (
    (state in ('succeeded', 'failed', 'dead')) = (finished_at is not null)
  ),
  constraint jobs_error check (
    (state = 'failed') = (last_error is not null)
    and (last_error is null or char_length(last_error) between 1 and 500)
  )
);

-- One job per outbox row.
create unique index jobs_one_outbox on weft.jobs (company_id, outbox_id) where outbox_id is not null;
create index jobs_queued on weft.jobs (company_id, available_at, id) where state = 'queued';
create index jobs_leased on weft.jobs (company_id, lease_expires_at) where state = 'leased';

alter table weft.jobs enable row level security;
alter table weft.jobs force row level security;

create policy jobs_tenant on weft.jobs
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- When a job of kind core.ping should run again. One row per job, so finishing
-- twice cannot record two pings.
create table weft.pings (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  job_id uuid not null,
  created_at timestamptz not null default now(),
  constraint pings_company_id_id_key unique (company_id, id),
  constraint pings_one_job unique (company_id, job_id),
  constraint pings_job foreign key (company_id, job_id) references weft.jobs (company_id, id)
);

alter table weft.pings enable row level security;
alter table weft.pings force row level security;

create policy pings_tenant on weft.pings
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- A schedule fires into the outbox. tz is the IANA name to use later; this slice
-- fires on absolute timestamps and does not fold local time across a daylight
-- saving change (S18). interval_seconds null fires once.
create table weft.schedules (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  kind text not null,
  payload jsonb not null,
  tz text not null default 'UTC',
  misfire_policy text not null default 'run_once_on_resume',
  state text not null default 'active',
  next_run_at timestamptz not null,
  interval_seconds integer,
  created_at timestamptz not null default now(),
  constraint schedules_company_id_id_key unique (company_id, id),
  constraint schedules_kind check (
    kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' and length(kind) <= 120
  ),
  constraint schedules_payload check (jsonb_typeof(payload) = 'object'),
  constraint schedules_tz check (char_length(btrim(tz)) between 1 and 80 and tz = btrim(tz)),
  constraint schedules_misfire check (misfire_policy in ('run_once_on_resume', 'skip')),
  constraint schedules_state check (state in ('active', 'paused', 'done')),
  constraint schedules_interval check (
    interval_seconds is null or interval_seconds between 1 and 31622400
  )
);

create index schedules_due on weft.schedules (company_id, next_run_at) where state = 'active';

alter table weft.schedules enable row level security;
alter table weft.schedules force row level security;

create policy schedules_tenant on weft.schedules
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- A call to a provider. effect_key is unique per company, so the same effect is
-- not inserted twice. sending is committed before the call. unknown is terminal
-- for this slice: nothing here sets it back to pending.
create table weft.external_effects (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  effect_key text not null,
  state text not null,
  payload jsonb not null,
  lease_owner text,
  lease_expires_at timestamptz,
  -- The claim that may call the provider. A later claim, or a sweep to unknown,
  -- replaces it, so a stale caller cannot finish or start the call.
  claim_token uuid,
  idempotency_key text not null,
  provider_message_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint effects_company_id_id_key unique (company_id, id),
  constraint effects_key unique (company_id, effect_key),
  constraint effects_key_text check (
    char_length(effect_key) between 1 and 200 and effect_key = btrim(effect_key)
  ),
  constraint effects_payload check (jsonb_typeof(payload) = 'object'),
  constraint effects_state check (state in ('pending', 'sending', 'sent', 'failed', 'unknown')),
  constraint effects_lease check (
    (state = 'sending') = (
      lease_owner is not null and lease_expires_at is not null and claim_token is not null
    )
  ),
  constraint effects_owner check (
    lease_owner is null or lease_owner ~ '^[A-Za-z0-9_.:-]{1,80}$'
  ),
  constraint effects_idempotency check (
    char_length(idempotency_key) between 1 and 200
  ),
  constraint effects_message check (
    (state = 'sent') = (provider_message_id is not null and provider_message_id <> '')
    and (provider_message_id is null or char_length(provider_message_id) <= 200)
  )
);

create index effects_pending on weft.external_effects (company_id, created_at, id)
  where state = 'pending';
create index effects_sending on weft.external_effects (company_id, lease_expires_at)
  where state = 'sending';

alter table weft.external_effects enable row level security;
alter table weft.external_effects force row level security;

create policy effects_tenant on weft.external_effects
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- One pending record per allowed call, committed before the effect. id is the
-- call id. Reconciled means a terminal fact now covers the call.
create table weft.action_attempts (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  actor_kind text not null,
  actor_name text not null,
  via text not null,
  action_id text not null,
  action_version integer not null,
  target_kind text not null,
  target_id uuid not null,
  state text not null,
  lease_owner text,
  lease_expires_at timestamptz,
  created_at timestamptz not null default now(),
  constraint attempts_company_id_id_key unique (company_id, id),
  constraint attempts_actor check (
    actor_kind = 'system' and actor_name ~ '^[a-z][a-z0-9_]{0,62}$'
  ),
  constraint attempts_via check (via in ('cli', 'web')),
  constraint attempts_action check (
    action_id ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
    and length(action_id) <= 120
    and action_version between 1 and 2147483647
  ),
  constraint attempts_target check (
    target_kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$' and length(target_kind) <= 120
  ),
  constraint attempts_state check (state in ('pending', 'reconciled')),
  constraint attempts_lease check (
    (state = 'pending') = (lease_owner is not null and lease_expires_at is not null)
  ),
  constraint attempts_owner check (
    lease_owner is null or lease_owner ~ '^[A-Za-z0-9_.:-]{1,80}$'
  )
);

create index attempts_pending on weft.action_attempts (company_id, lease_expires_at)
  where state = 'pending';

alter table weft.action_attempts enable row level security;
alter table weft.action_attempts force row level security;

create policy attempts_tenant on weft.action_attempts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- The company of the transaction, or a refusal. Every function below starts here.
create function weft.require_company() returns uuid
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.current_company_id();
  begin
    if company is null then
      raise exception 'the transaction has no company' using errcode = '42501';
    end if;
    return company;
  end
  $$;

revoke all on function weft.require_company() from public;

create function weft.require_owner(p_owner text) returns void
  language plpgsql
  immutable
  security definer
  set search_path = ''
  as $$
  begin
    if p_owner is null or p_owner !~ '^[A-Za-z0-9_.:-]{1,80}$' then
      raise exception 'the lease owner is not a process name' using errcode = '22023';
    end if;
  end
  $$;

revoke all on function weft.require_owner(text) from public;

create function weft.require_lease_seconds(p_lease_seconds integer) returns void
  language plpgsql
  immutable
  security definer
  set search_path = ''
  as $$
  begin
    if p_lease_seconds is null or p_lease_seconds < 0 or p_lease_seconds > 3600 then
      raise exception 'the lease must be from 0 to 3600 seconds' using errcode = '22023';
    end if;
  end
  $$;

revoke all on function weft.require_lease_seconds(integer) from public;

-- Commits nothing by itself: the caller commits the transaction. The registry
-- calls it only after weft.admit_action() in that same transaction. It asks the
-- registry of the database again, so a direct call cannot record a call that
-- would not be admitted.
create function weft.open_action_attempt(
  p_call_id uuid,
  p_actor_kind text,
  p_actor_name text,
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
  declare
    company pg_catalog.uuid := weft.require_company();
  begin
    perform weft.require_owner(p_owner);
    perform weft.require_lease_seconds(p_lease_seconds);
    if p_call_id is null or p_via is null or p_via not in ('cli', 'web') then
      raise exception 'an attempt needs the id of its call and a via of cli or web'
        using errcode = '22023';
    end if;
    perform weft.audit_admitted(
      p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
    );
    insert into weft.action_attempts (
      company_id, id, actor_kind, actor_name, via, action_id, action_version,
      target_kind, target_id, state, lease_owner, lease_expires_at
    ) values (
      company, p_call_id, p_actor_kind, p_actor_name, p_via, p_action_id, p_action_version,
      p_target_kind, p_target_id, 'pending', p_owner,
      pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds)
    );
  end
  $$;

revoke all on function weft.open_action_attempt(uuid, text, text, text, text, integer, text, uuid, text, integer) from public;
grant execute on function weft.open_action_attempt(uuid, text, text, text, text, integer, text, uuid, text, integer) to weft_runtime;

-- Extends the lease of a pending attempt. False when the attempt was already
-- reconciled: the caller must not run the effect.
create function weft.touch_action_attempt(p_call_id uuid, p_lease_seconds integer) returns boolean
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

revoke all on function weft.touch_action_attempt(uuid, integer) from public;
grant execute on function weft.touch_action_attempt(uuid, integer) to weft_runtime;

-- Marks the attempt reconciled only when its matching terminal fact exists.
-- Without that fact the row stays pending and the call raises 42501.
create function weft.close_action_attempt(p_call_id uuid) returns void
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

revoke all on function weft.close_action_attempt(uuid) from public;
grant execute on function weft.close_action_attempt(uuid) to weft_runtime;

-- Writes the failed fact of one pending attempt, or returns the fact already
-- stored, then marks the attempt reconciled. When p_ignore_lease is false, an
-- unexpired lease is left alone and the function returns null: the effect may
-- still be running. It runs as the owner and calls the audit writer, so the
-- jobs role never receives weft.record_action().
create function weft.reconcile_attempt_row(p_call_id uuid, p_ignore_lease boolean) returns text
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
    recorded := weft.record_action(
      attempt.id, 'failed', attempt.actor_kind, attempt.actor_name, attempt.via,
      attempt.action_id, attempt.action_version, attempt.target_kind, attempt.target_id,
      null
    );
    perform weft.close_action_attempt(p_call_id);
    return recorded;
  end
  $$;

revoke all on function weft.reconcile_attempt_row(uuid, boolean) from public;

-- The process that gave up: ignores the lease. Granted only to the runtime role,
-- so the worker cannot fail an attempt whose lease is still held.
create function weft.reconcile_action_attempt(p_call_id uuid) returns text
  language sql
  volatile
  security definer
  set search_path = ''
  as $$
    select weft.reconcile_attempt_row(p_call_id, true)
  $$;

revoke all on function weft.reconcile_action_attempt(uuid) from public;
grant execute on function weft.reconcile_action_attempt(uuid) to weft_runtime;

-- Expired pending attempts only, up to 100, skipping rows another worker holds.
create function weft.reconcile_expired_attempts() returns integer
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    picked pg_catalog.uuid;
    recorded pg_catalog.text;
    reconciled integer := 0;
  begin
    perform weft.require_company();
    for picked in
      select a.id from weft.action_attempts a
       where a.state = 'pending' and a.lease_expires_at <= pg_catalog.clock_timestamp()
       order by a.lease_expires_at, a.id
       for update skip locked
       limit 100
    loop
      recorded := weft.reconcile_attempt_row(picked, false);
      if recorded is not null then
        reconciled := reconciled + 1;
      end if;
    end loop;
    return reconciled;
  end
  $$;

revoke all on function weft.reconcile_expired_attempts() from public;
grant execute on function weft.reconcile_expired_attempts() to weft_jobs;

create function weft.append_outbox(p_kind text, p_payload jsonb) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    created pg_catalog.uuid;
  begin
    if p_kind is null or p_kind !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' or length(p_kind) > 120
       or p_payload is null or pg_catalog.jsonb_typeof(p_payload) <> 'object' then
      raise exception 'an outbox row needs a kind and an object payload' using errcode = '22023';
    end if;
    insert into weft.outbox (company_id, kind, payload)
    values (company, p_kind, p_payload)
    returning id into created;
    return created;
  end
  $$;

revoke all on function weft.append_outbox(text, jsonb) from public;
grant execute on function weft.append_outbox(text, jsonb) to weft_runtime;

-- Inserts the effect once. A second call with the same key returns the existing
-- id and does not change its state.
create function weft.append_effect(p_effect_key text, p_payload jsonb) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    created pg_catalog.uuid;
  begin
    if p_effect_key is null or char_length(p_effect_key) < 1 or char_length(p_effect_key) > 200
       or p_effect_key <> pg_catalog.btrim(p_effect_key)
       or p_payload is null or pg_catalog.jsonb_typeof(p_payload) <> 'object' then
      raise exception 'an effect needs a key and an object payload' using errcode = '22023';
    end if;
    insert into weft.external_effects (
      company_id, effect_key, state, payload, idempotency_key
    ) values (
      company, p_effect_key, 'pending', p_payload, p_effect_key
    )
    on conflict (company_id, effect_key) do nothing
    returning id into created;
    if created is null then
      select e.id into created from weft.external_effects e where e.effect_key = p_effect_key;
    end if;
    return created;
  end
  $$;

revoke all on function weft.append_effect(text, jsonb) from public;
grant execute on function weft.append_effect(text, jsonb) to weft_runtime;

create function weft.dispatch_outbox(p_limit integer) returns integer
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    dispatched integer;
  begin
    if p_limit is null or p_limit < 1 or p_limit > 100 then
      raise exception 'the dispatch limit must be from 1 to 100' using errcode = '22023';
    end if;
    with pending as (
      select o.id, o.kind, o.payload from weft.outbox o
       where o.dispatched_at is null
       order by o.created_at, o.id
       for update skip locked
       limit p_limit
    ), inserted as (
      insert into weft.jobs (company_id, kind, payload, state, outbox_id, available_at)
      select company, p.kind, p.payload, 'queued', p.id, pg_catalog.clock_timestamp()
        from pending p
      returning outbox_id
    ), marked as (
      update weft.outbox o
         set dispatched_at = pg_catalog.clock_timestamp()
        from inserted i
       where o.id = i.outbox_id
      returning o.id
    )
    select count(*)::integer into dispatched from marked;
    return dispatched;
  end
  $$;

revoke all on function weft.dispatch_outbox(integer) from public;
grant execute on function weft.dispatch_outbox(integer) to weft_jobs;

create function weft.claim_job(p_owner text, p_lease_seconds integer) returns setof weft.jobs
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    perform weft.require_lease_seconds(p_lease_seconds);
    return query
    with picked as (
      select q.id from weft.jobs q
       where q.state = 'queued' and q.available_at <= pg_catalog.clock_timestamp()
       order by q.available_at, q.id
       for update skip locked
       limit 1
    )
    update weft.jobs j
       set state = 'leased',
           lease_owner = p_owner,
           lease_expires_at =
             pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds),
           attempts = j.attempts + 1
      from picked
     where j.id = picked.id
    returning j.*;
  end
  $$;

revoke all on function weft.claim_job(text, integer) from public;
grant execute on function weft.claim_job(text, integer) to weft_jobs;

-- True only for this claim: the same owner, the attempt count that claim stored,
-- and a lease that is still in the future. A later claim of the same owner has a
-- higher attempt count, so the earlier claim cannot finish it. A lease of 0
-- seconds is already expired, so it cannot be finished: the next pass sweeps it.
create function weft.finish_job(
  p_id uuid,
  p_owner text,
  p_attempt integer,
  p_state text,
  p_error text
) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    if p_attempt is null or p_attempt < 1 then
      raise exception 'a job finish names the claim that holds it' using errcode = '22023';
    end if;
    if p_state is null or p_state not in ('succeeded', 'failed') then
      raise exception 'a job finishes as succeeded or failed' using errcode = '22023';
    end if;
    if p_state = 'succeeded' and p_error is not null then
      raise exception 'a succeeded job has no error' using errcode = '22023';
    end if;
    if p_state = 'failed' and (
      p_error is null or pg_catalog.btrim(p_error) = '' or pg_catalog.char_length(p_error) > 500
    ) then
      raise exception 'a failed job names an error' using errcode = '22023';
    end if;
    update weft.jobs
       set state = p_state,
           last_error = p_error,
           lease_owner = null,
           lease_expires_at = null,
           finished_at = pg_catalog.clock_timestamp()
     where id = p_id
       and state = 'leased'
       and lease_owner = p_owner
       and attempts = p_attempt
       and lease_expires_at > pg_catalog.clock_timestamp();
    return found;
  end
  $$;

revoke all on function weft.finish_job(uuid, text, integer, text, text) from public;
grant execute on function weft.finish_job(uuid, text, integer, text, text) to weft_jobs;

-- Expired leases: dead after 5 claims, otherwise queued again after the backoff.
create function weft.sweep_jobs(p_backoff interval) returns integer
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    swept integer;
  begin
    perform weft.require_company();
    if p_backoff is null or p_backoff < interval '0 seconds' or p_backoff > interval '1 day' then
      raise exception 'the backoff must be from 0 seconds to 1 day' using errcode = '22023';
    end if;
    with picked as (
      select q.id from weft.jobs q
       where q.state = 'leased' and q.lease_expires_at <= pg_catalog.clock_timestamp()
       order by q.lease_expires_at, q.id
       for update skip locked
       limit 100
    ), updated as (
      update weft.jobs j
         set state = case when j.attempts >= 5 then 'dead' else 'queued' end,
             available_at = case
               when j.attempts >= 5 then j.available_at
               else pg_catalog.clock_timestamp()
                 + (case when j.attempts > 8 then 8 else j.attempts end) * p_backoff
             end,
             lease_owner = null,
             lease_expires_at = null,
             finished_at = case
               when j.attempts >= 5 then pg_catalog.clock_timestamp()
               else null
             end
        from picked
       where j.id = picked.id
      returning j.id
    )
    select count(*)::integer into swept from updated;
    return swept;
  end
  $$;

revoke all on function weft.sweep_jobs(interval) from public;
grant execute on function weft.sweep_jobs(interval) to weft_jobs;

-- One ping per succeeded core.ping job. A second call does nothing.
create function weft.record_ping(p_job_id uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
  begin
    insert into weft.pings (company_id, job_id)
    select company, j.id from weft.jobs j
     where j.id = p_job_id and j.kind = 'core.ping' and j.state = 'succeeded'
    on conflict (company_id, job_id) do nothing;
  end
  $$;

revoke all on function weft.record_ping(uuid) from public;
grant execute on function weft.record_ping(uuid) to weft_jobs;

create function weft.latest_ping() returns timestamptz
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select pg_catalog.max(p.created_at) from weft.pings p
  $$;

revoke all on function weft.latest_ping() from public;
grant execute on function weft.latest_ping() to weft_runtime;

-- pending becomes sending, in the caller's transaction, which must commit
-- before the provider is called.
create function weft.claim_effect(p_owner text, p_lease_seconds integer)
  returns setof weft.external_effects
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    perform weft.require_lease_seconds(p_lease_seconds);
    return query
    with picked as (
      select e.id from weft.external_effects e
       where e.state = 'pending'
       order by e.created_at, e.id
       for update skip locked
       limit 1
    )
    update weft.external_effects x
       set state = 'sending',
           lease_owner = p_owner,
           lease_expires_at =
             pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds),
           claim_token = pg_catalog.gen_random_uuid(),
           updated_at = pg_catalog.clock_timestamp()
      from picked
     where x.id = picked.id
    returning x.*;
  end
  $$;

revoke all on function weft.claim_effect(text, integer) from public;
grant execute on function weft.claim_effect(text, integer) to weft_jobs;

-- sent needs the provider's message id. failed means nothing left. Zero rows
-- when this claim no longer holds the row (a sweep to unknown clears the token).
create function weft.finish_effect(
  p_id uuid,
  p_owner text,
  p_claim_token uuid,
  p_state text,
  p_message_id text
) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    if p_claim_token is null then
      raise exception 'an effect finish names the claim that holds it' using errcode = '22023';
    end if;
    if p_state is null or p_state not in ('sent', 'failed') then
      raise exception 'an effect finishes as sent or failed' using errcode = '22023';
    end if;
    if p_state = 'sent' and (
      p_message_id is null or pg_catalog.btrim(p_message_id) = ''
      or pg_catalog.char_length(p_message_id) > 200
    ) then
      raise exception 'a sent effect needs the provider message id' using errcode = '22023';
    end if;
    if p_state = 'failed' and p_message_id is not null then
      raise exception 'a failed effect has no provider message id' using errcode = '22023';
    end if;
    update weft.external_effects
       set state = p_state,
           provider_message_id = case when p_state = 'sent' then p_message_id else null end,
           lease_owner = null,
           lease_expires_at = null,
           claim_token = null,
           updated_at = pg_catalog.clock_timestamp()
     where id = p_id
       and state = 'sending'
       and lease_owner = p_owner
       and claim_token = p_claim_token
       and lease_expires_at > pg_catalog.clock_timestamp();
    return found;
  end
  $$;

revoke all on function weft.finish_effect(uuid, text, uuid, text, text) from public;
grant execute on function weft.finish_effect(uuid, text, uuid, text, text) to weft_jobs;

-- The milliseconds left on this claim's lease while this claim still holds an
-- unexpired sending row, and null otherwise. The delivery session asks it while
-- it holds the effect's lock, after its last pause and just before the provider:
-- it enters the provider only on a number, and only before that many
-- milliseconds have passed since it asked. sweep_effects() needs an expired
-- lease, so the provider is never entered once the row can become unknown, even
-- when the lock ends with the session.
create function weft.hold_effect(p_id uuid, p_owner text, p_claim_token uuid) returns integer
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    left_ms integer;
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    select pg_catalog.floor(
             extract(epoch from (e.lease_expires_at - pg_catalog.clock_timestamp())) * 1000
           )::integer
      into left_ms
      from weft.external_effects e
     where e.id = p_id
       and e.state = 'sending'
       and e.lease_owner = p_owner
       and e.claim_token = p_claim_token
       and e.lease_expires_at > pg_catalog.clock_timestamp();
    return left_ms;
  end
  $$;

revoke all on function weft.hold_effect(uuid, text, uuid) from public;
grant execute on function weft.hold_effect(uuid, text, uuid) to weft_jobs;

-- The provider did not answer and the database is still reachable. Marks this
-- claim unknown even when the lease has already expired. False when a sweep
-- already cleared the token.
create function weft.abandon_effect(p_id uuid, p_owner text, p_claim_token uuid) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    if p_claim_token is null then
      raise exception 'an effect abandon names the claim that holds it' using errcode = '22023';
    end if;
    update weft.external_effects
       set state = 'unknown',
           lease_owner = null,
           lease_expires_at = null,
           claim_token = null,
           updated_at = pg_catalog.clock_timestamp()
     where id = p_id
       and state = 'sending'
       and lease_owner = p_owner
       and claim_token = p_claim_token;
    return found;
  end
  $$;

revoke all on function weft.abandon_effect(uuid, text, uuid) from public;
grant execute on function weft.abandon_effect(uuid, text, uuid) to weft_jobs;

-- One key for the delivery session and the sweeper. Not granted: only the
-- functions below call it.
create function weft.effect_lock_key(p_id uuid) returns bigint
  language sql
  immutable
  security invoker
  set search_path = ''
  as $$
    select pg_catalog.hashtextextended(p_id::text, 0)
  $$;

revoke all on function weft.effect_lock_key(uuid) from public;

-- Session lock. It survives the commit of the check, and it ends when the
-- delivery session unlocks or disconnects. The sweeper cannot mark this effect
-- unknown while the lock is held.
create function weft.lock_effect(p_id uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    if p_id is null then
      raise exception 'an effect lock names the effect' using errcode = '22023';
    end if;
    perform pg_catalog.pg_advisory_lock(weft.effect_lock_key(p_id));
  end
  $$;

revoke all on function weft.lock_effect(uuid) from public;
grant execute on function weft.lock_effect(uuid) to weft_jobs;

-- True when this session held the lock and has now let it go. False means the
-- session did not hold it: the caller then discards the connection.
create function weft.unlock_effect(p_id uuid) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    if p_id is null then
      raise exception 'an effect lock names the effect' using errcode = '22023';
    end if;
    return pg_catalog.pg_advisory_unlock(weft.effect_lock_key(p_id));
  end
  $$;

revoke all on function weft.unlock_effect(uuid) from public;
grant execute on function weft.unlock_effect(uuid) to weft_jobs;

-- sending with an expired lease becomes unknown, unless a delivery session
-- holds that effect's lock. It is never set back to pending.
create function weft.sweep_effects() returns integer
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    swept integer;
  begin
    perform weft.require_company();
    with due as (
      select e.id from weft.external_effects e
       where e.state = 'sending' and e.lease_expires_at <= pg_catalog.clock_timestamp()
       order by e.lease_expires_at, e.id
       for update skip locked
       limit 100
    ), picked as (
      select d.id from due d
       where pg_catalog.pg_try_advisory_xact_lock(weft.effect_lock_key(d.id))
    ), updated as (
      update weft.external_effects x
         set state = 'unknown',
             lease_owner = null,
             lease_expires_at = null,
             claim_token = null,
             updated_at = pg_catalog.clock_timestamp()
        from picked
       where x.id = picked.id
      returning x.id
    )
    select count(*)::integer into swept from updated;
    return swept;
  end
  $$;

revoke all on function weft.sweep_effects() from public;
grant execute on function weft.sweep_effects() to weft_jobs;

create function weft.insert_schedule(
  p_kind text,
  p_payload jsonb,
  p_tz text,
  p_misfire_policy text,
  p_next_run_at timestamptz,
  p_interval_seconds integer
) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    created pg_catalog.uuid;
  begin
    if p_kind is null or p_kind !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' or length(p_kind) > 120
       or p_payload is null or pg_catalog.jsonb_typeof(p_payload) <> 'object'
       or p_tz is null or pg_catalog.char_length(pg_catalog.btrim(p_tz)) < 1
       or pg_catalog.char_length(p_tz) > 80 or p_tz <> pg_catalog.btrim(p_tz)
       or p_misfire_policy is null
       or p_misfire_policy not in ('run_once_on_resume', 'skip')
       or p_next_run_at is null
       or not pg_catalog.isfinite(p_next_run_at)
       or (p_interval_seconds is not null and p_interval_seconds not between 1 and 31622400) then
      raise exception 'the schedule is not valid' using errcode = '22023';
    end if;
    insert into weft.schedules (
      company_id, kind, payload, tz, misfire_policy, next_run_at, interval_seconds
    ) values (
      company, p_kind, p_payload, p_tz, p_misfire_policy, p_next_run_at, p_interval_seconds
    )
    returning id into created;
    return created;
  end
  $$;

revoke all on function weft.insert_schedule(text, jsonb, text, text, timestamptz, integer) from public;
grant execute on function weft.insert_schedule(text, jsonb, text, text, timestamptz, integer) to weft_jobs;

-- active or paused. A schedule that already ran once (done) stays done.
create function weft.set_schedule_state(p_id uuid, p_state text) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    current pg_catalog.text;
  begin
    perform weft.require_company();
    if p_state is null or p_state not in ('active', 'paused') then
      raise exception 'a schedule can be set active or paused' using errcode = '22023';
    end if;
    select s.state into current from weft.schedules s where s.id = p_id for update;
    if not found then
      raise exception 'no such schedule' using errcode = 'P0002';
    end if;
    if current = 'done' then
      raise exception 'a schedule that is done stays done' using errcode = '22023';
    end if;
    update weft.schedules set state = p_state where id = p_id;
  end
  $$;

revoke all on function weft.set_schedule_state(uuid, text) from public;
grant execute on function weft.set_schedule_state(uuid, text) to weft_jobs;

-- Fires due schedules into the outbox. A next run older than the grace is a
-- miss: run_once_on_resume enqueues one job's event, skip enqueues none. Either
-- way a repeating schedule jumps, in one step, to the first slot strictly after
-- the clock captured for this call. A one-shot schedule is done. A next run
-- inside the grace is on time and enqueues one, for both policies. At most 100
-- schedules per call. A non-finite next run, or one the timestamp range cannot
-- hold, raises 22023 instead of firing again on the next poll.
create function weft.fire_schedules(p_grace interval) returns integer
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    now_at pg_catalog.timestamptz := pg_catalog.clock_timestamp();
    sched weft.schedules%rowtype;
    fired integer := 0;
    steps pg_catalog.numeric;
    next_at pg_catalog.timestamptz;
  begin
    if p_grace is null or p_grace < interval '0 seconds' or p_grace > interval '366 days' then
      raise exception 'the grace must be from 0 seconds to 366 days' using errcode = '22023';
    end if;
    for sched in
      select s.* from weft.schedules s
       where s.state = 'active' and s.next_run_at <= now_at
       order by s.next_run_at, s.id
       for update skip locked
       limit 100
    loop
      if not pg_catalog.isfinite(sched.next_run_at) then
        raise exception 'the next run is outside the supported time range' using errcode = '22023';
      end if;
      if sched.next_run_at >= now_at - p_grace
         or sched.misfire_policy = 'run_once_on_resume' then
        insert into weft.outbox (company_id, kind, payload)
        values (company, sched.kind, sched.payload);
        fired := fired + 1;
      end if;
      if sched.interval_seconds is null then
        update weft.schedules set state = 'done' where id = sched.id;
      else
        steps := pg_catalog.ceil(
          extract(epoch from (now_at - sched.next_run_at)) / sched.interval_seconds
        );
        if steps < 1 then
          steps := 1;
        end if;
        begin
          next_at := sched.next_run_at + (sched.interval_seconds * steps) * interval '1 second';
          if next_at <= now_at then
            next_at := next_at + sched.interval_seconds * interval '1 second';
          end if;
          if not pg_catalog.isfinite(next_at) then
            raise exception 'the next run is outside the supported time range'
              using errcode = '22023';
          end if;
        exception
          when datetime_field_overflow or numeric_value_out_of_range then
            raise exception 'the next run is outside the supported time range'
              using errcode = '22023';
        end;
        update weft.schedules set next_run_at = next_at where id = sched.id;
      end if;
    end loop;
    return fired;
  end
  $$;

revoke all on function weft.fire_schedules(interval) from public;
grant execute on function weft.fire_schedules(interval) to weft_jobs;
