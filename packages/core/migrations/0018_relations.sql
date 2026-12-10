-- SPDX-License-Identifier: AGPL-3.0-only
-- An unordered pair of contacts with one type. Types declare endpoint rules.
-- Only contact grants govern visibility and writes.

create table weft_meta.contact_relation_types (
  key text primary key check (key collate pg_catalog."C" ~ '^[a-z][a-z0-9_]{0,59}$'),
  people_only boolean not null
);

insert into weft_meta.contact_relation_types (key, people_only) values
  ('family', true), ('related', false);

create table weft.contact_relations (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default pg_catalog.gen_random_uuid(),
  first_id uuid not null,
  second_id uuid not null,
  type text not null references weft_meta.contact_relation_types (key),
  unique (company_id, id),
  unique (company_id, first_id, second_id),
  foreign key (company_id, first_id) references weft.contacts (company_id, id),
  foreign key (company_id, second_id) references weft.contacts (company_id, id),
  check (first_id < second_id)
);

create index contact_relations_second on weft.contact_relations (company_id, second_id);

alter table weft.contact_relations enable row level security;
alter table weft.contact_relations force row level security;
create policy contact_relations_tenant on weft.contact_relations
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- A type's rule constrains the pair after authorization. It grants no access.
create function weft.contact_relation_types_for(p_first_kind text, p_second_kind text)
  returns text[]
  language sql
  stable
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(t.key order by t.key), '{}')
      from weft_meta.contact_relation_types t
     where not t.people_only or (p_first_kind = 'person' and p_second_kind = 'person')
  $$;

revoke all on function weft.contact_relation_types_for(text, text) from public;

-- The same bundle must cover the identity field of both endpoints. The strict
-- audit admission checks that field on the target, and the pair check covers
-- the other endpoint as well.
create function weft.contact_relation_allowed(
  p_person uuid, p_first weft.contacts, p_second weft.contacts
) returns boolean
  language sql
  stable
  set search_path = ''
  as $$
    select coalesce(
      p_first.id <> p_second.id
      and p_first.merged_into is null and p_second.merged_into is null
      and 'name' = any (weft.visible_fields(
        p_person, 'contact', p_first.id, array[p_first.site_id], p_first.assignee
      ))
      and 'name' = any (weft.visible_fields(
        p_person, 'contact', p_second.id, array[p_second.site_id], p_second.assignee
      ))
      and weft.grant_covers_both(
        p_person, 'contact', 'update', '{name}',
        p_first.id, array[p_first.site_id], p_first.assignee,
        p_second.id, array[p_second.site_id], p_second.assignee
      ), false
    )
  $$;

revoke all on function weft.contact_relation_allowed(uuid, weft.contacts, weft.contacts) from public;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values ('core.contact.relation_changed', 1, 'contact', '{}', 365, 'contact', 'update', '{name}', true);

-- Null expected type means create; null new type means remove. Every write
-- compares the existing type with the expectation. The team lock serializes
-- grant changes, merges and relation changes before any endpoint is read.
create function weft.contact_relation_set(
  p_call uuid, p_contact uuid, p_related uuid, p_expected_type text, p_type text
) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.contact.relation_changed', 'contact', p_contact
    );
    person pg_catalog.uuid := weft.require_person();
    target weft.contacts%rowtype;
    related weft.contacts%rowtype;
    left_contact pg_catalog.uuid := least(p_contact, p_related);
    right_contact pg_catalog.uuid := greatest(p_contact, p_related);
    existing weft.contact_relations%rowtype;
    inverse pg_catalog.text[] := array[p_related::pg_catalog.text, p_type, p_expected_type];
  begin
    select c.* into target from weft.contacts c where c.id = p_contact;
    select c.* into related from weft.contacts c where c.id = p_related;
    if not weft.contact_relation_allowed(person, target, related) then
      raise exception 'the relation change is not allowed' using errcode = '42501';
    end if;
    select r.* into existing from weft.contact_relations r
     where r.company_id = company and r.first_id = left_contact and r.second_id = right_contact;
    if existing.type is distinct from p_expected_type
       or p_expected_type is not distinct from p_type
       or (p_type is not null and not (p_type = any (
         weft.contact_relation_types_for(target.kind, related.kind)
       ))) then
      raise exception 'the relation change is not allowed' using errcode = '42501';
    end if;

    if p_expected_type is null then
      insert into weft.contact_relations (company_id, first_id, second_id, type)
      values (company, left_contact, right_contact, p_type);
    elsif p_type is null then
      delete from weft.contact_relations r where r.id = existing.id;
    else
      update weft.contact_relations r set type = p_type where r.id = existing.id;
    end if;
    update weft.team_effects e set previous = inverse where e.id = p_call;
    return inverse;
  end
  $$;

revoke all on function weft.contact_relation_set(uuid, uuid, uuid, text, text) from public;
grant execute on function weft.contact_relation_set(uuid, uuid, uuid, text, text) to weft_business;

-- A related contact gets the same visibility and name mask as its own page.
-- The picker is narrower: it shows only eligible, writable contacts, and
-- searches only names the caller may read.
create function weft.contact_relations_for(p_contact uuid, p_search text)
  returns jsonb
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    wanted pg_catalog.text := pg_catalog.lower(pg_catalog.left(pg_catalog.btrim(
      pg_catalog.regexp_replace(coalesce(p_search, ''), U&'[\0001-\001F\007F-\009F]', '', 'g')
    ), 200));
    target weft.contacts%rowtype;
    visible pg_catalog.text[];
    can_add pg_catalog.bool;
  begin
    select c.* into target from weft.contacts c where c.id = p_contact and c.merged_into is null;
    if not found then return null; end if;
    visible := weft.visible_fields(person, 'contact', target.id, array[target.site_id], target.assignee);
    if pg_catalog.cardinality(visible) = 0 then return null; end if;
    can_add := 'name' = any (visible) and weft.grant_covers(
      person, 'contact', 'update', '{name}', target.id, array[target.site_id], target.assignee
    );

    return (
      with linked as materialized (
        select case when r.first_id = p_contact then r.second_id else r.first_id end as id, r.type
          from weft.contact_relations r
         where r.company_id = company and (p_contact = r.first_id or p_contact = r.second_id)
      ), shown as (
        select c.id, case when 'name' = any (v.fields) then c.name end as name, l.type,
               case when weft.contact_relation_allowed(person, target, c)
                 then weft.contact_relation_types_for(target.kind, c.kind) else '{}' end as types
          from linked l
          join weft.contacts c on c.id = l.id and c.merged_into is null
          cross join lateral (
            select weft.visible_fields(person, 'contact', c.id, array[c.site_id], c.assignee) as fields
          ) v
         where pg_catalog.cardinality(v.fields) > 0
      ), candidates as (
        select c.id, c.name, weft.site_name_for(person, c.site_id) as "siteName",
               weft.contact_relation_types_for(target.kind, c.kind) as types
          from weft.contacts c
         where can_add and c.id <> p_contact and c.merged_into is null
           and pg_catalog.strpos(pg_catalog.lower(c.name), wanted) > 0
           and weft.contact_relation_allowed(person, target, c)
           and not exists (select from linked l where l.id = c.id)
         order by c.name, c.id
         limit 51
      )
      select pg_catalog.jsonb_build_object(
        'canAdd', can_add,
        'relations', coalesce((select pg_catalog.jsonb_agg(s order by s.name, s.id) from shown s), '[]'),
        'candidates', coalesce((
          select pg_catalog.jsonb_agg(c order by c.name, c.id)
            from (select * from candidates order by name, id limit 50) c
        ), '[]'),
        'moreCandidates', (select count(*) > 50 from candidates)
      )
    );
  end
  $$;

revoke all on function weft.contact_relations_for(uuid, text) from public;
grant execute on function weft.contact_relations_for(uuid, text) to weft_business;


-- Keep relations on their original contacts. A merge of a linked contact
-- is refused, while relations of the surviving contact stay in place.
-- Existing signatures and the inverse protocol are preserved.
create or replace function weft.contact_merge_allowed(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns boolean
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    fields pg_catalog.text[] := weft.contact_all_fields();
    survivor weft.contacts%rowtype;
    absorbed weft.contacts%rowtype;
  begin
    if p_person is null or p_survivor is null or p_absorbed is null or p_survivor = p_absorbed then
      return false;
    end if;
    select c.* into survivor from weft.contacts c where c.id = p_survivor and c.merged_into is null;
    if not found then
      return false;
    end if;
    select c.* into absorbed from weft.contacts c where c.id = p_absorbed and c.merged_into is null;
    if not found then
      return false;
    end if;
    return weft.visible_fields(
             p_person, 'contact', survivor.id, array[survivor.site_id], survivor.assignee
           ) operator(pg_catalog.@>) fields
       and weft.visible_fields(
             p_person, 'contact', absorbed.id, array[absorbed.site_id], absorbed.assignee
           ) operator(pg_catalog.@>) fields
       and weft.grant_covers_both(
             p_person, 'contact', 'update', fields,
             survivor.id, array[survivor.site_id], survivor.assignee,
             absorbed.id, array[absorbed.site_id], absorbed.assignee
           )
       and not exists (
         select from weft.contact_relations r
          where r.company_id = absorbed.company_id
            and (p_absorbed = r.first_id or p_absorbed = r.second_id)
       );
  end
  $$;

create or replace function weft.contact_merge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.merged', 'contact', p_survivor);
    person pg_catalog.uuid := weft.require_person();
  begin
    if not weft.contact_merge_allowed(person, p_survivor, p_absorbed) then
      raise exception 'no single bundle of the person''s roles merges these two contacts'
        using errcode = '42501';
    end if;
    -- Both rows, locked in the order of their ids after authorization.
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    insert into weft.contact_merges (company_id, id, survivor_id, absorbed_id, merged_by)
    values (company, p_call, p_survivor, p_absorbed, person);
    with moved as (
      update weft.contact_channels ch
         set contact_id = p_survivor
       where ch.contact_id = p_absorbed
         and not exists (
           select from weft.contact_channels o
            where o.contact_id = p_survivor and o.kind = ch.kind and o.value = ch.value
         )
      returning ch.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'channel', m.id from moved m;
    with moved as (
      update weft.notes n set contact_id = p_survivor where n.contact_id = p_absorbed returning n.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'note', m.id from moved m;
    -- The join reads each row as it was before this update: its origin then.
    with moved as (
      update weft.contact_status_changes h
         set contact_id = p_survivor, merged_from = coalesce(o.merged_from, p_absorbed)
        from weft.contact_status_changes o
       where o.id = h.id and h.contact_id = p_absorbed
      returning h.id, o.merged_from
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id, merged_from)
    select company, p_call, 'status_change', m.id, m.merged_from from moved m;
    -- Each moved row as it is now, read by a statement of its own, which sees
    -- the moves above.
    update weft.contact_merge_moves v
       set digest = weft.merge_move_digest(v.kind, v.row_id)
     where v.merge_id = p_call;
    update weft.contacts c set merged_into = p_survivor where c.id = p_absorbed;
    -- The fact of the call keeps the contact it absorbed (its body).
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

create or replace function weft.contact_unmerge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.unmerged', 'contact', p_survivor);
    person pg_catalog.uuid := weft.require_person();
    permitted weft.contact_merges%rowtype;
    undone weft.contact_merges%rowtype;
  begin
    permitted := weft.contact_undo_permitted(person, p_survivor, p_absorbed);
    if permitted.id is null then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    -- That merge, and every row it moved, locked before
    -- weft.contact_undoable_merge() compares them.
    perform from weft.contact_merges m where m.id = permitted.id for update;
    perform from weft.contact_channels ch
     where ch.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'channel'
     )
     order by ch.id
       for update;
    perform from weft.notes n
     where n.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'note'
     )
     order by n.id
       for update;
    perform from weft.contact_status_changes h
     where h.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'status_change'
     )
     order by h.id
       for update;
    undone := weft.contact_undoable_merge(person, p_survivor, p_absorbed);
    if undone.id is distinct from permitted.id then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
    update weft.contact_channels ch
       set contact_id = p_absorbed
     where ch.contact_id = p_survivor
       and ch.id in (
         select v.row_id from weft.contact_merge_moves v where v.merge_id = undone.id and v.kind = 'channel'
       );
    update weft.notes n
       set contact_id = p_absorbed
     where n.contact_id = p_survivor
       and n.id in (
         select v.row_id from weft.contact_merge_moves v where v.merge_id = undone.id and v.kind = 'note'
       );
    update weft.contact_status_changes h
       set contact_id = p_absorbed, merged_from = v.merged_from
      from weft.contact_merge_moves v
     where v.merge_id = undone.id and v.kind = 'status_change' and v.row_id = h.id
       and h.contact_id = p_survivor;
    update weft.contacts c set merged_into = null where c.id = p_absorbed;
    update weft.contact_merges m
       set undone_at = pg_catalog.clock_timestamp(), undone_by = person, undo_call = p_call
     where m.id = undone.id;
    update weft.contact_merge_moves v set digest = null where v.merge_id = undone.id;
    -- The fact of the call keeps the contact it gave back (its body).
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;
