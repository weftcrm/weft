-- SPDX-License-Identifier: AGPL-3.0-only
-- Preserve the installed S23 checksums while tightening file admission,
-- publication and retention.

alter table weft.files add column attach_call uuid;
create unique index files_attach_call on weft.files (company_id, attach_call)
  where attach_call is not null;

alter table weft.file_byte_drops add column retry_after timestamptz not null default '-infinity';
create index file_byte_drops_retry on weft.file_byte_drops (company_id, retry_after, id);

-- Once the old implementation recorded a call, only audit content retained
-- the file ID. Backfill outstanding drafts so abandoning them can erase the
-- premature fact, including when upgrading an existing S23 installation.
alter table weft.files no force row level security;
alter table weft.audit_content no force row level security;
alter table weft.audit_facts no force row level security;
update weft.files f
   set attach_call = a.fact_id
  from weft.audit_content a
  join weft.audit_facts fact on fact.company_id = a.company_id and fact.id = a.fact_id
 where fact.action_id = 'core.contact.file_added'
   and fact.outcome = 'succeeded'
   and f.company_id = a.company_id
   and f.id::text = a.body->'previous'->>0
   and f.published_at is null;
alter table weft.audit_facts force row level security;
alter table weft.audit_content force row level security;
alter table weft.files force row level security;

-- A caller checks this privilege before exposing Files or reading an upload.
create function weft.contact_file_assert_read(p_contact uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    perform weft.lock_team(weft.require_company());
    perform weft.file_contact_readable(weft.require_full_person(), p_contact);
  end
  $$;
revoke all on function weft.contact_file_assert_read(uuid) from public;
grant execute on function weft.contact_file_assert_read(uuid) to weft_business;

-- Keep the limits result shape for callers from earlier installations.
create or replace function weft.file_limits()
  returns table (
    max_bytes bigint,
    max_per_record integer,
    max_per_company integer,
    capability_days integer,
    name_max integer,
    retention_days integer,
    sweep_batch integer,
    max_active_links integer
  )
  language sql stable security definer set search_path = ''
  as $$
    select 8388608::bigint, 10, null::integer, 7, 120, 365, 100, 20
  $$;

-- Both ways of making a file live take the same contact lock before counting.
create function weft.file_lock_quota(p_company uuid, p_contact uuid) returns void
  language sql volatile set search_path = ''
  as $$
    select pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext('weft.files.quota'),
      pg_catalog.hashtext(p_company::text || ':' || p_contact::text)
    )
  $$;
revoke all on function weft.file_lock_quota(uuid, uuid) from public;

create function weft.file_check_quota(p_company uuid, p_contact uuid) returns void
  language plpgsql stable set search_path = ''
  as $$
  begin
    if (
      select count(*) from (
        select 1 from weft.files f
         where f.company_id = p_company and f.contact_id = p_contact
           and f.removed_at is null and f.published_at is not null
         limit 10
      ) at_limit
    ) >= 10 then
      raise exception 'too many files on this record' using errcode = 'WFF02';
    end if;
  end
  $$;
revoke all on function weft.file_check_quota(uuid, uuid) from public;

create or replace function weft.files_limit_upload() returns trigger
  language plpgsql security definer set search_path = ''
  as $$
  begin
    perform weft.disk_admits('upload');
    if new.byte_size is null or new.byte_size > 8388608 then
      raise exception 'this file is larger than 8 MB' using errcode = 'WFF01';
    end if;
    if new.byte_size < 1 then
      raise exception 'file_empty' using errcode = '22023';
    end if;
    if new.media_type not in ('application/pdf', 'image/jpeg', 'image/png') then
      raise exception 'this file type is not allowed' using errcode = 'WFF04';
    end if;
    if new.published_at is not null then
      perform weft.file_lock_quota(new.company_id, new.contact_id);
      perform weft.file_check_quota(new.company_id, new.contact_id);
    end if;
    return new;
  end
  $$;

create or replace function weft.contact_file_add(
  p_call uuid,
  p_contact uuid,
  p_file uuid,
  p_upload uuid,
  p_display_name text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid;
    company uuid;
    cleaned text;
    stored_sha bytea;
    stored_size bigint;
    stored_type text;
  begin
    if p_file is null or p_upload is null then
      raise exception 'file' using errcode = '22023';
    end if;
    cleaned := weft.file_clean_name(p_display_name);
    perform weft.lock_team(weft.require_company());
    person := weft.require_full_person();
    perform weft.file_contact_readable(person, p_contact);
    company := weft.team_effect(p_call, 'core.contact.file_added', 'contact', p_contact);
    delete from weft.file_uploads u
     where u.company_id = company
       and u.id = p_upload
    returning u.sha256, u.byte_size, u.media_type
      into stored_sha, stored_size, stored_type;
    if stored_sha is null then
      raise exception 'file' using errcode = '22023';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(stored_sha, 'hex'))::bigint
    );
    insert into weft.files (
      company_id, id, contact_id, sha256, byte_size, media_type, display_name, added_by, attach_call
    ) values (
      company, p_file, p_contact, stored_sha, stored_size, stored_type, cleaned, person, p_call
    );
    update weft.team_effects e
       set previous = array[p_file::text]
     where e.id = p_call;
    return array[p_file::text];
  end
  $$;

create or replace function weft.contact_file_remove(p_call uuid, p_contact uuid, p_file uuid)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid;
    company uuid;
  begin
    if p_file is null then
      raise exception 'file' using errcode = '22023';
    end if;
    perform weft.lock_team(weft.require_company());
    person := weft.require_full_person();
    perform weft.file_contact_readable(person, p_contact);
    company := weft.team_effect(p_call, 'core.contact.file_removed', 'contact', p_contact);
    update weft.files f
       set removed_at = pg_catalog.clock_timestamp(),
           retain_until = pg_catalog.clock_timestamp() + interval '365 days',
           revision = f.revision + 1
     where f.company_id = company
       and f.id = p_file
       and f.contact_id = p_contact
       and f.removed_at is null
       and f.published_at is not null;
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    update weft.team_effects e
       set previous = array[p_file::text]
     where e.id = p_call;
    return array[p_file::text];
  end
  $$;

create or replace function weft.contact_file_restore(p_call uuid, p_contact uuid, p_file uuid)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid;
    company uuid;
  begin
    if p_file is null then
      raise exception 'file' using errcode = '22023';
    end if;
    perform weft.lock_team(weft.require_company());
    person := weft.require_full_person();
    perform weft.file_contact_readable(person, p_contact);
    company := weft.team_effect(p_call, 'core.contact.file_restored', 'contact', p_contact);
    if not exists (
      select from weft.files f
       where f.company_id = company
         and f.id = p_file
         and f.contact_id = p_contact
         and f.removed_at is not null
         and f.published_at is not null
         and f.retain_until > pg_catalog.clock_timestamp()
    ) then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    perform weft.file_lock_quota(company, p_contact);
    perform weft.file_check_quota(company, p_contact);
    update weft.files f
       set removed_at = null,
           retain_until = null,
           revision = f.revision + 1
     where f.company_id = company
       and f.id = p_file
       and f.contact_id = p_contact
       and f.removed_at is not null
       and f.retain_until > pg_catalog.clock_timestamp();
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    update weft.file_capabilities cap
       set revoked_at = pg_catalog.clock_timestamp()
     where cap.company_id = company
       and cap.file_id = p_file
       and cap.revoked_at is null;
    update weft.team_effects e
       set previous = array[p_file::text]
     where e.id = p_call;
    return array[p_file::text];
  end
  $$;

create or replace function weft.contact_file_capability_create(
  p_call uuid,
  p_contact uuid,
  p_file uuid,
  p_capability uuid,
  p_token_hash bytea
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid;
    company uuid;
    active integer;
  begin
    if p_file is null
      or p_capability is null
      or p_token_hash is null
      or pg_catalog.octet_length(p_token_hash) <> 32 then
      raise exception 'file' using errcode = '22023';
    end if;
    perform weft.lock_team(weft.require_company());
    person := weft.require_full_person();
    perform weft.file_contact_readable(person, p_contact);
    company := weft.team_effect(
      p_call, 'core.contact.file_capability_created', 'contact', p_contact
    );
    if not exists (
      select from weft.files f
       where f.company_id = company
         and f.id = p_file
         and f.contact_id = p_contact
         and f.removed_at is null
         and f.published_at is not null
    ) then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    delete from weft.file_capabilities cap
     where cap.id in (
       select old.id
         from weft.file_capabilities old
        where old.company_id = company
          and old.file_id = p_file
          and (old.revoked_at is not null or old.expires_at <= pg_catalog.clock_timestamp())
        order by old.id
        limit 100
     );
    select count(*)::integer into active
      from (
        select cap.id
          from weft.file_capabilities cap
         where cap.company_id = company and cap.file_id = p_file
           and cap.revoked_at is null and cap.expires_at > pg_catalog.statement_timestamp()
         limit 20
      ) available;
    if active >= 20 then
      raise exception 'this file cannot take another download link' using errcode = 'WFF05';
    end if;
    select count(*)::integer into active
      from (
        select cap.id
          from weft.files f
          join weft.file_capabilities cap on cap.company_id = f.company_id and cap.file_id = f.id
         where f.company_id = company and f.contact_id = p_contact
           and f.removed_at is null and f.published_at is not null
           and cap.revoked_at is null and cap.expires_at > pg_catalog.statement_timestamp()
         limit 220
      ) available;
    if active >= 220 then
      raise exception 'this contact cannot take another download link' using errcode = 'WFF05';
    end if;
    insert into weft.file_capabilities (
      company_id, id, file_id, token_hash, expires_at, created_by
    ) values (
      company,
      p_capability,
      p_file,
      p_token_hash,
      pg_catalog.clock_timestamp() + interval '7 days',
      person
    );
    update weft.team_effects e
       set previous = array[p_file::text, p_capability::text]
     where e.id = p_call;
    return array[p_file::text, p_capability::text];
  end
  $$;

create or replace function weft.contact_file_capability_revoke(
  p_call uuid,
  p_contact uuid,
  p_file uuid,
  p_capability uuid
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid;
    company uuid;
  begin
    if p_file is null or p_capability is null then
      raise exception 'file' using errcode = '22023';
    end if;
    perform weft.lock_team(weft.require_company());
    person := weft.require_full_person();
    perform weft.file_contact_readable(person, p_contact);
    company := weft.team_effect(
      p_call, 'core.contact.file_capability_revoked', 'contact', p_contact
    );
    update weft.file_capabilities cap
       set revoked_at = pg_catalog.clock_timestamp()
      from weft.files f
     where cap.company_id = company
       and cap.id = p_capability
       and cap.file_id = p_file
       and cap.revoked_at is null
       and f.company_id = company
       and f.id = p_file
       and f.contact_id = p_contact
       and f.published_at is not null;
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    update weft.team_effects e
       set previous = array[p_file::text, p_capability::text]
     where e.id = p_call;
    return array[p_file::text, p_capability::text];
  end
  $$;

-- Earlier S23 could admit an eleventh file during a restore race. Keep
-- that file and its links manageable until the contact is below quota.
create or replace function weft.contact_files_for(p_contact uuid)
  returns table (
    id uuid,
    byte_size bigint,
    media_type text,
    display_name text,
    added_at timestamptz
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    perform weft.require_company();
    begin
      perform weft.file_contact_readable(weft.require_full_person(), p_contact);
    exception
      when sqlstate 'P0002' then
        return;
    end;
    return query
      select f.id, f.byte_size, f.media_type, f.display_name, f.added_at
        from weft.files f
       where f.contact_id = p_contact
         and f.removed_at is null
         and f.published_at is not null
       order by f.added_at desc, f.id desc
       limit 11;
  end
  $$;

create or replace function weft.contact_file_capabilities_for(p_contact uuid)
  returns table (id uuid, file_id uuid, expires_at timestamptz)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    perform weft.require_company();
    begin
      perform weft.file_contact_readable(weft.require_full_person(), p_contact);
    exception
      when sqlstate 'P0002' then
        return;
    end;
    return query
      select cap.id, cap.file_id, cap.expires_at
        from weft.file_capabilities cap
        join weft.files f on f.id = cap.file_id
       where f.contact_id = p_contact
         and f.removed_at is null
         and f.published_at is not null
         and cap.revoked_at is null
         and cap.expires_at > pg_catalog.statement_timestamp()
       order by cap.created_at desc, cap.id desc
       limit 220;
  end
  $$;

-- Publication holds the digest lock while it links or checks bytes. The
-- reaper uses the same lock before unlinking, and abandonment takes it before
-- dropping the last pending reference.
create function weft.file_publish_hold(p_file uuid) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    hash bytea;
  begin
    select f.sha256 into hash
      from weft.files f
     where f.company_id = company and f.id = p_file;
    if not found then return null; end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(hash, 'hex'))::bigint
    );
    return (
      select case when f.published_at is not null then 'published' else 'pending' end
        from weft.files f
       where f.company_id = company and f.id = p_file and f.removed_at is null
    );
  end
  $$;
revoke all on function weft.file_publish_hold(uuid) from public;
grant execute on function weft.file_publish_hold(uuid) to weft_runtime, weft_jobs;

create or replace function weft.file_publish(p_file uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    item weft.files%rowtype;
  begin
    if p_file is null then
      raise exception 'file' using errcode = '22023';
    end if;
    select f.* into item
      from weft.files f
     where f.company_id = company
       and f.id = p_file;
    if not found or item.published_at is not null or item.removed_at is not null then
      return;
    end if;
    perform weft.file_lock_quota(company, item.contact_id);
    perform weft.file_check_quota(company, item.contact_id);
    update weft.files f
       set published_at = pg_catalog.clock_timestamp()
     where f.company_id = company
       and f.id = p_file
       and f.published_at is null
       and f.removed_at is null;
  end
  $$;

drop function weft.file_quota_block(uuid, uuid);

-- Only a still-unpublished attachment can retract its premature audit fact.
create policy audit_facts_unpublished_file_delete on weft.audit_facts for delete
  using (
    company_id = weft.current_company_id() and action_id = 'core.contact.file_added'
    and outcome = 'succeeded' and exists (
      select from weft.files pending
       where pending.company_id = audit_facts.company_id and pending.attach_call = audit_facts.id
         and pending.published_at is null
    )
  );

create or replace function weft.file_abandon(p_file uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    item weft.files%rowtype;
  begin
    if weft.file_publish_hold(p_file) is distinct from 'pending' then return; end if;
    select f.* into item
      from weft.files f
     where f.company_id = company and f.id = p_file
       and f.published_at is null and f.removed_at is null
     for update;
    if not found then return; end if;

    -- A pending attachment has no usable links and no history entry.
    delete from weft.audit_facts f where f.company_id = company and f.id = item.attach_call;
    delete from weft.team_effects e where e.company_id = company and e.id = item.attach_call;
    delete from weft.action_attempts a where a.company_id = company and a.id = item.attach_call;
    delete from weft.files f where f.company_id = company and f.id = item.id;

    insert into weft.file_byte_drops (company_id, sha256)
    values (company, item.sha256)
    on conflict (company_id, sha256) do nothing;
  end
  $$;

create or replace function weft.history_fact_visible(
  p_person uuid,p_kind text,p_anchor uuid,p_fields text[],f weft.audit_facts,p_actor_search boolean default false
) returns boolean language sql stable set search_path = ''
  as $$
    select case f.action_id
      when 'core.contact.custom_value_changed' then 'custom_fields' = any(weft.contact_custom_read_fields(p_fields))
      when 'core.contact.private_custom_value_changed' then 'private_custom_fields' = any(weft.contact_custom_read_fields(p_fields))
      else true end
    and not (
      f.action_id = 'core.contact.file_added' and f.outcome = 'succeeded'
      and exists (
        select from weft.files pending
         where pending.company_id = f.company_id and pending.attach_call = f.id
           and pending.published_at is null
      )
    )
    and weft.history_fact_visible_s20(p_person,p_kind,p_anchor,p_fields,f,p_actor_search)
  $$;

create or replace function weft.file_pending_drops(p_limit integer) returns setof bytea
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    batch integer := least(greatest(coalesce(p_limit, 100), 1), 100);
  begin
    perform weft.require_company();
    return query
      select d.sha256
        from weft.file_byte_drops d
       where d.retry_after <= pg_catalog.statement_timestamp()
       order by d.retry_after, d.id
       limit batch;
  end
  $$;

create function weft.file_drop_retry(p_sha256 bytea) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    perform weft.require_company();
    update weft.file_byte_drops d
       set retry_after = pg_catalog.clock_timestamp() + interval '1 minute'
     where d.sha256 = p_sha256;
  end
  $$;
revoke all on function weft.file_drop_retry(bytea) from public;
grant execute on function weft.file_drop_retry(bytea) to weft_jobs;

