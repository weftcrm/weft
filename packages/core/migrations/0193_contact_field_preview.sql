-- SPDX-License-Identifier: AGPL-3.0-only
-- An assigned contact at the reader's site is in scope for every read bundle
-- of the selected ready role. Apply the same mask as contact_custom_for,
-- without reading a contact or sending role grants to the browser.
create or replace function weft.contact_custom_settings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
  schema_doc jsonb;
  revision integer;
  preview jsonb;
begin
  if not weft.contact_custom_manage(viewer,company) then return null; end if;
  select v.schema,v.version into schema_doc,revision
    from weft.record_types t join weft.record_type_versions v
      on v.company_id=t.company_id and v.id=weft.record_version_tip(t.id)
    where t.company_id=company and t.contact_custom;
  select jsonb_object_agg(role_key,jsonb_build_object(
    'team','custom_fields'=any(mask),'owner','private_custom_fields'=any(mask)))
  into preview from (
    select r.ready_key as role_key,weft.contact_custom_read_fields(array(
      select unnest(g.fields) from weft.role_grants g
      where g.company_id=company and g.role_id=r.id and g.resource='contact' and g.operation='read'
    )) as mask
    from weft.roles r where r.company_id=company and r.ready_key in ('owner','sales')
  ) roles;
  return jsonb_build_object(
    'version',coalesce(revision,0),'preview',preview,
    'typeAvailable',revision is not null or
      (select count(*) from weft.record_types where company_id=company)
        < (weft.record_contract_limits()->>'types')::integer,
    'schema',coalesce(schema_doc,weft.contact_custom_empty_schema())::text,
    'limits',weft.record_contract_limits(),
    'indexes',weft.contact_index_manageable(viewer,schema_doc),
    'indexLimits',weft.contact_index_limits(),'privateKeys',(
      select coalesce(jsonb_agg(f.key order by f.key),'[]') from weft.contact_custom_fields f
      where f.company_id=company and f.grant_field='private_custom_fields'
    ));
end $$;

-- Existing clients still submit a complete additive schema. New drafts also
-- pin its version, even if a concurrent addition happens to match theirs.
create or replace function weft.contact_custom_publish(p_call uuid,p_target uuid,p_input jsonb)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  revision integer;
begin
  if p_input ? 'indexMode' then
    perform weft.contact_index_request(p_call,p_target,p_input);
    return;
  end if;
  if p_input ? 'expectedVersion' then
    perform weft.lock_team(company);
    if not weft.contact_custom_manage(weft.require_full_person(),company) then
      raise exception using errcode='42501',message='contact custom fields denied';
    end if;
    select v.version into revision from weft.record_types t join weft.record_type_versions v
      on v.company_id=t.company_id and v.id=weft.record_version_tip(t.id)
      where t.company_id=company and t.contact_custom;
    if p_input->'expectedVersion' is distinct from to_jsonb(coalesce(revision,0)) then
      raise exception using errcode='22023',message='record_conflict';
    end if;
  end if;
  perform weft.contact_custom_publish_s21(p_call,p_target,p_input);
end $$;
