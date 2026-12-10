-- SPDX-License-Identifier: AGPL-3.0-only
-- Record history, undo and retention (S19).

create index audit_facts_record_history on weft.audit_facts
  (company_id, target_kind, target_id, occurred_at desc, id desc);
drop index weft.audit_facts_target;
create index audit_facts_actor_history on weft.audit_facts
  (company_id, actor_kind, actor_name, occurred_at desc, id desc);
create index audit_facts_retention on weft.audit_facts (company_id, retain_until, id);

-- Domain records can keep their foreign key after the audit data expires.
alter table weft.team_effects
  alter column actor_kind drop not null,
  alter column actor_name drop not null,
  alter column via drop not null,
  alter column action_id drop not null,
  alter column action_version drop not null,
  alter column target_kind drop not null,
  alter column target_id drop not null;
create index contact_merges_undo_call on weft.contact_merges (company_id, undo_call)
  where undo_call is not null;

-- The expiry predicate belongs to RLS as well as the bounded jobs function.
-- Deleting a fact cascades to its body, including a body already hidden by RLS.
create policy audit_facts_expired_delete on weft.audit_facts for delete
  using (company_id = weft.current_company_id() and retain_until <= pg_catalog.statement_timestamp());

create table weft.audit_retention (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default gen_random_uuid(),
  next_pass timestamptz not null default '-infinity',
  unique (company_id),
  unique (company_id, id)
);
alter table weft.audit_retention enable row level security;
alter table weft.audit_retention force row level security;
create policy audit_retention_tenant on weft.audit_retention
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Daily in company time. A full batch keeps the sweep due until it drains.
-- The company marker serializes sweeps while ordinary audit writers continue.
create function weft.sweep_audit_retention() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    cutoff timestamptz := statement_timestamp();
    expired uuid[];
    linked uuid[];
  begin
    insert into weft.audit_retention (company_id) values (company) on conflict (company_id) do nothing;
    perform from weft.audit_retention r
     where r.company_id = company and r.next_pass <= cutoff for update skip locked;
    if not found then return 0; end if;
    expired := array(
      select f.id from weft.audit_facts f
      where f.company_id = company and f.retain_until <= cutoff
        and not exists (
          select from weft.action_attempts a
          where a.company_id = company and a.id = f.id and a.state = 'pending'
        )
      order by f.retain_until, f.id limit 100
    );
    -- A terminal fact is the deadline shared by its attempt, body and receipts.
    -- Merge and status domain rows only need the receipt's company and call ID.
    with kept as (
      update weft.team_effects e
         set actor_kind = null, actor_name = null, via = null, action_id = null,
             action_version = null, target_kind = null, target_id = null, previous = null
       where e.company_id = company and e.id = any(expired) and e.recorded
         and (exists (select from weft.contact_status_changes s
                      where s.company_id = company and s.call_id = e.id)
           or exists (select from weft.contact_merges m
                      where m.company_id = company and (m.id = e.id or m.undo_call = e.id)))
      returning e.id
    )
    select coalesce(array_agg(id), '{}') into linked from kept;
    delete from weft.team_effects e where e.company_id = company and e.id = any(expired)
      and e.recorded and not (e.id = any(linked));
    delete from weft_auth.audited_writes w where w.company_id = company and w.call_id = any(expired);
    delete from weft.action_attempts a where a.company_id = company and a.id = any(expired)
      and a.state = 'reconciled';
    delete from weft.audit_facts f where f.company_id = company and f.id = any(expired);
    if cardinality(expired) < 100 then
      update weft.audit_retention r set next_pass =
        (((cutoff at time zone c.time_zone)::date + 1)::timestamp at time zone c.time_zone)
        from weft.companies c where r.company_id = company and c.id = company;
    end if;
    return cardinality(expired);
  end
  $$;
revoke all on function weft.sweep_audit_retention() from public;
grant execute on function weft.sweep_audit_retention() to weft_jobs;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.contact.phone_changed', 1, 'contact', '{}', 365, 'contact', 'update', '{phone}', true);

-- S19 edits one existing phone channel. Keep its identity and its order among
-- channels so both the duplicate index and a later inverse follow the same row.
create function weft.contact_change_phone(p_call uuid, p_contact uuid, p_channel uuid, p_phone text)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.contact.phone_changed', 'contact', p_contact);
    old_phone text;
    phone text := btrim(regexp_replace(regexp_replace(p_phone, U&'[\0001-\001F\007F-\009F]', '', 'g') collate pg_catalog.pg_c_utf8, '[[:space:]]+', ' ', 'g'));
    inverse text[];
  begin
    perform weft.require_full_person();
    select c.value into old_phone from weft.contact_channels c
     where c.company_id = company and c.contact_id = p_contact and c.id = p_channel and c.kind = 'phone';
    if not found then raise exception 'phone target denied' using errcode = '42501'; end if;
    if phone is null or length(phone) > 40 or phone collate pg_catalog."C" !~ '^[+]?[0-9][0-9 ()./-]*[0-9]$' then
      raise exception 'invalid phone' using errcode = '22023';
    end if;
    if phone = old_phone then return null; end if;
    if exists (select from weft.contact_channels c where c.company_id = company
      and c.contact_id = p_contact and c.kind = 'phone' and c.value = phone) then
      raise exception 'phone target denied' using errcode = '42501';
    end if;
    update weft.contact_channels c set value = phone where c.company_id = company and c.id = p_channel;
    inverse := array[p_channel::text, old_phone, phone];
    update weft.team_effects e set previous = inverse where e.id = p_call;
    return inverse;
  end
  $$;
revoke all on function weft.contact_change_phone(uuid, uuid, uuid, text) from public;
grant execute on function weft.contact_change_phone(uuid, uuid, uuid, text) to weft_business;

-- A security investigation is an auditable action with a separate owner gate.
insert into weft_meta.resources (resource) values ('audit_search');
insert into weft_meta.resource_fields (resource, field) values ('audit_search', 'facts');
insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values ('owner', 'audit_search', 'read', '{facts}', 'all'),
       ('owner', 'contact_status', 'read', '{label,colour,position}', 'all');

do $$
declare
  setting text := current_setting('weft.company_id', true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform set_config('weft.company_id', company::text, true);
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select r.company_id, r.id, 'audit_search', 'read', '{facts}', 'all'
      from weft.roles r where r.company_id = company and r.ready_key = 'owner';
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select r.company_id, r.id, 'contact_status', 'read', '{label,colour,position}', 'all'
      from weft.roles r where r.company_id = company and r.ready_key = 'owner'
    on conflict do nothing;
  end loop;
  alter table weft.companies force row level security;
  perform set_config('weft.company_id', coalesce(setting, ''), true);
end
$$;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.audit.actor_searched', 1, 'audit_search', '{}', 365, 'audit_search', 'read', '{facts}', true);

create function weft.audit_search_owner() returns boolean
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
  begin
    return exists (
      select from weft.user_roles u join weft.roles r on r.company_id = u.company_id and r.id = u.role_id
       where u.company_id = company and u.user_id = person and r.ready_key = 'owner'
    ) and weft.grant_covers(person, 'audit_search', 'read', '{facts}', null, null, null);
  end
  $$;
revoke all on function weft.audit_search_owner() from public;
grant execute on function weft.audit_search_owner() to weft_business;

create function weft.audit_search_actor(p_call uuid, p_actor uuid, p_reason text, p_after uuid)
  returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    -- The whitespace trimmed by JavaScript after control characters are stripped.
    reason text := btrim(regexp_replace(p_reason, U&'[\0001-\001F\007F-\009F]', '', 'g'),
      U&' \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF');
    cutoff timestamptz;
  begin
    if not weft.audit_search_owner() then raise exception 'audit search denied' using errcode = '42501'; end if;
    perform weft.team_effect(p_call, 'core.audit.actor_searched', 'audit_search', company);
    if not weft.audit_search_owner() then raise exception 'audit search denied' using errcode = '42501'; end if;
    if reason is null or length(reason) + length(regexp_replace(reason, U&'[^\+010000-\+10FFFF]', '', 'g')) not between 1 and 300
       or p_actor is null then raise exception 'audit search requires a reason' using errcode = '22023'; end if;
    select a.occurred_at into cutoff from weft.audit_facts a where a.company_id = company
      and a.actor_kind = 'user' and a.actor_name = p_actor::text and a.id = p_after
      and a.retain_until > statement_timestamp();
    update weft.team_effects e set previous = array[p_actor::text, reason] where e.id = p_call;
    return (
      with page as materialized (
        select a.id, a.action_id as action, a.action_version as version, a.target_kind as kind,
               a.target_id as target, a.outcome, a.occurred_at as "occurredAt"
        from weft.audit_facts a where a.company_id = company and a.actor_kind = 'user'
         and a.actor_name = p_actor::text and a.retain_until > statement_timestamp()
         and weft.history_fact_visible(viewer, a.target_kind, a.target_id,
               weft.history_search_fields(viewer, a.target_kind, a.target_id), a, true)
         and (cutoff is null or (a.occurred_at, a.id) < (cutoff, p_after))
        order by a.occurred_at desc, a.id desc limit 51
      ), shown as (select * from page order by "occurredAt" desc, id desc limit 50)
      select jsonb_build_object(
        'rows', coalesce((select jsonb_agg(s order by s."occurredAt" desc, s.id desc) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50
                then (select s.id from shown s order by s."occurredAt", s.id limit 1) end,
        'timeZone', (select c.time_zone from weft.companies c where c.id = company),
        'previous', array[p_actor::text, reason]
      )
    );
  end
  $$;
revoke all on function weft.audit_search_actor(uuid, uuid, text, uuid) from public;
grant execute on function weft.audit_search_actor(uuid, uuid, text, uuid) to weft_business;

-- Private post-change evidence shares the lifetime of the inverse body.
alter table weft.audit_content add column undo_digest text;

create function weft.history_digest(p_data jsonb) returns text
  language sql immutable set search_path = ''
  as $$
    select encode(sha256(convert_to(coalesce(p_data, 'null')::text, 'UTF8')), 'hex')
  $$;
revoke all on function weft.history_digest(jsonb) from public;

create function weft.history_task_state(p_company uuid, p_task uuid) returns text
  language sql stable set search_path = '' set timezone to 'UTC'
  as $$
    select weft.history_digest((
      select to_jsonb(a) - 'revision' from weft.activities a where a.company_id = p_company and a.id = p_task
    ))
  $$;
revoke all on function weft.history_task_state(uuid, uuid) from public;

-- A redo asks to merge exactly these two versions of the records. The query
-- touches their indexed child ranges only and runs for the inverse of an undo.
-- The current status is on the contact. Its transition log records how it got
-- there and must not stop redo after an edit and its inverse.
create function weft.history_merge_state(p_company uuid, p_survivor uuid, p_absorbed uuid) returns text
  language sql stable set search_path = '' set timezone to 'UTC'
  as $$
    select weft.history_digest(jsonb_build_array(
      (select jsonb_agg(to_jsonb(c) order by c.id) from weft.contacts c
        where c.company_id = p_company and c.id in (p_survivor, p_absorbed)),
      (select jsonb_agg(to_jsonb(c) order by c.id) from weft.contact_channels c
        where c.company_id = p_company and c.contact_id in (p_survivor, p_absorbed)),
      (select jsonb_agg(to_jsonb(n) order by n.id) from weft.notes n
        where n.company_id = p_company and n.contact_id in (p_survivor, p_absorbed)),
      (select jsonb_agg(to_jsonb(a) - 'revision' order by a.id) from weft.activities a
        where a.company_id = p_company and a.contact_id in (p_survivor, p_absorbed))
    ))
  $$;
revoke all on function weft.history_merge_state(uuid, uuid, uuid) from public;

create function weft.capture_history_inverse() returns trigger
  language plpgsql security definer set search_path = ''
  as $$
  declare
    fact weft.audit_facts%rowtype;
    task uuid;
  begin
    select f.* into fact from weft.audit_facts f where f.company_id = new.company_id and f.id = new.fact_id;
    if fact.action_version = 1 then
      case fact.action_id
        when 'core.contact_status.changed' then
          select weft.history_digest(jsonb_build_array(s.label, s.colour)) into new.undo_digest
            from weft.contact_statuses s where s.company_id = new.company_id and s.id = fact.target_id;
        when 'core.contact.unmerged' then
          new.undo_digest := weft.history_merge_state(new.company_id, fact.target_id, (new.body->'previous'->>0)::uuid);
        when 'core.contact.task_changed' then
          select h.task_id into task from weft.task_changes h where h.company_id = new.company_id and h.id = new.fact_id;
          if task is not null then
            new.undo_digest := weft.history_task_state(new.company_id, task);
          end if;
        else null;
      end case;
    end if;
    return new;
  end
  $$;
revoke all on function weft.capture_history_inverse() from public;
create trigger audit_capture_history_inverse before insert on weft.audit_content
  for each row execute function weft.capture_history_inverse();

-- Older task facts identify their exact current revision. New ones also
-- recognize a later revision whose contents have returned to the saved state.
create function weft.history_task_matches(
  p_company uuid, p_fact uuid, p_task uuid, p_active_revision uuid
) returns boolean language sql stable set search_path = ''
  as $$
    select coalesce((
      select case when ac.undo_digest is null then p_fact = p_active_revision
                  else ac.undo_digest = weft.history_task_state(p_company, p_task) end
        from weft.audit_content ac where ac.company_id = p_company and ac.fact_id = p_fact
          and ac.expires_at > statement_timestamp() limit 1
    ), false)
  $$;
revoke all on function weft.history_task_matches(uuid, uuid, uuid, uuid) from public;

-- All history entry points start with the record's ordinary field mask.
-- Merge checks can ask about the dormant absorbed record without reopening it.
create function weft.history_record_fields(p_person uuid, p_kind text, p_id uuid, p_merged boolean)
  returns text[] language sql stable set search_path = ''
  as $$
    select coalesce(case p_kind
      when 'contact' then (select weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee)
        from weft.contacts c where c.id = p_id and (p_merged or c.merged_into is null))
      when 'contact_status' then (select weft.visible_fields(p_person, 'contact_status', s.id, null, null)
        from weft.contact_statuses s where s.id = p_id)
    end, '{}')
  $$;
revoke all on function weft.history_record_fields(uuid, text, uuid, boolean) from public;

-- New kinds are private until their record visibility is defined here.
create function weft.history_search_fields(p_person uuid, p_kind text, p_id uuid)
  returns text[] language sql stable set search_path = ''
  as $$
    select case
      when p_kind in ('contact', 'contact_status')
        then weft.history_record_fields(p_person, p_kind, p_id, true)
      when p_kind in ('user', 'site', 'role', 'company', 'audit_search')
        then (select weft.visible_fields(p_person, p_kind, p_id, s.sites, s.assignee)
              from weft.record_scope(p_kind, p_id) s)
      else '{}'
    end
  $$;
revoke all on function weft.history_search_fields(uuid, text, uuid) from public;

-- Both history paths use the same permission to show a relation event. Its
-- original target and the other endpoint must both be currently readable.
create function weft.history_relation_visible(
  p_person uuid, p_company uuid, p_fact uuid, p_anchor uuid, p_merged boolean default false
)
  returns boolean language sql stable set search_path = ''
  as $$
    select exists (
      select from weft.contact_relation_facts r
       where r.company_id = p_company and r.id = p_fact and p_anchor in (r.target_id, r.related_id)
         and cardinality(weft.history_record_fields(p_person, 'contact', r.target_id, p_merged)) > 0
         and cardinality(weft.history_record_fields(p_person, 'contact', r.related_id, p_merged)) > 0
    )
  $$;
revoke all on function weft.history_relation_visible(uuid, uuid, uuid, uuid, boolean) from public;

-- Preserve the older function and its column order while sharing the S19 gate.
create or replace function weft.contact_relation_history_for(p_contact uuid)
  returns table (fact_id uuid, target_id uuid, related_id uuid, occurred_at timestamptz, body jsonb)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
  begin
    return query
      select a.id, e.target_id, case when e.target_id = p_contact then e.related_id else e.target_id end,
             a.occurred_at, content.body
        from weft.contact_relation_facts e
        join weft.audit_facts a on a.company_id = e.company_id and a.id = e.id
        left join weft.audit_content content on content.company_id = e.company_id and content.fact_id = e.id
       where e.company_id = company and (e.target_id = p_contact or e.related_id = p_contact)
         and a.retain_until > statement_timestamp()
         and weft.history_relation_visible(viewer, company, a.id, p_contact)
       order by a.occurred_at desc, a.id desc limit 50;
  end
  $$;

create function weft.history_fact_visible(
  p_person uuid, p_kind text, p_anchor uuid, p_fields text[], f weft.audit_facts,
  p_actor_search boolean default false
) returns boolean
  language plpgsql stable set search_path = ''
  as $$
  declare
    needed text[];
    origin uuid;
    other uuid;
  begin
    if f.id is null or f.target_kind <> p_kind or f.retain_until <= statement_timestamp()
       or cardinality(p_fields) = 0 then return false; end if;
    if f.action_id = 'core.contact.relation_changed' and f.outcome = 'succeeded' then
      return weft.history_relation_visible(p_person, f.company_id, f.id, p_anchor, p_actor_search);
    end if;
    if f.target_id <> p_anchor then return false; end if;
    select coalesce(array_agg(requested.field), '{}') into needed
      from weft_meta.actions a cross join lateral unnest(a.grant_fields) requested(field)
      join weft_meta.resource_fields rf on rf.resource = a.grant_resource and rf.field = requested.field
     where a.action_id = f.action_id and a.action_version = f.action_version and not rf.write_only;
    if not (p_fields @> needed) then return false; end if;
    -- Failure may have no effect row. Search returns only the target's fact,
    -- after its own visibility check, without revealing any secondary record.
    if p_actor_search and f.outcome = 'failed' then return true; end if;
    case f.action_id
      when 'core.contact.relation_changed' then return false;
      when 'core.contact.merged', 'core.contact.unmerged' then
        select m.absorbed_id into other from weft.contact_merges m
         where m.company_id = f.company_id and m.survivor_id = p_anchor
           and (m.id = f.id or m.undo_call = f.id);
        return cardinality(weft.history_record_fields(p_person, 'contact', other, true)) > 0;
      when 'core.contact.task_changed' then
        select h.origin_id into origin from weft.task_changes h where h.company_id = f.company_id and h.id = f.id;
        return origin is not null and (origin = p_anchor or
          'activities' = any (weft.history_record_fields(p_person, 'contact', origin, true)));
      when 'core.contact_status.moved' then
        -- The sibling is a second record even though the fact targets this one.
        select (ac.body->'previous'->>1)::uuid into other from weft.audit_content ac
         where ac.company_id = f.company_id and ac.fact_id = f.id;
        return 'position' = any (weft.history_record_fields(p_person, 'contact_status', other, false));
      else return true;
    end case;
  end
  $$;
revoke all on function weft.history_fact_visible(uuid, text, uuid, text[], weft.audit_facts, boolean) from public;

-- Inverse inputs never form part of a history projection. Both the button
-- and its submitted request use this selector with current grants and values.
create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  declare
    ac weft.audit_content%rowtype;
    args jsonb;
    action text;
    target uuid := f.target_id;
    other uuid;
    c weft.contacts%rowtype;
    d weft.contacts%rowtype;
    status weft.contact_statuses%rowtype;
    sibling weft.contact_statuses%rowtype;
    status_change weft.contact_status_changes%rowtype;
    relation weft.contact_relations%rowtype;
    task_change weft.task_changes%rowtype;
    active_task weft.activities%rowtype;
    replacement weft.activities%rowtype;
    current_revision uuid;
    present_phone text;
    fields text[] := weft.history_record_fields(p_person, f.target_kind, target, false);
  begin
    if f.id is null or f.outcome <> 'succeeded' or f.action_version <> 1
       or f.retain_until <= statement_timestamp() then return null; end if;
    select a.* into ac from weft.audit_content a where a.company_id = f.company_id and a.fact_id = f.id;
    case f.action_id
      when 'core.contact.phone_changed' then
        if not ('phone' = any (fields)) or ac.id is null then return null; end if;
        other := (ac.body->'previous'->>0)::uuid;
        select cc.value into present_phone from weft.contact_channels cc where cc.company_id = f.company_id
          and cc.id = other and cc.contact_id = target and cc.kind = 'phone';
        if present_phone is null or present_phone <> ac.body->'previous'->>2 then return null; end if;
        if exists (select from weft.contact_channels cc where cc.company_id = f.company_id and cc.contact_id = target
           and cc.kind = 'phone' and cc.value = ac.body->'previous'->>1) then return null; end if;
        action := 'core.contact.phone_changed';
        args := jsonb_build_object('channel', other, 'phone', ac.body->'previous'->>1);

      when 'core.contact.status_changed', 'core.contact.became_customer' then
        if not ('status' = any (fields)) then return null; end if;
        select h.* into status_change from weft.contact_status_changes h
         where h.company_id = f.company_id and h.call_id = f.id and h.contact_id = target;
        if status_change.id is null or not exists (select from weft.contacts c2 where c2.id = target
          and c2.status_id = status_change.to_status) then return null; end if;
        action := 'core.contact.status_changed';
        args := jsonb_build_object('statusId', status_change.from_status);

      when 'core.contact_status.changed' then
        if not (fields @> '{label,colour}'::text[]) or ac.undo_digest is null then return null; end if;
        select s.* into status from weft.contact_statuses s where s.id = target;
        if weft.history_digest(jsonb_build_array(status.label, status.colour)) <> ac.undo_digest
          or jsonb_build_array(coalesce(status.label, ''), status.colour) = ac.body->'previous' then return null; end if;
        action := 'core.contact_status.changed';
        args := jsonb_build_object('label', nullif(ac.body->'previous'->>0, ''), 'colour', ac.body->'previous'->>1);

      when 'core.contact_status.moved' then
        if not ('position' = any (fields)) or ac.id is null then return null; end if;
        other := (ac.body->'previous'->>1)::uuid;
        if not ('position' = any (weft.history_record_fields(p_person, 'contact_status', other, false)))
           or not weft.grant_covers(p_person, 'contact_status', 'update', '{position}', null, null, null)
          then return null; end if;
        select s.* into status from weft.contact_statuses s where s.id = target;
        select s.* into sibling from weft.contact_statuses s where s.id = other;
        if status.position is distinct from (ac.body->'previous'->>3)::integer
           or sibling.position is distinct from (ac.body->'previous'->>2)::integer
           or status.parent_id is distinct from sibling.parent_id
           or exists (select from weft.contact_statuses s where s.company_id = f.company_id
             and s.parent_id is not distinct from status.parent_id
             and s.position > least(status.position, sibling.position)
             and s.position < greatest(status.position, sibling.position))
          then return null; end if;
        action := 'core.contact_status.moved';
        args := jsonb_build_object('direction', case when ac.body->'previous'->>0 = 'up' then 'down' else 'up' end);

      when 'core.contact.relation_changed' then
        if ac.id is null then return null; end if;
        other := (ac.body->'previous'->>0)::uuid;
        select c2.* into c from weft.contacts c2 where c2.id = target;
        select c2.* into d from weft.contacts c2 where c2.id = other;
        if not weft.contact_relation_allowed(p_person, c, d) then return null; end if;
        select r.* into relation from weft.contact_relations r where r.company_id = f.company_id
          and r.first_id = least(target, other) and r.second_id = greatest(target, other);
        if relation.revision is null or relation.type is distinct from ac.body->'previous'->>4
          or weft.contact_relation_direction(relation.from_first, target = relation.first_id)
              is distinct from ac.body->'previous'->>5 then return null; end if;
        action := 'core.contact.relation_changed';
        args := jsonb_build_object('relatedId', other, 'expectedRevision', relation.revision,
          'type', ac.body->'previous'->>2, 'direction', ac.body->'previous'->>3);

      when 'core.contact.merged', 'core.contact.unmerged' then
        -- A merge can carry bookings from older merged contacts. Require
        -- scope across their origins before the result can depend on them.
        if ac.id is null or not weft.grant_covers(p_person, 'contact', 'read', '{activities}', null, null, null)
          then return null; end if;
        other := (ac.body->'previous'->>0)::uuid;
        if f.action_id = 'core.contact.merged' then
          if (weft.contact_undoable_merge(p_person, target, other)).id is distinct from f.id then return null; end if;
          action := 'core.contact.unmerged';
        else
          if not weft.contact_merge_allowed(p_person, target, other) or ac.undo_digest is null then return null; end if;
          if ac.undo_digest <> weft.history_merge_state(f.company_id, target, other) then return null; end if;
          action := 'core.contact.merged';
        end if;
        args := jsonb_build_object('absorbedId', other);

      when 'core.contact.task_changed' then
        if ac.id is null or not ('activities' = any (fields)) then return null; end if;
        select h.* into task_change from weft.task_changes h where h.company_id = f.company_id and h.id = f.id
          and h.contact_id = target and h.before_row is not null and h.expires_at > statement_timestamp();
        if task_change.id is null or not weft.task_origin_writable(p_person, f.company_id, target, task_change.origin_id)
          then return null; end if;
        select a.* into active_task from weft.activities a where a.company_id = f.company_id and a.id = task_change.task_id;
        if active_task.id is not null and active_task.contact_id <> target then return null; end if;
        current_revision := coalesce(active_task.revision, active_task.id);
        if current_revision is null then
          select h.id into current_revision from weft.task_changes h where h.company_id = f.company_id
           and h.task_id = task_change.task_id order by h.seq desc limit 1;
        end if;
        if not weft.history_task_matches(f.company_id, f.id, task_change.task_id, current_revision)
          then return null; end if;
        replacement := jsonb_populate_record(null::weft.activities, nullif(task_change.before_row, 'null'::jsonb));
        if replacement.id is not null and replacement.assignee is distinct from active_task.assignee
           and not weft.activity_assignee_allowed(p_person, replacement.assignee) then return null; end if;
        action := 'core.contact.task_changed';
        args := jsonb_build_object('operation', 'undo', 'revision', f.id);

      else return null;
    end case;

    -- Reuse the ordinary admission rules rather than giving history a write
    -- grant of its own. Inverse handlers still enforce their full write rules.
    perform weft.audit_admitted('user', p_person::text, action, 1, f.target_kind, target);
    return jsonb_build_object('source', f.action_id || '@' || f.action_version,
      'action', action || '@1', 'kind', f.target_kind, 'id', target, 'input', args);
  exception when insufficient_privilege then return null;
  end
  $$;
revoke all on function weft.history_inverse(uuid, weft.audit_facts) from public;

create function weft.history_anchor_fact(p_kind text, p_anchor uuid, p_fact uuid)
  returns weft.audit_facts
  language plpgsql stable set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[] := weft.history_record_fields(viewer, p_kind, p_anchor, false);
    found_fact weft.audit_facts%rowtype;
  begin
    select f.* into found_fact from weft.audit_facts f where f.company_id = company and f.id = p_fact;
    if not weft.history_fact_visible(viewer, p_kind, p_anchor, fields, found_fact) then return null; end if;
    return found_fact;
  end
  $$;
revoke all on function weft.history_anchor_fact(text, uuid, uuid) from public;

create function weft.history_undo_target(p_kind text, p_anchor uuid, p_fact uuid) returns jsonb
  language sql stable security definer set search_path = ''
  as $$
    select weft.history_inverse(weft.require_full_person(), weft.history_anchor_fact(p_kind, p_anchor, p_fact)) - 'input'
  $$;
revoke all on function weft.history_undo_target(text, uuid, uuid) from public;
grant execute on function weft.history_undo_target(text, uuid, uuid) to weft_business;

-- A second check under the same team lock as the inverse blocks a race
-- between reading an old value and applying it. The pending attempt binds
-- the computed action and target to the registry call already admitted.
create function weft.prepare_history_undo(p_call uuid, p_kind text, p_anchor uuid, p_fact uuid) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid;
    inverse jsonb;
  begin
    perform weft.lock_team(company);
    viewer := weft.require_full_person();
    inverse := weft.history_inverse(viewer, weft.history_anchor_fact(p_kind, p_anchor, p_fact));
    if inverse is null or not exists (
      select from weft.action_attempts a where a.company_id = company and a.id = p_call
        and a.actor_kind = 'user' and a.actor_name = viewer::text and a.state = 'pending'
        and a.lease_expires_at > clock_timestamp()
        and (a.action_id || '@' || a.action_version) = inverse->>'action'
        and a.target_kind = inverse->>'kind' and a.target_id = (inverse->>'id')::uuid
    ) then raise exception 'history undo denied' using errcode = '42501'; end if;
    return inverse->'input';
  end
  $$;
revoke all on function weft.prepare_history_undo(uuid, text, uuid, uuid) from public;
grant execute on function weft.prepare_history_undo(uuid, text, uuid, uuid) to weft_business;

create function weft.record_history_for(p_kind text, p_record uuid, p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[] := weft.history_record_fields(viewer, p_kind, p_record, false);
    cutoff timestamptz;
    actions text[];
  begin
    if cardinality(fields) = 0 then return null; end if;
    cutoff := (weft.history_anchor_fact(p_kind, p_record, p_after)).occurred_at;
    -- Resolve the shared field mask once before scanning the record's index.
    select coalesce(array_agg(a.action_id || '@' || a.action_version), '{}') into actions
      from weft_meta.actions a where a.target_kind = p_kind
       and not exists (
         select from unnest(a.grant_fields) requested(field)
          join weft_meta.resource_fields rf on rf.resource = a.grant_resource and rf.field = requested.field
          where not rf.write_only and not (rf.field = any (fields))
       );
    return (
      with page as materialized (
        select q.f from (
          (select f from weft.audit_facts f where f.company_id = company
            and f.target_kind = p_kind and f.target_id = p_record
            and (cutoff is null or (f.occurred_at, f.id) < (cutoff, p_after))
            and case when (f.action_id || '@' || f.action_version) = any (actions)
                  then weft.history_fact_visible(viewer, p_kind, p_record, fields, f)
                  else false end
            order by f.occurred_at desc, f.id desc limit 51)
          union all
          (select matched.fact from weft.contact_relation_facts r
            join lateral (
              select f as fact from weft.audit_facts f where f.company_id = r.company_id and f.id = r.id offset 0
            ) matched on true
           where p_kind = 'contact' and r.company_id = company and r.related_id = p_record
             and (cutoff is null or ((matched.fact).occurred_at, (matched.fact).id) < (cutoff, p_after))
             and weft.history_fact_visible(viewer, p_kind, p_record, fields, matched.fact)
           order by (matched.fact).occurred_at desc, (matched.fact).id desc limit 51)
        ) q order by (q.f).occurred_at desc, (q.f).id desc limit 51
      ), shown as materialized (
        select p.f from page p order by (p.f).occurred_at desc, (p.f).id desc limit 50
      )
      select jsonb_build_object(
        'rows', coalesce((select jsonb_agg(jsonb_build_object(
          'id', (s.f).id, 'action', (s.f).action_id, 'version', (s.f).action_version,
          'occurredAt', (s.f).occurred_at, 'outcome', (s.f).outcome,
          'actorName', case when (s.f).actor_kind = 'user'
                            then weft.person_name_for(viewer, (s.f).actor_name::uuid) end,
          'canUndo', weft.history_inverse(viewer, s.f) is not null
        ) order by (s.f).occurred_at desc, (s.f).id desc) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50
                then (select (s.f).id from shown s order by (s.f).occurred_at, (s.f).id limit 1) end,
        'timeZone', (select c.time_zone from weft.companies c where c.id = company),
        'canEditPhone', p_kind = 'contact' and 'phone' = any (fields) and exists (
          select from weft.contacts c where c.id = p_record
           and weft.grant_covers(viewer, 'contact', 'update', '{phone}', c.id, array[c.site_id], c.assignee)
        )
      )
    );
  end
  $$;
revoke all on function weft.record_history_for(text, uuid, uuid) from public;
grant execute on function weft.record_history_for(text, uuid, uuid) to weft_business;

-- The S18 handler keeps its signature and output. Post-S19 task facts
-- recognize restored contents in addition to the original revision.
create or replace function weft.contact_change_task(
  p_call uuid, p_contact uuid, p_operation text, p_task uuid, p_revision uuid,
  p_title text, p_local text, p_assignee uuid
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  set timezone to 'UTC'
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.task_changed', 'contact', p_contact);
    person pg_catalog.uuid := weft.require_full_person();
    change weft.task_changes%rowtype;
    prior weft.activities%rowtype;
    replacement weft.activities%rowtype;
    task pg_catalog.uuid := p_task;
    origin pg_catalog.uuid;
    active_revision pg_catalog.uuid;
    cutoff pg_catalog.timestamptz;
    inverse pg_catalog.text[] := array[p_call::pg_catalog.text, p_operation];
  begin
    if p_revision is null or p_operation is null
       or p_operation not in ('complete', 'edit', 'reassign', 'delete', 'undo')
       or (p_operation = 'undo') <> (p_task is null)
       or (p_operation = 'edit') <> (p_title is not null and p_local is not null)
       or (p_operation <> 'edit' and (p_title is not null or p_local is not null))
       or (p_operation = 'reassign') <> (p_assignee is not null) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;

    if p_operation = 'undo' then
      cutoff := pg_catalog.clock_timestamp();
      select h.* into change from weft.task_changes h
       where h.company_id = company and h.id = p_revision and h.contact_id = p_contact
         and h.before_row is not null and h.expires_at > cutoff
         and exists (select from weft.audit_content ac
           where ac.company_id = company and ac.fact_id = h.id and ac.expires_at > cutoff);
      task := change.task_id;
    end if;
    -- The team lock serializes task changes and contact merges. Read the
    -- target without a row lock until both contact checks have passed.
    select a.* into prior from weft.activities a
     where a.company_id = company and a.id = task and a.contact_id = p_contact and a.kind = 'task';
    origin := coalesce(prior.origin_id, change.origin_id);
    if origin is null or not weft.task_origin_writable(person, company, p_contact, origin) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;
    active_revision := coalesce(prior.revision, prior.id);
    if p_operation = 'undo' and prior.id is null then
      -- A deleted row is absent. Only its last change can restore it, and
      -- only while that same task id is absent everywhere in the company.
      if exists (select from weft.activities a where a.company_id = company and a.id = task) then
        raise exception 'activity target denied' using errcode = '42501';
      end if;
      select h.id into active_revision from weft.task_changes h
       where h.company_id = company and h.task_id = task order by h.seq desc limit 1;
    end if;
    if (case when p_operation = 'undo' then
         not weft.history_task_matches(company, p_revision, task, active_revision)
       else active_revision is distinct from p_revision end) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;

    replacement := prior;
    case p_operation
      when 'undo' then
        replacement := jsonb_populate_record(null::weft.activities, nullif(change.before_row, 'null'::jsonb));
      when 'complete' then
        replacement.completed := true;
      when 'edit' then
        replacement.title := weft.activity_title(p_title);
        replacement.scheduled_local := weft.activity_wall_time(p_local);
        replacement.scheduled_at := weft.activity_instant(replacement.scheduled_local, prior.time_zone);
        if replacement.scheduled_at is null then
          raise exception 'local time does not exist' using errcode = '22008';
        end if;
      when 'reassign' then
        replacement.assignee := p_assignee;
      when 'delete' then
        replacement := null;
    end case;
    if (p_operation = 'reassign' or replacement.assignee is distinct from prior.assignee)
       and replacement.id is not null
       and not weft.activity_assignee_allowed(person, replacement.assignee) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;

    -- Use the same transaction time and registered retention as the audit
    -- body written at the end of this call. JSON null means the task was
    -- absent. SQL NULL means cleanup scrubbed the snapshot.
    insert into weft.task_changes (company_id, id, task_id, contact_id, origin_id, before_row, expires_at)
    select company, p_call, task, p_contact, origin,
           case when prior.id is not null then to_jsonb(prior) else 'null'::jsonb end,
           ((pg_catalog.now() at time zone 'UTC') + pg_catalog.make_interval(days => a.keep_days))
             at time zone 'UTC'
      from weft.team_effects e join weft_meta.actions a
        on a.action_id = e.action_id and a.action_version = e.action_version
     where e.company_id = company and e.id = p_call;
    if replacement.id is null then
      delete from weft.activities a where a.company_id = company and a.id = task;
    elsif prior.id is null then
      replacement.revision := p_call;
      insert into weft.activities select (replacement).*;
    else
      update weft.activities a set
        title = replacement.title, assignee = replacement.assignee, completed = replacement.completed,
        scheduled_local = replacement.scheduled_local, scheduled_at = replacement.scheduled_at, revision = p_call
       where a.company_id = company and a.id = task;
    end if;
    update weft.team_effects e set previous = inverse where e.id = p_call;
    return inverse;
  end
  $$;
