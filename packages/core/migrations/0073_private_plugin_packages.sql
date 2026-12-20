-- SPDX-License-Identifier: AGPL-3.0-only
-- Signed private plugin packages: company-scoped approval, publisher identity,
-- canonical manifest and per-file digest binding, content-addressed bundle
-- digest and explicit permission consent.
create table weft.private_plugin_packages (
  company_id uuid not null,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  plugin uuid not null,
  plugin_id text not null,
  publisher text not null,
  version text not null,
  manifest jsonb not null,
  manifest_text text not null check (pg_catalog.octet_length(manifest_text) between 2 and 65536),
  digests jsonb not null check (pg_catalog.pg_column_size(digests) <= 32768),
  publisher_key text not null check (publisher_key ~ '^[0-9a-f]{64}$'),
  package_digest text not null check (package_digest ~ '^[0-9a-f]{64}$'),
  code_digest text check (code_digest is null or code_digest ~ '^[0-9a-f]{64}$'),
  review_mode text not null check (review_mode in ('automatic', 'manual')),
  approval jsonb not null check (pg_catalog.pg_column_size(approval) <= 16384),
  consent_digest text not null check (consent_digest ~ '^[0-9a-f]{64}$'),
  consented_by uuid not null,
  consented_at timestamptz not null default pg_catalog.clock_timestamp(),
  unique (company_id, id),
  unique (company_id, plugin),
  unique (company_id, plugin_id),
  foreign key (company_id, plugin) references weft.plugins (company_id, id) on delete cascade
);

alter table weft.private_plugin_packages enable row level security;
alter table weft.private_plugin_packages force row level security;
create policy private_plugin_packages_tenant on weft.private_plugin_packages
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create function weft.semver_less(p_left text, p_right text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select
      array[
        pg_catalog.split_part(p_left, '.', 1)::bigint,
        pg_catalog.split_part(p_left, '.', 2)::bigint,
        pg_catalog.split_part(p_left, '.', 3)::bigint
      ] <
      array[
        pg_catalog.split_part(p_right, '.', 1)::bigint,
        pg_catalog.split_part(p_right, '.', 2)::bigint,
        pg_catalog.split_part(p_right, '.', 3)::bigint
      ]
  $$;
revoke all on function weft.semver_less(text, text) from public;

-- Refuse the generic manifest upload path unconditionally for any plugin ID
-- that has a private package row (enabled, disabled, quarantined or retained).
-- Only weft.plugin_private_install may install, enable or restore it.
create or replace function weft.plugin_install(p_card text, p_enable boolean) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    parsed jsonb;
    company uuid;
    person uuid;
    target uuid;
  begin
    if p_card is null or pg_catalog.octet_length(p_card) > 65536 or p_enable is null then
      return 'invalid';
    end if;
    begin
      parsed := p_card::jsonb;
    exception when data_exception then
      return 'invalid';
    end;
    if not weft.plugin_card_shape(parsed) then return 'invalid'; end if;

    company := weft.require_company();
    if exists (
      select from weft.private_plugin_packages pkg
       where pkg.company_id = company and pkg.plugin_id = parsed->>'id'
    ) then
      person := weft.plugin_manager();
      select p.id into target from weft.plugins p
       where p.company_id = company and p.plugin_id = parsed->>'id';
      perform weft.plugin_fact(coalesce(target, pg_catalog.gen_random_uuid()),
                               'installed', person, null);
      return 'install_conflict';
    end if;

    return weft.plugin_transition('install', parsed->>'id', parsed, p_enable);
  end
  $$;

create function weft.plugin_private_install(
  p_card text,
  p_enable boolean,
  p_manifest_text text,
  p_digests jsonb,
  p_publisher_key text,
  p_package_digest text,
  p_code_digest text,
  p_review_mode text,
  p_approval jsonb,
  p_consent_digest text
) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid;
    parsed jsonb;
    target weft.plugins%rowtype;
    existing weft.private_plugin_packages%rowtype;
    answer text;
  begin
    if p_card is null or pg_catalog.octet_length(p_card) > 65536
       or p_enable is null
       or p_manifest_text is null or pg_catalog.octet_length(p_manifest_text) not between 2 and 65536
       or p_digests is null or pg_catalog.jsonb_typeof(p_digests) <> 'object'
       or pg_catalog.pg_column_size(p_digests) > 32768
       or p_publisher_key is null or p_publisher_key !~ '^[0-9a-f]{64}$'
       or p_package_digest is null or p_package_digest !~ '^[0-9a-f]{64}$'
       or (p_code_digest is not null and p_code_digest !~ '^[0-9a-f]{64}$')
       or p_review_mode not in ('automatic', 'manual')
       or p_approval is null or pg_catalog.jsonb_typeof(p_approval) <> 'object'
       or pg_catalog.pg_column_size(p_approval) > 16384
       or p_consent_digest is null or p_consent_digest !~ '^[0-9a-f]{64}$' then
      return 'invalid';
    end if;
    begin
      parsed := p_card::jsonb;
    exception when data_exception then
      return 'invalid';
    end;
    if not weft.plugin_card_shape(parsed) then return 'invalid'; end if;

    perform weft.lock_team(company);
    person := weft.require_open_session();
    if not weft.can_manage_plugins(person) then
      perform weft.plugin_fact(pg_catalog.gen_random_uuid(), 'installed', person, null);
      return 'denied';
    end if;

    select p.* into target from weft.plugins p
      where p.company_id = company and p.plugin_id = parsed->>'id'
      for update;

    if target.id is not null then
      select pkg.* into existing from weft.private_plugin_packages pkg
        where pkg.company_id = company and pkg.plugin = target.id;
      if target.state in ('enabled', 'disabled') and existing.id is not null and (
        existing.publisher_key is distinct from p_publisher_key
        or existing.package_digest is distinct from p_package_digest
        or existing.code_digest is distinct from p_code_digest
        or existing.manifest is distinct from parsed
      ) then
        perform weft.plugin_fact(target.id, 'installed', person, null);
        return 'install_conflict';
      end if;
      if target.state = 'uninstalled_retained' and existing.id is not null
         and target.retain_until >= pg_catalog.statement_timestamp()
         and weft.semver_less(parsed->>'version', existing.version) then
        perform weft.plugin_fact(target.id, 'installed', person, null);
        return 'install_conflict';
      end if;
    end if;

    answer := weft.plugin_transition('install', parsed->>'id', parsed, p_enable);

    if answer in ('installed', 'enabled', 'restored', 'unchanged') then
      select p.* into strict target from weft.plugins p
        where p.company_id = company and p.plugin_id = parsed->>'id';
      insert into weft.private_plugin_packages (
        company_id, plugin, plugin_id, publisher, version, manifest,
        manifest_text, digests, publisher_key, package_digest, code_digest,
        review_mode, approval, consent_digest, consented_by, consented_at
      ) values (
        company, target.id, target.plugin_id, parsed->>'publisher', parsed->>'version', parsed,
        p_manifest_text, p_digests, p_publisher_key, p_package_digest, p_code_digest,
        p_review_mode, p_approval, p_consent_digest, person, pg_catalog.clock_timestamp()
      )
      on conflict (company_id, plugin) do update set
        version = excluded.version,
        manifest = excluded.manifest,
        manifest_text = excluded.manifest_text,
        digests = excluded.digests,
        publisher_key = excluded.publisher_key,
        package_digest = excluded.package_digest,
        code_digest = excluded.code_digest,
        review_mode = excluded.review_mode,
        approval = excluded.approval,
        consent_digest = excluded.consent_digest,
        consented_by = excluded.consented_by,
        consented_at = excluded.consented_at;
    end if;
    return answer;
  end
  $$;
revoke all on function weft.plugin_private_install(text, boolean, text, jsonb, text, text, text, text, jsonb, text) from public;
grant execute on function weft.plugin_private_install(text, boolean, text, jsonb, text, text, text, text, jsonb, text) to weft_business;

-- Always return the private package row whenever one exists for the plugin
-- (fail closed even if weft.plugins.manifest drifted from pkg.manifest).
create function weft.plugin_private_for(p_plugin_id text)
  returns table (
    plugin_id text,
    publisher text,
    version text,
    state text,
    verified_manifest jsonb,
    manifest_text text,
    digests jsonb,
    publisher_key text,
    package_digest text,
    code_digest text,
    review_mode text,
    approval jsonb,
    consent_digest text,
    consented_at timestamptz
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.can_manage_plugins(weft.require_full_person()) then
      raise exception 'plugin management right required' using errcode = '42501';
    end if;
    return query
      select pkg.plugin_id, pkg.publisher, pkg.version, p.state,
             pkg.manifest, pkg.manifest_text, pkg.digests,
             pkg.publisher_key, pkg.package_digest, pkg.code_digest,
             pkg.review_mode, pkg.approval, pkg.consent_digest, pkg.consented_at
        from weft.private_plugin_packages pkg
        join weft.plugins p on p.company_id = pkg.company_id and p.id = pkg.plugin
       where p_plugin_id is null or pkg.plugin_id = p_plugin_id
       order by pkg.plugin_id collate "C";
  end
  $$;
revoke all on function weft.plugin_private_for(text) from public;
grant execute on function weft.plugin_private_for(text) to weft_business;

create function weft.plugin_private_refuse(p_id text, p_publisher text, p_bad_package boolean)
  returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid := weft.plugin_manager();
    target uuid;
  begin
    select p.id into target from weft.plugins p
      join weft.private_plugin_packages pkg on pkg.company_id = p.company_id and pkg.plugin = p.id
      where p.plugin_id = p_id and p.manifest->>'publisher' = p_publisher
      for update of p;
    if p_bad_package is not true then
      perform weft.plugin_fact(coalesce(target, pg_catalog.gen_random_uuid()), 'installed', person, null);
      return 'install_conflict';
    end if;
    if target is not null then perform weft.plugin_integrity_disable(target); end if;
    perform weft.plugin_fact(coalesce(target, pg_catalog.gen_random_uuid()),
                             'integrity_mismatch', person, null);
    return 'integrity_mismatch';
  end
  $$;
revoke all on function weft.plugin_private_refuse(text, text, boolean) from public;
grant execute on function weft.plugin_private_refuse(text, text, boolean) to weft_business;

create function weft.plugin_private_live(p_id text, p_publisher text)
  returns table (
    manifest jsonb,
    verified_manifest jsonb,
    manifest_text text,
    digests jsonb,
    revision uuid,
    publisher_key text,
    package_digest text,
    code_digest text,
    review_mode text,
    approval jsonb
  )
  language sql stable security definer set search_path = ''
  as $$
    select p.manifest, pkg.manifest, pkg.manifest_text, pkg.digests,
           p.context_revision, pkg.publisher_key, pkg.package_digest,
           pkg.code_digest, pkg.review_mode, pkg.approval
      from weft.plugins p
      join weft.private_plugin_packages pkg on pkg.company_id = p.company_id and pkg.plugin = p.id
     where p.plugin_id = p_id
       and (p_publisher is null or p.manifest->>'publisher' = p_publisher)
       and p.state = 'enabled'
  $$;
revoke all on function weft.plugin_private_live(text, text) from public;
grant execute on function weft.plugin_private_live(text, text) to weft_jobs;

create function weft.plugin_private_quarantine(p_id text, p_publisher text, p_revision uuid)
  returns void language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    target uuid;
  begin
    perform weft.lock_team(weft.require_company());
    select p.id into target from weft.plugins p
      join weft.private_plugin_packages pkg on pkg.company_id = p.company_id and pkg.plugin = p.id
      where p.plugin_id = p_id and p.manifest->>'publisher' = p_publisher
        and p.context_revision = p_revision and p.state = 'enabled'
      for update of p;
    if target is null then return; end if;
    perform weft.plugin_integrity_disable(target);
    perform weft.write_action_fact(pg_catalog.gen_random_uuid(), 'failed', 'system',
      'plugin_integrity', 'cli', 'core.plugin.integrity_mismatch', 1, 'plugin', target, null);
  end
  $$;
revoke all on function weft.plugin_private_quarantine(text, text, uuid) from public;
grant execute on function weft.plugin_private_quarantine(text, text, uuid) to weft_jobs;
