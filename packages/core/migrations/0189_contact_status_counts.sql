-- SPDX-License-Identifier: AGPL-3.0-only
-- Group only readable statuses, including across pages, in one snapshot.
create function weft.contact_status_counts() returns table(status_id uuid, contacts bigint)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    sites uuid[] := weft.person_sites(viewer);
    see_all boolean;
    see_site boolean;
    see_own boolean;
  begin
    select bool_or(b.scope = 'all'), bool_or(b.scope = 'site'), bool_or(b.scope = 'own')
      into see_all, see_site, see_own
      from weft.person_bundles(viewer) b
     where b.resource = 'contact' and b.operation = 'read' and 'status' = any(b.fields);
    if see_all is null then return; end if;

    -- scope_membership for contacts: assignments require a current site, shares do not.
    return query
      select c.status_id, count(*)
        from weft.contacts c
       where c.company_id = company and c.merged_into is null
         and c.erased_at is null
         and (see_all
              or (c.site_id = any(sites) and (see_site or (see_own and c.assignee = viewer)))
              or (see_own and c.id in (
                select s.record_id from weft.record_shares s
                 where s.company_id = company and s.resource = 'contact' and s.user_id = viewer
              )))
       group by c.status_id
       order by c.status_id;
  end
  $$;
revoke all on function weft.contact_status_counts() from public;
grant execute on function weft.contact_status_counts() to weft_business;
