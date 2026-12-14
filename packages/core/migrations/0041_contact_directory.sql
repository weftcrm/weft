-- SPDX-License-Identifier: AGPL-3.0-only
-- The directory needs totals across pages, the previous cursor and neighbours
-- of a contact. Compute them together, over the fields visible to the proven
-- viewer. Only the requested page needs channel, person and site projections.
-- The old contacts_for signatures remain available to Home, search and older apps.
create function weft.contact_directory_for(
  p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid,
  p_status uuid, p_after uuid, p_limit integer, p_desc boolean, p_contact uuid
) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    wanted text := nullif(lower(btrim(p_search)), '');
    address text := nullif(lower(btrim(p_email)), '');
    digits text := regexp_replace(coalesce(wanted, ''), '[^0-9]', '', 'g');
  begin
    if p_limit is null or p_limit < 1 or p_limit > 500
       or length(p_search) > 200 or length(p_email) > 254 then
      raise exception 'invalid directory limits' using errcode = '22023';
    end if;
    return (
      with scoped as materialized (
        select c.id, c.kind, c.name, c.source, c.site_id, c.assignee, c.status_id, c.created_at,
               weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee) as fields
          from weft.contacts c
         where c.company_id = company and c.merged_into is null
      ), shown as materialized (
        select c.id, c.kind, c.site_id, c.assignee, c.created_at, c.fields,
               case when 'name' = any(c.fields) then c.name end as name,
               case when 'source' = any(c.fields) then c.source end as source,
               st.id as status_id, st.parent_id, coalesce(st.ready_key, parent.ready_key) as ready_key
          from scoped c
          left join weft.contact_statuses st on st.company_id = company
            and st.id = c.status_id and 'status' = any(c.fields)
          left join weft.contact_statuses parent on parent.company_id = company and parent.id = st.parent_id
         where cardinality(c.fields) > 0
      ), ranked as materialized (
        select s.*, row_number() over (order by
          case when p_desc then lower(s.name) end desc nulls last,
          case when not p_desc then lower(s.name) end nulls last, s.id) as pos
          from shown s
         where (p_kind is null or s.kind = p_kind)
           and (p_source is null or s.source = p_source)
           and (p_site is null or s.site_id = p_site)
           and (p_assignee is null or s.assignee = p_assignee)
           and (p_status is null or s.status_id = p_status or s.parent_id = p_status)
           and (wanted is null or strpos(lower(s.name), wanted) > 0 or exists (
             select from weft.contact_channels ch
              where ch.company_id = company and ch.contact_id = s.id and ch.kind = any(s.fields)
                and (strpos(ch.value, wanted) > 0
                  or (ch.kind = 'email' and strpos(ch.value, address) > 0)
                  or (ch.kind = 'phone' and digits <> ''
                      and strpos(regexp_replace(ch.value, '[^0-9]', '', 'g'), digits) > 0))
           ))
      ), bounds as (
        select count(*) as total, coalesce(max(pos) filter (where id = p_after), 0) as skipped,
               max(pos) filter (where id = p_contact) as current_pos from ranked
      ), page as (
        select r.* from ranked r cross join bounds b
         where p_contact is null and r.pos > b.skipped and r.pos <= b.skipped + p_limit
      )
      select jsonb_build_object(
        'counts', (select jsonb_build_object(
          'all', count(*), 'mine', count(*) filter (where assignee = viewer),
          'callback', count(*) filter (where ready_key = 'in_contact'),
          'customers', count(*) filter (where ready_key = 'customer')) from shown),
        'total', b.total, 'skipped', b.skipped,
        'previous', (select id from ranked where pos = b.skipped - p_limit),
        'next', case when b.total > b.skipped + p_limit then
          (select id from ranked where pos = b.skipped + p_limit) end,
        'position', b.current_pos,
        'before', (select id from ranked where pos = b.current_pos - 1),
        'after', (select id from ranked where pos = b.current_pos + 1),
        'rows', coalesce((select jsonb_agg(jsonb_build_object(
          'id', p.id, 'kind', p.kind, 'name', p.name, 'source', p.source,
          'siteId', p.site_id, 'siteName', weft.site_name_for(viewer, p.site_id),
          'assigneeId', p.assignee, 'assigneeName', weft.person_name_for(viewer, p.assignee),
          'email', (select ch.value from weft.contact_channels ch
             where ch.company_id = company and ch.contact_id = p.id and ch.kind = 'email'
               and 'email' = any(p.fields) order by ch.created_at, ch.id limit 1),
          'phone', (select ch.value from weft.contact_channels ch
             where ch.company_id = company and ch.contact_id = p.id and ch.kind = 'phone'
               and 'phone' = any(p.fields) order by ch.created_at, ch.id limit 1),
          'statusId', p.status_id, 'createdAt', p.created_at, 'hidden', weft.contact_hidden(p.fields)
        ) order by p.pos) from page p), '[]'::jsonb)
      ) from bounds b
    );
  end
  $$;
revoke all on function weft.contact_directory_for(text,text,text,text,uuid,uuid,uuid,uuid,integer,boolean,uuid) from public;
grant execute on function weft.contact_directory_for(text,text,text,text,uuid,uuid,uuid,uuid,integer,boolean,uuid) to weft_business;
