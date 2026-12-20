-- SPDX-License-Identifier: AGPL-3.0-only
-- S60: Controlled historical import sessions on weft_business, persistent
-- receipt ledger, demonstrative versioned contact import adapter, and history
-- distinction with original author and date.

-- 1. Owner-only company import grant (same rollout pattern as 0050_acceptance).
insert into weft_meta.resource_fields (resource, field)
values ('company', 'import');

update weft_meta.ready_role_grants
   set fields = fields || array['import']
 where role_key = 'owner'
   and resource = 'company'
   and operation in ('read', 'update')
   and scope = 'all';

do $$
declare
  prior text := pg_catalog.current_setting('weft.company_id', true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies loop
    perform pg_catalog.set_config('weft.company_id', company::text, true);
    update weft.role_grants g
       set fields = g.fields || array['import']
      from weft.roles r
     where r.company_id = company
       and r.ready_key = 'owner'
       and g.role_id = r.id
       and g.resource = 'company'
       and g.operation in ('read', 'update')
       and g.scope = 'all';
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(prior, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- 2. Isolated, single-company, time-limited import sessions.
-- Bound to a proven owner with completed second factor, company, batch key,
-- adapter kind, adapter version, and expiration window. At most one open
-- session per company; an expired open session is aborted automatically when a
-- new session opens.
create table weft.import_sessions (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  opened_by uuid not null references weft_auth.users (id),
  source text not null,
  adapter_kind text not null,
  adapter_version integer not null,
  batch_key text not null,
  token_hash bytea not null,
  state text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at timestamptz,
  closed_by uuid references weft_auth.users (id),
  constraint import_sessions_company_id_id_key unique (company_id, id),
  constraint import_sessions_token_hash_key unique (token_hash),
  constraint import_sessions_source check (source ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  constraint import_sessions_adapter_kind check (adapter_kind ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  constraint import_sessions_version check (adapter_version between 1 and 2147483647),
  constraint import_sessions_batch check (
    btrim(batch_key) <> '' and length(batch_key) <= 120 and batch_key !~ '[[:cntrl:]]'
  ),
  constraint import_sessions_token check (octet_length(token_hash) = 32),
  constraint import_sessions_state check (state in ('open', 'completed', 'aborted', 'revoked')),
  constraint import_sessions_closed check (
    (state = 'open' and closed_at is null and closed_by is null)
    or (state <> 'open' and closed_at is not null)
  ),
  constraint import_sessions_expiry check (expires_at > created_at)
);

create unique index import_sessions_one_open
  on weft.import_sessions (company_id)
  where state = 'open';

alter table weft.import_sessions enable row level security;
alter table weft.import_sessions force row level security;
create policy import_sessions_tenant on weft.import_sessions
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- 3. Persistent mapping and receipt ledger for idempotent historical imports.
-- Generic writes targeting authentication tables are refused here as well as
-- in application code.
create table weft.import_records (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  session_id uuid not null,
  source text not null,
  source_table text not null,
  source_key text not null,
  transform_version integer not null,
  fingerprint bytea not null,
  target_kind text not null,
  target_id uuid not null,
  outcome text not null,
  batch_key text,
  last_fact_id uuid,
  original_author uuid references weft_auth.users (id),
  original_created_at timestamptz,
  first_imported_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint import_records_company_id_id_key unique (company_id, id),
  constraint import_records_source_key_unique unique (company_id, source, source_table, source_key),
  constraint import_records_session foreign key (company_id, session_id)
    references weft.import_sessions (company_id, id),
  constraint import_records_source check (source ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  constraint import_records_table check (source_table ~ '^[a-z][a-z0-9_.-]{0,119}$'),
  constraint import_records_key check (
    btrim(source_key) <> '' and length(source_key) <= 255 and source_key !~ '[[:cntrl:]]'
  ),
  constraint import_records_version check (transform_version between 1 and 2147483647),
  constraint import_records_fingerprint check (octet_length(fingerprint) = 32),
  constraint import_records_target_kind check (
    target_kind ~ '^[a-z][a-z0-9_]{0,59}$'
    and target_kind not in (
      'user', 'users', 'account', 'accounts', 'session', 'sessions',
      'two_factor', 'two_factors', 'recovery_code', 'recovery_codes',
      'verification', 'verifications', 'password_reset', 'password_resets',
      'account_lock', 'account_locks', 'lockout_settings'
    )
  ),
  constraint import_records_outcome check (
    outcome in ('applied', 'updated', 'skipped', 'conflict', 'excluded')
  ),
  constraint import_records_batch check (
    batch_key is null
    or (btrim(batch_key) <> '' and length(batch_key) <= 120 and batch_key !~ '[[:cntrl:]]')
  )
);

create index import_records_session
  on weft.import_records (company_id, session_id, updated_at desc, id desc);
create index import_records_target
  on weft.import_records (company_id, target_kind, target_id);

alter table weft.import_records enable row level security;
alter table weft.import_records force row level security;
create policy import_records_tenant on weft.import_records
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- 4. Person-scoped import actions registered in the database action registry.
-- Executed via weft_business by a proven owner with second factor; never
-- exposed to MCP assistants.
insert into weft_meta.actions (
  action_id, action_version, target_kind, allow_system, keep_days,
  grant_resource, grant_operation, grant_fields, changes_team
) values
  ('core.import.session_opened', 1, 'company', '{}', null, 'company', 'update', '{import}', false),
  ('core.import.session_closed', 1, 'company', '{}', null, 'company', 'update', '{import}', false),
  ('core.import.session_revoked', 1, 'company', '{}', null, 'company', 'update', '{import}', false),
  ('core.contact.imported', 1, 'contact', '{}', null, 'contact', 'create', '{name}', false),
  ('core.contact.import_conflict', 1, 'contact', '{}', null, 'contact', 'update', '{name}', false);

-- 5. Internal authorization helpers (private, revoked from PUBLIC).
-- Requires a proven session of an active owner who completed second factor and
-- holds the company:update:import grant in the current company.
create function weft.import_require_owner() returns uuid
  language plpgsql stable set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    sess_id uuid := weft.plugin_context_session();
  begin
    if sess_id is null or not exists (
      select from weft_auth.sessions s
        join weft_auth.users u on u.id = s.user_id
       where s.id = sess_id
         and s.user_id = person
         and s.second_factor_at is not null
         and u.two_factor_enabled
    ) then
      raise exception 'import_second_factor_required' using errcode = '42501';
    end if;

    if not exists (
      select from weft.user_roles u
        join weft.roles r on r.company_id = u.company_id and r.id = u.role_id
       where u.company_id = company and u.user_id = person and r.ready_key = 'owner'
    ) or not weft.grant_covers(person, 'company', 'update', '{import}', null, null, null) then
      raise exception 'import_owner_required' using errcode = '42501';
    end if;

    return person;
  end
  $$;
revoke all on function weft.import_require_owner() from public;

-- Verifies a user belongs to the current company via weft.user_roles and, when
-- a site is required for a non-owner, via weft.user_sites.
create function weft.import_person_in_company(
  p_company uuid, p_person uuid, p_site uuid
) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (
      select from weft.user_roles ur
       where ur.company_id = p_company and ur.user_id = p_person
    ) and (
      p_site is null
      or exists (
        select from weft.user_sites us
         where us.company_id = p_company and us.user_id = p_person and us.site_id = p_site
      )
      or exists (
        select from weft.user_roles ur
          join weft.roles r on r.company_id = ur.company_id and r.id = ur.role_id
         where ur.company_id = p_company and ur.user_id = p_person and r.ready_key = 'owner'
      )
    )
  $$;
revoke all on function weft.import_person_in_company(uuid, uuid, uuid) from public;

-- Re-checks proven owner + 2FA, company, token hash, open state, expiry,
-- adapter kind, and batch key on every transaction.
create function weft.import_require_open_session(
  p_session uuid, p_token_hash bytea, p_adapter_kind text, p_batch_key text
) returns weft.import_sessions
  language plpgsql volatile set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
  begin
    perform weft.import_require_owner();
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_session
     for update;
    if sess.id is null or sess.token_hash is distinct from p_token_hash then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    if sess.state <> 'open' or sess.expires_at <= now() then
      raise exception 'import_session_closed' using errcode = '42501';
    end if;
    if p_adapter_kind is not null and sess.adapter_kind <> p_adapter_kind then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    if p_batch_key is not null and sess.batch_key <> p_batch_key then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    return sess;
  end
  $$;
revoke all on function weft.import_require_open_session(uuid, bytea, text, text) from public;

-- 6. Session lifecycle functions, granted ONLY to weft_business.
create function weft.import_session_open(
  p_id uuid,
  p_source text,
  p_adapter_kind text,
  p_adapter_version integer,
  p_batch_key text,
  p_token_hash bytea,
  p_valid_minutes integer
) returns timestamptz
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.import_require_owner();
    deadline timestamptz;
  begin
    if p_valid_minutes is null or p_valid_minutes < 1 or p_valid_minutes > 1440 then
      raise exception 'invalid import session duration' using errcode = '22023';
    end if;
    -- An expired open session never blocks the company: close it as aborted.
    update weft.import_sessions
       set state = 'aborted', closed_at = now(), closed_by = person
     where company_id = company and state = 'open' and expires_at <= now();

    insert into weft.import_sessions (
      company_id, id, opened_by, source, adapter_kind, adapter_version,
      batch_key, token_hash, state, expires_at
    ) values (
      company, p_id, person, p_source, p_adapter_kind, p_adapter_version,
      p_batch_key, p_token_hash, 'open',
      now() + pg_catalog.make_interval(mins => p_valid_minutes)
    )
    returning expires_at into deadline;
    return deadline;
  end
  $$;
revoke all on function weft.import_session_open(uuid, text, text, integer, text, bytea, integer) from public;
grant execute on function weft.import_session_open(uuid, text, text, integer, text, bytea, integer) to weft_business;

create function weft.import_session_close(p_id uuid, p_token_hash bytea, p_state text)
  returns timestamptz
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.import_require_owner();
    sess weft.import_sessions%rowtype;
    ended timestamptz;
  begin
    if p_state not in ('completed', 'aborted') then
      raise exception 'invalid import session close state' using errcode = '22023';
    end if;
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_id
     for update;
    if sess.id is null or sess.token_hash is distinct from p_token_hash then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    if sess.state <> 'open' then
      raise exception 'import_session_closed' using errcode = '42501';
    end if;
    update weft.import_sessions
       set state = p_state, closed_at = now(), closed_by = person
     where company_id = company and id = p_id
    returning closed_at into ended;
    return ended;
  end
  $$;
revoke all on function weft.import_session_close(uuid, bytea, text) from public;
grant execute on function weft.import_session_close(uuid, bytea, text) to weft_business;

-- Tokenless owner-only emergency revocation of an open session.
create function weft.import_session_revoke(p_id uuid)
  returns timestamptz
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.import_require_owner();
    sess weft.import_sessions%rowtype;
    ended timestamptz;
  begin
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_id
     for update;
    if sess.id is null then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    if sess.state <> 'open' then
      raise exception 'import_session_closed' using errcode = '42501';
    end if;
    update weft.import_sessions
       set state = 'revoked', closed_at = now(), closed_by = person
     where company_id = company and id = p_id
    returning closed_at into ended;
    return ended;
  end
  $$;
revoke all on function weft.import_session_revoke(uuid) from public;
grant execute on function weft.import_session_revoke(uuid) to weft_business;

create function weft.import_session_read(p_id uuid, p_token_hash bytea)
  returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
  begin
    perform weft.import_require_owner();
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_id;
    if sess.id is null or sess.token_hash is distinct from p_token_hash then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    return jsonb_build_object(
      'id', sess.id,
      'openedBy', sess.opened_by,
      'source', sess.source,
      'adapterKind', sess.adapter_kind,
      'adapterVersion', sess.adapter_version,
      'batchKey', sess.batch_key,
      'state', sess.state,
      'createdAt', sess.created_at,
      'expiresAt', sess.expires_at,
      'closedAt', sess.closed_at,
      'closedBy', sess.closed_by,
      'counts', (
        select jsonb_build_object(
          'applied', count(*) filter (where r.outcome = 'applied'),
          'updated', count(*) filter (where r.outcome = 'updated'),
          'skipped', count(*) filter (where r.outcome = 'skipped'),
          'conflict', count(*) filter (where r.outcome = 'conflict'),
          'excluded', count(*) filter (where r.outcome = 'excluded')
        )
        from weft.import_records r
        where r.company_id = company and r.session_id = sess.id
      )
    );
  end
  $$;
revoke all on function weft.import_session_read(uuid, bytea) from public;
grant execute on function weft.import_session_read(uuid, bytea) to weft_business;

-- 7. Receipt lookup, resume checkpoint, and paginated listing.
create function weft.import_receipt_lookup(
  p_session uuid, p_token_hash bytea, p_source_table text, p_source_key text
) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    rec weft.import_records%rowtype;
    target_changed boolean := false;
  begin
    perform weft.import_require_owner();
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_session;
    if sess.id is null or sess.token_hash is distinct from p_token_hash then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    select r.* into rec
      from weft.import_records r
     where r.company_id = company
       and r.source = sess.source
       and r.source_table = p_source_table
       and r.source_key = p_source_key;
    if rec.id is null then return null; end if;

    if rec.target_kind = 'contact' then
      target_changed := not exists (
        select from weft.contacts c
         where c.company_id = company and c.id = rec.target_id and c.merged_into is null
      ) or exists (
        select from weft.audit_facts f
         where f.company_id = company
           and f.target_kind = 'contact'
           and f.target_id = rec.target_id
           and f.outcome = 'succeeded'
           and f.action_id not in ('core.contact.imported', 'core.contact.import_conflict')
           and f.occurred_at >= rec.first_imported_at
      );
    end if;

    return jsonb_build_object(
      'id', rec.id,
      'sessionId', rec.session_id,
      'source', rec.source,
      'sourceTable', rec.source_table,
      'sourceKey', rec.source_key,
      'transformVersion', rec.transform_version,
      'fingerprintHex', pg_catalog.encode(rec.fingerprint, 'hex'),
      'targetKind', rec.target_kind,
      'targetId', rec.target_id,
      'outcome', rec.outcome,
      'batchKey', rec.batch_key,
      'lastFactId', rec.last_fact_id,
      'originalAuthor', rec.original_author,
      'originalCreatedAt', rec.original_created_at,
      'firstImportedAt', rec.first_imported_at,
      'updatedAt', rec.updated_at,
      'targetChanged', target_changed
    );
  end
  $$;
revoke all on function weft.import_receipt_lookup(uuid, bytea, text, text) from public;
grant execute on function weft.import_receipt_lookup(uuid, bytea, text, text) to weft_business;

create function weft.import_resume_point(
  p_session uuid, p_token_hash bytea, p_source_table text
) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    last_rec weft.import_records%rowtype;
  begin
    perform weft.import_require_owner();
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_session;
    if sess.id is null or sess.token_hash is distinct from p_token_hash then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    select r.* into last_rec
      from weft.import_records r
     where r.company_id = company
       and r.source = sess.source
       and (p_source_table is null or r.source_table = p_source_table)
     order by r.updated_at desc, r.id desc
     limit 1;
    return jsonb_build_object(
      'source', sess.source,
      'lastReceipt', case when last_rec.id is null then null else jsonb_build_object(
        'id', last_rec.id,
        'sourceTable', last_rec.source_table,
        'sourceKey', last_rec.source_key,
        'transformVersion', last_rec.transform_version,
        'targetKind', last_rec.target_kind,
        'targetId', last_rec.target_id,
        'outcome', last_rec.outcome,
        'batchKey', last_rec.batch_key,
        'updatedAt', last_rec.updated_at
      ) end,
      'counts', (
        select jsonb_build_object(
          'applied', count(*) filter (where r.outcome = 'applied'),
          'updated', count(*) filter (where r.outcome = 'updated'),
          'skipped', count(*) filter (where r.outcome = 'skipped'),
          'conflict', count(*) filter (where r.outcome = 'conflict'),
          'excluded', count(*) filter (where r.outcome = 'excluded')
        )
        from weft.import_records r
        where r.company_id = company
          and r.source = sess.source
          and (p_source_table is null or r.source_table = p_source_table)
      )
    );
  end
  $$;
revoke all on function weft.import_resume_point(uuid, bytea, text) from public;
grant execute on function weft.import_resume_point(uuid, bytea, text) to weft_business;

create function weft.import_receipts_list(
  p_session uuid, p_token_hash bytea, p_source_table text, p_after uuid, p_limit integer
) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    lim integer := greatest(1, least(coalesce(p_limit, 50), 100));
    anchor_time timestamptz;
  begin
    perform weft.import_require_owner();
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_session;
    if sess.id is null or sess.token_hash is distinct from p_token_hash then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    if p_after is not null then
      select r.updated_at into anchor_time
        from weft.import_records r
       where r.company_id = company and r.source = sess.source and r.id = p_after;
    end if;
    return (
      with page as materialized (
        select r.*
          from weft.import_records r
         where r.company_id = company
           and r.source = sess.source
           and (p_source_table is null or r.source_table = p_source_table)
           and (anchor_time is null or (r.updated_at, r.id) < (anchor_time, p_after))
         order by r.updated_at desc, r.id desc
         limit lim + 1
      ), shown as materialized (
        select * from page order by updated_at desc, id desc limit lim
      )
      select jsonb_build_object(
        'rows', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', s.id,
            'sessionId', s.session_id,
            'source', s.source,
            'sourceTable', s.source_table,
            'sourceKey', s.source_key,
            'transformVersion', s.transform_version,
            'fingerprintHex', pg_catalog.encode(s.fingerprint, 'hex'),
            'targetKind', s.target_kind,
            'targetId', s.target_id,
            'outcome', s.outcome,
            'batchKey', s.batch_key,
            'lastFactId', s.last_fact_id,
            'originalAuthor', s.original_author,
            'originalCreatedAt', s.original_created_at,
            'firstImportedAt', s.first_imported_at,
            'updatedAt', s.updated_at
          ) order by s.updated_at desc, s.id desc)
          from shown s
        ), '[]'),
        'next', case when (select count(*) from page) > lim
                then (select id from shown order by updated_at asc, id asc limit 1) end
      )
    );
  end
  $$;
revoke all on function weft.import_receipts_list(uuid, bytea, text, uuid, integer) from public;
grant execute on function weft.import_receipts_list(uuid, bytea, text, uuid, integer) to weft_business;

-- 8. Demonstrative versioned contact import adapter.
-- Atomic per record + receipt, replaces email/phone channels on update
-- (matching single-value legacy CRM semantics), refuses silent overwrite when
-- edited interactively (raising import_conflict so core.contact.imported never
-- records a succeeded fact on a conflict or skip), and emits zero outgoing
-- events, jobs, notifications, emails, or push queue entries.
create function weft.import_apply_contact(
  p_call uuid,
  p_session uuid,
  p_token_hash bytea,
  p_source_table text,
  p_source_key text,
  p_transform_version integer,
  p_fingerprint bytea,
  p_batch_key text,
  p_target_id uuid,
  p_kind text,
  p_name text,
  p_source text,
  p_address text,
  p_site uuid,
  p_assignee uuid,
  p_created_by uuid,
  p_created_at timestamptz,
  p_email text,
  p_phone text
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    existing weft.import_records%rowtype;
    target_contact weft.contacts%rowtype;
    has_local_edits boolean;
    receipt_id uuid;
  begin
    sess := weft.import_require_open_session(p_session, p_token_hash, 'contacts', p_batch_key);

    if not exists (select from weft.sites s where s.company_id = company and s.id = p_site) then
      raise exception 'import_invalid_site' using errcode = '22023';
    end if;
    if not weft.import_person_in_company(company, p_assignee, p_site) then
      raise exception 'import_invalid_assignee' using errcode = '22023';
    end if;
    if not weft.import_person_in_company(company, p_created_by, null) then
      raise exception 'import_invalid_author' using errcode = '22023';
    end if;

    select r.* into existing
      from weft.import_records r
     where r.company_id = company
       and r.source = sess.source
       and r.source_table = p_source_table
       and r.source_key = p_source_key
     for update;

    if existing.id is not null then
      if existing.target_kind <> 'contact' then
        raise exception 'import_target_kind_mismatch' using errcode = '22023';
      end if;
      if p_transform_version < existing.transform_version then
        raise exception 'import_version_downgrade' using errcode = '22023';
      end if;
      if existing.fingerprint = p_fingerprint
         and existing.transform_version = p_transform_version
         and existing.outcome in ('applied', 'updated') then
        -- Never record a succeeded core.contact.imported fact for an unchanged replay.
        raise exception 'import_already_applied' using errcode = 'P0005';
      end if;

      select c.* into target_contact
        from weft.contacts c
       where c.company_id = company and c.id = existing.target_id
       for update;

      has_local_edits := exists (
        select from weft.audit_facts f
         where f.company_id = company
           and f.target_kind = 'contact'
           and f.target_id = existing.target_id
           and f.outcome = 'succeeded'
           and f.action_id not in ('core.contact.imported', 'core.contact.import_conflict')
           and f.occurred_at >= existing.first_imported_at
      );

      if target_contact.id is null or target_contact.merged_into is not null or has_local_edits then
        -- Never record a succeeded core.contact.imported fact on a conflict;
        -- caller records core.contact.import_conflict instead.
        raise exception 'import_conflict' using errcode = 'P0004';
      end if;

      update weft.contacts
         set kind = p_kind,
             name = p_name,
             source = p_source,
             address = p_address,
             site_id = p_site,
             assignee = p_assignee
       where company_id = company and id = existing.target_id;

      -- Legacy source holds a single email and phone per contact: replace channels.
      delete from weft.contact_channels
       where company_id = company and contact_id = existing.target_id and kind = 'email';
      if p_email is not null then
        insert into weft.contact_channels (company_id, contact_id, kind, value)
        values (company, existing.target_id, 'email', p_email);
      end if;

      delete from weft.contact_channels
       where company_id = company and contact_id = existing.target_id and kind = 'phone';
      if p_phone is not null then
        insert into weft.contact_channels (company_id, contact_id, kind, value)
        values (company, existing.target_id, 'phone', p_phone);
      end if;

      update weft.import_records
         set session_id = sess.id,
             transform_version = p_transform_version,
             fingerprint = p_fingerprint,
             outcome = 'updated',
             batch_key = p_batch_key,
             last_fact_id = p_call,
             original_author = p_created_by,
             original_created_at = coalesce(p_created_at, original_created_at),
             updated_at = now()
       where company_id = company and id = existing.id;

      return jsonb_build_object(
        'outcome', 'updated',
        'targetId', existing.target_id,
        'receiptId', existing.id
      );
    end if;

    insert into weft.contacts
      (company_id, id, kind, name, source, address, site_id, assignee, created_by, created_at)
    values (
      company, p_target_id, p_kind, p_name, p_source, p_address,
      p_site, p_assignee, p_created_by, coalesce(p_created_at, now())
    );

    if p_email is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_target_id, 'email', p_email)
      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;
    if p_phone is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_target_id, 'phone', p_phone)
      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;

    insert into weft.import_records (
      company_id, session_id, source, source_table, source_key,
      transform_version, fingerprint, target_kind, target_id,
      outcome, batch_key, last_fact_id, original_author, original_created_at
    ) values (
      company, sess.id, sess.source, p_source_table, p_source_key,
      p_transform_version, p_fingerprint, 'contact', p_target_id,
      'applied', p_batch_key, p_call, p_created_by, coalesce(p_created_at, now())
    )
    returning id into receipt_id;

    return jsonb_build_object(
      'outcome', 'applied',
      'targetId', p_target_id,
      'receiptId', receipt_id
    );
  end
  $$;
revoke all on function weft.import_apply_contact(
  uuid, uuid, bytea, text, text, integer, bytea, text, uuid, text, text, text, text, uuid, uuid, uuid, timestamptz, text, text
) from public;
grant execute on function weft.import_apply_contact(
  uuid, uuid, bytea, text, text, integer, bytea, text, uuid, text, text, text, text, uuid, uuid, uuid, timestamptz, text, text
) to weft_business;

-- Records a distinct import conflict fact and updates the receipt outcome to
-- 'conflict' without modifying the destination contact.
create function weft.import_record_contact_conflict(
  p_call uuid,
  p_session uuid,
  p_token_hash bytea,
  p_source_table text,
  p_source_key text,
  p_batch_key text
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    existing weft.import_records%rowtype;
  begin
    sess := weft.import_require_open_session(p_session, p_token_hash, 'contacts', p_batch_key);

    select r.* into existing
      from weft.import_records r
     where r.company_id = company
       and r.source = sess.source
       and r.source_table = p_source_table
       and r.source_key = p_source_key
     for update;

    if existing.id is null or existing.target_kind <> 'contact' then
      raise exception 'import_receipt_missing' using errcode = '22023';
    end if;

    update weft.import_records
       set session_id = sess.id,
           outcome = 'conflict',
           batch_key = p_batch_key,
           last_fact_id = p_call,
           updated_at = now()
     where company_id = company and id = existing.id;

    return jsonb_build_object(
      'outcome', 'conflict',
      'targetId', existing.target_id,
      'receiptId', existing.id
    );
  end
  $$;
revoke all on function weft.import_record_contact_conflict(uuid, uuid, bytea, text, text, text) from public;
grant execute on function weft.import_record_contact_conflict(uuid, uuid, bytea, text, text, text) to weft_business;

-- 9. Enrich record history so imported and conflicted entries are clearly
-- distinguished and expose original historical author and timestamp.
alter function weft.record_history_for(text, uuid, uuid) rename to record_history_without_imports;
revoke all on function weft.record_history_without_imports(text, uuid, uuid) from weft_business, weft_assistant;
create function weft.record_history_for(p_kind text, p_record uuid, p_after uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
  base jsonb := weft.record_history_without_imports(p_kind, p_record, p_after);
begin
  if base is null then return null; end if;
  return jsonb_set(base, '{rows}', (
    select coalesce(jsonb_agg(e.row || case
      when a.action_id in ('core.contact.imported', 'core.contact.import_conflict') then
        jsonb_build_object(
          'imported', true,
          'importConflict', a.action_id = 'core.contact.import_conflict'
        )
        || case when src.source is not null then jsonb_build_object('importSource', src.source) else '{}'::jsonb end
        || case when src.original_author is not null then jsonb_build_object('originalAuthorName', weft.person_name_for(viewer, src.original_author)) else '{}'::jsonb end
        || case when src.original_created_at is not null then jsonb_build_object('originalOccurredAt', src.original_created_at) else '{}'::jsonb end
      else '{}'::jsonb
    end order by e.n), '[]')
    from jsonb_array_elements(base->'rows') with ordinality e(row, n)
    left join weft.audit_facts a on a.company_id = company
      and a.id = (e.row->>'id')::uuid
    left join lateral (
      select r.source, r.original_author, r.original_created_at
        from weft.import_records r
       where r.company_id = a.company_id
         and r.target_kind = a.target_kind
         and r.target_id = a.target_id
       order by r.updated_at desc, r.id desc
       limit 1
    ) src on a.action_id in ('core.contact.imported', 'core.contact.import_conflict')
  ));
end $$;
revoke all on function weft.record_history_for(text, uuid, uuid) from public;
grant execute on function weft.record_history_for(text, uuid, uuid) to weft_business, weft_assistant;
