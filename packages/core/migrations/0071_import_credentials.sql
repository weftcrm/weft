-- SPDX-License-Identifier: AGPL-3.0-only
-- S64: Pre-existing imported password hashes (bcrypt), atomic upgrade to native
-- scrypt on first valid sign-in with concurrency and password-reset precedence,
-- dedicated credential import function on weft_business, and S60 follow-ups.

-- 1. S60 follow-up: restrict import_require_owner to web credentials only so a
-- confirmed assistant session (which also carries a session_id) can never run
-- historical import operations.
create or replace function weft.import_require_owner() returns uuid
  language plpgsql stable set search_path = ''
  as $$
  declare
    v_company uuid := weft.require_company();
    v_person uuid := weft.require_full_person();
  begin
    if not exists (
      select from weft.session_proofs p
        join weft_auth.sessions s on s.id = p.session_id
        join weft_auth.users u on u.id = s.user_id
       where p.company_id = v_company
         and p.xact = pg_catalog.pg_current_xact_id_if_assigned()
         and p.person = v_person
         and p.credential = 'web'
         and s.user_id = v_person
         and s.second_factor_at is not null
         and u.two_factor_enabled
    ) then
      raise exception 'import_second_factor_required' using errcode = '42501';
    end if;

    if not exists (
      select from weft.user_roles u
        join weft.roles r on r.company_id = u.company_id and r.id = u.role_id
       where u.company_id = v_company and u.user_id = v_person and r.ready_key = 'owner'
    ) or not weft.grant_covers(v_person, 'company', 'update', '{import}', null, null, null) then
      raise exception 'import_owner_required' using errcode = '42501';
    end if;

    return v_person;
  end
  $$;
revoke all on function weft.import_require_owner() from public;

-- 2. S60 follow-up: serialize concurrent contact imports per (company, source,
-- source_table, source_key) and distinguish an already-recorded conflict
-- (P0006) so racing calls do not record duplicate import_conflict facts.
create or replace function weft.import_apply_contact(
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

    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'weft.import_contact:' || company::text || ':' || sess.source || ':'
          || p_source_table || ':' || p_source_key,
        0
      )
    );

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
        if existing.outcome = 'conflict' then
          raise exception 'import_conflict_recorded' using errcode = 'P0006';
        end if;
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

-- 2b. S60 follow-up: serialize concurrent conflict recording across separate
-- processes/connections using the same advisory lock as import_apply_contact
-- and refuse duplicate conflict recording with P0006.
create or replace function weft.import_record_contact_conflict(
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

    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'weft.import_contact:' || company::text || ':' || sess.source || ':'
          || p_source_table || ':' || p_source_key,
        0
      )
    );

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

    if existing.outcome = 'conflict' then
      raise exception 'import_conflict_recorded' using errcode = 'P0006';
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
revoke all on function weft.import_record_contact_conflict(
  uuid, uuid, bytea, text, text, text
) from public;
grant execute on function weft.import_record_contact_conflict(
  uuid, uuid, bytea, text, text, text
) to weft_business;

-- 3. Recognized imported password hash and native scrypt hash checks.
-- Only standard bcrypt ($2a$, $2b$, $2y$, cost 04..12, 60 ASCII chars) is
-- accepted as an imported pre-existing hash. Native Better Auth scrypt hashes
-- are 32 lowercase hex chars, colon, 128 lowercase hex chars.
create function weft_auth.is_recognized_imported_hash(p_hash text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_hash is not null
       and p_hash ~ '^\$2[aby]\$(0[4-9]|1[0-2])\$[./A-Za-z0-9]{53}$'
  $$;
revoke all on function weft_auth.is_recognized_imported_hash(text) from public;

create function weft_auth.is_native_scrypt_hash(p_hash text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_hash is not null
       and p_hash ~ '^[0-9a-f]{32}:[0-9a-f]{128}$'
  $$;
revoke all on function weft_auth.is_native_scrypt_hash(text) from public;

-- 4. Imported credential state tracking (no hashes or secrets stored here).
create table weft_auth.imported_credentials (
  user_id uuid not null primary key references weft_auth.users (id) on delete cascade,
  algorithm text not null,
  imported_at timestamptz not null default now(),
  upgraded_at timestamptz,
  upgraded_reason text,
  constraint imported_credentials_algorithm check (algorithm in ('bcrypt')),
  constraint imported_credentials_upgraded check (
    (upgraded_at is null and upgraded_reason is null)
    or (
      upgraded_at is not null
      and upgraded_reason in ('sign_in', 'password_reset', 'password_change')
    )
  )
);

grant select on weft_auth.imported_credentials to weft_runtime;

-- Automatically track recognized bcrypt hashes inserted on credential accounts
-- (such as the one-time first-owner setup path) and mark them upgraded whenever
-- a password reset or password change replaces the stored hash.
create function weft_auth.sync_imported_credential() returns trigger
  language plpgsql security definer set search_path = ''
  as $$
  begin
    if new.provider_id <> 'credential' then
      return null;
    end if;

    if tg_op = 'INSERT' then
      if weft_auth.is_recognized_imported_hash(new.password) then
        insert into weft_auth.imported_credentials (user_id, algorithm, imported_at)
        values (new.user_id, 'bcrypt', pg_catalog.clock_timestamp())
        on conflict (user_id) do update
          set algorithm = excluded.algorithm,
              imported_at = excluded.imported_at,
              upgraded_at = null,
              upgraded_reason = null;
      end if;
      return null;
    end if;

    if new.password is distinct from old.password
       and not weft_auth.is_recognized_imported_hash(new.password) then
      update weft_auth.imported_credentials
         set upgraded_at = pg_catalog.clock_timestamp(),
             upgraded_reason = 'password_reset'
       where user_id = new.user_id
         and upgraded_at is null;
    end if;

    return null;
  end
  $$;
revoke all on function weft_auth.sync_imported_credential() from public;

create trigger accounts_sync_imported_credential_insert
  after insert on weft_auth.accounts
  for each row execute function weft_auth.sync_imported_credential();

create trigger accounts_sync_imported_credential_update
  after update of password on weft_auth.accounts
  for each row execute function weft_auth.sync_imported_credential();

-- 5. Atomic first-sign-in upgrade from recognized imported bcrypt hash to
-- native Better Auth scrypt hash. Granted ONLY to weft_runtime.
--
-- Locking weft_auth.users FOR UPDATE serializes concurrent sign-ins and any
-- racing password reset or lockout:
-- - Locked or deactivated account -> returns 'locked', no upgrade.
-- - Credential version changed (password reset or password change won) ->
--   returns 'stale', never overwrites the new hash.
-- - Still holding the exact recognized imported hash whose SHA-256 matches
--   p_expected_hash_sha256 -> upgrades atomically to p_new_hash without bumping
--   credential_version (password did not change) and returns 'upgraded'.
-- - Already upgraded to native scrypt at the same credential_version (a
--   concurrent sign-in won the race) -> preserves the first winner's hash and
--   returns 'already_upgraded'.
-- - Replaced by a different imported hash meanwhile -> returns 'stale'.
create function weft_auth.upgrade_imported_password(
  p_user_id uuid,
  p_expected_version integer,
  p_expected_hash_sha256 bytea,
  p_new_hash text
) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person record;
    acct record;
  begin
    if p_user_id is null or p_expected_version is null or p_expected_version < 1 then
      raise exception 'invalid upgrade_imported_password arguments' using errcode = '22023';
    end if;
    if p_expected_hash_sha256 is null or pg_catalog.octet_length(p_expected_hash_sha256) <> 32 then
      raise exception 'expected hash sha256 required for upgrade' using errcode = '22023';
    end if;
    if not weft_auth.is_native_scrypt_hash(p_new_hash) then
      raise exception 'native scrypt hash required for upgrade' using errcode = '22023';
    end if;

    select u.id, u.credential_version, u.deactivated_at
      into person
      from weft_auth.users u
     where u.id = p_user_id
     for update;
    if not found or person.deactivated_at is not null then
      return 'locked';
    end if;

    if exists (
      select from weft_auth.account_locks l
       where l.user_id = p_user_id
         and l.locked_until > pg_catalog.clock_timestamp()
    ) then
      return 'locked';
    end if;

    if person.credential_version <> p_expected_version then
      return 'stale';
    end if;

    select a.id, a.password
      into acct
      from weft_auth.accounts a
     where a.user_id = p_user_id
       and a.provider_id = 'credential'
     for update;
    if not found then
      return 'missing';
    end if;

    if weft_auth.is_recognized_imported_hash(acct.password) then
      if pg_catalog.sha256(pg_catalog.convert_to(acct.password, 'UTF8'))
         is distinct from p_expected_hash_sha256 then
        return 'stale';
      end if;

      insert into weft_auth.imported_credentials
        (user_id, algorithm, imported_at, upgraded_at, upgraded_reason)
      values (
        p_user_id, 'bcrypt', pg_catalog.clock_timestamp(),
        pg_catalog.clock_timestamp(), 'sign_in'
      )
      on conflict (user_id) do update
        set upgraded_at = pg_catalog.clock_timestamp(),
            upgraded_reason = 'sign_in';

      update weft_auth.accounts
         set password = p_new_hash,
             updated_at = pg_catalog.now()
       where id = acct.id;

      return 'upgraded';
    end if;

    if weft_auth.is_native_scrypt_hash(acct.password) then
      return 'already_upgraded';
    end if;

    return 'stale';
  end
  $$;
revoke all on function weft_auth.upgrade_imported_password(uuid, integer, bytea, text) from public;
grant execute on function weft_auth.upgrade_imported_password(uuid, integer, bytea, text) to weft_runtime;

-- 6. Dedicated owner-only credential import action on weft_business.
-- Never stores password hashes in audit_facts, audit_bodies, or import_records.
-- Never transfers sessions, API keys, OAuth tokens, OTP secrets, or recovery
-- codes. Never downgrades an already-native scrypt credential back to bcrypt.
insert into weft_meta.actions (
  action_id, action_version, target_kind, allow_system, keep_days,
  grant_resource, grant_operation, grant_fields, changes_team
) values (
  'core.credential.imported', 1, 'company', '{}', null,
  'company', 'update', '{import}', false
);

create function weft.import_set_password_hash(
  p_call uuid,
  p_session uuid,
  p_token_hash bytea,
  p_source_table text,
  p_source_key text,
  p_transform_version integer,
  p_batch_key text,
  p_user_id uuid,
  p_password_hash text
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    person record;
    acct record;
    existing weft.import_records%rowtype;
    fp bytea;
    receipt_id uuid;
  begin
    sess := weft.import_require_open_session(p_session, p_token_hash, 'credentials', p_batch_key);

    if not weft_auth.is_recognized_imported_hash(p_password_hash) then
      raise exception 'import_unrecognized_password_hash' using errcode = '22023';
    end if;

    if not weft.import_person_in_company(company, p_user_id, null) then
      raise exception 'import_invalid_user' using errcode = '22023';
    end if;

    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'weft.import_credential:' || company::text || ':' || sess.source || ':'
          || p_source_table || ':' || p_source_key,
        0
      )
    );

    select u.id, u.credential_version
      into person
      from weft_auth.users u
     where u.id = p_user_id
     for update;
    if not found then
      raise exception 'import_invalid_user' using errcode = '22023';
    end if;

    select a.id, a.password
      into acct
      from weft_auth.accounts a
     where a.user_id = p_user_id
       and a.provider_id = 'credential'
     for update;

    -- Receipt fingerprint contains no password hash or secret material.
    fp := pg_catalog.sha256(
      pg_catalog.convert_to('imported_credential:v1:' || p_user_id::text || ':bcrypt', 'UTF8')
    );

    select r.* into existing
      from weft.import_records r
     where r.company_id = company
       and r.source = sess.source
       and r.source_table = p_source_table
       and r.source_key = p_source_key
     for update;

    if existing.id is not null then
      if existing.target_kind <> 'imported_credential' or existing.target_id <> p_user_id then
        raise exception 'import_target_kind_mismatch' using errcode = '22023';
      end if;
      if p_transform_version < existing.transform_version then
        raise exception 'import_version_downgrade' using errcode = '22023';
      end if;
    end if;

    -- Never downgrade a user who already has a native scrypt hash or already
    -- upgraded their imported credential. (Do not block solely on
    -- credential_version > 1, which also rises on reactivation or 2FA reset.)
    if exists (
         select from weft_auth.imported_credentials ic
          where ic.user_id = p_user_id and ic.upgraded_at is not null
       )
       or (acct.id is not null and weft_auth.is_native_scrypt_hash(acct.password)) then
      raise exception 'import_credential_already_native' using errcode = 'P0004';
    end if;

    if existing.id is not null
       and existing.transform_version = p_transform_version
       and acct.id is not null
       and acct.password = p_password_hash then
      raise exception 'import_already_applied' using errcode = 'P0005';
    end if;

    if acct.id is null then
      insert into weft_auth.accounts
        (user_id, account_id, provider_id, password, created_at, updated_at)
      values (
        p_user_id, p_user_id::text, 'credential', p_password_hash,
        pg_catalog.now(), pg_catalog.now()
      );
    else
      if acct.password is distinct from p_password_hash
         and weft_auth.is_recognized_imported_hash(acct.password) then
        -- Replacing an existing imported hash invalidates prior sessions and
        -- bumps credential_version so any in-flight sign-in against the old
        -- hash cannot open a session or overwrite the new hash.
        update weft_auth.users
           set credential_version = credential_version + 1,
               updated_at = pg_catalog.now()
         where id = p_user_id;
        delete from weft_auth.sessions where user_id = p_user_id;
      end if;

      update weft_auth.accounts
         set password = p_password_hash,
             updated_at = pg_catalog.now()
       where id = acct.id;

      insert into weft_auth.imported_credentials (user_id, algorithm, imported_at)
      values (p_user_id, 'bcrypt', pg_catalog.clock_timestamp())
      on conflict (user_id) do update
        set algorithm = excluded.algorithm,
            imported_at = excluded.imported_at,
            upgraded_at = null,
            upgraded_reason = null;
    end if;

    if existing.id is null then
      insert into weft.import_records (
        company_id, session_id, source, source_table, source_key,
        transform_version, fingerprint, target_kind, target_id,
        outcome, batch_key, last_fact_id
      ) values (
        company, sess.id, sess.source, p_source_table, p_source_key,
        p_transform_version, fp, 'imported_credential', p_user_id,
        'applied', p_batch_key, p_call
      )
      returning id into receipt_id;

      return jsonb_build_object(
        'outcome', 'applied',
        'targetId', p_user_id,
        'receiptId', receipt_id
      );
    end if;

    update weft.import_records
       set session_id = sess.id,
           transform_version = p_transform_version,
           fingerprint = fp,
           outcome = 'updated',
           batch_key = p_batch_key,
           last_fact_id = p_call,
           updated_at = now()
     where company_id = company and id = existing.id;

    return jsonb_build_object(
      'outcome', 'updated',
      'targetId', p_user_id,
      'receiptId', existing.id
    );
  end
  $$;
revoke all on function weft.import_set_password_hash(
  uuid, uuid, bytea, text, text, integer, text, uuid, text
) from public;
grant execute on function weft.import_set_password_hash(
  uuid, uuid, bytea, text, text, integer, text, uuid, text
) to weft_business;
