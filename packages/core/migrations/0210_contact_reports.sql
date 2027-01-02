-- SPDX-License-Identifier: AGPL-3.0-only
-- Bound site and assignment scans to live contacts even when an assignee
-- moves away or another salesperson has most of the contacts at a site.
create index contacts_report on weft.contacts (company_id, site_id, assignee)
  include (status_id) where merged_into is null and erased_at is null;

create function weft.contact_counts(p_group text, p_site uuid, p_status uuid)
  returns table(group_id uuid, contacts bigint)
  language plpgsql stable security definer set search_path = ''
  set enable_seqscan = off
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    sites uuid[] := weft.person_sites(viewer);
    see_all boolean;
    see_site boolean;
    see_own boolean;
    groups integer;
  begin
    -- The directory exposes site_id with any visible contact field. If
    -- status is used anywhere, its read scopes alone cover both fields.
    select bool_or(b.scope = 'all'), bool_or(b.scope = 'site'), bool_or(b.scope = 'own')
      into see_all, see_site, see_own
      from weft.person_bundles(viewer) b
     where b.resource = 'contact' and b.operation = 'read' and cardinality(b.fields) > 0
       and ((p_group = 'site' and p_status is null) or 'status' = any(b.fields));
    if see_all is null or p_group is null or p_group not in ('site','status') then
      raise exception 'Invalid contact report' using errcode = '22023';
    end if;

    -- Keep user-supplied values away from access paths. Never look up a
    -- guessed site or status, even to decide if there is anything to count.
    return query
      with visible as materialized (
        select c.site_id, c.status_id from weft.contacts c
         where see_all and c.company_id = company
           and c.merged_into is null and c.erased_at is null
        union all
        select c.site_id, c.status_id from weft.contacts c
         where not see_all and see_site and c.company_id = company
           and c.merged_into is null and c.erased_at is null and c.site_id = any(sites)
        union all
        select c.site_id, c.status_id from weft.contacts c
         where not see_all and not see_site and see_own and c.company_id = company
           and c.merged_into is null and c.erased_at is null
           and c.site_id = any(sites) and c.assignee = viewer
        union all
        -- Shares extend own scope outside the person's sites. Probe by ID
        -- and exclude rows already covered by the site or assignment scan.
        select c.site_id, c.status_id from weft.record_shares s
          cross join lateral (
            select t.site_id, t.status_id, t.assignee from weft.contacts t
             where t.company_id = company and t.id = s.record_id
               and t.merged_into is null and t.erased_at is null offset 0
          ) c
         where not see_all and see_own and s.company_id = company
           and s.user_id = viewer and s.resource = 'contact'
           and not (c.site_id = any(sites) and (see_site or c.assignee = viewer))
      )
      select case when p_group = 'site' then v.site_id else v.status_id end, count(*)
        from visible v
       where (p_site is null or v.site_id = p_site)
         and (p_status is null or v.status_id = p_status)
       group by 1
       limit 501;
    get diagnostics groups = row_count;
    if groups > 500 then
      raise exception 'Too many groups. Narrow the filter.' using errcode = '54000';
    end if;
  end
  $$;
revoke all on function weft.contact_counts(text,uuid,uuid) from public;
grant execute on function weft.contact_counts(text,uuid,uuid) to weft_business;
