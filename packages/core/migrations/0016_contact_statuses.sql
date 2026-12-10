-- SPDX-License-Identifier: AGPL-3.0-only
-- Contact status (slice S15): where a contact stands with the company.
--
-- - weft.contact_statuses holds the statuses of a company, in order. Each one
--   has a type that never changes: "open" (still being worked), "customer"
--   (bought) or "lost" (will not buy). A status may have sub-statuses, one
--   level deep, which share its type: "Lost" can hold "Too expensive" and
--   "Went elsewhere". Each status has a position among its siblings and a
--   colour from a fixed palette (weft_meta.contact_status_colours), which the
--   interface draws in its own tones. The ready statuses of every company
--   (weft_meta.ready_contact_statuses) are named by a key the interface
--   translates; an admin may give any status a label of its own, and give a
--   ready one its translated name back. Renaming changes the label only: the
--   type stays what it was, and so does every rule that reads it (D7).
-- - Every contact has one status (weft.contacts.status_id). A new contact gets
--   the first "open" status of its company; the contacts created before this
--   migration get it too.
-- - weft.contact_status_changes is the history: each change of a contact's
--   status, from which status to which, by whom, when, and the call of the
--   action that made it. A change commits only with the fact of its call. The
--   changes of a contact are made one at a time, under the lock of the team
--   and of the contact's row, and the history keeps them in that order (seq),
--   with the time each one was made, not the time its transaction began.
-- - A person changes the status of a contact (core.contact.status_changed@1)
--   when one bundle of their roles updates the field "status" of that contact,
--   by the same scope and site rules as every other change of a contact
--   (migration 0015): a salesperson moved to another site no longer changes
--   the status of the contacts assigned to them at the old one. They must also
--   read that field of that contact: a bundle that updates the status of every
--   contact without reading it changes none (section 6, weft.audit_admitted()),
--   and a contact they do not read is refused as one that does not exist.
-- - core.contact.became_customer@1 moves a contact to the first status of
--   type "customer", unless its status is of that type already: the core
--   action a later plugin calls when a deal is won (S34, D7). It is admitted
--   on the same bundle as a change of status.
-- - The owner manages the statuses (resource "contact_status"): adds a status
--   or a sub-status (core.contact_status.created@1), renames it and changes
--   its colour (core.contact_status.changed@1), and moves it up or down among
--   its siblings (core.contact_status.moved@1), which only a bundle over every
--   status does, since a move changes the place of a sibling too. No status is
--   removed in this slice: a contact, or the history, may name it.
-- - The statuses themselves are the vocabulary of the company, as the sources
--   of migration 0015 are a vocabulary of Weft: every person with a full
--   session reads them. Which status a contact has is the field "status" of
--   that contact, read as the grants let the person read it.
-- - The tables are forced under the tenant policy and no role of the app reads
--   them: the app reaches them only through the functions below.

-- 1. The fixed lists: the types, the colours and the ready statuses. Not
-- tenant data. [proposal: the colours and the ready statuses; the three types
-- are decided]
create table weft_meta.contact_status_types (
  type text primary key,
  position integer not null unique,
  constraint contact_status_types_key check (type in ('open', 'customer', 'lost'))
);

insert into weft_meta.contact_status_types (type, position)
values ('open', 1), ('customer', 2), ('lost', 3);

create table weft_meta.contact_status_colours (
  colour text primary key,
  position integer not null unique,
  constraint contact_status_colours_key check (colour ~ '^[a-z][a-z0-9_]*$' and length(colour) <= 30)
);

insert into weft_meta.contact_status_colours (colour, position)
values
  ('grey', 1),
  ('blue', 2),
  ('teal', 3),
  ('green', 4),
  ('amber', 5),
  ('orange', 6),
  ('red', 7),
  ('violet', 8);

create table weft_meta.ready_contact_statuses (
  status_key text primary key,
  type text not null references weft_meta.contact_status_types (type),
  colour text not null references weft_meta.contact_status_colours (colour),
  position integer not null unique,
  constraint ready_contact_statuses_key check (status_key ~ '^[a-z][a-z0-9_]*$' and length(status_key) <= 60)
);

insert into weft_meta.ready_contact_statuses (status_key, type, colour, position)
values
  ('new', 'open', 'blue', 1),
  ('in_contact', 'open', 'teal', 2),
  ('customer', 'customer', 'green', 3),
  ('lost', 'lost', 'grey', 4);

-- 2. The statuses of a company. A sub-status names its parent and has the
-- parent's type; the parent is a status of the first level (the key
-- (company_id, id, type, top) and the constant parent_top make the database
-- check both). Positions count from 1 among the statuses of the same parent.
-- A label holds at least one character that is not blank (the white space of
-- JavaScript's trim(), as for notes), no control character, and at most 60
-- characters; a ready status may have none, and then shows its translated
-- name.
create table weft.contact_statuses (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  parent_id uuid,
  type text not null references weft_meta.contact_status_types (type),
  ready_key text references weft_meta.ready_contact_statuses (status_key),
  label text,
  colour text not null references weft_meta.contact_status_colours (colour),
  position integer not null,
  top boolean not null generated always as (parent_id is null) stored,
  parent_top boolean not null generated always as (true) stored,
  created_at timestamptz not null default now(),
  constraint contact_statuses_company_id_id_key unique (company_id, id),
  constraint contact_statuses_typed unique (company_id, id, type, top),
  constraint contact_statuses_ready_once unique (company_id, ready_key),
  constraint contact_statuses_parent foreign key (company_id, parent_id, type, parent_top)
    references weft.contact_statuses (company_id, id, type, top),
  constraint contact_statuses_not_own_parent check (parent_id is distinct from id),
  constraint contact_statuses_named check (ready_key is not null or label is not null),
  constraint contact_statuses_ready_top check (ready_key is null or parent_id is null),
  constraint contact_statuses_label check (
    label is null or (
      label ~ '[^\t\n\v\f\r    -     　﻿]'
      and label !~ '[\x01-\x1f\x7f-\x9f]'
      and length(label) <= 60
    )
  ),
  constraint contact_statuses_position check (position between 1 and 1000000)
);

create unique index contact_statuses_position on weft.contact_statuses
  (company_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), position);

alter table weft.contact_statuses enable row level security;
alter table weft.contact_statuses force row level security;
create policy contact_statuses_tenant on weft.contact_statuses
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- The type of a status, its parent and its ready key never change: renaming
-- a status, or changing its colour or its place, leaves them as they were.
create function weft.contact_statuses_fixed() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if new.type is distinct from old.type
       or new.parent_id is distinct from old.parent_id
       or new.ready_key is distinct from old.ready_key
       or new.company_id is distinct from old.company_id
       or new.id is distinct from old.id then
      raise exception 'the type, the parent and the key of a contact status never change'
        using errcode = '23514';
    end if;
    return new;
  end
  $$;

revoke all on function weft.contact_statuses_fixed() from public;

create trigger contact_statuses_fixed
  before update on weft.contact_statuses
  for each row execute function weft.contact_statuses_fixed();

-- Copies the ready statuses into company p_company, in the company of the
-- transaction, unless the company has statuses already.
create function weft.seed_contact_statuses(p_company uuid) returns void
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if exists (select from weft.contact_statuses s where s.company_id = p_company) then
      return;
    end if;
    insert into weft.contact_statuses (company_id, id, type, ready_key, colour, position)
    select p_company, pg_catalog.gen_random_uuid(), r.type, r.status_key, r.colour, r.position
      from weft_meta.ready_contact_statuses r
     order by r.position;
  end
  $$;

revoke all on function weft.seed_contact_statuses(uuid) from public;

-- Every new company gets the ready statuses, as it gets the ready roles
-- (weft.companies_ready_roles(), migration 0011).
create function weft.companies_contact_statuses() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  begin
    perform pg_catalog.set_config('weft.company_id', new.id::pg_catalog.text, true);
    perform weft.seed_contact_statuses(new.id);
    perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
    return null;
  end
  $$;

revoke all on function weft.companies_contact_statuses() from public;

create trigger companies_contact_statuses
  after insert on weft.companies
  for each row execute function weft.companies_contact_statuses();

-- 3. The status of each contact.
alter table weft.contacts add column status_id uuid;

alter table weft.contacts
  add constraint contacts_status foreign key (company_id, status_id)
    references weft.contact_statuses (company_id, id);

create index contacts_status on weft.contacts (company_id, status_id);

-- The first status of type "open" of company p_company, which the transaction
-- names: the status of a new contact.
create function weft.first_open_contact_status(p_company uuid) returns uuid
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select s.id
      from weft.contact_statuses s
     where s.company_id = p_company and s.type = 'open' and s.parent_id is null
     order by s.position, s.id
     limit 1
  $$;

revoke all on function weft.first_open_contact_status(uuid) from public;

-- A new contact starts at the first status of type "open" of its company. The
-- row passed its policy, so the transaction already names that company, except
-- for an admin who bypasses row-level security: the trigger then names it for
-- this read alone, and restores the setting it found, as
-- weft.companies_ready_roles() does (migration 0011).
create function weft.contacts_first_status() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text;
  begin
    if new.status_id is null then
      found_setting := pg_catalog.current_setting('weft.company_id', true);
      perform pg_catalog.set_config('weft.company_id', new.company_id::pg_catalog.text, true);
      new.status_id := weft.first_open_contact_status(new.company_id);
      perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
    end if;
    return new;
  end
  $$;

revoke all on function weft.contacts_first_status() from public;

create trigger contacts_first_status
  before insert on weft.contacts
  for each row execute function weft.contacts_first_status();

-- The companies that exist get the ready statuses, and their contacts the
-- first open one, with the policy of the companies not forced for this copy
-- alone, as in 0011, 0012, 0014 and 0015.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    perform weft.seed_contact_statuses(company);
    update weft.contacts c
       set status_id = weft.first_open_contact_status(company)
     where c.company_id = company and c.status_id is null;
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

alter table weft.contacts alter column status_id set not null;

-- 4. The history of the status of each contact. Each change is written under
-- the lock of the team and of the contact's row, so the order in which the rows
-- get their seq is the order of the changes; changed_at is the time of the
-- write itself (clock_timestamp()), not the start of its transaction, which may
-- have begun before a change that took the lock first.
create table weft.contact_status_changes (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  contact_id uuid not null,
  from_status uuid not null,
  to_status uuid not null,
  changed_by uuid not null references weft_auth.users (id),
  call_id uuid not null,
  seq bigint not null generated always as identity,
  changed_at timestamptz not null default clock_timestamp(),
  constraint contact_status_changes_company_id_id_key unique (company_id, id),
  constraint contact_status_changes_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id) on delete cascade,
  constraint contact_status_changes_from foreign key (company_id, from_status)
    references weft.contact_statuses (company_id, id),
  constraint contact_status_changes_to foreign key (company_id, to_status)
    references weft.contact_statuses (company_id, id),
  constraint contact_status_changes_call foreign key (company_id, call_id)
    references weft.team_effects (company_id, id),
  constraint contact_status_changes_once unique (company_id, call_id),
  constraint contact_status_changes_changed check (from_status <> to_status)
);

create index contact_status_changes_contact on weft.contact_status_changes
  (company_id, contact_id, seq);

alter table weft.contact_status_changes enable row level security;
alter table weft.contact_status_changes force row level security;
create policy contact_status_changes_tenant on weft.contact_status_changes
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- 5. The fields the grants name, and the ready bundles that name them.
insert into weft_meta.resource_fields (resource, field) values ('contact', 'status');

insert into weft_meta.resources (resource) values ('contact_status');

insert into weft_meta.resource_fields (resource, field)
values ('contact_status', 'colour'), ('contact_status', 'label'), ('contact_status', 'position');

-- Who reads a contact's notes reads its status, and who changes its notes
-- changes its status (and who deletes it, its status too, as in 0015): every
-- ready role that reads contacts but the warehouse, which keeps reading names
-- and addresses only. The owner manages the
-- statuses of the company; no other ready role does. [proposal, as the other
-- bundles]
update weft_meta.ready_role_grants
   set fields = fields || '{status}'::text[]
 where resource = 'contact' and operation in ('read', 'update', 'delete')
   and role_key <> 'warehouse' and not ('status' = any (fields));

insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  ('owner', 'contact_status', 'create', '{label,colour,position}', 'all'),
  ('owner', 'contact_status', 'update', '{label,colour,position}', 'all');

-- The companies that exist get the same bundles on their ready roles, with the
-- policy of the companies not forced for this copy alone.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    update weft.role_grants g
       set fields = g.fields || '{status}'::pg_catalog.text[]
      from weft.roles r
     where r.company_id = company and r.ready_key is not null and r.ready_key <> 'warehouse'
       and g.company_id = company and g.role_id = r.id
       and g.resource = 'contact' and g.operation in ('read', 'update', 'delete')
       and not ('status' = any (g.fields));
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select company, r.id, 'contact_status', o.operation, '{label,colour,position}', 'all'
      from weft.roles r
     cross join (values ('create'), ('update')) as o (operation)
     where r.company_id = company and r.ready_key = 'owner'
       and not exists (
         select from weft.role_grants x
          where x.company_id = company and x.role_id = r.id
            and x.resource = 'contact_status' and x.operation = o.operation
       );
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- An action that changes a contact is admitted only to who reads every field
-- it writes, since its effect or its answer may depend on the value those
-- fields had (a change of status answers whether it changed, and becoming a
-- customer whether the status was of that type already). That is the default:
-- an action registered without saying otherwise, by the core or by a plugin,
-- reads what it writes. Only an action that adds and never reveals what was
-- there is append-only (append_only), such as a note: who adds notes to a
-- contact they see need not read the notes others wrote. Marking an action
-- append-only is a decision its author states and a review checks.
alter table weft_meta.actions add column append_only boolean not null default false;

update weft_meta.actions set append_only = true
 where action_id = 'core.contact.note_added' and action_version = 1;

-- The admission of 0015, with more rules for the contacts. A person changes
-- only a contact that exists and that they see (one bundle of theirs reads
-- some field of it); unless the action is append-only
-- (weft_meta.actions.append_only), they must also read every field it
-- writes, each named by a read bundle that matches that contact, as the reads
-- mask fields. A contact out of their reading, and one that does not exist,
-- are refused alike, with the same answer (42501), before any attempt is
-- opened. The ready roles see the contacts they change and read what they
-- update, so their answers do not change; the owner, who reaches every
-- contact, is refused a contact that does not exist before the attempt now,
-- not by the change. The pages offer a form by the same rule: the detail of a
-- contact (weft.contact_for(), weft.contact_status_for()) answers only for a
-- contact the person sees, and for the status only when they read it. The
-- rules run where every admission of a person's call runs: before the attempt,
-- again in the transaction of the change, and once more under the lock of the
-- team (weft.team_effect()).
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
          when exists (select from weft.contacts c where c.id = p_target_id) then
            weft.visible_fields(
              person, registered.grant_resource, p_target_id, target_sites, target_assignee
            )
          else '{}'
        end;
        if pg_catalog.cardinality(seen) = 0
           or (not registered.append_only
               and not (registered.grant_fields operator(pg_catalog.<@) seen)) then
          raise exception 'no single bundle of the person''s roles covers the call'
            using errcode = '42501';
        end if;
      end if;
    end if;
    return registered;
  end
  $$;

-- 6. The changes, each inside its admitted call.

-- Moves contact p_contact, whose row the caller locked and whose status is
-- p_from, to status p_to, and records the change with call p_call and the
-- proven person; nothing when the status is p_to already. Answers whether it
-- changed.
create function weft.contact_status_move_to(
  p_company uuid,
  p_call uuid,
  p_contact uuid,
  p_from uuid,
  p_to uuid
) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    if p_from = p_to then
      return false;
    end if;
    update weft.contacts c set status_id = p_to where c.id = p_contact;
    insert into weft.contact_status_changes
      (company_id, contact_id, from_status, to_status, changed_by, call_id)
    values
      (p_company, p_contact, p_from, p_to, weft.require_person(), p_call);
    return true;
  end
  $$;

revoke all on function weft.contact_status_move_to(uuid, uuid, uuid, uuid, uuid) from public;

-- Sets the status of contact p_contact to p_status, for the proven person.
-- The admission already matched the contact: one bundle of the person updates
-- its field "status". A contact or a status that does not exist fails with
-- P0002. Answers whether the status changed: a contact already at p_status
-- keeps it, and no change is recorded.
create function weft.contact_set_status(p_call uuid, p_contact uuid, p_status uuid) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.status_changed', 'contact', p_contact);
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

revoke all on function weft.contact_set_status(uuid, uuid, uuid) from public;

-- Moves contact p_contact to the first status of type "customer" (of the
-- first level, by position), for the proven person, unless its status is of
-- that type already: then nothing changes, and the answer is null. Otherwise
-- the answer is the status it moved to. The admission is the same as a change
-- of status. A contact that does not exist fails with P0002; a company with
-- no status of type "customer" fails with P0002 too.
create function weft.contact_become_customer(p_call uuid, p_contact uuid) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.became_customer', 'contact', p_contact);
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

revoke all on function weft.contact_become_customer(uuid, uuid) from public;

-- The id of the contact status created from seed p_seed, as
-- weft.contact_id_from_seed() (migration 0015) derives the id of a contact,
-- with "weft.contact_status:" before the seed. contactStatusIdFromSeed() of
-- @weft/core computes the same.
create function weft.contact_status_id_from_seed(p_seed uuid) returns uuid
  language plpgsql
  immutable
  strict
  set search_path = ''
  as $$
  declare
    digest pg_catalog.bytea := pg_catalog.substr(
      pg_catalog.sha256(pg_catalog.convert_to('weft.contact_status:' || p_seed::pg_catalog.text, 'UTF8')),
      1, 16);
  begin
    digest := pg_catalog.set_byte(digest, 6, (pg_catalog.get_byte(digest, 6) & 15) | 128);
    digest := pg_catalog.set_byte(digest, 8, (pg_catalog.get_byte(digest, 8) & 63) | 128);
    return pg_catalog.encode(digest, 'hex')::pg_catalog.uuid;
  end
  $$;

revoke all on function weft.contact_status_id_from_seed(uuid) from public;

-- The label of a status as both write boundaries keep it: statusLabel() of
-- @weft/core makes the same of what a form sends, and the changes below make
-- it of what a call sends, so a label written straight through the registry is
-- kept as the form keeps it. Each control character becomes a space; each run
-- of blanks (the white space of JavaScript's \s and trim()) becomes one space;
-- the ends are trimmed; nothing left is null, which gives a ready status its
-- translated name back, and which a status the company added cannot have.
create function weft.contact_status_label(p_label text) returns text
  language sql
  immutable
  set search_path = ''
  as $$
    select nullif(
      pg_catalog.btrim(
        pg_catalog.regexp_replace(
          pg_catalog.regexp_replace(p_label, '[\x01-\x1f\x7f-\x9f]', ' ', 'g'),
          '[    -     　﻿]+', ' ', 'g'
        ),
        ' '
      ),
      ''
    )
  $$;

revoke all on function weft.contact_status_label(text) from public;

-- Creates status p_status, the last among its siblings, for the proven
-- person: a status of the first level of type p_type, or, when p_parent is
-- given, a sub-status of p_parent, which takes the parent's type (p_type is
-- then null or the same). The id must be the one seed p_seed gives; any other
-- is refused (42501) before anything is read. One single bundle must create
-- the label and the colour of a status. A parent that does not exist, or that
-- is a sub-status itself, fails with P0002; a type that is not one fails with
-- 22023. The label is kept as weft.contact_status_label() makes it.
create function weft.contact_status_create(
  p_call uuid,
  p_status uuid,
  p_seed uuid,
  p_type text,
  p_parent uuid,
  p_label text,
  p_colour text
) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact_status.created', 'contact_status', p_status);
    person pg_catalog.uuid := weft.require_person();
    status_type pg_catalog.text := p_type;
    next_position pg_catalog.int4;
  begin
    if p_status is distinct from weft.contact_status_id_from_seed(p_seed) then
      raise exception 'a new contact status takes the id its seed gives' using errcode = '42501';
    end if;
    if not weft.grant_covers(person, 'contact_status', 'create', '{label,colour}', null, null, null) then
      raise exception 'no single bundle of the person''s roles creates the label and the colour of a status'
        using errcode = '42501';
    end if;
    if p_parent is not null then
      select s.type into status_type
        from weft.contact_statuses s
       where s.id = p_parent and s.parent_id is null
         for update;
      if not found then
        raise exception 'the parent status does not exist' using errcode = 'P0002';
      end if;
      if p_type is not null and p_type <> status_type then
        raise exception 'a sub-status has the type of its parent' using errcode = '22023';
      end if;
    elsif not exists (select from weft_meta.contact_status_types t where t.type = p_type) then
      raise exception 'the type of a contact status is open, customer or lost' using errcode = '22023';
    end if;
    select coalesce(pg_catalog.max(s.position), 0) + 1 into next_position
      from weft.contact_statuses s
     where s.parent_id is not distinct from p_parent;
    insert into weft.contact_statuses (company_id, id, parent_id, type, label, colour, position)
    values (
      company, p_status, p_parent, status_type, weft.contact_status_label(p_label), p_colour,
      next_position
    );
  end
  $$;

revoke all on function weft.contact_status_create(uuid, uuid, uuid, text, uuid, text, text) from public;

-- Gives status p_status label p_label, as weft.contact_status_label() makes it
-- (null, or blanks only: the translated name of a ready status, which only a
-- ready status may go back to), and colour p_colour, for
-- the proven person; the type does not change. One single bundle must update
-- both. Answers the label and the colour it replaced, as text ("" for no
-- label). A status that does not exist fails with P0002.
create function weft.contact_status_change(p_call uuid, p_status uuid, p_label text, p_colour text)
  returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact_status.changed', 'contact_status', p_status);
    person pg_catalog.uuid := weft.require_person();
    found_status weft.contact_statuses%rowtype;
    replaced pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'contact_status', 'update', '{label,colour}', p_status, null, null) then
      raise exception 'no single bundle of the person''s roles updates the label and the colour of a status'
        using errcode = '42501';
    end if;
    select s.* into found_status from weft.contact_statuses s where s.id = p_status for update;
    if not found then
      raise exception 'the status does not exist' using errcode = 'P0002';
    end if;
    replaced := array[coalesce(found_status.label, ''), found_status.colour];
    update weft.contact_statuses s
       set label = weft.contact_status_label(p_label), colour = p_colour
     where s.id = p_status;
    -- The fact of the call keeps what the change replaced (its body).
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

revoke all on function weft.contact_status_change(uuid, uuid, text, text) from public;

-- Moves status p_status one place up (p_direction 'up') or down ('down') among
-- its siblings, for the proven person, by swapping places with the sibling
-- next to it; the first one does not go up and the last one does not go down.
-- A move changes the place of that sibling too, so it takes one bundle of the
-- person that updates the position of every status (scope "all"): a bundle
-- that reaches the moving status alone, by a share, does not move it (42501).
-- Answers what the move did, which the fact of the call keeps as its body (the
-- inverse needs it): the direction, the sibling it swapped with, the position
-- the status left and the one it took; null, and no body, when it did not
-- move, which leaves nothing to undo. A status that does not exist fails with
-- P0002; a direction that is not one fails with 22023.
create function weft.contact_status_move(p_call uuid, p_status uuid, p_direction text)
  returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact_status.moved', 'contact_status', p_status);
    person pg_catalog.uuid := weft.require_person();
    moving weft.contact_statuses%rowtype;
    other weft.contact_statuses%rowtype;
    spare pg_catalog.int4;
    swapped pg_catalog.text[];
  begin
    if p_direction is null or p_direction not in ('up', 'down') then
      raise exception 'a status moves up or down' using errcode = '22023';
    end if;
    if not weft.grant_covers(person, 'contact_status', 'update', '{position}', null, null, null) then
      raise exception 'no single bundle of the person''s roles updates the position of every status'
        using errcode = '42501';
    end if;
    select s.* into moving from weft.contact_statuses s where s.id = p_status for update;
    if not found then
      raise exception 'the status does not exist' using errcode = 'P0002';
    end if;
    if p_direction = 'up' then
      select s.* into other
        from weft.contact_statuses s
       where s.parent_id is not distinct from moving.parent_id and s.position < moving.position
       order by s.position desc
       limit 1
         for update;
    else
      select s.* into other
        from weft.contact_statuses s
       where s.parent_id is not distinct from moving.parent_id and s.position > moving.position
       order by s.position
       limit 1
         for update;
    end if;
    if other.id is null then
      return null;
    end if;
    select coalesce(pg_catalog.max(s.position), 0) + 1 into spare
      from weft.contact_statuses s
     where s.parent_id is not distinct from moving.parent_id;
    update weft.contact_statuses s set position = spare where s.id = moving.id;
    update weft.contact_statuses s set position = moving.position where s.id = other.id;
    update weft.contact_statuses s set position = other.position where s.id = moving.id;
    swapped := array[
      p_direction, other.id::pg_catalog.text, moving.position::pg_catalog.text,
      other.position::pg_catalog.text
    ];
    -- The fact of the call keeps what the move did (its body).
    update weft.team_effects e set previous = swapped where e.id = p_call;
    return swapped;
  end
  $$;

revoke all on function weft.contact_status_move(uuid, uuid, text) from public;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.contact.status_changed', 1, 'contact', '{}', null, 'contact', 'update', '{status}', true),
  ('core.contact.became_customer', 1, 'contact', '{}', null, 'contact', 'update', '{status}', true),
  ('core.contact_status.created', 1, 'contact_status', '{}', null, 'contact_status', 'create',
   '{label,colour}', true),
  ('core.contact_status.changed', 1, 'contact_status', '{}', 365, 'contact_status', 'update',
   '{label,colour}', true),
  ('core.contact_status.moved', 1, 'contact_status', '{}', 365, 'contact_status', 'update',
   '{position}', true);

-- 7. The reads, as the proven person may see them. Each one checks the
-- person's session again in the read itself (weft.require_full_person()).

-- The statuses of the company, for any person with a full session: those of
-- the first level by position, each followed by its sub-statuses by position.
create function weft.contact_statuses_for()
  returns table (
    id uuid,
    parent_id uuid,
    type text,
    ready_key text,
    label text,
    colour text,
    status_position integer
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_full_person();
    return query
      select s.id, s.parent_id, s.type, s.ready_key, s.label, s.colour, s.position
        from weft.contact_statuses s
        left join weft.contact_statuses p on p.company_id = s.company_id and p.id = s.parent_id
       order by coalesce(p.position, s.position), coalesce(p.id, s.id), s.parent_id nulls first,
                s.position, s.id;
  end
  $$;

revoke all on function weft.contact_statuses_for() from public;

-- Whether the proven person may manage the statuses: one bundle creates or
-- updates their labels and colours. The settings page asks it to decide what
-- to show; every change is checked again.
create function weft.manages_contact_statuses() returns boolean
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    return weft.grant_covers(viewer, 'contact_status', 'update', '{label,colour}', null, null, null);
  end
  $$;

revoke all on function weft.manages_contact_statuses() from public;

-- The status of contact p_contact, when the proven person may read its field
-- "status", and whether one bundle of theirs updates it; no row otherwise (a
-- contact they do not see, or that does not exist, reads the same).
create function weft.contact_status_for(p_contact uuid)
  returns table (status_id uuid, can_set boolean)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
    found_contact weft.contacts%rowtype;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    select c.* into found_contact from weft.contacts c where c.id = p_contact;
    if not found then
      return;
    end if;
    if not ('status' = any (weft.visible_fields(
      viewer, 'contact', found_contact.id, array[found_contact.site_id], found_contact.assignee
    ))) then
      return;
    end if;
    status_id := found_contact.status_id;
    can_set := weft.grant_covers(
      viewer, 'contact', 'update', '{status}', found_contact.id, array[found_contact.site_id],
      found_contact.assignee
    );
    return next;
  end
  $$;

revoke all on function weft.contact_status_for(uuid) from public;

-- The history of the status of contact p_contact, newest first (by the order
-- in which the changes were made), when the proven person may read its field
-- "status"; none otherwise. Stable, as weft.contact_status_for(): one statement
-- that calls both reads the status and its history of one same moment.
create function weft.contact_status_changes_for(p_contact uuid)
  returns table (
    id uuid,
    from_status uuid,
    to_status uuid,
    changed_by uuid,
    changed_by_name text,
    changed_at timestamptz
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
    visible pg_catalog.text[];
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    select weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee)
      into visible
      from weft.contacts c
     where c.id = p_contact;
    if not ('status' = any (coalesce(visible, '{}'))) then
      return;
    end if;
    return query
      select h.id, h.from_status, h.to_status, h.changed_by,
             weft.person_name_for(viewer, h.changed_by), h.changed_at
        from weft.contact_status_changes h
       where h.contact_id = p_contact
       order by h.seq desc;
  end
  $$;

revoke all on function weft.contact_status_changes_for(uuid) from public;

-- The list of 0015 (weft.contacts_for()), with the status of each contact
-- when the person may read it, and one more filter: p_status, a status, which
-- also takes its sub-statuses; it matches only the contacts whose status the
-- person may read. The list of 0015, with its eight arguments, stays below.
create function weft.contacts_for(
  p_search text,
  p_email text,
  p_kind text,
  p_source text,
  p_site uuid,
  p_assignee uuid,
  p_status uuid,
  p_after uuid,
  p_limit integer
)
  returns table (
    id uuid,
    kind text,
    name text,
    source text,
    site_id uuid,
    site_name text,
    assignee uuid,
    assignee_name text,
    email text,
    phone text,
    status_id uuid,
    created_at timestamptz,
    hidden text[]
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
    wanted pg_catalog.text := pg_catalog.lower(pg_catalog.btrim(p_search));
    wanted_email pg_catalog.text := pg_catalog.lower(pg_catalog.btrim(p_email));
    digits pg_catalog.text;
    after_seen boolean := false;
    after_name pg_catalog.text;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    if p_limit is null or p_limit < 1 or p_limit > 501 then
      raise exception 'a list of contacts holds 1 to 501 rows' using errcode = '22023';
    end if;
    if pg_catalog.length(p_search) > 200 then
      raise exception 'a search holds at most 200 characters' using errcode = '22023';
    end if;
    if pg_catalog.length(p_email) > 254 then
      raise exception 'an email address holds at most 254 characters' using errcode = '22023';
    end if;
    if wanted = '' then
      wanted := null;
    end if;
    if wanted is null or wanted_email = '' then
      wanted_email := null;
    end if;
    digits := pg_catalog.regexp_replace(coalesce(wanted, ''), '[^0-9]', '', 'g');
    if p_after is not null then
      select pg_catalog.cardinality(v.visible) > 0,
             case when 'name' = any (v.visible) then pg_catalog.lower(c.name) end
        into after_seen, after_name
        from weft.contacts c
        cross join lateral (
          select weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee) as visible
        ) v
       where c.id = p_after;
      after_seen := coalesce(after_seen, false);
    end if;
    return query
      with seen as (
        select c.id as contact_id, c.kind as contact_kind, c.name as contact_name,
               c.source as contact_source, c.site_id as contact_site, c.assignee as contact_assignee,
               c.status_id as contact_status, c.created_at as contact_created,
               weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee) as visible
          from weft.contacts c
      ), shown as (
        select s.contact_id, s.contact_kind,
               case when 'name' = any (s.visible) then s.contact_name end as shown_name,
               case when 'source' = any (s.visible) then s.contact_source end as shown_source,
               case when 'status' = any (s.visible) then s.contact_status end as shown_status,
               s.contact_site, s.contact_assignee, s.contact_created, s.visible
          from seen s
         where pg_catalog.cardinality(s.visible) > 0
      )
      select sh.contact_id, sh.contact_kind, sh.shown_name, sh.shown_source, sh.contact_site,
             weft.site_name_for(viewer, sh.contact_site),
             sh.contact_assignee,
             weft.person_name_for(viewer, sh.contact_assignee),
             (select ch.value from weft.contact_channels ch
               where ch.contact_id = sh.contact_id and ch.kind = 'email' and 'email' = any (sh.visible)
               order by ch.created_at, ch.id limit 1),
             (select ch.value from weft.contact_channels ch
               where ch.contact_id = sh.contact_id and ch.kind = 'phone' and 'phone' = any (sh.visible)
               order by ch.created_at, ch.id limit 1),
             sh.shown_status,
             sh.contact_created,
             weft.contact_hidden(sh.visible)
        from shown sh
       where (p_kind is null or sh.contact_kind = p_kind)
         and (p_source is null or sh.shown_source = p_source)
         and (p_site is null or sh.contact_site = p_site)
         and (p_assignee is null or sh.contact_assignee = p_assignee)
         and (
           p_status is null
           or sh.shown_status = p_status
           or exists (
             select from weft.contact_statuses st
              where st.id = sh.shown_status and st.parent_id = p_status
           )
         )
         and (
           wanted is null
           or pg_catalog.strpos(pg_catalog.lower(sh.shown_name), wanted) > 0
           or exists (
             select from weft.contact_channels ch
              where ch.contact_id = sh.contact_id
                and ch.kind = any (sh.visible)
                and (
                  pg_catalog.strpos(ch.value, wanted) > 0
                  or (ch.kind = 'email' and wanted_email is not null
                      and pg_catalog.strpos(ch.value, wanted_email) > 0)
                  or (ch.kind = 'phone' and digits <> ''
                      and pg_catalog.strpos(
                        pg_catalog.regexp_replace(ch.value, '[^0-9]', '', 'g'), digits) > 0)
                )
           )
         )
         and (
           not after_seen
           or case
                when after_name is null then
                  sh.shown_name is null and sh.contact_id > p_after
                else
                  sh.shown_name is null
                  or pg_catalog.lower(sh.shown_name) > after_name
                  or (pg_catalog.lower(sh.shown_name) = after_name and sh.contact_id > p_after)
              end
         )
       order by pg_catalog.lower(sh.shown_name) nulls last, sh.contact_id
       limit p_limit;
  end
  $$;

revoke all on function weft.contacts_for(text, text, text, text, uuid, uuid, uuid, uuid, integer) from public;

-- The list of 0015 with its eight arguments and its columns, as the app of S14
-- calls it, now an alias of the list above with no status filter, and without
-- "status" among its hidden fields, which that app does not know. The
-- installer applies this migration while the app of S14 still serves; that
-- app keeps listing contacts until the app of S15 replaces it. Kept for that
-- upgrade window; a later migration drops it. Its grant to weft_business
-- (migration 0015) stays.
create or replace function weft.contacts_for(
  p_search text,
  p_email text,
  p_kind text,
  p_source text,
  p_site uuid,
  p_assignee uuid,
  p_after uuid,
  p_limit integer
)
  returns table (
    id uuid,
    kind text,
    name text,
    source text,
    site_id uuid,
    site_name text,
    assignee uuid,
    assignee_name text,
    email text,
    phone text,
    created_at timestamptz,
    hidden text[]
  )
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select f.id, f.kind, f.name, f.source, f.site_id, f.site_name, f.assignee, f.assignee_name,
           f.email, f.phone, f.created_at, pg_catalog.array_remove(f.hidden, 'status')
      from weft.contacts_for(
        p_search, p_email, p_kind, p_source, p_site, p_assignee, null::pg_catalog.uuid, p_after,
        p_limit
      ) f
  $$;

-- 8. Grants: the business role changes statuses and manages them in a
-- person's name, and reads them as that person may.
grant execute on function weft.contact_set_status(uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_become_customer(uuid, uuid) to weft_business;
grant execute on function weft.contact_status_create(uuid, uuid, uuid, text, uuid, text, text)
  to weft_business;
grant execute on function weft.contact_status_change(uuid, uuid, text, text) to weft_business;
grant execute on function weft.contact_status_move(uuid, uuid, text) to weft_business;
grant execute on function weft.contact_statuses_for() to weft_business;
grant execute on function weft.manages_contact_statuses() to weft_business;
grant execute on function weft.contact_status_for(uuid) to weft_business;
grant execute on function weft.contact_status_changes_for(uuid) to weft_business;
grant execute on function weft.contacts_for(text, text, text, text, uuid, uuid, uuid, uuid, integer)
  to weft_business;
