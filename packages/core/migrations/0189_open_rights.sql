-- SPDX-License-Identifier: AGPL-3.0-only
-- Start with the journal instead of testing every contact in the company.
-- Operations 1 and 5 are the only inputs to rights_pending. Operation 4
-- names a withdrawal state, so find its subjects through the asset bindings.
create or replace function weft.open_rights()
returns table(subject_id uuid,modules text[],erasure boolean,calendar_copies integer,contacts integer)
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  perform weft.import_require_owner();
  return query with candidates as (
    select j.subject_id as id, null::uuid as asset from weft.person_rights j
      where j.company_id=weft.require_company() and j.operation in (1,5)
    union
    select s.subject_id, a.id from weft.record_subjects s
      join weft.private_assets a on a.id=s.record_id and a.company_id=s.company_id
      join weft.person_rights j on j.company_id=a.company_id and j.operation=4
        and j.subject_id::text=a.bindings->s.subject_id::text->>'state'
      where s.company_id=weft.require_company() and s.kind='asset'
  ), visible as materialized (
    select c.id, r.asset, c.erased_at from candidates r join weft.contacts c on c.id=r.id
      where c.company_id=weft.require_company() and c.assignee=viewer
        and c.site_id=any(weft.person_sites(viewer)) and c.merged_into is null
  ), requests as materialized (
    -- An erasure takes precedence over any number of shared originals.
    select v.id, bool_or(v.asset is null) as pending from visible v
      where case when v.asset is null then weft.rights_pending(v.id)
        else v.erased_at is null and weft.rights_shared(v.id,'asset',v.asset) end
      group by v.id
  )
  select c.id,
    case when c.pending then array(select distinct m from unnest(p.tree) t(id)
      cross join lateral unnest(weft.rights_modules(t.id)) m
        where m<>'merge' or not exists(select from weft.purpose_erasures e
          where e.company_id=weft.require_company() and e.subject_id=c.id
            and e.purpose='*' and e.people=p.tree) order by 1) else array['asset'] end,
    c.pending,(select sum(weft.rights_calendar_copies(t))::integer from unnest(p.tree) t),cardinality(p.tree)
    from requests c cross join lateral (select weft.purpose_tree(c.id) tree) p
    order by c.id;
end $$;
