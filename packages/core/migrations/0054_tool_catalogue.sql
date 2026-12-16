-- SPDX-License-Identifier: AGPL-3.0-only
-- Only the first contact is the audit anchor. Each member still needs its own
-- ordinary status permission, attempt, effect and fact in the same transaction.
insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, grant_resource,
   grant_operation, grant_fields, changes_team, assistant)
values ('core.contact.status_changed_many',1,'contact','{}','contact','update','{status}',true,'confirmable');

-- File removal locks the team and checks file access before entering team_effect.
update weft_meta.actions set assistant = 'excluded'
 where action_id = 'core.contact.file_removed' and action_version = 1;

-- Candidate edges for the planner, never admission grants. The same action
-- can be an ordinary root and a child of a different, reviewed operation.
create table weft_meta.assistant_follows (
  root_id text not null, root_version integer not null,
  parent_id text not null, parent_version integer not null,
  child_id text not null, child_version integer not null,
  primary key(root_id,root_version,parent_id,parent_version,child_id,child_version),
  foreign key(root_id,root_version) references weft_meta.actions,
  foreign key(parent_id,parent_version) references weft_meta.actions,
  foreign key(child_id,child_version) references weft_meta.actions
);
insert into weft_meta.assistant_follows values
  ('core.contact.status_changed_many',1,'core.contact.status_changed_many',1,'core.contact.status_changed',1),
  ('core.order.created',1,'core.order.created',1,'core.deal.moved',1),
  ('core.order.created',1,'core.order.created',1,'core.contact.became_customer',1),
  ('core.order.created',1,'core.deal.moved',1,'core.contact.became_customer',1);

-- Both signatures go through the same proof, attempt, lock and admission
-- checks. SQL NULL denotes a writer with no argument contract. An empty
-- argument object still requires a checked step. No confirmation can run
-- before there is an executor that binds and checks that exact step.
CREATE OR REPLACE FUNCTION weft.team_effect(p_call uuid, p_action text, p_target_kind text, p_target uuid, p_args jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.text;
    attempt weft.action_attempts%rowtype;
  begin
    person := weft.require_person()::pg_catalog.text;
    select a.* into attempt
      from weft.action_attempts a
     where a.id = p_call
       and a.company_id = company
       and a.state = 'pending'
       and a.lease_expires_at > pg_catalog.clock_timestamp()
       and a.actor_kind = 'user'
       and a.actor_name = person
       and a.action_id = p_action
       and a.target_kind = p_target_kind
       and a.target_id = p_target
       for update;
    if not found then
      raise exception 'a change of the team runs only inside its admitted call' using errcode = '42501';
    end if;
    perform weft.match_attempt(attempt);
    perform weft.lock_team(company);
    if attempt.connection is not null then
      perform from weft.assistant_connections c
        where c.company_id = company and c.id = attempt.connection for share;
    elsif p_action = 'core.person.roles_set' then
      -- A role replacement may retire connections. Take their locks before
      -- locking the administrator's session, even if a replacement permits access.
      perform from weft.assistant_connections c
        where c.company_id = company and c.person = p_target and c.state = 'live'
        order by c.id for update;
    elsif p_action in ('core.person.deactivated','core.person.second_factor_reset') then
      perform weft.revoke_ineligible(p_target,true);
    end if;
    perform weft.require_open_session();
    perform weft.audit_admitted(
      attempt.actor_kind, attempt.actor_name, attempt.action_id, attempt.action_version,
      attempt.target_kind, attempt.target_id
    );
    if attempt.confirmation is not null then
      if p_args is null then raise exception 'assistant_excluded' using errcode = '42501'; end if;
      raise exception 'confirmation unavailable' using errcode = '42501';
    end if;
    perform weft.team_effect_begin(attempt);
    return company;
  end
  $$;

revoke all on function weft.team_effect(uuid,text,text,uuid,jsonb) from public;

create or replace function weft.team_effect(p_call uuid,p_action text,p_target_kind text,p_target uuid)
returns uuid language sql security definer set search_path = '' as $$
  select weft.team_effect(p_call,p_action,p_target_kind,p_target,null::jsonb)
$$;

-- An inverse runs under ordinary authority only. Also reject an otherwise
-- ordinary inverse of a reviewed operation (including a nested child).
CREATE OR REPLACE FUNCTION weft.prepare_history_undo(p_call uuid, p_kind text, p_anchor uuid, p_fact uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company uuid := weft.require_company();
    viewer uuid;
    inverse jsonb;
    attempt weft.action_attempts;
    source weft.audit_facts;
  begin
    select * into attempt from weft.action_attempts a
      where a.company_id = company and a.id = p_call for update;
    if not found then raise exception 'history undo denied' using errcode = '42501'; end if;
    perform weft.match_attempt(attempt);
    perform weft.lock_team(company);
    viewer := weft.require_full_person();
    source := weft.history_anchor_fact(p_kind, p_anchor, p_fact);
    inverse := weft.history_inverse(viewer, source);
    if inverse is null or attempt.actor_name is distinct from viewer::text
       or attempt.state <> 'pending' or attempt.lease_expires_at <= clock_timestamp()
       or (attempt.action_id || '@' || attempt.action_version) is distinct from inverse->>'action'
       or attempt.target_kind is distinct from inverse->>'kind'
       or attempt.target_id is distinct from (inverse->>'id')::uuid
    then raise exception 'history undo denied' using errcode = '42501'; end if;
    perform weft.check_assistant_action(attempt.action_id,attempt.action_version,attempt.target_id);
    if attempt.connection is not null and (
      attempt.confirmation is not null or source.confirmation is not null or exists (
        select from weft_meta.actions a where a.action_id = source.action_id
          and a.action_version = source.action_version and a.assistant = 'confirmable'
      )
    ) then raise exception 'assistant_excluded' using errcode = '42501'; end if;
    return inverse->'input';
  end
  $$;

create function weft.contact_set_status_many(p_call uuid, p_contacts uuid[], p_status uuid)
returns uuid[] language plpgsql security definer set search_path = '' as $$
declare
  company uuid := weft.team_effect(p_call,'core.contact.status_changed_many','contact',p_contacts[1],
    jsonb_build_object('contacts',p_contacts,'status',p_status));
begin
  if array_ndims(p_contacts) is distinct from 1 or array_lower(p_contacts,1) <> 1
     or cardinality(p_contacts) not between 1 and 100
     or cardinality(p_contacts) <> (select count(distinct id) from unnest(p_contacts) u(id))
     or not exists (select from weft.contact_statuses where company_id = company and id = p_status)
  then raise exception 'invalid status batch' using errcode = '22023'; end if;
  return p_contacts;
end $$;
revoke all on function weft.contact_set_status_many(uuid,uuid[],uuid) from public;
grant execute on function weft.contact_set_status_many(uuid,uuid[],uuid) to weft_business;

-- Preserve the shipped writers and their privileges. Pass typed inputs at
-- their first effect boundary, including the writers shared with ordinary calls.

CREATE OR REPLACE FUNCTION weft.contact_merge(p_call uuid, p_survivor uuid, p_absorbed uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.merged', 'contact', p_survivor,
      jsonb_build_object('absorbed', p_absorbed));
    person pg_catalog.uuid := weft.require_person();
  begin
    if not weft.contact_merge_allowed(person, p_survivor, p_absorbed) then
      raise exception 'no single bundle of the person''s roles merges these two contacts'
        using errcode = '42501';
    end if;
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
    with moved as (
      update weft.contact_status_changes h
         set contact_id = p_survivor, merged_from = coalesce(o.merged_from, p_absorbed)
        from weft.contact_status_changes o
       where o.id = h.id and h.contact_id = p_absorbed
      returning h.id, o.merged_from
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id, merged_from)
    select company, p_call, 'status_change', m.id, m.merged_from from moved m;
    with moved as (
      update weft.activities a set contact_id = p_survivor
       where a.contact_id = p_absorbed returning a.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'activity', m.id from moved m;
    perform pg_catalog.set_config('weft.contact_unmerge', 'on', true);
    with moved as (
      update weft.deals d set contact_id = p_survivor
       where d.contact_id = p_absorbed returning d.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'deal', m.id from moved m;
    with moved as (
      update weft.quotes q set contact_id = p_survivor
       where q.contact_id = p_absorbed returning q.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'quote', m.id from moved m;
    perform pg_catalog.set_config('weft.contact_unmerge', 'off', true);
    if exists (
      select from weft.quotes q
      join weft.deals d on d.company_id = q.company_id and d.id = q.deal_id
      join weft.contacts quote_contact
        on quote_contact.company_id = q.company_id and quote_contact.id = q.contact_id
      join weft.contacts deal_contact
        on deal_contact.company_id = d.company_id and deal_contact.id = d.contact_id
       where q.company_id = company
         and q.deal_id is not null
         and (
           q.contact_id is distinct from d.contact_id
           or quote_contact.site_id is distinct from deal_contact.site_id
         )
    ) then
      raise exception 'a quote follows the contact and site of its deal' using errcode = '22023';
    end if;
    update weft.contact_merge_moves v
       set digest = weft.merge_move_digest(v.kind, v.row_id)
     where v.merge_id = p_call;
    update weft.contacts c set merged_into = p_survivor where c.id = p_absorbed;
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

CREATE OR REPLACE FUNCTION weft.contact_unmerge(p_call uuid, p_survivor uuid, p_absorbed uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.unmerged', 'contact', p_survivor,
      jsonb_build_object('absorbed', p_absorbed));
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
    perform from weft.activities a
     where a.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'activity'
     )
     order by a.id for update;
    perform from weft.deals d
     where d.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'deal'
     )
     order by d.id for update;
    perform from weft.quotes q
     where q.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'quote'
     )
     order by q.id for update;
    perform from weft.quotes q
     where q.company_id = company
       and q.deal_id in (
         select v.row_id from weft.contact_merge_moves v
          where v.merge_id = permitted.id and v.kind = 'deal'
       )
     order by q.id for update;
    undone := weft.contact_undoable_merge(person, p_survivor, p_absorbed);
    if undone.id is distinct from permitted.id then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
    if exists (
      select from weft.quotes q
       where q.company_id = company
         and q.deal_id in (
           select v.row_id from weft.contact_merge_moves v
            where v.merge_id = undone.id and v.kind = 'deal'
         )
         and not exists (
           select from weft.contact_merge_moves v
            where v.merge_id = undone.id and v.kind = 'quote' and v.row_id = q.id
         )
    ) then
      raise exception 'a later quote links a deal this merge moved, so this merge cannot be undone'
        using errcode = '22023';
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
    update weft.activities a set contact_id = p_absorbed
     where a.contact_id = p_survivor and a.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'activity'
     );
    perform pg_catalog.set_config('weft.contact_unmerge', 'on', true);
    update weft.deals d set contact_id = p_absorbed
     where d.contact_id = p_survivor and d.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'deal'
     );
    update weft.quotes q set contact_id = p_absorbed
     where q.contact_id = p_survivor and q.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'quote'
     );
    perform pg_catalog.set_config('weft.contact_unmerge', 'off', true);
    if exists (
      select from weft.quotes q
      join weft.deals d on d.company_id = q.company_id and d.id = q.deal_id
      join weft.contacts quote_contact
        on quote_contact.company_id = q.company_id and quote_contact.id = q.contact_id
      join weft.contacts deal_contact
        on deal_contact.company_id = d.company_id and deal_contact.id = d.contact_id
       where q.company_id = company
         and q.deal_id is not null
         and (
           q.contact_id is distinct from d.contact_id
           or quote_contact.site_id is distinct from deal_contact.site_id
         )
    ) then
      raise exception 'a quote follows the contact and site of its deal' using errcode = '22023';
    end if;
    update weft.contacts c set merged_into = null where c.id = p_absorbed;
    update weft.contact_merges m
       set undone_at = pg_catalog.clock_timestamp(), undone_by = person, undo_call = p_call
     where m.id = undone.id;
    update weft.contact_merge_moves v set digest = null where v.merge_id = undone.id;
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

CREATE OR REPLACE FUNCTION weft.team_set_roles(p_call uuid, p_person uuid, p_roles uuid[])
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.person.roles_set', 'user', p_person,
      jsonb_build_object('roles', p_roles));
    wanted pg_catalog.uuid[] := weft.id_set(p_roles);
    replaced pg_catalog.text[];
  begin
    if not exists (select from weft_auth.users u where u.id = p_person) then
      raise exception 'the person does not exist' using errcode = 'P0002';
    end if;
    select coalesce(pg_catalog.array_agg(ur.role_id::pg_catalog.text order by ur.role_id), '{}')
      into replaced
      from weft.user_roles ur where ur.user_id = p_person;
    if (select pg_catalog.count(*) from weft.roles r where r.id = any (wanted))
       <> pg_catalog.cardinality(wanted) then
      raise exception 'a role does not exist' using errcode = 'P0002';
    end if;
    insert into weft.user_roles (company_id, user_id, role_id)
    select company, p_person, r from pg_catalog.unnest(wanted) as r
    on conflict (company_id, user_id, role_id) do nothing;
    delete from weft.user_roles ur where ur.user_id = p_person and not (ur.role_id = any (wanted));
    if not exists (
      select from weft.user_roles ur
        join weft.roles r on r.company_id = ur.company_id and r.id = ur.role_id
       where r.ready_key = 'owner'
    ) then
      raise exception 'the company would be left without an owner' using errcode = '23514';
    end if;
    perform weft.require_protected_owner();
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.team_set_sites(p_call uuid, p_person uuid, p_sites uuid[])
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.person.sites_set', 'user', p_person,
      jsonb_build_object('sites', p_sites));
    wanted pg_catalog.uuid[] := weft.id_set(p_sites);
    replaced pg_catalog.text[];
  begin
    if not exists (select from weft_auth.users u where u.id = p_person) then
      raise exception 'the person does not exist' using errcode = 'P0002';
    end if;
    select coalesce(pg_catalog.array_agg(us.site_id::pg_catalog.text order by us.site_id), '{}')
      into replaced
      from weft.user_sites us where us.user_id = p_person;
    if (select pg_catalog.count(*) from weft.sites s where s.id = any (wanted))
       <> pg_catalog.cardinality(wanted) then
      raise exception 'a site does not exist' using errcode = 'P0002';
    end if;
    delete from weft.user_sites us where us.user_id = p_person and not (us.site_id = any (wanted));
    insert into weft.user_sites (company_id, user_id, site_id)
    select company, p_person, s from pg_catalog.unnest(wanted) as s
    on conflict (company_id, user_id, site_id) do nothing;
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.contact_set_status(p_call uuid, p_contact uuid, p_status uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.status_changed', 'contact', p_contact,
      jsonb_build_object('status', p_status));
    current_status pg_catalog.uuid;
  begin
    select c.status_id into current_status from weft.contacts c where c.id = p_contact for update;
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    if p_status is null or not exists (select from weft.contact_statuses s where s.id = p_status) then
      raise exception 'the status does not exist' using errcode = 'P0002';
    end if;
    return weft.contact_status_move_to(company, p_call, p_contact, current_status, p_status);
  end
  $$;

CREATE OR REPLACE FUNCTION weft.contact_become_customer(p_call uuid, p_contact uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.became_customer', 'contact', p_contact,
      '{}'::jsonb);
    current_status pg_catalog.uuid;
    current_type pg_catalog.text;
    target pg_catalog.uuid;
  begin
    select c.status_id, s.type into current_status, current_type
      from weft.contacts c
      join weft.contact_statuses s on s.company_id = c.company_id and s.id = c.status_id
     where c.id = p_contact
       for update of c;
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    if current_type = 'customer' then
      return null;
    end if;
    select s.id into target
      from weft.contact_statuses s
     where s.type = 'customer' and s.parent_id is null
     order by s.position, s.id
     limit 1;
    if target is null then
      raise exception 'the company has no status of type customer' using errcode = 'P0002';
    end if;
    perform weft.contact_status_move_to(company, p_call, p_contact, current_status, target);
    return target;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.deal_move_enabled(p_call uuid, p_deal uuid, p_stage uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.deal.moved', 'deal', p_deal,
      jsonb_build_object('stage', p_stage));
    person pg_catalog.uuid := weft.require_full_person();
    found_deal weft.deals%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    stage_type pg_catalog.text;
    contact_type pg_catalog.text;
    needs_customer pg_catalog.text := 'f';
    next_seq pg_catalog.int4;
    kept pg_catalog.text[];
  begin
    if p_deal is null or p_stage is null then
      raise exception 'a deal moves to a stage' using errcode = '22023';
    end if;
    select d.* into found_deal from weft.deals d where d.id = p_deal for update;
    if not found then
      raise exception 'the deal does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_deal.contact_id;
    if not weft.grant_covers(
      person, 'deal', 'update', '{stage}', found_deal.id, array[site_id], assignee
    ) then
      raise exception 'no bundle moves this deal' using errcode = '42501';
    end if;
    select s.type into stage_type from weft.deal_stages s where s.id = p_stage;
    if stage_type is null then
      raise exception 'the stage does not exist' using errcode = 'P0002';
    end if;
    -- Lock the contact before deciding the customer step, and check the move
    -- again under that lock. A same-stage move still reports the flag.
    if stage_type = 'won' then
      select c.site_id, c.assignee, st.type
        into site_id, assignee, contact_type
        from weft.contacts c
        join weft.contact_statuses st
          on st.company_id = c.company_id and st.id = c.status_id
       where c.id = found_deal.contact_id
         for update of c;
      if not found then
        raise exception 'the contact does not exist' using errcode = 'P0002';
      end if;
      if not weft.grant_covers(
        person, 'deal', 'update', '{stage}', found_deal.id, array[site_id], assignee
      ) then
        raise exception 'no bundle moves this deal' using errcode = '42501';
      end if;
      if contact_type is distinct from 'customer' then
        needs_customer := 't';
      end if;
    end if;
    if found_deal.stage_id = p_stage then
      kept := array[
        found_deal.stage_id::pg_catalog.text, p_stage::pg_catalog.text,
        found_deal.contact_id::pg_catalog.text, stage_type, 'f', needs_customer
      ];
      update weft.team_effects e set previous = kept where e.id = p_call;
      return kept;
    end if;
    select coalesce(pg_catalog.max(m.seq), 0) + 1 into next_seq
      from weft.deal_moves m
     where m.deal_id = found_deal.id;
    insert into weft.deal_moves (company_id, id, deal_id, from_stage, to_stage, seq)
    values (company, p_call, found_deal.id, found_deal.stage_id, p_stage, next_seq);
    update weft.deals d set stage_id = p_stage where d.id = found_deal.id;
    kept := array[
      found_deal.stage_id::pg_catalog.text, p_stage::pg_catalog.text,
      found_deal.contact_id::pg_catalog.text, stage_type, 't', needs_customer
    ];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.quote_cancel(p_call uuid, p_quote uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.quote.cancelled', 'quote', p_quote,
      '{}'::jsonb);
    person pg_catalog.uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    kept text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    select q.* into found_quote from weft.quotes q where q.id = p_quote for update;
    if not found then
      raise exception 'the quote does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_quote.contact_id and c.merged_into is null;
    if not found then
      raise exception 'a merged contact has no quote to cancel' using errcode = '22023';
    end if;
    if not weft.grant_covers(
      person, 'quote', 'update', '{lines}', found_quote.id, array[site_id], assignee
    ) then
      raise exception 'no bundle cancels this quote' using errcode = '42501';
    end if;
    if found_quote.status <> 'draft' then
      raise exception 'only the current draft revision is cancelled' using errcode = '22023';
    end if;
    update weft.quotes q set status = 'cancelled' where q.id = found_quote.id;
    kept := array[found_quote.number, found_quote.revision::text, found_quote.status];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.quote_line_remove(p_call uuid, p_quote uuid, p_line uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.quote_line.removed', 'quote', p_quote,
      jsonb_build_object('line', p_line));
    person pg_catalog.uuid := weft.require_full_person();
    found_quote weft.quotes%rowtype;
    found_line weft.quote_lines%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    kept pg_catalog.text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'sales quotes are not enabled' using errcode = '55000';
    end if;
    if p_quote is null or p_line is null then
      raise exception 'a line is removed from its quote' using errcode = '22023';
    end if;
    select q.* into found_quote from weft.quotes q where q.id = p_quote for update;
    if not found then
      raise exception 'the quote does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_quote.contact_id and c.merged_into is null;
    if not found then
      raise exception 'a merged contact has no line to remove' using errcode = '22023';
    end if;
    if not weft.grant_covers(
      person, 'quote', 'update', '{lines}', found_quote.id, array[site_id], assignee
    ) then
      raise exception 'no bundle removes a line from this quote' using errcode = '42501';
    end if;
    select l.* into found_line
      from weft.quote_lines l
     where l.id = p_line and l.quote_id = found_quote.id
       for update;
    if not found then
      raise exception 'the line does not exist' using errcode = 'P0002';
    end if;
    delete from weft.quote_lines l where l.id = found_line.id;
    insert into weft.quote_line_facts (
      company_id, id, quote_id, line_id, op, kind, price_id, body, quantity,
      category, discount_bps, unit_minor
    ) values (
      company, p_call, found_quote.id, found_line.id, 'removed', found_line.kind,
      found_line.price_id, found_line.body, found_line.quantity,
      found_line.category, found_line.discount_bps, found_line.unit_minor
    );
    kept := array[
      found_line.id::pg_catalog.text, found_line.kind,
      coalesce(found_line.price_id::pg_catalog.text, ''), found_line.body,
      found_line.quantity::pg_catalog.text
    ];
    if found_line.unit_minor is not null then
      kept := kept || array[found_line.category, found_line.discount_bps::text, found_line.unit_minor::text];
    end if;
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.catalog_price_set(p_call uuid, p_list uuid, p_variant uuid, p_amount bigint)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.price_set', 'catalog', p_variant,
      jsonb_build_object('list', p_list, 'variant', p_variant, 'amount', p_amount));
    person pg_catalog.uuid := weft.require_full_person();
    replaced pg_catalog.text;
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{amount}', p_variant, null, null) then
      raise exception 'no bundle sets a price' using errcode = '42501';
    end if;
    if p_list is null or p_variant is null or p_amount is null or p_amount < 0
       or p_amount > 999999999999 then
      raise exception 'a price needs a list, a variant and an amount in range' using errcode = '22023';
    end if;
    if not exists (
      select from weft.price_lists l where l.company_id = company and l.id = p_list
    ) or not exists (
      select from weft.product_variants v where v.company_id = company and v.id = p_variant
    ) then
      raise exception 'the list or the variant is not in this company' using errcode = '22023';
    end if;
    select pr.amount_minor::pg_catalog.text into replaced
      from weft.prices pr
     where pr.company_id = company and pr.price_list_id = p_list and pr.variant_id = p_variant;
    insert into weft.prices (company_id, price_list_id, variant_id, amount_minor)
    values (company, p_list, p_variant, p_amount)
    on conflict (company_id, price_list_id, variant_id) do update
      set amount_minor = excluded.amount_minor;
    kept := array[coalesce(replaced, ''), p_amount::pg_catalog.text];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.catalog_regime_select(p_call uuid, p_regime text)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.catalog.regime_selected', 'catalog', weft.require_company(),
      jsonb_build_object('regime', p_regime));
    person pg_catalog.uuid := weft.require_full_person();
    plugin text;
    replaced text;
    matches integer;
    kept pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
      raise exception 'no bundle selects a tax regime' using errcode = '42501';
    end if;
    if p_regime is null or p_regime !~ '^[a-z][a-z0-9]{0,15}$' then
      raise exception 'a regime id is required' using errcode = '22023';
    end if;
    select count(*)::integer, min(d.plugin_id) into matches, plugin
      from weft.tax_regime_documents d
      join weft.plugins p on p.company_id = d.company_id and p.plugin_id = d.plugin_id
     where d.company_id = company and d.regime_id = p_regime and p.state = 'enabled';
    if matches is distinct from 1 then
      raise exception 'select exactly one enabled regime' using errcode = '22023';
    end if;
    select s.regime_id into replaced from weft.tax_regime_selection s where s.company_id = company;
    insert into weft.tax_regime_selection (company_id, regime_id, plugin_id, selected_at)
    values (company, p_regime, plugin, pg_catalog.statement_timestamp())
    on conflict (company_id) do update
      set regime_id = excluded.regime_id,
          plugin_id = excluded.plugin_id,
          selected_at = excluded.selected_at;
    kept := array[coalesce(replaced, ''), p_regime];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.document_series_change(p_call uuid, p_quote_prefix text, p_quote_template text, p_order_prefix text, p_order_template text)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company uuid := weft.team_effect(p_call, 'core.catalog.numbering_changed', 'catalog', weft.require_company(),
      jsonb_build_object('quote_prefix', p_quote_prefix, 'quote_template', p_quote_template, 'order_prefix', p_order_prefix, 'order_template', p_order_template));
    person uuid := weft.require_full_person();
    old_quote record;
    old_order record;
    quote_prefix text := weft.document_trim(p_quote_prefix);
    order_prefix text := weft.document_trim(p_order_prefix);
    local_year integer;
    repeated boolean;
    kept text[];
  begin
    if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
      raise exception 'Sales settings grant required' using errcode = '42501';
    end if;
    if not weft.quote_sales_on() then
      raise exception 'Sales is off' using errcode = '55000';
    end if;
    if not weft.document_prefix_valid(p_quote_prefix) or not weft.document_prefix_valid(p_order_prefix) then
      raise exception 'a prefix is 1 to 16 characters without braces or controls'
        using errcode = '22023', constraint = 'document_series_prefix';
    end if;
    if weft.document_key(p_quote_prefix) = weft.document_key(p_order_prefix) then
      raise exception 'quotes and orders need different prefixes'
        using errcode = '22023', constraint = 'document_series_prefix_same';
    end if;
    if not weft.document_template_valid(p_quote_template) or not weft.document_template_valid(p_order_template) then
      raise exception 'a format needs {prefix}, one sequence token and {year}'
        using errcode = '22023', constraint = 'document_series_template';
    end if;
    select pg_catalog.date_part('year', pg_catalog.statement_timestamp() at time zone c.time_zone)::integer
      into local_year from weft.companies c where c.id = company;
    with upcoming as (
      select s.kind,
             weft.document_key(weft.document_number_render(
               s.template, s.prefix, local_year, coalesce(k.last_seq, 0) + g.n
             )) as number_key
        from (values ('quote', quote_prefix, p_quote_template),
                     ('order', order_prefix, p_order_template)) s (kind, prefix, template)
        left join weft.document_counters k
          on k.company_id = company and k.kind = s.kind and k.year = local_year
        cross join pg_catalog.generate_series(1, 1000) g (n)
    )
    select exists (
             select from upcoming a join upcoming b on a.number_key = b.number_key and a.kind < b.kind
           )
        or exists (
             select from upcoming a
               join weft.document_numbers d on d.company_id = company and d.number_key = a.number_key
           )
      into repeated;
    if repeated then
      raise exception 'this numbering would repeat a number of this company'
        using errcode = '23505', constraint = 'document_numbers_pkey';
    end if;
    select * into old_quote from weft.document_series_of(company, 'quote');
    select * into old_order from weft.document_series_of(company, 'order');
    insert into weft.document_series as s (company_id, kind, prefix, template)
    values (company, 'quote', quote_prefix, p_quote_template),
           (company, 'order', order_prefix, p_order_template)
    on conflict (company_id, kind) do update
      set prefix = excluded.prefix, template = excluded.template,
          updated_at = pg_catalog.statement_timestamp();
    kept := array[old_quote.prefix, old_quote.template, old_order.prefix, old_order.template,
                  quote_prefix, p_quote_template, order_prefix, p_order_template];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.quote_rule_change(p_call uuid, p_rule text)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company uuid := weft.team_effect(p_call, 'core.catalog.quote_rule_changed', 'catalog', weft.require_company(),
      jsonb_build_object('rule', p_rule));
    prior text := weft.quote_rule(null);
    kept text[];
  begin
    if prior is null then
      raise exception 'tax settings grant required' using errcode = '42501';
    end if;
    if not weft.quote_sales_on() then
      raise exception 'Sales is off' using errcode = '55000';
    end if;
    if p_rule is null or p_rule not in ('none', 'before_tax', 'after_tax') then
      raise exception 'unknown discount rule' using errcode = '22023';
    end if;
    update weft.companies set quote_discount_rule = p_rule where id = company;
    kept := array[prior, p_rule];
    update weft.team_effects set previous = kept where id = p_call;
    return kept;
  end
  $$;

-- Only an existing signed source may carry a discount into a delegated
-- revision. Validate the new change verbatim before the effect is admitted.
create function weft.order_change_input(p_change jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
begin
  if (weft.current_proof()).credential <> 'web'
     and p_change ? 'discountBps' and p_change->'discountBps' is distinct from '0'::jsonb then
    raise exception 'assistant_excluded' using errcode = '42501';
  end if;
  return p_change;
end $$;
revoke all on function weft.order_change_input(jsonb) from public;

CREATE OR REPLACE FUNCTION weft.order_write(p_call uuid, p_quote uuid, p_previous uuid, p_change jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company uuid := weft.team_effect(p_call, case when p_previous is null then 'core.order.created'
      else 'core.order.revised' end, 'quote', p_quote,
      jsonb_build_object('quote', p_quote, 'previous', p_previous, 'change', weft.order_change_input(p_change)));
    source weft.quotes%rowtype;
    saved weft.order_revisions%rowtype;
    next_revision integer := 1;
    won uuid;
    current_stage uuid;
    move_seq integer;
    changed jsonb;
    kept text[];
  begin
    if not weft.order_sales_on() then raise exception 'Sales is off' using errcode = '55000'; end if;
    select * into source from weft.quotes where id=p_quote for update;
    if not found or not weft.quote_accept_allowed(p_quote) then
      raise exception 'quote access required' using errcode = '42501';
    end if;
    if p_previous is not null then
      select revision+1 into next_revision from weft.order_revisions
        where company_id=company and quote_id=p_quote and id=p_previous;
      if not found then raise exception 'invalid revision' using errcode = '22023'; end if;
    elsif source.deal_id is not null then
      select s.id, d.stage_id into won, current_stage from weft.deal_stages s join weft.deals d on d.company_id=s.company_id
        where d.id=source.deal_id and s.type='won'
        order by (s.id=d.stage_id) desc, s.top desc, s.position limit 1 for update of d;
      if not found then raise exception 'won stage required' using errcode = '22023'; end if;
      -- The deal row is locked until the follow commits. Reserve the same
      -- sequence as deal_move and require that move at commit, except on a no-op.
      if current_stage <> won then
        select coalesce(pg_catalog.max(m.seq),0)+1 into move_seq
          from weft.deal_moves m where m.deal_id=source.deal_id;
      end if;
    end if;
    insert into weft.order_revisions(company_id,quote_id,revision,document,won_deal,won_seq)
      values(company,p_quote,next_revision,p_change,
        case when move_seq is not null then source.deal_id end,move_seq) returning * into saved;
    kept := array[saved.id::text, saved.number, saved.revision::text];
    if p_previous is not null then
      if p_change->>'remove' is not null then
        select l.value into changed from weft.order_revisions r
          cross join lateral pg_catalog.jsonb_array_elements(r.document->'lines') l
         where r.id=p_previous and (l.value->>'id')::uuid=(p_change->>'remove')::uuid;
        kept := kept || array['removed',changed::text];
      else
        kept := kept || array['added',(saved.document->'lines'->-1)::text];
      end if;
    end if;
    update weft.team_effects set previous=kept where id=p_call;
    return kept || array[source.contact_id::text, source.deal_id::text, won::text];
  end
  $$;

-- A shared action id does not make its destructive variants ordinary edits.
-- Test the resulting value too, since an inverse can restore an absent row.

CREATE OR REPLACE FUNCTION weft.contact_change_task(p_call uuid, p_contact uuid, p_operation text, p_task uuid, p_revision uuid, p_title text, p_local text, p_assignee uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET "TimeZone" TO 'UTC'
AS $$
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
    if (weft.current_proof()).credential <> 'web' and replacement.id is null then
      raise exception 'assistant_excluded' using errcode = '42501';
    end if;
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

CREATE OR REPLACE FUNCTION weft.contact_relation_set(p_call uuid, p_contact uuid, p_related uuid, p_expected_revision uuid, p_type text, p_direction text)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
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
    if (weft.current_proof()).credential <> 'web' and p_type is null then
      raise exception 'assistant_excluded' using errcode = '42501';
    end if;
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

CREATE OR REPLACE FUNCTION weft.contact_custom_write(p_call uuid, p_action text, p_contact uuid, p_input jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[];
    item weft.contact_custom_fields%rowtype;
    slot weft.contact_custom_values%rowtype;
    pinned weft.record_type_versions%rowtype;
    chosen_field uuid;
    snapshot text[];
    source weft.audit_facts%rowtype;
    new_data jsonb;
    error_hint text;
  begin
    if p_action not in ('core.contact.custom_value_changed','core.contact.private_custom_value_changed') then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    perform weft.team_effect(p_call,p_action,'contact',p_contact);
    viewer := weft.require_full_person();
    if p_input ? 'sourceFact' then
      select f.* into source from weft.audit_facts f where f.company_id = company
        and f.id = weft.record_contract_uuid(p_input->'sourceFact')
        and f.action_id = p_action and f.target_id = p_contact;
      snapshot := weft.contact_custom_snapshot(viewer,source);
      if snapshot is null then raise exception using errcode = '42501', message = 'contact custom fields denied'; end if;
      chosen_field := snapshot[1]::uuid;
    else
      chosen_field := weft.record_contract_uuid(p_input->'fieldId');
    end if;
    fields := weft.contact_custom_mask(viewer,p_contact);
    select f.* into item from weft.contact_custom_fields f
      where f.company_id = company and f.id = chosen_field and f.grant_field = any(fields)
        and weft.contact_custom_action(f.grant_field) = p_action;
    if not found or not weft.contact_unique_writable(viewer,item.id,item.grant_field) then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    select v.* into slot from weft.contact_custom_values v
      where v.company_id = company and v.contact_id = p_contact and v.field_id = item.id;
    if slot.version_id is null then
      select v.* into pinned from weft.record_types t join weft.record_type_versions v
        on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
       where t.company_id = company and t.contact_custom;
    else
      select v.* into pinned from weft.record_type_versions v where v.company_id = company and v.id = slot.version_id;
    end if;
    if snapshot is not null then new_data := snapshot[2]::jsonb;
    elsif p_input->'clear' is distinct from 'true'::jsonb then
      new_data := weft.record_contract_json(p_input,'value','dataBytes');
    end if;
    if (weft.current_proof()).credential <> 'web' and new_data is null then
      raise exception 'assistant_excluded' using errcode = '42501';
    end if;
    if new_data is not null and weft.record_schema_matches(pinned.schema,jsonb_build_object(item.key,new_data)) is not true then
      raise exception using errcode = '22023', message = 'record_data';
    end if;
    if slot.data is not distinct from new_data then return null; end if;
    insert into weft.contact_custom_values (company_id,contact_id,field_id,version_id,data)
      values (company,p_contact,item.id,pinned.id,new_data)
      on conflict (company_id,contact_id,field_id) do update set data = excluded.data;
    snapshot := array[item.id::text,slot.data::text,weft.contact_custom_digest(pinned.id,new_data),new_data::text];
    update weft.team_effects e set previous = snapshot where e.id = p_call;
    return snapshot;
  exception when invalid_parameter_value then
    get stacked diagnostics error_hint = pg_exception_hint;
    if p_input ? 'sourceFact' and error_hint = 'record_duplicate' then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    raise;
  end
  $$;
