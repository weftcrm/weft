-- SPDX-License-Identifier: AGPL-3.0-only
-- EXTERNAL uses PostgreSQL's transactional TOAST chunks without compression.
-- A bytea substring can then fetch only the requested chunks. Keep the existing
-- SHA-256 constraint on the entire value, including pre-upgrade originals.
alter table weft.private_assets alter column original set storage external,
  drop constraint private_assets_original_check,
  add constraint private_assets_original_check check (octet_length(original)>0);

create table weft.asset_import_limits (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null unique references weft.companies(id),
  unique (company_id,id),
  max_bytes integer not null check (max_bytes between 1 and 1073741820)
);
alter table weft.asset_import_limits enable row level security;
alter table weft.asset_import_limits force row level security;
create policy asset_limit_tenant on weft.asset_import_limits
  using (company_id=weft.current_company_id());

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team) values
  ('core.asset.import_limit_set',1,'company','{}',365,'company','update','{import}',false);

create function weft.set_asset_import_limit(p_bytes integer) returns void
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.import_require_owner();
  fact uuid := gen_random_uuid();
  previous integer;
begin
  perform weft.lock_team(tenant);
  if (p_bytes between 1 and 1073741820) is not true then
    raise exception 'invalid asset limit' using errcode='22023';
  end if;
  previous := coalesce((select max_bytes from weft.asset_import_limits where company_id=tenant),67108864);
  if previous=p_bytes then return; end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.asset.import_limit_set',1,
    'company',tenant,'asset_import',30);
  insert into weft.asset_import_limits(company_id,max_bytes) values(tenant,p_bytes)
    on conflict(company_id) do update set max_bytes=excluded.max_bytes;
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.asset.import_limit_set',1,
    'company',tenant,jsonb_build_object('previousBytes',previous,'maxBytes',p_bytes));
  perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.set_asset_import_limit(integer) from public;
grant execute on function weft.set_asset_import_limit(integer) to weft_business;

create or replace function weft.import_asset(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_row jsonb,p_bytes bytea) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  author uuid;
  instant timestamptz;
  evidence jsonb := p_row->'consent';
  binding jsonb;
  links jsonb := '{}';
  subject uuid;
  item uuid := gen_random_uuid();
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  fingerprint_bytes bytea;
  receipt uuid;
begin
  perform weft.require_web_credential();
  fingerprint_bytes := sha256(p_bytes);
  if (octet_length(p_bytes)>0) is not true
     or encode(fingerprint_bytes,'hex') is distinct from p_row->>'sha256' then
    raise exception 'invalid asset import' using errcode='22023';
  end if;
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'private_assets',p_batch_key);
  author := (p_row->>'authorId')::uuid;
  instant := (p_row->>'createdAt')::timestamptz;
  if p_batch_key is distinct from sess.batch_key or sess.adapter_version <> 1
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true then
    raise exception 'invalid asset import' using errcode='22023';
  end if;
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind='asset' and prior.fingerprint=digest and prior.transform_version=1 then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id);
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
  if octet_length(p_bytes)>coalesce((select max_bytes from weft.asset_import_limits
    where company_id=tenant),67108864) then
    raise exception 'file_too_big' using errcode='22023';
  end if;
  perform weft.disk_admits('upload');
  perform weft.bind_subjects('asset',item,null,jsonb_build_object(
    'origin','asset','subjects',p_row->'subjects','label',p_row->>'purpose'),true);
  -- The import session authorizes the write. Assignment and file access
  -- remain mandatory on every read, including for the importing owner.
  if evidence is not null then
    if (p_row->>'purpose'='consent' and jsonb_typeof(evidence->'purpose')='string') is not true then
      raise exception 'invalid asset consent' using errcode='22023';
    end if;
    select jsonb_build_object('proof',d.id,'proofVersion',d.version,'state',st.id,'version',st.version)
      into binding from weft.plugin_company_records st
      join weft.plugins p on p.company_id=st.company_id and p.id=st.plugin
      join weft.plugin_company_records d on d.company_id=st.company_id and d.plugin=p.id
      where st.company_id=tenant and st.id=(evidence->>'state')::uuid and d.id=(evidence->>'proof')::uuid
        and to_jsonb(st.version)=evidence->'version' and to_jsonb(d.version)=evidence->'proofVersion'
        and weft.company_declared(p.manifest,st.resource,'update',array['value'])
        and weft.company_declared(p.manifest,d.resource,'read',array['version']);
    if not found then raise exception 'invalid asset consent' using errcode='22023'; end if;
    for subject in select subject_id from weft.record_subjects
      where company_id=tenant and kind='asset' and record_id=item and ended_at is null
    loop
      if weft.valid_evidence(subject,evidence->>'purpose',binding) is not true or
        not exists(select from weft.contacts where company_id=tenant and id=subject and merged_into is null)
        then raise exception 'invalid asset consent' using errcode='22023'; end if;
      links := links || jsonb_build_object(subject::text,binding);
    end loop;
    if links='{}' then raise exception 'invalid asset consent' using errcode='22023'; end if;
  end if;
  insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,bindings)
    values(tenant,item,p_row->>'purpose',p_row->>'mediaType',p_row->>'displayName',p_bytes,fingerprint_bytes,
      evidence->>'purpose',links);
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,1,digest,'asset',item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
exception when data_exception or integrity_constraint_violation then
  if sqlerrm in ('file_too_big','invalid asset consent') then raise; end if;
  raise exception 'invalid asset import' using errcode='22023';
end $$;

-- A null offset verifies the entire immutable original before releasing headers.
create function weft.asset_chunk(p_asset uuid,p_hash bytea,p_offset integer)
returns table(display_name text,media_type text,byte_size integer,chunk bytea)
language plpgsql volatile security definer set search_path='' as $$
begin
  if weft.asset_authorized(p_asset,p_hash) is not true then return; end if;
  return query select a.display_name,a.media_type,octet_length(a.original),
    substr(a.original,coalesce(p_offset,0)+1,65536) from weft.private_assets a
    where a.company_id=weft.require_company() and a.id=p_asset and a.link_hash=p_hash
      and a.revoked_at is null and a.expires_at>clock_timestamp()
      and coalesce(p_offset,0) between 0 and octet_length(a.original)-1
      and (p_offset is not null or sha256(a.original)=a.fingerprint);
end $$;
revoke all on function weft.asset_chunk(uuid,bytea,integer) from public;
grant execute on function weft.asset_chunk(uuid,bytea,integer) to weft_business;
