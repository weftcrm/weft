-- SPDX-License-Identifier: AGPL-3.0-only
-- The second factor (slice S07): the code of an authenticator app (TOTP) and 10
-- single-use recovery codes per person, and sessions that have passed it.
--
-- Like the rest of weft_auth, these rows are read before any company context
-- exists and are not business data, so they sit outside the tenant policies.
-- The app writes them only through the actions of src/core-actions.ts, which
-- leave a fact for every change.
--
-- What is kept, and what never is:
-- - two_factors.secret holds the secret of the app sealed with AES-256-GCM
--   under a key derived from the sign-in secret, bound to the person; never the
--   secret in clear.
-- - recovery_codes holds the SHA-256 of each code, bound to the person; never a
--   code. A used code keeps its row, with the time it was used.
-- - Codes typed at sign-in are compared and forgotten.

-- When this session proved the second factor. A password alone opens a session
-- without it, which reaches only the second factor and sign-out (S06). It is set
-- only when the session is opened by an enrolment or a sign-in with the second
-- factor, and never changes afterwards (trigger below).
alter table weft_auth.sessions add column second_factor_at timestamptz;

create table weft_auth.two_factors (
  user_id uuid not null primary key references weft_auth.users (id) on delete cascade,
  -- Nonce (12 bytes), ciphertext of the 20-byte secret, tag (16 bytes).
  secret bytea not null,
  enrolled_at timestamptz not null default now(),
  -- The time step of the last code accepted: a code works once.
  last_step bigint,
  -- Wrong codes in a row; the budget (TOTP_ATTEMPT_BUDGET) locks the code.
  failed_attempts integer not null default 0,
  -- When the budget was spent, set by the wrong code that spent it. A recovery
  -- code lifts it.
  locked_at timestamptz,
  constraint two_factors_secret_length check (octet_length(secret) = 48),
  constraint two_factors_failed_attempts check (failed_attempts >= 0)
);

create table weft_auth.recovery_codes (
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  code_hash bytea not null,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  primary key (user_id, code_hash),
  constraint recovery_codes_hash_length check (octet_length(code_hash) = 32)
);

-- A person counts as enrolled only with a stored secret: nothing else can lift
-- the restriction of S06. Checked at commit, so the action may write the person
-- and the secret in either order.
create function weft_auth.users_two_factor_needs_secret() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    if new.two_factor_enabled
       and not exists (select from weft_auth.two_factors f where f.user_id = new.id) then
      raise exception 'a person is enrolled only with a stored second factor'
        using errcode = '23514';
    end if;
    return null;
  end
  $$;

revoke all on function weft_auth.users_two_factor_needs_secret() from public;

create constraint trigger users_two_factor_needs_secret
  after insert or update of two_factor_enabled on weft_auth.users
  deferrable initially deferred
  for each row execute function weft_auth.users_two_factor_needs_secret();

-- A session has passed the second factor only from the moment it is opened, and
-- only for a person who has enrolled one.
create function weft_auth.sessions_second_factor() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    if tg_op = 'UPDATE' and new.second_factor_at is distinct from old.second_factor_at then
      raise exception 'whether a session passed the second factor is set when it opens, never later'
        using errcode = '42501';
    end if;
    if new.second_factor_at is not null
       and not exists (
         select from weft_auth.users u where u.id = new.user_id and u.two_factor_enabled
       ) then
      raise exception 'a session passes the second factor only for a person who enrolled one'
        using errcode = '42501';
    end if;
    return new;
  end
  $$;

revoke all on function weft_auth.sessions_second_factor() from public;

create trigger sessions_second_factor
  before insert or update on weft_auth.sessions
  for each row execute function weft_auth.sessions_second_factor();

-- The runtime role: enrolment marks the person and stores the secret and the
-- codes; a sign-in step records the step, the count, the lock and a used code,
-- and locks the session it is taken from (select ... for update, which needs
-- the update privilege on sessions the app already holds).
-- The secret and the hashes are never changed or removed by the app; removing a
-- second factor is the owner's reset (S11).
grant update (two_factor_enabled, updated_at) on weft_auth.users to weft_runtime;
grant select, insert on weft_auth.two_factors to weft_runtime;
grant update (last_step, failed_attempts, locked_at) on weft_auth.two_factors to weft_runtime;
grant select, insert on weft_auth.recovery_codes to weft_runtime;
grant update (used_at) on weft_auth.recovery_codes to weft_runtime;

-- The actions of this slice, carried out by the sign-in of Weft for the person.
-- A wrong code of the app keeps a body only when it is the one that locks the
-- code of the app ({"locked": true}), for as long as the fact itself.
insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days)
values
  ('core.two_factor.enrolled', 1, 'user', '{sign_in}', null),
  ('core.two_factor.verified', 1, 'user', '{sign_in}', null),
  ('core.two_factor.recovery_used', 1, 'user', '{sign_in}', null),
  ('core.two_factor.code_refused', 1, 'user', '{sign_in}', 365);
