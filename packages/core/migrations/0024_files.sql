-- SPDX-License-Identifier: AGPL-3.0-only
-- Files on a contact (S23). Bytes stay on disk. The database keeps the hash,
-- the measured size, a type from a fixed list, and capability hashes.

create table weft.files (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  contact_id uuid not null,
  sha256 bytea not null,
  byte_size bigint not null,
  media_type text not null,
  display_name text not null,
  added_by uuid not null references weft_auth.users (id),
  added_at timestamptz not null default clock_timestamp(),
  removed_at timestamptz,
  retain_until timestamptz,
  constraint files_company_id_id_key unique (company_id, id),
  constraint files_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id),
  constraint files_sha256 check (octet_length(sha256) = 32),
  constraint files_byte_size check (byte_size > 0 and byte_size <= 8388608),
  constraint files_media_type check (media_type in ('application/pdf', 'image/jpeg', 'image/png')),
  constraint files_display_name check (
    char_length(display_name) between 1 and 120
    and display_name !~ '[[:cntrl:]]'
    and strpos(display_name, '/') = 0
    and strpos(display_name, E'\\') = 0
  ),
  constraint files_removed check (
    (removed_at is null and retain_until is null)
    or (removed_at is not null and retain_until is not null and retain_until > removed_at)
  )
);

create index files_live_contact on weft.files (company_id, contact_id, added_at desc, id desc)
  where removed_at is null;
create index files_sha256 on weft.files (company_id, sha256);
create index files_retention on weft.files (company_id, retain_until, id)
  where removed_at is not null;

create table weft.file_capabilities (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  file_id uuid not null,
  token_hash bytea not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_by uuid not null references weft_auth.users (id),
  created_at timestamptz not null default clock_timestamp(),
  constraint file_capabilities_company_id_id_key unique (company_id, id),
  constraint file_capabilities_token unique (company_id, token_hash),
  constraint file_capabilities_file foreign key (company_id, file_id)
    references weft.files (company_id, id),
  constraint file_capabilities_token_hash check (octet_length(token_hash) = 32)
);

create index file_capabilities_file on weft.file_capabilities (company_id, file_id);

create table weft.file_byte_drops (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  sha256 bytea not null,
  constraint file_byte_drops_company_id_id_key unique (company_id, id),
  constraint file_byte_drops_sha256 unique (company_id, sha256),
  constraint file_byte_drops_sha256_len check (octet_length(sha256) = 32)
);

alter table weft.files enable row level security;
alter table weft.files force row level security;
create policy files_tenant on weft.files
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.file_capabilities enable row level security;
alter table weft.file_capabilities force row level security;
create policy file_capabilities_tenant on weft.file_capabilities
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.file_byte_drops enable row level security;
alter table weft.file_byte_drops force row level security;
create policy file_byte_drops_tenant on weft.file_byte_drops
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

insert into weft_meta.resource_fields (resource, field, write_only)
values ('contact', 'files', false);

update weft_meta.ready_role_grants
   set fields = fields || '{files}'::text[]
 where resource = 'contact'
   and (
     (role_key in ('owner', 'site_manager', 'sales', 'read_only') and operation = 'read')
     or (role_key in ('owner', 'site_manager', 'sales') and operation = 'update')
   );

do $$
declare
  setting text := current_setting('weft.company_id', true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies loop
    perform set_config('weft.company_id', company::text, true);
    update weft.role_grants g
       set fields = g.fields || '{files}'::text[]
      from weft.roles r
      join weft_meta.ready_role_grants b on b.role_key = r.ready_key
     where r.company_id = company
       and g.company_id = company
       and r.id = g.role_id
       and g.resource = 'contact'
       and b.resource = g.resource
       and b.operation = g.operation
       and b.scope = g.scope
       and 'files' = any (b.fields)
       and g.fields = array_remove(b.fields, 'files');
  end loop;
  alter table weft.companies force row level security;
  perform set_config('weft.company_id', coalesce(setting, ''), true);
end
$$;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.contact.file_added', 1, 'contact', '{}', 365, 'contact', 'update', '{files}', true),
  ('core.contact.file_removed', 1, 'contact', '{}', 365, 'contact', 'update', '{files}', true),
  ('core.contact.file_restored', 1, 'contact', '{}', 365, 'contact', 'update', '{files}', true),
  ('core.contact.file_capability_created', 1, 'contact', '{}', 365, 'contact', 'update', '{files}', true),
  ('core.contact.file_capability_revoked', 1, 'contact', '{}', 365, 'contact', 'update', '{files}', true);

create or replace function weft.contact_hidden(p_visible text[]) returns text[]
  language sql stable security definer set search_path = ''
  as $$
    select coalesce(array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact'
       and not rf.write_only
       and rf.field not in ('activities', 'custom_fields', 'private_custom_fields', 'files')
       and not (rf.field = any (p_visible))
  $$;

create or replace function weft.contact_all_fields() returns text[]
  language sql stable security definer set search_path = ''
  as $$
    select coalesce(array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact'
       and not rf.write_only
       and rf.field not in ('activities', 'custom_fields', 'private_custom_fields', 'files')
  $$;

-- Attaching a file is an upload. Removing, restoring and capability changes
-- stay record writes, so a full disk still refuses them.
create or replace function weft.disk_kind(p_action_id text) returns text
  language sql immutable set search_path = ''
  as $$
    select case
      when p_action_id = 'core.disk.cap_authorised' then 'authorise'
      when p_action_id = 'core.contact.file_added' then 'upload'
      when p_action_id in (
        'core.system.installed',
        'core.install_code.issued',
        'core.owner.created',
        'core.sign_in.password_refused',
        'core.two_factor.enrolled',
        'core.two_factor.verified',
        'core.two_factor.recovery_used',
        'core.two_factor.code_refused',
        'core.two_factor.enrolment_refused',
        'core.password_reset.requested',
        'core.password_reset.completed',
        'core.password.change_refused',
        'core.password.changed',
        'core.account.unlocked',
        'core.person.deactivated',
        'core.person.second_factor_reset'
      ) then 'sign_in'
      else 'record'
    end
  $$;

create function weft.file_limits()
  returns table (
    max_bytes bigint,
    max_per_record integer,
    max_per_company integer,
    capability_days integer,
    name_max integer,
    retention_days integer,
    sweep_batch integer
  )
  language sql stable security definer set search_path = ''
  as $$
    select 8388608::bigint, 10, 50, 7, 120, 365, 100
  $$;

create function weft.file_clean_name(p_name text) returns text
  language plpgsql immutable set search_path = ''
  as $$
  declare
    cleaned text;
  begin
    cleaned := pg_catalog.btrim(
      pg_catalog.regexp_replace(
        pg_catalog.translate(coalesce(p_name, ''), E'/\\', ''),
        '[[:cntrl:]]',
        '',
        'g'
      )
    );
    if cleaned = '' or pg_catalog.char_length(cleaned) > 120 then
      raise exception 'file_name' using errcode = '22023';
    end if;
    return cleaned;
  end
  $$;

create function weft.files_limit_upload() returns trigger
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
    if (
      select count(*)
        from weft.files f
       where f.contact_id = new.contact_id
         and f.removed_at is null
    ) >= 10 then
      raise exception 'too many files on this record' using errcode = 'WFF02';
    end if;
    if (select count(*) from weft.files f where f.removed_at is null) >= 50 then
      raise exception 'too many files in this company' using errcode = 'WFF03';
    end if;
    return new;
  end
  $$;

create trigger files_limit_upload
  before insert on weft.files
  for each row execute function weft.files_limit_upload();

create function weft.contact_files_for(p_contact uuid)
  returns table (
    id uuid,
    byte_size bigint,
    media_type text,
    display_name text,
    added_at timestamptz
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    viewer uuid;
    visible text[];
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    select weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee)
      into visible
      from weft.contacts c
     where c.id = p_contact
       and c.merged_into is null;
    if not ('files' = any (coalesce(visible, '{}'))) then
      return;
    end if;
    return query
      select f.id, f.byte_size, f.media_type, f.display_name, f.added_at
        from weft.files f
       where f.contact_id = p_contact
         and f.removed_at is null
       order by f.added_at desc, f.id desc
       limit 10;
  end
  $$;

create function weft.contact_file_capabilities_for(p_contact uuid)
  returns table (id uuid, file_id uuid, expires_at timestamptz)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    viewer uuid;
    visible text[];
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    select weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee)
      into visible
      from weft.contacts c
     where c.id = p_contact
       and c.merged_into is null;
    if not ('files' = any (coalesce(visible, '{}'))) then
      return;
    end if;
    return query
      select cap.id, cap.file_id, cap.expires_at
        from weft.file_capabilities cap
        join weft.files f on f.id = cap.file_id
       where f.contact_id = p_contact
         and f.removed_at is null
         and cap.revoked_at is null
         and cap.expires_at > pg_catalog.clock_timestamp()
       order by cap.expires_at, cap.id
       limit 50;
  end
  $$;

create function weft.contact_file_add(
  p_call uuid,
  p_contact uuid,
  p_file uuid,
  p_sha256 bytea,
  p_byte_size bigint,
  p_media_type text,
  p_display_name text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.contact.file_added', 'contact', p_contact);
    person uuid := weft.require_person();
    cleaned text;
  begin
    if p_file is null
      or p_sha256 is null
      or pg_catalog.octet_length(p_sha256) <> 32 then
      raise exception 'file' using errcode = '22023';
    end if;
    if p_byte_size is null or p_byte_size < 1 then
      raise exception 'file_empty' using errcode = '22023';
    end if;
    if p_byte_size > 8388608 then
      raise exception 'this file is larger than 8 MB' using errcode = 'WFF01';
    end if;
    if p_media_type not in ('application/pdf', 'image/jpeg', 'image/png') then
      raise exception 'this file type is not allowed' using errcode = 'WFF04';
    end if;
    cleaned := weft.file_clean_name(p_display_name);
    if not exists (
      select from weft.contacts c
       where c.id = p_contact
         and c.merged_into is null
    ) then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(p_sha256, 'hex'))::bigint
    );
    insert into weft.files (
      company_id, id, contact_id, sha256, byte_size, media_type, display_name, added_by
    ) values (
      company, p_file, p_contact, p_sha256, p_byte_size, p_media_type, cleaned, person
    );
    -- The fact keeps the file this call attached. A team change commits only
    -- when that set is the body.
    update weft.team_effects e
       set previous = array[p_file::text]
     where e.id = p_call;
    return array[p_file::text];
  end
  $$;

create function weft.contact_file_remove(p_call uuid, p_contact uuid, p_file uuid)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.contact.file_removed', 'contact', p_contact);
  begin
    update weft.files f
       set removed_at = pg_catalog.clock_timestamp(),
           retain_until = pg_catalog.clock_timestamp() + interval '365 days'
     where f.company_id = company
       and f.id = p_file
       and f.contact_id = p_contact
       and f.removed_at is null
       and exists (
         select from weft.contacts c
          where c.id = p_contact
            and c.merged_into is null
       );
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    update weft.team_effects e
       set previous = array[p_file::text]
     where e.id = p_call;
    return array[p_file::text];
  end
  $$;

create function weft.contact_file_restore(p_call uuid, p_contact uuid, p_file uuid)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.contact.file_restored', 'contact', p_contact);
  begin
    if not exists (
      select from weft.files f
      join weft.contacts c on c.company_id = f.company_id and c.id = f.contact_id
       where f.company_id = company
         and f.id = p_file
         and f.contact_id = p_contact
         and c.merged_into is null
         and f.removed_at is not null
         and f.retain_until > pg_catalog.clock_timestamp()
    ) then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    if (
      select count(*)
        from weft.files f
       where f.contact_id = p_contact
         and f.removed_at is null
    ) >= 10 then
      raise exception 'too many files on this record' using errcode = 'WFF02';
    end if;
    if (select count(*) from weft.files f where f.removed_at is null) >= 50 then
      raise exception 'too many files in this company' using errcode = 'WFF03';
    end if;
    update weft.files f
       set removed_at = null,
           retain_until = null
     where f.company_id = company
       and f.id = p_file
       and f.contact_id = p_contact
       and f.removed_at is not null
       and f.retain_until > pg_catalog.clock_timestamp();
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    update weft.team_effects e
       set previous = array[p_file::text]
     where e.id = p_call;
    return array[p_file::text];
  end
  $$;

create function weft.contact_file_capability_create(
  p_call uuid,
  p_contact uuid,
  p_file uuid,
  p_capability uuid,
  p_token_hash bytea
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(
      p_call, 'core.contact.file_capability_created', 'contact', p_contact
    );
    person uuid := weft.require_person();
  begin
    if p_capability is null
      or p_token_hash is null
      or pg_catalog.octet_length(p_token_hash) <> 32 then
      raise exception 'file' using errcode = '22023';
    end if;
    if not exists (
      select from weft.files f
      join weft.contacts c on c.company_id = f.company_id and c.id = f.contact_id
       where f.company_id = company
         and f.id = p_file
         and f.contact_id = p_contact
         and f.removed_at is null
         and c.merged_into is null
    ) then
      raise exception 'the contact does not exist' using errcode = 'P0002';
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

create function weft.contact_file_capability_revoke(
  p_call uuid,
  p_contact uuid,
  p_file uuid,
  p_capability uuid
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(
      p_call, 'core.contact.file_capability_revoked', 'contact', p_contact
    );
  begin
    update weft.file_capabilities cap
       set revoked_at = pg_catalog.clock_timestamp()
      from weft.files f
      join weft.contacts c on c.company_id = f.company_id and c.id = f.contact_id
     where cap.company_id = company
       and cap.id = p_capability
       and cap.file_id = p_file
       and cap.revoked_at is null
       and f.company_id = company
       and f.id = p_file
       and f.contact_id = p_contact
       and c.merged_into is null;
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    update weft.team_effects e
       set previous = array[p_file::text, p_capability::text]
     where e.id = p_call;
    return array[p_file::text, p_capability::text];
  end
  $$;

-- One lookup. A missing file, a hidden contact, a wrong hash, an expired link
-- and a revoked link all return no row.
create function weft.contact_file_download(
  p_contact uuid,
  p_file uuid,
  p_token_hash bytea
) returns table (
  sha256 bytea,
  byte_size bigint,
  media_type text,
  display_name text,
  token_hash bytea
)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    viewer uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    if p_token_hash is null or pg_catalog.octet_length(p_token_hash) <> 32 then
      return;
    end if;
    return query
      select f.sha256, f.byte_size, f.media_type, f.display_name, cap.token_hash
        from weft.contacts c
        join weft.files f
          on f.company_id = c.company_id
         and f.contact_id = c.id
         and f.id = p_file
         and f.removed_at is null
        join weft.file_capabilities cap
          on cap.company_id = f.company_id
         and cap.file_id = f.id
         and cap.token_hash = p_token_hash
         and cap.revoked_at is null
         and cap.expires_at > pg_catalog.clock_timestamp()
       where c.id = p_contact
         and c.merged_into is null
         and 'files' = any (
           weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee)
         );
  end
  $$;

create function weft.file_reap(p_limit integer) returns setof bytea
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    batch integer := least(greatest(coalesce(p_limit, 100), 1), 100);
    hashes bytea[];
  begin
    perform weft.require_company();
    with doomed as (
      select f.id
        from weft.files f
       where f.removed_at is not null
         and f.retain_until <= pg_catalog.clock_timestamp()
       order by f.retain_until, f.id
       limit batch
       for update
    ),
    gone as (
      delete from weft.files f
       using doomed d
       where f.id = d.id
      returning f.sha256
    )
    select pg_catalog.array_agg(distinct gone.sha256) into hashes from gone;
    -- A later statement sees the delete. One statement cannot: its parts
    -- share a snapshot, so the hash would still look held and no byte would
    -- be queued.
    return query
      insert into weft.file_byte_drops (company_id, sha256)
      select weft.current_company_id(), h.sha256
        from pg_catalog.unnest(hashes) as h(sha256)
       where not exists (
         select from weft.files f where f.sha256 = h.sha256
       )
      on conflict (company_id, sha256) do nothing
      returning sha256;
  end
  $$;

create function weft.file_drop_hold(p_sha256 bytea) returns boolean
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
  begin
    if p_sha256 is null or pg_catalog.octet_length(p_sha256) <> 32 then
      return false;
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(p_sha256, 'hex'))::bigint
    );
    if not exists (select from weft.file_byte_drops d where d.sha256 = p_sha256) then
      return false;
    end if;
    if exists (select from weft.files f where f.sha256 = p_sha256) then
      delete from weft.file_byte_drops d where d.sha256 = p_sha256;
      return false;
    end if;
    return true;
  end
  $$;

create function weft.file_drop_done(p_sha256 bytea) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    perform weft.require_company();
    delete from weft.file_byte_drops d where d.sha256 = p_sha256;
  end
  $$;

create function weft.file_pending_drops(p_limit integer) returns setof bytea
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    batch integer := least(greatest(coalesce(p_limit, 100), 1), 100);
  begin
    perform weft.require_company();
    return query
      select d.sha256
        from weft.file_byte_drops d
       order by d.id
       limit batch;
  end
  $$;

create function weft.history_file_state(p_company uuid, p_file uuid) returns text
  language sql stable set search_path = '' set timezone to 'UTC'
  as $$
    select weft.history_digest(pg_catalog.jsonb_build_object(
      'byte_size', f.byte_size,
      'display_name', f.display_name,
      'media_type', f.media_type,
      'sha256', pg_catalog.encode(f.sha256, 'hex')
    ))
      from weft.files f
     where f.company_id = p_company
       and f.id = p_file
  $$;

create function weft.history_capability_state(p_company uuid, p_capability uuid) returns text
  language sql stable set search_path = '' set timezone to 'UTC'
  as $$
    select weft.history_digest(pg_catalog.jsonb_build_object(
      'expires_at', cap.expires_at,
      'token_hash', pg_catalog.encode(cap.token_hash, 'hex')
    ))
      from weft.file_capabilities cap
     where cap.company_id = p_company
       and cap.id = p_capability
  $$;

create or replace function weft.capture_history_inverse() returns trigger
  language plpgsql security definer set search_path = ''
  as $$
  declare
    fact weft.audit_facts%rowtype;
    task uuid;
    file_id uuid;
    capability_id uuid;
  begin
    select f.* into fact
      from weft.audit_facts f
     where f.company_id = new.company_id
       and f.id = new.fact_id;
    if fact.action_version = 1 then
      case fact.action_id
        when 'core.contact_status.changed' then
          select weft.history_digest(pg_catalog.jsonb_build_array(s.label, s.colour))
            into new.undo_digest
            from weft.contact_statuses s
           where s.company_id = new.company_id
             and s.id = fact.target_id;
        when 'core.contact.unmerged' then
          new.undo_digest := weft.history_merge_state(
            new.company_id, fact.target_id, (new.body->'previous'->>0)::uuid
          );
        when 'core.contact.task_changed' then
          select h.task_id into task
            from weft.task_changes h
           where h.company_id = new.company_id
             and h.id = new.fact_id;
          if task is not null then
            new.undo_digest := weft.history_task_state(new.company_id, task);
          end if;
        when 'core.contact.file_added', 'core.contact.file_removed', 'core.contact.file_restored' then
          file_id := (new.body->'previous'->>0)::uuid;
          new.undo_digest := weft.history_file_state(new.company_id, file_id);
        when 'core.contact.file_capability_created' then
          capability_id := (new.body->'previous'->>1)::uuid;
          new.undo_digest := weft.history_capability_state(new.company_id, capability_id);
        else null;
      end case;
    end if;
    return new;
  end
  $$;

alter function weft.history_inverse(uuid, weft.audit_facts) rename to history_inverse_s22;

create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  declare
    ac weft.audit_content%rowtype;
    fields text[];
    chosen_file uuid;
    chosen_capability uuid;
    stored text;
    item weft.files%rowtype;
    cap weft.file_capabilities%rowtype;
    action text;
    args jsonb;
  begin
    if f.action_id not in (
      'core.contact.file_added',
      'core.contact.file_removed',
      'core.contact.file_restored',
      'core.contact.file_capability_created',
      'core.contact.file_capability_revoked'
    ) then
      return weft.history_inverse_s22(p_person, f);
    end if;
    if f.id is null
      or f.outcome <> 'succeeded'
      or f.action_version <> 1
      or f.retain_until <= pg_catalog.statement_timestamp() then
      return null;
    end if;
    fields := weft.history_record_fields(p_person, 'contact', f.target_id, false);
    if not ('files' = any (fields)) then
      return null;
    end if;
    if f.action_id = 'core.contact.file_capability_revoked' then
      return null;
    end if;
    select a.* into ac
      from weft.audit_content a
     where a.company_id = f.company_id
       and a.fact_id = f.id
       and a.expires_at > pg_catalog.statement_timestamp();
    if ac.id is null or ac.undo_digest is null then
      return null;
    end if;
    chosen_file := (ac.body->'previous'->>0)::uuid;
    if f.action_id = 'core.contact.file_capability_created' then
      chosen_capability := (ac.body->'previous'->>1)::uuid;
      stored := weft.history_capability_state(f.company_id, chosen_capability);
      select cap_row.* into cap
        from weft.file_capabilities cap_row
       where cap_row.company_id = f.company_id
         and cap_row.id = chosen_capability
         and cap_row.file_id = chosen_file;
      if stored is null
        or stored <> ac.undo_digest
        or cap.id is null
        or cap.revoked_at is not null
        or cap.expires_at <= pg_catalog.clock_timestamp() then
        return null;
      end if;
      action := 'core.contact.file_capability_revoked@1';
      args := pg_catalog.jsonb_build_object('file', chosen_file, 'capability', chosen_capability);
    else
      stored := weft.history_file_state(f.company_id, chosen_file);
      select file_row.* into item
        from weft.files file_row
       where file_row.company_id = f.company_id
         and file_row.id = chosen_file
         and file_row.contact_id = f.target_id;
      if stored is null or stored <> ac.undo_digest or item.id is null then
        return null;
      end if;
      if f.action_id in ('core.contact.file_added', 'core.contact.file_restored') then
        if item.removed_at is not null then
          return null;
        end if;
        action := 'core.contact.file_removed@1';
      else
        if item.removed_at is null or item.retain_until <= pg_catalog.clock_timestamp() then
          return null;
        end if;
        action := 'core.contact.file_restored@1';
      end if;
      args := pg_catalog.jsonb_build_object('file', chosen_file);
    end if;
    return pg_catalog.jsonb_build_object(
      'source', f.action_id || '@1',
      'action', action,
      'kind', 'contact',
      'id', f.target_id,
      'input', args
    );
  end
  $$;

revoke all on function weft.file_limits() from public;
revoke all on function weft.file_clean_name(text) from public;
revoke all on function weft.files_limit_upload() from public;
revoke all on function weft.contact_files_for(uuid) from public;
revoke all on function weft.contact_file_capabilities_for(uuid) from public;
revoke all on function weft.contact_file_add(uuid, uuid, uuid, bytea, bigint, text, text) from public;
revoke all on function weft.contact_file_remove(uuid, uuid, uuid) from public;
revoke all on function weft.contact_file_restore(uuid, uuid, uuid) from public;
revoke all on function weft.contact_file_capability_create(uuid, uuid, uuid, uuid, bytea) from public;
revoke all on function weft.contact_file_capability_revoke(uuid, uuid, uuid, uuid) from public;
revoke all on function weft.contact_file_download(uuid, uuid, bytea) from public;
revoke all on function weft.file_reap(integer) from public;
revoke all on function weft.file_drop_hold(bytea) from public;
revoke all on function weft.file_drop_done(bytea) from public;
revoke all on function weft.file_pending_drops(integer) from public;
revoke all on function weft.history_file_state(uuid, uuid) from public;
revoke all on function weft.history_capability_state(uuid, uuid) from public;
revoke all on function weft.history_inverse(uuid, weft.audit_facts) from public;

grant execute on function weft.file_limits() to weft_business;
grant execute on function weft.contact_files_for(uuid) to weft_business;
grant execute on function weft.contact_file_capabilities_for(uuid) to weft_business;
grant execute on function weft.contact_file_add(uuid, uuid, uuid, bytea, bigint, text, text) to weft_business;
grant execute on function weft.contact_file_remove(uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_file_restore(uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_file_capability_create(uuid, uuid, uuid, uuid, bytea) to weft_business;
grant execute on function weft.contact_file_capability_revoke(uuid, uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_file_download(uuid, uuid, bytea) to weft_business;
grant execute on function weft.file_reap(integer) to weft_jobs;
grant execute on function weft.file_drop_hold(bytea) to weft_jobs;
grant execute on function weft.file_drop_done(bytea) to weft_jobs;
grant execute on function weft.file_pending_drops(integer) to weft_jobs;
