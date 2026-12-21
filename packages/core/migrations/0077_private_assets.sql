-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep immutable bytes and their receipt in the same transaction. No S23
-- capability, contact attachment or filesystem deduplication can expose them.
alter table weft.record_subjects drop constraint record_subjects_kind_check;
alter table weft.record_subjects add constraint record_subjects_kind_check
  check (kind in ('note','activity','record','plugin','asset'));

create table weft.private_assets (
  company_id uuid not null references weft.companies(id),
  id uuid primary key,
  unique (company_id, id),
  purpose text not null check (purpose in ('operational','consent')),
  media_type text not null check (media_type in ('application/pdf','image/jpeg','image/png','application/octet-stream')),
  display_name text not null check (length(display_name) between 1 and 120),
  original bytea not null check (octet_length(original) between 1 and 8388608),
  fingerprint bytea not null check (sha256(original) = fingerprint),
  link_hash bytea check (octet_length(link_hash) = 32),
  expires_at timestamptz,
  revoked_at timestamptz
);
alter table weft.private_assets enable row level security;
alter table weft.private_assets force row level security;
create policy private_assets_tenant on weft.private_assets
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

create function weft.import_asset(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_row jsonb,p_bytes bytea) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  author uuid := (p_row->>'authorId')::uuid;
  instant timestamptz := (p_row->>'createdAt')::timestamptz;
  item uuid := gen_random_uuid();
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  receipt uuid;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'private_assets',p_batch_key);
  if p_batch_key is distinct from sess.batch_key or sess.adapter_version <> 1
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true
     or (octet_length(p_bytes) between 1 and 8388608) is not true
     or encode(sha256(p_bytes),'hex') is distinct from p_row->>'sha256' then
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
  perform weft.disk_admits('upload');
  perform weft.bind_subjects('asset',item,null,jsonb_build_object(
    'origin','asset','subjects',p_row->'subjects','label',p_row->>'purpose'),true);
  insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint)
    values(tenant,item,p_row->>'purpose',p_row->>'mediaType',p_row->>'displayName',p_bytes,sha256(p_bytes));
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,1,digest,'asset',item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
end $$;

-- Consent hook: keep non-operational purposes closed until live proof is
-- available for every subject. Refuse merged contacts pending review.
create function weft.asset_visible(p_asset uuid) returns boolean
language plpgsql stable set search_path = '' as $$
declare
  viewer uuid := weft.require_web_credential();
  tenant uuid := weft.require_company();
begin
  return exists(select from weft.private_assets a where a.company_id=tenant and a.id=p_asset
    and a.purpose='operational' and a.revoked_at is null)
    and (select bool_and(c.assignee is not distinct from viewer and c.merged_into is null
      and ('files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))) is true)
      from weft.record_subjects s join weft.contacts c on c.company_id=s.company_id and c.id=s.subject_id
      where s.company_id=tenant and s.kind='asset' and s.record_id=p_asset) is true;
end $$;

-- One live link per original. Rotation invalidates the previous link.
create function weft.asset_link(p_asset uuid,p_hash bytea,p_seconds integer) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_hash is null or (p_seconds between 1 and 604800) is not true
    or weft.asset_visible(p_asset) is not true then return false; end if;
  update weft.private_assets set link_hash=p_hash,expires_at=clock_timestamp()+make_interval(secs=>p_seconds)
    where company_id=weft.require_company() and id=p_asset and revoked_at is null;
  return found;
end $$;

create function weft.asset_revoke(p_asset uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  perform weft.import_require_owner();
  update weft.private_assets set revoked_at=clock_timestamp(),link_hash=null,expires_at=null
    where company_id=weft.require_company() and id=p_asset and revoked_at is null;
  return found;
end $$;

create function weft.asset_download(p_asset uuid,p_hash bytea)
returns table(display_name text,media_type text,original bytea,fingerprint bytea)
language plpgsql volatile security definer set search_path = '' as $$
begin
  if weft.asset_visible(p_asset) is not true then return; end if;
  return query select a.display_name,a.media_type,a.original,a.fingerprint from weft.private_assets a
    where a.company_id=weft.require_company() and a.id=p_asset and a.revoked_at is null
      and a.link_hash=p_hash and a.expires_at>clock_timestamp();
end $$;
revoke all on function weft.asset_visible(uuid) from public;
revoke all on function weft.import_asset(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb, p_bytes bytea) from public;
grant execute on function weft.import_asset(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb, p_bytes bytea) to weft_business;
revoke all on function weft.asset_link(p_asset uuid, p_hash bytea, p_seconds integer) from public;
grant execute on function weft.asset_link(p_asset uuid, p_hash bytea, p_seconds integer) to weft_business;
revoke all on function weft.asset_revoke(p_asset uuid) from public;
grant execute on function weft.asset_revoke(p_asset uuid) to weft_business;
revoke all on function weft.asset_download(p_asset uuid, p_hash bytea) from public;
grant execute on function weft.asset_download(p_asset uuid, p_hash bytea) to weft_business;
