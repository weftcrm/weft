-- SPDX-License-Identifier: AGPL-3.0-only
-- The first owner (slice S06): who may sign in, and the one-time install code
-- that creates the first owner of a company.
--
-- weft_auth holds the sign-in tables of Better Auth: people who can sign in
-- (users), how they prove it (accounts, which hold the password hash) and their
-- open sessions. They are read before any company context exists, to learn who
-- is asking, so they live outside the weft schema and its tenant policies; v1
-- serves one company per database, and no row here is business data. The app
-- reaches them only through the runtime role, with the privileges granted below.
--
-- weft.install_codes is business data of the company: the hash of each install
-- code the installer issued, never the code. A code is used once, to create the
-- first owner; after that the company is set up and no code can be issued or
-- used again.

create schema weft_auth;
revoke all on schema weft_auth from public;
grant usage on schema weft_auth to weft_runtime;

-- Column names follow the field mapping in apps/web/lib/auth.ts.
create table weft_auth.users (
  id uuid not null default gen_random_uuid() primary key,
  name text not null,
  -- Stored trimmed and in lowercase, as Better Auth looks it up.
  email text not null,
  email_verified boolean not null default false,
  image text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Whether the person enrolled the code of an authenticator app (S07). Until
  -- then every session of the person is restricted to enrolment and sign-out.
  two_factor_enabled boolean not null default false,
  constraint users_email_key unique (email),
  constraint users_email_normalized check (email = lower(btrim(email)) and email like '_%@_%'),
  constraint users_name_not_blank check (btrim(name) <> '')
);

create table weft_auth.accounts (
  id uuid not null default gen_random_uuid() primary key,
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  -- For a password ("credential") account, the id of the user.
  account_id text not null,
  provider_id text not null,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  -- The password hash (scrypt), never the password.
  password text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint accounts_provider_account_key unique (provider_id, account_id)
);

create index accounts_user_id on weft_auth.accounts (user_id);

create table weft_auth.sessions (
  id uuid not null default gen_random_uuid() primary key,
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  token text not null,
  expires_at timestamptz not null,
  ip_address text,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sessions_token_key unique (token)
);

create index sessions_user_id on weft_auth.sessions (user_id);

-- Better Auth checks when it starts that every table it may write exists, this
-- one included. It holds the one-time values of email links and password reset,
-- whose routes are closed in this slice, so the app holds no privilege on it
-- until a slice opens one of them.
create table weft_auth.verifications (
  id uuid primary key default gen_random_uuid(),
  identifier text not null,
  value text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index verifications_identifier on weft_auth.verifications (identifier);

-- People are created only by Weft's own actions (the owner here, invitations
-- later), never through Better Auth's sign-up, which is closed. Sessions are
-- opened and closed by Better Auth.
grant select, insert on weft_auth.users, weft_auth.accounts to weft_runtime;
grant select, insert, update, delete on weft_auth.sessions to weft_runtime;

create table weft.install_codes (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  -- SHA-256 of the code, in its normalized form. The code itself is shown once
  -- to the installer and stored nowhere.
  code_hash bytea not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- Set when a newer code replaces this one.
  revoked_at timestamptz,
  -- Set when the code created the first owner.
  used_at timestamptz,
  owner_user_id uuid references weft_auth.users (id),
  constraint install_codes_company_id_id_key unique (company_id, id),
  constraint install_codes_hash_length check (octet_length(code_hash) = 32),
  constraint install_codes_expiry check (expires_at > created_at),
  constraint install_codes_used check ((used_at is null) = (owner_user_id is null)),
  constraint install_codes_used_or_revoked check (used_at is null or revoked_at is null)
);

create unique index install_codes_hash on weft.install_codes (code_hash);
-- At most one code waits to be used, and a company is set up once.
create unique index install_codes_one_open on weft.install_codes (company_id)
  where used_at is null and revoked_at is null;
create unique index install_codes_one_use on weft.install_codes (company_id)
  where used_at is not null;

alter table weft.install_codes enable row level security;
alter table weft.install_codes force row level security;

create policy install_codes_tenant on weft.install_codes
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

grant select on weft.install_codes to weft_runtime;
grant insert (company_id, code_hash, expires_at) on weft.install_codes to weft_runtime;
grant update (revoked_at, used_at, owner_user_id) on weft.install_codes to weft_runtime;

-- The actions of this slice, registered where the audit writer checks them. The
-- installer issues a code from the command line, and whoever holds the code acts
-- as the installer on the setup page to create the owner.
insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days)
values
  ('core.install_code.issued', 1, 'company', '{installer}', null),
  ('core.owner.created', 1, 'user', '{installer}', null);
