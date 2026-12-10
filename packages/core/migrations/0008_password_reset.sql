-- SPDX-License-Identifier: AGPL-3.0-only
-- Password reset (slice S08): reset links kept only by their hash, and the
-- credential version that every new session must carry.
--
-- Like the rest of weft_auth, these rows are read before any company context
-- exists (a reset link is opened by someone who is not signed in) and are not
-- business data, so they sit outside the tenant policies.
--
-- A request for a link does the same work whatever the address: the app records
-- one action (core.password_reset.requested@1) that writes one outbox row with
-- the SHA-256 of the address, never the address. The worker turns the row into
-- a job and calls weft.issue_password_reset, below: only there is the address
-- matched to a person, the person's open link revoked, the new link issued and
-- its mail written to weft.external_effects (migration 0006), in the job's
-- transaction. Completing a reset goes through an action of the app, which
-- leaves a fact (src/core-actions.ts).
--
-- What is kept, and what never is:
-- - password_resets.token_hash is the SHA-256 of the token of the link; never
--   the token. It only finds the link: the app accepts a token only when it is
--   also the HMAC of the link's id under the key derived from the sign-in
--   secret (src/password-reset.ts), so a hash written by anyone without that
--   key, or a link issued under an older secret, sets no password. The token is
--   not stored anywhere: the worker that sends the mail derives it again.
-- - A link names the credential version it was issued under. Completing a reset
--   raises the version, so every link issued before stops working, and closes
--   every session of the person.

-- The version of a person's credentials. A reset raises it, in the transaction
-- that sets the new password and closes the person's sessions.
alter table weft_auth.users add column credential_version integer not null default 1;
alter table weft_auth.users
  add constraint users_credential_version check (credential_version >= 1);

-- When the person's sign-in last changed in a way that makes an earlier
-- request for a reset link stale: the row was created, its address changed, or
-- its credential version rose. Set by the trigger below, never by a statement:
-- a request queued before it issues no link (weft.issue_password_reset).
alter table weft_auth.users
  add column credentials_since timestamptz not null default pg_catalog.clock_timestamp();

create function weft_auth.users_credentials_since() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    if tg_op = 'INSERT' then
      new.credentials_since := pg_catalog.clock_timestamp();
    elsif new.email is distinct from old.email
       or new.credential_version is distinct from old.credential_version then
      new.credentials_since := pg_catalog.clock_timestamp();
    else
      new.credentials_since := old.credentials_since;
    end if;
    return new;
  end
  $$;

revoke all on function weft_auth.users_credentials_since() from public;

create trigger users_credentials_since
  before insert or update on weft_auth.users
  for each row execute function weft_auth.users_credentials_since();

-- The credential version a session was issued under. Sessions that exist
-- already were issued under the first version.
alter table weft_auth.sessions add column credential_version integer not null default 1;
alter table weft_auth.sessions alter column credential_version drop default;

-- A session is issued only under the person's current credential version. The
-- version arrives with the new row: sign-in reads it before the password is
-- checked (apps/web/lib/auth.ts), and a second-factor step copies it from the
-- session it replaces. The row of the person is locked in share mode, so a
-- reset that raises the version either waits for this session, and then closes
-- it, or commits first, and this session is refused. A sign-in that checked the
-- old password while a reset ran therefore never gets a session. The version of
-- a session never changes afterwards.
create function weft_auth.sessions_credential_version() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  declare
    current_version integer;
  begin
    if tg_op = 'UPDATE' then
      if new.credential_version is distinct from old.credential_version then
        raise exception 'the credential version of a session is set when it opens, never later'
          using errcode = '42501';
      end if;
      return new;
    end if;
    select u.credential_version into current_version
      from weft_auth.users u
     where u.id = new.user_id
       for share;
    if current_version is null or new.credential_version is distinct from current_version then
      raise exception 'a session is issued only under the current credential version'
        using errcode = '42501';
    end if;
    return new;
  end
  $$;

revoke all on function weft_auth.sessions_credential_version() from public;

create trigger sessions_credential_version
  before insert or update on weft_auth.sessions
  for each row execute function weft_auth.sessions_credential_version();

-- One row per reset link. A link works once, before it expires, and only while
-- it is the person's newest link and the credentials have not changed since it
-- was issued.
create table weft_auth.password_resets (
  id uuid not null primary key,
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  -- SHA-256 of the token of the link.
  token_hash bytea not null,
  -- users.credential_version when the link was issued.
  credential_version integer not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- When the link set a new password.
  used_at timestamptz,
  -- When a newer link, or a completed reset, replaced it.
  revoked_at timestamptz,
  constraint password_resets_token_hash_key unique (token_hash),
  constraint password_resets_hash_length check (octet_length(token_hash) = 32),
  constraint password_resets_expiry check (expires_at > created_at),
  constraint password_resets_used_or_revoked check (used_at is null or revoked_at is null)
);

create index password_resets_user_id on weft_auth.password_resets (user_id);
-- At most one link of a person waits to be used.
create unique index password_resets_one_open on weft_auth.password_resets (user_id)
  where used_at is null and revoked_at is null;

-- The runtime role: completing a reset spends the link, revokes any other open
-- link, sets the password, raises the credential version and closes the
-- sessions (the app already holds delete on sessions). It cannot issue a link,
-- and can change neither the hash, the expiry nor the version of one, nor
-- remove one.
grant select on weft_auth.password_resets to weft_runtime;
grant update (used_at, revoked_at) on weft_auth.password_resets to weft_runtime;
grant update (credential_version) on weft_auth.users to weft_runtime;
grant update (password, updated_at) on weft_auth.accounts to weft_runtime;

-- Issues the reset link a queued request asked for, and writes the mail that
-- carries it. The worker calls it for the job of kind
-- core.password_reset.requested that it holds (the job, the owner and the
-- attempt of its claim, with an unexpired lease), with a new link id and the
-- SHA-256 of the token it derives from that id. The address hash, the language
-- and the reset page come from the job itself, never from the caller, and the
-- request time from the outbox row the job came from: so the role of the
-- worker can issue a link only for a request the app queued, while its claim
-- holds. Returns false, and writes nothing, when:
-- - the request is older than p_max_age_minutes, before the person's row is
--   locked or once the lock is held;
-- - no person with a password has that address;
-- - the person's row was created, its address changed or its credential
--   version rose after the request (users.credentials_since), or the password
--   account was created after it: the request was made against an account or
--   credentials that are not the current ones.
-- The person's row is locked first, so two requests for one person run one
-- after the other: the later one revokes the earlier link and issues its own,
-- and the person always has at most one open link. Locks are taken person,
-- then links, as completing a reset takes them.
create function weft.issue_password_reset(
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
       or p_max_age_minutes is null or p_max_age_minutes < 1 or p_max_age_minutes > 1440 then
      raise exception 'a reset link needs the claimed job, an id, a token hash, a validity and an age limit'
        using errcode = '22023';
    end if;
    select j.payload, o.created_at as requested_at into request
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
    if request.requested_at
       < pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => p_max_age_minutes) then
      return false;
    end if;
    hashed := pg_catalog.decode(request.payload ->> 'email_hash', 'hex');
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

revoke all on function weft.issue_password_reset(uuid, text, integer, uuid, bytea, integer, integer) from public;
grant execute on function weft.issue_password_reset(uuid, text, integer, uuid, bytea, integer, integer) to weft_jobs;

-- The actions of this slice, carried out by the sign-in of Weft. A request
-- names the company, never a person, so its fact is the same whatever the
-- address. Neither keeps a body: the address, the token, the password and
-- their hashes never reach the action log.
insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days)
values
  ('core.password_reset.requested', 1, 'company', '{sign_in}', null),
  ('core.password_reset.completed', 1, 'user', '{sign_in}', null);
