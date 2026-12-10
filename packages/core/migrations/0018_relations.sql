-- SPDX-License-Identifier: AGPL-3.0-only
-- Contact permissions govern visibility. A separate update bundle governs links.

-- Relation editing is a dedicated update field. It does not participate in
-- record visibility, the detail mask, or S16's all-fields merge contract.
alter table weft_meta.resource_fields add column write_only boolean not null default false;
insert into weft_meta.resource_fields (resource, field, write_only)
values ('contact', 'relations', true);

-- A write-only field may be requested by an admitted update without adding
-- it to read visibility. Existing grants predate these declarations.
create or replace function weft_meta.require_grant_fields() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if new.fields is null
       or pg_catalog.cardinality(new.fields) = 0
       or pg_catalog.array_position(new.fields, null) is not null
       or (select pg_catalog.count(distinct f) from pg_catalog.unnest(new.fields) as f)
          <> pg_catalog.cardinality(new.fields)
       or exists (
         select from pg_catalog.unnest(new.fields) as f
          where not exists (
            select from weft_meta.resource_fields rf
             where rf.resource = new.resource and rf.field = f
               and (new.operation <> 'read' or not rf.write_only)
          )
       ) then
      raise exception 'a bundle names one or more fields of its resource, each once'
        using errcode = '23514';
    end if;
    return new;
  end
  $$;

alter table weft_meta.ready_role_grants add constraint ready_grants_relations_only_updates
  check (resource <> 'contact' or operation = 'update' or not ('relations' = any (fields)));
alter table weft.role_grants add constraint role_grants_relations_only_updates
  check (resource <> 'contact' or operation = 'update' or not ('relations' = any (fields)));

update weft_meta.ready_role_grants set fields = fields || '{relations}'::text[]
 where resource = 'contact' and operation = 'update' and role_key in ('owner', 'site_manager', 'sales');

do $$
declare
  saved_company pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    update weft.role_grants g set fields = g.fields || '{relations}'::text[]
      from weft.roles r
     where r.company_id = company and r.id = g.role_id
       and r.ready_key in ('owner', 'site_manager', 'sales')
       and g.resource = 'contact' and g.operation = 'update';
  end loop;
  alter table weft.companies force row level security;
  perform pg_catalog.set_config('weft.company_id', coalesce(saved_company, ''), true);
end
$$;

create or replace function weft.contact_hidden(p_visible text[]) returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact' and rf.field <> 'relations' and not (rf.field = any (p_visible))
  $$;

create or replace function weft.contact_all_fields() returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact' and rf.field <> 'relations'
  $$;

create or replace function weft.audit_admitted(
  p_actor_kind text,
  p_actor_name text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid
) returns weft_meta.actions
  language plpgsql
  stable
  set search_path = ''
  as $$
  declare
    registered weft_meta.actions%rowtype;
    person pg_catalog.uuid;
    target_sites pg_catalog.uuid[];
    target_assignee pg_catalog.uuid;
    seen pg_catalog.text[];
  begin
    registered := weft.audit_registered(
      p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
    );
    if registered.historical then
      raise exception 'the action is kept only for the facts that name it' using errcode = '42501';
    end if;
    if p_actor_kind = 'user' then
      person := p_actor_name::pg_catalog.uuid;
      if weft.proven_person() is distinct from person then
        raise exception 'the action does not allow this actor' using errcode = '42501';
      end if;
      if registered.grant_operation = 'create' then
        select s.sites, s.assignee into target_sites, target_assignee
          from weft.new_record_scope(p_target_kind, person) s;
      else
        select s.sites, s.assignee into target_sites, target_assignee
          from weft.record_scope(p_target_kind, p_target_id) s;
      end if;
      if not weft.grant_covers(
        person, registered.grant_resource, registered.grant_operation, registered.grant_fields,
        case when registered.grant_operation = 'create' then null else p_target_id end,
        target_sites, target_assignee
      ) then
        raise exception 'no single bundle of the person''s roles covers the call'
          using errcode = '42501';
      end if;
      if p_target_kind = 'contact' and registered.grant_operation <> 'create' then
        seen := case
          when exists (
            select from weft.contacts c where c.id = p_target_id and c.merged_into is null
          ) then
            weft.visible_fields(
              person, 'contact', p_target_id, target_sites, target_assignee
            )
          else '{}'
        end;
        if pg_catalog.cardinality(seen) = 0
           or (not registered.append_only and exists (
             select from pg_catalog.unnest(registered.grant_fields) as requested(field)
              where not (requested.field = any (seen))
                and not exists (
                  select from weft_meta.resource_fields rf
                   where rf.resource = registered.grant_resource and rf.field = requested.field
                     and rf.write_only
                )
           )) then
          raise exception 'no single bundle of the person''s roles covers the call'
            using errcode = '42501';
        end if;
      end if;
    end if;
    return registered;
  end
  $$;

create table weft_meta.contact_relation_types (
  key text primary key check (key collate pg_catalog."C" ~ '^[a-z][a-z0-9_]{0,59}$'),
  people_only boolean not null,
  directed boolean not null
);

insert into weft_meta.contact_relation_types (key, people_only, directed) values
  ('family', true, false), ('related', false, false);

-- The slot stays after removal so an inverse can compare that exact absence.
-- A call id is the revision of each change, including removal.
create table weft.contact_relations (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default pg_catalog.gen_random_uuid(),
  first_id uuid not null,
  second_id uuid not null,
  type text references weft_meta.contact_relation_types (key),
  from_first boolean,
  revision uuid not null default pg_catalog.gen_random_uuid(),
  unique (company_id, id),
  unique (company_id, first_id, second_id),
  foreign key (company_id, first_id) references weft.contacts (company_id, id),
  foreign key (company_id, second_id) references weft.contacts (company_id, id),
  check (first_id < second_id),
  check (type is not null or from_first is null)
);

create index contact_relations_first_active on weft.contact_relations (company_id, first_id, second_id)
  where type is not null;
create index contact_relations_second_active on weft.contact_relations (company_id, second_id, first_id)
  where type is not null;

alter table weft.contact_relations enable row level security;
alter table weft.contact_relations force row level security;
create policy contact_relations_tenant on weft.contact_relations
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- An audit fact has one call id and two record-history entries. Both endpoints
-- use the same fact, regardless of which page initiated the change.
create table weft.contact_relation_facts (
  company_id uuid not null references weft.companies (id),
  id uuid primary key,
  target_id uuid not null,
  related_id uuid not null,
  unique (company_id, id),
  foreign key (company_id, id) references weft.audit_facts (company_id, id)
    on delete cascade deferrable initially deferred,
  foreign key (company_id, target_id) references weft.contacts (company_id, id),
  foreign key (company_id, related_id) references weft.contacts (company_id, id),
  check (target_id <> related_id)
);

create index contact_relation_facts_target on weft.contact_relation_facts (company_id, target_id);
create index contact_relation_facts_related on weft.contact_relation_facts (company_id, related_id);
alter table weft.contact_relation_facts enable row level security;
alter table weft.contact_relation_facts force row level security;
create policy contact_relation_facts_tenant on weft.contact_relation_facts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create index contacts_relation_search on weft.contacts
  (company_id, (pg_catalog.lower(name) collate pg_catalog."C"), id)
  where merged_into is null;

create function weft.contact_relation_types_for(p_first_kind text, p_second_kind text)
  returns jsonb
  language sql
  stable
  set search_path = ''
  as $$
    select coalesce(pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object('key', t.key, 'directed', t.directed) order by t.key
    ), '[]')
      from weft_meta.contact_relation_types t
     where not t.people_only or (p_first_kind = 'person' and p_second_kind = 'person')
  $$;

revoke all on function weft.contact_relation_types_for(text, text) from public;

create function weft.contact_relation_fields(p_person uuid, p_contact weft.contacts)
  returns text[]
  language sql
  stable
  set search_path = ''
  as $$
    select case when p_contact.id is not null and p_contact.merged_into is null then
      weft.visible_fields(p_person, 'contact', p_contact.id, array[p_contact.site_id], p_contact.assignee)
    else '{}' end
  $$;

revoke all on function weft.contact_relation_fields(uuid, weft.contacts) from public;

create function weft.contact_relation_allowed(
  p_person uuid, p_first weft.contacts, p_second weft.contacts
) returns boolean
  language sql
  stable
  set search_path = ''
  as $$
    select coalesce(
      p_first.id <> p_second.id
      and pg_catalog.cardinality(weft.contact_relation_fields(p_person, p_first)) > 0
      and pg_catalog.cardinality(weft.contact_relation_fields(p_person, p_second)) > 0
      and weft.grant_covers_both(
        p_person, 'contact', 'update', '{relations}',
        p_first.id, array[p_first.site_id], p_first.assignee,
        p_second.id, array[p_second.site_id], p_second.assignee
      ), false
    )
  $$;

revoke all on function weft.contact_relation_allowed(uuid, weft.contacts, weft.contacts) from public;

-- Direction is always relative to the contact that initiated the change.
create function weft.contact_relation_direction(p_from_first boolean, p_is_first boolean)
  returns text
  language sql
  immutable
  set search_path = ''
  as $$
    select case when p_from_first = p_is_first then 'outgoing'
                when p_from_first <> p_is_first then 'incoming' end
  $$;

revoke all on function weft.contact_relation_direction(boolean, boolean) from public;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values ('core.contact.relation_changed', 1, 'contact', '{}', 365, 'contact', 'update', '{relations}', true);

create function weft.contact_relation_set(
  p_call uuid, p_contact uuid, p_related uuid, p_expected_revision uuid, p_type text, p_direction text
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
    target_is_first pg_catalog.bool := p_contact = left_contact;
    new_direction pg_catalog.bool;
    existing weft.contact_relations%rowtype;
    inverse pg_catalog.text[];
  begin
    select c.* into target from weft.contacts c where c.id = p_contact;
    select c.* into related from weft.contacts c where c.id = p_related;
    if not weft.contact_relation_allowed(person, target, related) then
      raise exception 'the relation change is not allowed' using errcode = '42501';
    end if;
    select r.* into existing from weft.contact_relations r
     where r.company_id = company and r.first_id = left_contact and r.second_id = right_contact;
    new_direction := case p_direction
      when 'outgoing' then target_is_first when 'incoming' then not target_is_first end;
    if (p_expected_revision is null and existing.type is not null)
       or (p_expected_revision is not null and p_expected_revision is distinct from existing.revision)
       or (p_type is not distinct from existing.type and new_direction is not distinct from existing.from_first)
       or (p_type is null and p_direction is not null)
       or (p_type is not null and not exists (
         select from weft_meta.contact_relation_types t where t.key = p_type
            and (not t.people_only or (target.kind = 'person' and related.kind = 'person'))
            and (case when t.directed then p_direction in ('outgoing', 'incoming')
                      else p_direction is null end)
       )) then
      raise exception 'the relation change is not allowed' using errcode = '42501';
    end if;

    -- The proof and both endpoint grants have been checked under the team lock
    -- before a new row may take foreign-key locks on either contact.
    insert into weft.contact_relations (company_id, first_id, second_id, type, from_first, revision)
    values (company, left_contact, right_contact, p_type, new_direction, p_call)
    on conflict (company_id, first_id, second_id)
      do update set type = excluded.type, from_first = excluded.from_first, revision = excluded.revision;

    insert into weft.contact_relation_facts (company_id, id, target_id, related_id)
    values (company, p_call, p_contact, p_related);
    inverse := array[p_related::pg_catalog.text, p_call::pg_catalog.text, existing.type,
      weft.contact_relation_direction(existing.from_first, target_is_first), p_type, p_direction];
    update weft.team_effects e set previous = inverse where e.id = p_call;
    return inverse;
  end
  $$;

revoke all on function weft.contact_relation_set(uuid, uuid, uuid, uuid, text, text) from public;
grant execute on function weft.contact_relation_set(uuid, uuid, uuid, uuid, text, text) to weft_business;

-- Limit after applying the contact read mask and the link write admission.
-- Only eligible prefix matches can contribute to the picker or "more".
create function weft.contact_relation_candidates(
  p_person uuid, p_target weft.contacts, p_wanted text
) returns table (id uuid, name text, "siteName" text, types jsonb)
  language plpgsql
  stable
  set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    prefix pg_catalog.text;
  begin
    if pg_catalog.length(p_wanted) < 2 then return; end if;
    prefix := pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(p_wanted, '!', '!!'), '%', '!%'), '_', '!_') || '%';
    return query
      with eligible as materialized (
        select c.*, pg_catalog.lower(c.name) collate pg_catalog."C" as search_name
          from weft.contacts c
         where c.company_id = p_target.company_id and c.merged_into is null and c.id <> p_target.id
           and pg_catalog.lower(c.name) collate pg_catalog."C" like prefix escape '!'
           and 'name' = any (weft.contact_relation_fields(p_person, c))
           and weft.contact_relation_allowed(p_person, p_target, c)
           and not exists (
             select from weft.contact_relations r where r.company_id = c.company_id
                and r.first_id = least(p_target.id, c.id) and r.second_id = greatest(p_target.id, c.id)
                and r.type is not null
           )
         order by search_name, c.id
         limit 51
      )
      select e.id, e.name, weft.site_name_for(p_person, e.site_id),
             weft.contact_relation_types_for(p_target.kind, e.kind)
        from eligible e order by e.search_name, e.id;
  end
  $$;

revoke all on function weft.contact_relation_candidates(uuid, weft.contacts, text) from public;

create function weft.contact_relations_for(p_contact uuid, p_search text, p_after uuid)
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
    can_add pg_catalog.bool;
  begin
    select c.* into target from weft.contacts c where c.id = p_contact and c.merged_into is null;
    if pg_catalog.cardinality(weft.contact_relation_fields(person, target)) = 0 then return null; end if;
    can_add := weft.grant_covers(
      person, 'contact', 'update', '{relations}', target.id, array[target.site_id], target.assignee
    );

    return (
      with linked as (
        select r.second_id as id, r.type, r.revision, true as from_target, r.from_first
          from weft.contact_relations r where r.company_id = company and r.first_id = p_contact
           and r.type is not null and (p_after is null or r.second_id > p_after)
        union all
        select r.first_id, r.type, r.revision, false, r.from_first
          from weft.contact_relations r where r.company_id = company and r.second_id = p_contact
           and r.type is not null and (p_after is null or r.first_id > p_after)
      ), visible as materialized (
        select c.id, case when 'name' = any (v.fields) then c.name end as name,
               l.type, l.revision, weft.contact_relation_direction(l.from_first, l.from_target) as direction,
               c as related
          from linked l
          join weft.contacts c on c.id = l.id and c.merged_into is null
          cross join lateral (select weft.contact_relation_fields(person, c) as fields) v
         where pg_catalog.cardinality(v.fields) > 0
         order by c.id limit 51
      ), shown as (
        select s.id, s.name, s.type, s.revision, s.direction,
               case when weft.contact_relation_allowed(person, target, s.related)
                 then weft.contact_relation_types_for(target.kind, (s.related).kind) else '[]' end as types
          from (select * from visible order by id limit 50) s
      ), candidates as materialized (
        select c.* from weft.contact_relation_candidates(person, target, wanted) c
         where can_add and pg_catalog.length(wanted) >= 2
      )
      select pg_catalog.jsonb_build_object(
        'canAdd', can_add,
        'relations', coalesce((select pg_catalog.jsonb_agg(s order by s.id) from shown s), '[]'),
        'next', case when (select count(*) from visible) > 50
                     then (select s.id from shown s order by s.id desc limit 1) end,
        'candidates', coalesce((
          select pg_catalog.jsonb_agg(c order by pg_catalog.lower(c.name) collate pg_catalog."C", c.id)
            from (select * from candidates order by pg_catalog.lower(name) collate pg_catalog."C", id limit 50) c
        ), '[]'),
        'moreCandidates', (select count(*) > 50 from candidates)
      )
    );
  end
  $$;

revoke all on function weft.contact_relations_for(uuid, text, uuid) from public;
grant execute on function weft.contact_relations_for(uuid, text, uuid) to weft_business;

-- S19 must use this projection for relation events from either endpoint. Even
-- existence and type are withheld when either endpoint is currently hidden.
create function weft.contact_relation_history_for(p_contact uuid)
  returns table (fact_id uuid, target_id uuid, related_id uuid, occurred_at timestamptz, body jsonb)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    viewer pg_catalog.uuid := weft.require_full_person();
    anchor weft.contacts%rowtype;
  begin
    select c.* into anchor from weft.contacts c where c.id = p_contact;
    if pg_catalog.cardinality(weft.contact_relation_fields(viewer, anchor)) = 0 then return; end if;
    return query
      select a.id, e.target_id, other.id, a.occurred_at, content.body
        from weft.contact_relation_facts e
        join weft.audit_facts a on a.company_id = e.company_id and a.id = e.id
        left join weft.audit_content content on content.company_id = e.company_id and content.fact_id = e.id
        join weft.contacts other on other.company_id = e.company_id
         and other.id = case when e.target_id = p_contact then e.related_id else e.target_id end
       where e.company_id = company and (e.target_id = p_contact or e.related_id = p_contact)
         and a.retain_until > pg_catalog.statement_timestamp()
         and pg_catalog.cardinality(weft.contact_relation_fields(viewer, other)) > 0
       order by a.occurred_at desc, a.id desc limit 50;
  end
  $$;

revoke all on function weft.contact_relation_history_for(uuid) from public;
grant execute on function weft.contact_relation_history_for(uuid) to weft_business;

-- Keep the S16 SQL signatures. The team lock stabilizes grants and merge
-- state while we authorize both endpoints before locking either contact row.
-- Links stay with an absorbed contact, disappear while it is merged, and
-- become visible under the same grants when the merge is undone.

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
