-- SPDX-License-Identifier: AGPL-3.0-only
-- One rollback point. Bundles remain immutable in the content-addressed store.
alter table weft.private_plugin_packages add column previous_package jsonb;

create function weft.plugin_previous(p_id text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not weft.can_manage_plugins(weft.require_full_person()) then
    raise exception 'plugin management right required' using errcode = '42501';
  end if;
  return (select previous_package from weft.private_plugin_packages
    where company_id = weft.require_company() and plugin_id = p_id);
end
$$;
revoke all on function weft.plugin_previous(text) from public;
grant execute on function weft.plugin_previous(text) to weft_business;

create function weft.plugin_upgrade(p_id text, p_expected text, p_package jsonb) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  person uuid := weft.plugin_manager();
  current_pkg weft.private_plugin_packages%rowtype;
  candidate weft.private_plugin_packages%rowtype;
  target weft.plugins%rowtype;
  refusal text;
  restoring boolean := p_package is null;
begin
  perform weft.lock_team(company);
  <<validate_upgrade>>
  begin
    select * into target from weft.plugins where company_id = company and plugin_id = p_id for update;
    if not found or target.state = 'uninstalled_retained' then refusal := 'invalid_transition'; exit validate_upgrade; end if;
    select * into current_pkg from weft.private_plugin_packages
      where company_id = company and plugin = target.id for update;
    if not found or current_pkg.package_digest is distinct from p_expected
      or current_pkg.manifest is distinct from target.manifest then refusal := 'install_conflict'; exit validate_upgrade; end if;
    if restoring then p_package := current_pkg.previous_package; end if;
    if p_package is null then refusal := 'invalid_transition'; exit validate_upgrade; end if;
    candidate := pg_catalog.jsonb_populate_record(null::weft.private_plugin_packages, p_package);
    if weft.plugin_card_shape(candidate.manifest) is not true
      or candidate.manifest->>'publisher' is distinct from current_pkg.publisher
      or candidate.manifest->>'id' is distinct from p_id
      or candidate.manifest->>'version' is distinct from candidate.version
      then refusal := 'install_conflict'; exit validate_upgrade; end if;
    if not restoring and not weft.semver_less(current_pkg.version, candidate.version)
      then refusal := 'version_not_newer'; exit validate_upgrade; end if;
    refusal := coalesce(weft.tax_pack_code_refusal(candidate.manifest),
                        weft.tax_capability_refusal(candidate.manifest));
  end validate_upgrade;
  if refusal is not null then
    perform weft.plugin_fact(coalesce(target.id, pg_catalog.gen_random_uuid()),
                             case when restoring then 'restored' else 'installed' end, person, null);
    return refusal;
  end if;
  update weft.private_plugin_packages set
    previous_package = case when not restoring then pg_catalog.to_jsonb(current_pkg) - 'previous_package' end,
    version = candidate.version, manifest = candidate.manifest, manifest_text = candidate.manifest_text,
    publisher_key = candidate.publisher_key, digests = candidate.digests, package_digest = candidate.package_digest,
    code_digest = candidate.code_digest, review_mode = candidate.review_mode, approval = candidate.approval,
    consent_digest = candidate.consent_digest, consented_by = person, consented_at = pg_catalog.clock_timestamp()
    where company_id = company and plugin = target.id;
  update weft.plugin_jobs set state = 'cancelled'
    where company_id = company and plugin = target.id and state = 'queued';
  update weft.plugins set manifest = candidate.manifest
    where company_id = company and id = target.id returning * into target;
  if target.state = 'enabled' then perform weft.quote_line_kinds_seed(target.id); end if;
  perform weft.plugin_fact(target.id, case when restoring then 'restored' else 'installed' end,
                           person, weft.plugin_identity(target));
  return case when restoring then 'restored' else 'upgraded' end;
end
$$;
revoke all on function weft.plugin_upgrade(text,text,jsonb) from public;
grant execute on function weft.plugin_upgrade(text,text,jsonb) to weft_business;

create or replace function weft.plugin_private_refuse(p_id text, p_publisher text, p_bad_package boolean)
  returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    person uuid := weft.plugin_manager();
    target uuid;
  begin
    select p.id into target from weft.plugins p
      join weft.private_plugin_packages pkg on pkg.company_id = p.company_id and pkg.plugin = p.id
      where p.company_id = weft.require_company() and p.plugin_id = p_id and p.manifest->>'publisher' = p_publisher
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

create or replace function weft.plugin_private_live(p_id text, p_publisher text)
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
     where p.company_id = weft.require_company() and p.plugin_id = p_id
       and (p_publisher is null or p.manifest->>'publisher' = p_publisher)
       and p.state = 'enabled'
  $$;
revoke all on function weft.plugin_private_live(text, text) from public;
grant execute on function weft.plugin_private_live(text, text) to weft_jobs;

create or replace function weft.plugin_private_quarantine(p_id text, p_publisher text, p_revision uuid)
  returns void language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    target uuid;
  begin
    perform weft.lock_team(weft.require_company());
    select p.id into target from weft.plugins p
      join weft.private_plugin_packages pkg on pkg.company_id = p.company_id and pkg.plugin = p.id
      where p.company_id = weft.require_company() and p.plugin_id = p_id and p.manifest->>'publisher' = p_publisher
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
