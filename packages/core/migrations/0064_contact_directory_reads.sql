-- SPDX-License-Identifier: AGPL-3.0-only
-- Resolve contact read grants once per directory query and match their scopes
-- on each row. This is the same field union as visible_fields. Resolve site and
-- assignee names once per distinct ID on the page using their existing masks.
create or replace function weft.contact_directory_for(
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
      with read_grants as materialized (
        select b.scope, array_agg(distinct f.field) as fields
          from weft.person_bundles(viewer) b
          cross join lateral unnest(b.fields) as f(field)
         where b.resource = 'contact' and b.operation = 'read'
         group by b.scope
      ), scoped as materialized (
        select c.id, c.kind, c.name, c.source, c.site_id, c.assignee, c.status_id, c.created_at,
               coalesce((select array_agg(distinct f.field order by f.field)
                 from read_grants g cross join lateral unnest(g.fields) as f(field)
                where weft.scope_matches(viewer, g.scope, 'contact', c.id, array[c.site_id], c.assignee)
               ), '{}') as fields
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
      ), site_names as materialized (
        select site_id, weft.site_name_for(viewer, site_id) as name
          from (select distinct site_id from page) sites
      ), assignee_names as materialized (
        select assignee, weft.person_name_for(viewer, assignee) as name
          from (select distinct assignee from page) assignees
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
          'siteId', p.site_id, 'siteName', s.name,
          'assigneeId', p.assignee, 'assigneeName', a.name,
          'email', (select ch.value from weft.contact_channels ch
             where ch.company_id = company and ch.contact_id = p.id and ch.kind = 'email'
               and 'email' = any(p.fields) order by ch.created_at, ch.id limit 1),
          'phone', (select ch.value from weft.contact_channels ch
             where ch.company_id = company and ch.contact_id = p.id and ch.kind = 'phone'
               and 'phone' = any(p.fields) order by ch.created_at, ch.id limit 1),
          'statusId', p.status_id, 'createdAt', p.created_at, 'hidden', weft.contact_hidden(p.fields)
        ) order by p.pos)
          from page p join site_names s on s.site_id = p.site_id
                      join assignee_names a on a.assignee = p.assignee), '[]'::jsonb)
      ) from bounds b
    );
  end
  $$;
