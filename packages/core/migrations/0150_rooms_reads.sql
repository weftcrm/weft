-- SPDX-License-Identifier: AGPL-3.0-only
-- Reads for Home, Agenda and the contact list. Nothing here writes, and every function applies
-- the rights that the reader has now, with the same checks as the reads it stands beside.

-- The open tasks of the reader whose day is over, oldest first. The checks are those of
-- agenda_for, so a task leaves this list as soon as its contact is no longer visible.
-- The tasks are put in order before the rights are read: the checks then stop at the 51st task
-- that the reader may see, and a person with thousands of late tasks does not wait for all of them.
create function weft.agenda_overdue() returns jsonb
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    scopes pg_catalog.text[] := weft.activity_read_scopes(person);
    sites pg_catalog.uuid[] := weft.person_sites(person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
    today pg_catalog.date := weft.agenda_today(company, person, statement_timestamp());
  begin
    return (
      with page as materialized (
        select t.a, c as contact, f.fields
          from (
            select a, a.scheduled_at, a.id, a.contact_id, a.origin_id
              from weft.activities a
             where weft.activity_live(a) and a.company_id = company and a.assignee = person
               and a.kind = 'task' and not a.completed and a.scheduled_local::date < today
               and not exists (select from weft.record_subjects rs where rs.company_id = company
                 and rs.kind = 'activity' and rs.record_id = a.id and rs.restricted)
             order by a.scheduled_at, a.id offset 0
          ) t
          join lateral (
            select c.* from weft.contacts c
             where c.company_id = company and c.id = t.contact_id and c.merged_into is null
               and weft.activity_scope_allows(person, scopes, sites, within_sites, c)
             offset 0
          ) c on true
          left join lateral (
            select o.* from weft.contacts o
             where t.origin_id <> t.contact_id and o.company_id = company and o.id = t.origin_id
               and weft.activity_scope_allows(person, scopes, sites, within_sites, o)
             offset 0
          ) origin on true
          join lateral (
            select weft.visible_fields(person, 'contact', c.id, array[c.site_id], c.assignee) as fields
             where t.origin_id = t.contact_id or origin.id is not null
             offset 0
          ) f on 'activities' = any (f.fields)
         -- An entry written on this contact and about nobody else has nothing more to check.
         where case when t.origin_id = t.contact_id and not exists (
                      select from weft.record_subjects rs where rs.company_id = company
                        and rs.kind = 'activity' and rs.record_id = t.id and rs.ended_at is null)
                    then true else weft.activity_origin_visible(person, t.a) end
         order by t.scheduled_at, t.id limit 51
      ), shown as (
        select p.* from page p order by (p.a).scheduled_at, (p.a).id limit 50
      )
      select jsonb_build_object(
        'rows', coalesce((select jsonb_agg(weft.activity_projection(s.a, person,
            case when 'name' = any (s.fields) then (s.contact).name end)
          || jsonb_build_object('editable',
            weft.grant_covers(person, 'contact', 'update', '{activities}', (s.contact).id,
              array[(s.contact).site_id], (s.contact).assignee)
            and weft.task_origin_writable(person, company, (s.contact).id, (s.a).origin_id))
          order by (s.a).scheduled_at, (s.a).id) from shown s), '[]'),
        'more', (select count(*) from page) > 50)
    );
  end
  $$;
revoke all on function weft.agenda_overdue() from public;
grant execute on function weft.agenda_overdue() to weft_business;

-- The days of one calendar that hold something for the reader. The answer has the days only.
-- p_visits adds the after-sales visits, for a reader whose Agenda shows them. One entry that the
-- reader may see settles a day, so the checks run about once for each day and not for each entry.
create function weft.agenda_days(p_from date, p_to date, p_visits boolean) returns date[]
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    scopes pg_catalog.text[] := weft.activity_read_scopes(person);
    sites pg_catalog.uuid[] := weft.person_sites(person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
  begin
    if p_from is null or p_to is null or p_visits is null or p_to < p_from or p_to - p_from > 41
       or p_from < date '1899-12-01' or p_to > date '9999-01-31' then
      raise exception 'invalid agenda days' using errcode = '22007';
    end if;
    return coalesce((
      with entries as materialized (
        -- "plain": written on this contact and about nobody else, so the contact alone decides.
        select a, a.scheduled_local::date as day, a.contact_id, a.origin_id,
               a.origin_id = a.contact_id and not exists (
                 select from weft.record_subjects rs where rs.company_id = company
                   and rs.kind = 'activity' and rs.record_id = a.id and rs.ended_at is null) as plain
          from weft.activities a
         where weft.activity_live(a) and a.company_id = company and a.assignee = person
           and a.scheduled_local::date between p_from and p_to
           and not exists (select from weft.record_subjects rs where rs.company_id = company
             and rs.kind = 'activity' and rs.record_id = a.id and rs.restricted)
      ), visits as materialized (
        select v.contact_id, v.order_id, v.site_id,
               (v.appointment at time zone coalesce(s.time_zone, t.time_zone))::date as day
          from weft.after_sales v
          join weft.sites s on s.company_id = company and s.id = v.site_id
          join weft.companies t on t.id = company
         where p_visits and v.company_id = company and v.assignee = person and v.state = 'scheduled'
           -- The day of a visit is the one of its site, not the one of the database or of the reader.
           and (v.appointment at time zone coalesce(s.time_zone, t.time_zone))::date between p_from and p_to
      )
      select array_agg(d.day order by d.day)
        from (select p_from + n as day from generate_series(0, p_to - p_from) n) d
        -- "limit 1" keeps this a search by day. As an "exists" it can become one join that reads
        -- the rights of every entry in the range.
        left join lateral (
          select true as found
            from entries e
            join lateral (
              select c.* from weft.contacts c
               where c.company_id = company and c.id = e.contact_id and c.merged_into is null
                 and weft.activity_scope_allows(person, scopes, sites, within_sites, c)
               offset 0
            ) c on true
            left join lateral (
              select o.* from weft.contacts o
               where e.origin_id <> e.contact_id and o.company_id = company and o.id = e.origin_id
                 and weft.activity_scope_allows(person, scopes, sites, within_sites, o)
               offset 0
            ) origin on true
           where e.day = d.day
             and case when e.origin_id = e.contact_id or origin.id is not null
                      then 'activities' = any (weft.visible_fields(person, 'contact', c.id,
                             array[c.site_id], c.assignee))
                           and (e.plain or weft.activity_origin_visible(person, e.a))
                      else false end
           limit 1
        ) entry on true
        left join lateral (
          select true as found
            from visits v
            -- after_access decides. The sites and the scope are two of its conditions, read here
            -- from the variables, so that a visit out of reach costs little.
            join lateral (
              select case when o.merged_into is null then o.id else weft.after_contact(o.id) end as id
                from weft.contacts o where o.company_id = company and o.id = v.contact_id
               offset 0
            ) k on true
            join lateral (
              select c.* from weft.contacts c
               where c.company_id = company and c.id = k.id
                 and v.site_id = any (sites) and c.site_id = any (sites)
                 and weft.activity_scope_allows(person, scopes, sites, within_sites, c)
               offset 0
            ) c on true
           where entry.found is null and v.day = d.day
             and weft.after_access(person, c, v.order_id, false, v.site_id)
           limit 1
        ) visit on true
       where entry.found or visit.found
    ), '{}');
  end
  $$;
revoke all on function weft.agenda_days(date, date, boolean) from public;
grant execute on function weft.agenda_days(date, date, boolean) to weft_business;

-- The directory of 0064, which can also count the contacts to call back (p_due false) or show
-- only those (p_due true). With null it does not look at the activities at all.
create function weft.contact_directory_due(
  p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid,
  p_status uuid, p_after uuid, p_limit integer, p_desc boolean, p_contact uuid,
  p_due boolean
) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    wanted text := nullif(lower(btrim(p_search)), '');
    address text := nullif(lower(btrim(p_email)), '');
    today date := case when p_due is not null
      then weft.agenda_today(company, viewer, statement_timestamp()) end;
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
           -- The row of an erased person stays only for what refers to it.
           and c.erased_at is null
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
      ), open as materialized (
        -- An open task whose day has come, or a call planned for today that has no outcome yet.
        -- A call of a past day stays out: nothing says whether somebody made it.
        -- "plain": written on this contact and about nobody else, so the fields above decide alone.
        select s.id, 'activities' = any(s.fields) as readable, a,
               a.origin_id = a.contact_id and not exists (
                 select from weft.record_subjects rs where rs.company_id = company
                   and rs.kind = 'activity' and rs.record_id = a.id and rs.ended_at is null) as plain
          from weft.activities a join shown s on s.id = a.contact_id
         where p_due is not null and a.company_id = company and weft.activity_live(a)
           and ((a.kind = 'task' and not a.completed and a.scheduled_local::date <= today)
             or (a.kind = 'call' and a.outcome_code is null and a.scheduled_local::date = today))
           and not exists (select from weft.record_subjects rs where rs.company_id = company
             and rs.kind = 'activity' and rs.record_id = a.id and rs.restricted)
      ), due as materialized (
        -- One plain entry settles its contact. Only the other contacts need the check of each entry.
        select o.id from open o where o.readable and o.plain
        union
        select o.id from open o
         where case when not o.readable or o.plain or o.id in (select p.id from open p where p.plain) then false
                    else weft.activity_origin_visible(viewer, o.a) end
      ), ranked as materialized (
        select s.*, row_number() over (order by
          case when p_desc then lower(s.name) end desc nulls last,
          case when not p_desc then lower(s.name) end nulls last, s.id) as pos
          from shown s
         where (p_kind is null or s.kind = p_kind)
           and (p_due is not true or s.id in (select d.id from due d))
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
          'customers', count(*) filter (where ready_key = 'customer'))
          || case when p_due is null then '{}'::jsonb
                  else jsonb_build_object('due', (select count(*) from due)) end from shown),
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
revoke all on function weft.contact_directory_due(text, text, text, text, uuid, uuid, uuid, uuid, integer, boolean, uuid, boolean) from public;
grant execute on function weft.contact_directory_due(text, text, text, text, uuid, uuid, uuid, uuid, integer, boolean, uuid, boolean) to weft_business;

-- The earlier entry keeps its answer for the assistant and for a web process of the last release.
create or replace function weft.contact_directory_for(
  p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid,
  p_status uuid, p_after uuid, p_limit integer, p_desc boolean, p_contact uuid
) returns jsonb
  language sql stable security definer set search_path = ''
  as $$
    select weft.contact_directory_due(p_search, p_email, p_kind, p_source, p_site, p_assignee,
      p_status, p_after, p_limit, p_desc, p_contact, null)
  $$;

-- The contacts that the reader worked on last. The facts only give the order: the reader's own,
-- successful, and followed through merges. Which contacts appear, and which of their fields, comes
-- from the rights of today, so a contact that passed to a colleague does not come back here.
-- Contacts without a fact follow: first those of the reader, then the newest.
create function weft.contacts_recent(p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
  begin
    if p_limit is null or p_limit < 1 or p_limit > 50 then
      raise exception 'invalid directory limits' using errcode = '22023';
    end if;
    return (
      with read_grants as materialized (
        select b.scope, array_agg(distinct f.field) as fields
          from weft.person_bundles(viewer) b
          cross join lateral unnest(b.fields) as f(field)
         where b.resource = 'contact' and b.operation = 'read'
         group by b.scope
      ), facts as materialized (
        select f.target_id, f.occurred_at from weft.audit_facts f
         where f.company_id = company and f.actor_kind = 'user' and f.actor_name = viewer::text
           and f.target_kind = 'contact' and f.outcome = 'succeeded'
         order by f.occurred_at desc, f.id desc limit 500
      ), acted as materialized (
        select weft.after_contact(f.target_id) as id, max(f.last_at) as last_at
          from (select target_id, max(occurred_at) as last_at from facts group by target_id) f
         group by 1
      ), scoped as materialized (
        select c.*, coalesce((select array_agg(distinct f.field order by f.field)
                 from read_grants g cross join lateral unnest(g.fields) as f(field)
                where weft.scope_matches(viewer, g.scope, 'contact', c.id, array[c.site_id], c.assignee)
               ), '{}') as fields
          from weft.contacts c
         where c.company_id = company and c.merged_into is null
           -- The row of an erased person stays only for what refers to it.
           and c.erased_at is null
      ), page as materialized (
        select s.*, row_number() over (order by a.last_at desc nulls last,
                 (s.assignee = viewer) desc, s.created_at desc, s.id) as pos
          from scoped s left join acted a on a.id = s.id
         where cardinality(s.fields) > 0
         order by pos limit p_limit
      )
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', p.id, 'kind', p.kind,
          'name', case when 'name' = any(p.fields) then p.name end,
          'source', case when 'source' = any(p.fields) then p.source end,
          'siteId', p.site_id, 'siteName', weft.site_name_for(viewer, p.site_id),
          'assigneeId', p.assignee, 'assigneeName', weft.person_name_for(viewer, p.assignee),
          'email', (select ch.value from weft.contact_channels ch
             where ch.company_id = company and ch.contact_id = p.id and ch.kind = 'email'
               and 'email' = any(p.fields) order by ch.created_at, ch.id limit 1),
          'phone', (select ch.value from weft.contact_channels ch
             where ch.company_id = company and ch.contact_id = p.id and ch.kind = 'phone'
               and 'phone' = any(p.fields) order by ch.created_at, ch.id limit 1),
          'statusId', case when 'status' = any(p.fields) then p.status_id end,
          'createdAt', p.created_at, 'hidden', weft.contact_hidden(p.fields)
        ) order by p.pos), '[]'::jsonb)
        from page p
    );
  end
  $$;
revoke all on function weft.contacts_recent(integer) from public;
grant execute on function weft.contacts_recent(integer) to weft_business;
