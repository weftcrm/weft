-- SPDX-License-Identifier: AGPL-3.0-only
-- Read-only private asset discovery and chunked viewing for the core 3D model
-- viewer (slice S109). Every read delegates to weft.asset_visible, enforcing
-- web credentials, company isolation, site membership on every subject (even
-- for owners), assignment, file field grants, non-revocation and live consent
-- evidence without mutating capability links.

create function weft.contact_private_assets(p_contact uuid)
returns table(id uuid, display_name text, media_type text, byte_size integer)
language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
begin
  perform weft.require_web_credential();
  if p_contact is null then return; end if;
  return query
    select a.id, a.display_name, a.media_type, octet_length(a.original)
      from weft.private_assets a
      join weft.record_subjects s
        on s.company_id = a.company_id
       and s.record_id = a.id
       and s.kind = 'asset'
       and s.ended_at is null
     where a.company_id = tenant
       and s.subject_id = p_contact
       and a.revoked_at is null
       and weft.asset_visible(a.id) is true
     order by a.id
     limit 20;
end $$;

create function weft.asset_view_chunk(p_asset uuid, p_contact uuid, p_offset integer)
returns table(display_name text, media_type text, byte_size integer, chunk bytea)
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_asset is null or weft.asset_visible(p_asset) is not true then return; end if;
  return query
    select a.display_name,
           a.media_type,
           octet_length(a.original),
           substr(a.original, coalesce(p_offset, 0) + 1, 65536)
      from weft.private_assets a
     where a.company_id = weft.require_company()
       and a.id = p_asset
       and exists (
         select 1 from weft.record_subjects s
          where s.company_id = a.company_id and s.kind = 'asset'
            and s.record_id = a.id and s.subject_id = p_contact and s.ended_at is null
       )
       and a.revoked_at is null
       and coalesce(p_offset, 0) between 0 and octet_length(a.original) - 1
       and (p_offset is not null or sha256(a.original) = a.fingerprint);
end $$;

revoke all on function weft.contact_private_assets(uuid) from public;
grant execute on function weft.contact_private_assets(uuid) to weft_business;
revoke all on function weft.asset_view_chunk(uuid, uuid, integer) from public;
grant execute on function weft.asset_view_chunk(uuid, uuid, integer) to weft_business;
