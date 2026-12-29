-- SPDX-License-Identifier: AGPL-3.0-only
-- Group only readable statuses, including across pages, in one snapshot.
create function weft.contact_status_counts() returns table(status_id uuid, contacts bigint)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
  begin
    return query
      select c.status_id, count(*)
        from weft.contacts c
       where c.company_id = company and c.merged_into is null
         and 'status' = any(weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee))
       group by c.status_id
       order by c.status_id;
  end
  $$;
revoke all on function weft.contact_status_counts() from public;
grant execute on function weft.contact_status_counts() to weft_business;
