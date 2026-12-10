-- SPDX-License-Identifier: AGPL-3.0-only
-- Contacts (slice S14): the people and companies a business works with.
--
-- - weft.contacts holds one row per contact, a person or a company: its name,
--   the key of where it came from (weft_meta.contact_sources), an address, the
--   site it belongs to and the person it is assigned to. Its email addresses
--   and phone numbers are rows of weft.contact_channels, and what people wrote
--   about it are rows of weft.notes. The status of a contact (S15), its
--   duplicates (S16), its relations (S17) and its custom fields (S21) come
--   later, each in its own table or column next to these.
-- - The grants of S10 decide who sees what: the resource "contact" already
--   names the fields name, email, phone and address; this migration adds
--   source and notes. A contact belongs to its site (scope "site") and to its
--   assignee (scope "own"), through weft.record_scope(); it is its
--   assignee's own only while they work at its site
--   (weft_meta.resources.own_within_sites), so a salesperson moved to another
--   site, or to none, stops reaching the contacts assigned to them at the old
--   one. A contact shared with a person stays theirs. A row nobody's bundle
--   matches is not visible, and each field is read only when a bundle that
--   matches the row names it. The tables are forced under the tenant policy
--   and no role of the app reads them: the app reads them only through the
--   functions below, which mask what the person may not see, and filter and
--   sort only on what the person sees.
-- - A person creates a contact in their own name (core.contact.created@1).
--   The contact is assigned to them and placed at one of their sites; a
--   bundle of scope "all" (the owner) places it at any site. A call that
--   creates a record is matched against the scope the new record will have,
--   never against a record that has its id already: for a contact, the
--   person's own sites and the person as assignee (weft.new_record_scope()),
--   so a bundle of scope "site" or "own" covers it. Every field written must
--   be named by one single bundle that covers the new row. The id of a new
--   contact is the one the database derives from a random seed
--   (weft.contact_id_from_seed()): no caller picks the id of a contact, so no
--   call to create one can aim at a contact that exists, seen or not.
-- - A person adds a note to a contact (core.contact.note_added@1) when one
--   bundle of their roles updates the field "notes" of that contact.
-- - Both changes run under the lock of the team and commit only with the fact
--   of their call (weft.team_effect(), migration 0011), as the change of the
--   disk cap of migration 0014 does: contact writes of a company are serialized
--   in v1, which keeps one decision point for every write of a person.

-- 1. The fields the grants name, and the ready bundles that name them.
insert into weft_meta.resource_fields (resource, field)
values ('contact', 'notes'), ('contact', 'source');

-- Who reads and updates a contact reads and updates its source and its notes;
-- who creates one sets its source. The warehouse keeps reading names and
-- addresses only. [proposal, as the other bundles]
update weft_meta.ready_role_grants
   set fields = fields || '{source,notes}'::text[]
 where resource = 'contact' and operation in ('read', 'update', 'delete')
   and role_key <> 'warehouse' and not ('source' = any (fields));

update weft_meta.ready_role_grants
   set fields = fields || '{source}'::text[]
 where resource = 'contact' and operation = 'create' and not ('source' = any (fields));

-- The companies that exist get the same fields on the bundles of their ready
-- roles, with the policy of the companies not forced for this copy alone, as
-- in 0011, 0012 and 0014.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    update weft.role_grants g
       set fields = g.fields || '{source,notes}'::pg_catalog.text[]
      from weft.roles r
     where r.company_id = company and r.ready_key is not null and r.ready_key <> 'warehouse'
       and g.company_id = company and g.role_id = r.id
       and g.resource = 'contact' and g.operation in ('read', 'update', 'delete')
       and not ('source' = any (g.fields));
    update weft.role_grants g
       set fields = g.fields || '{source}'::pg_catalog.text[]
      from weft.roles r
     where r.company_id = company and r.ready_key is not null
       and g.company_id = company and g.role_id = r.id
       and g.resource = 'contact' and g.operation = 'create'
       and not ('source' = any (g.fields));
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- 2. Where a contact came from: a fixed list of keys, which the interface
-- translates. Not tenant data. [proposal]
create table weft_meta.contact_sources (
  source text primary key,
  position integer not null unique,
  constraint contact_sources_key check (source ~ '^[a-z][a-z0-9_]*$' and length(source) <= 60)
);

insert into weft_meta.contact_sources (source, position)
values
  ('website', 1),
  ('walk_in', 2),
  ('phone_call', 3),
  ('referral', 4),
  ('event', 5),
  ('advertising', 6),
  ('other', 7);

-- 3. The contacts, their channels and their notes.
create table weft.contacts (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  kind text not null,
  name text not null,
  source text references weft_meta.contact_sources (source),
  address text,
  site_id uuid not null,
  assignee uuid not null references weft_auth.users (id),
  created_by uuid not null references weft_auth.users (id),
  created_at timestamptz not null default now(),
  constraint contacts_company_id_id_key unique (company_id, id),
  constraint contacts_site foreign key (company_id, site_id)
    references weft.sites (company_id, id),
  constraint contacts_kind check (kind in ('person', 'company')),
  constraint contacts_name check (
    btrim(name) <> '' and length(name) <= 200 and name !~ '[[:cntrl:]]'
  ),
  constraint contacts_address check (
    address is null or (btrim(address) <> '' and length(address) <= 500 and address !~ '[[:cntrl:]]')
  )
);

create index contacts_site on weft.contacts (company_id, site_id);
create index contacts_assignee on weft.contacts (company_id, assignee);

-- An email address (in lowercase) or a phone number of a contact. The kind of
-- a channel is the field of the grants that covers it. An email address is one
-- mailbox: a local part of plain characters (the "atext" of RFC 5322, dots
-- only between them, at most 64), an @, and a domain of letters, digits and
-- hyphens in labels separated by dots, each label at most 63 and the domain at
-- most 253, as DNS holds them; no name, no list, no quoted part. A domain
-- written with accents is kept in its ASCII form (xn--...): core converts it
-- before the insert, the database takes only the converted form. The check
-- is of shape only: it does not decode an xn-- label, so it keeps one that
-- does not decode (xn--zz). Core (normalizeContactEmail) is the one path that
-- writes an address and refuses such a label; the check stops a value that
-- could not be an address at all, whoever writes it. The
-- characters that delimit a mailto: address (? # % & / =) are kept: the
-- interface escapes them in the link it makes.
create table weft.contact_channels (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  contact_id uuid not null,
  kind text not null,
  value text not null,
  created_at timestamptz not null default now(),
  constraint contact_channels_company_id_id_key unique (company_id, id),
  constraint contact_channels_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id) on delete cascade,
  constraint contact_channels_kind check (kind in ('email', 'phone')),
  constraint contact_channels_once unique (company_id, contact_id, kind, value),
  constraint contact_channels_value check (
    case kind
      when 'email' then value = lower(value) and length(value) <= 254
        and length(split_part(value, '@', 1)) <= 64
        and length(split_part(value, '@', 2)) <= 253
        and value ~ ('^[a-z0-9!#$%&''*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&''*+/=?^_`{|}~-]+)*'
                     '@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$')
      when 'phone' then length(value) <= 40 and value ~ '^[+]?[0-9][0-9 ()./-]*[0-9]$'
    end
  )
);

create index contact_channels_contact on weft.contact_channels (company_id, contact_id);

-- What people wrote about a contact, with who wrote it and when. A note holds
-- at least one character that is not blank (blank: the white space and line
-- ends of JavaScript's trim(), which the form uses too), keeps its tabs and
-- line ends, holds no other control character, and is at most 10,000
-- characters long.
create table weft.notes (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  contact_id uuid not null,
  body text not null,
  author uuid not null references weft_auth.users (id),
  created_at timestamptz not null default now(),
  constraint notes_company_id_id_key unique (company_id, id),
  constraint notes_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id) on delete cascade,
  constraint notes_body check (
    body ~ '[^\t\n\v\f\r    -     　﻿]'
    and body !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]'
    and length(body) <= 10000
  )
);

create index notes_contact on weft.notes (company_id, contact_id, created_at);

alter table weft.contacts enable row level security;
alter table weft.contacts force row level security;
create policy contacts_tenant on weft.contacts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.contact_channels enable row level security;
alter table weft.contact_channels force row level security;
create policy contact_channels_tenant on weft.contact_channels
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.notes enable row level security;
alter table weft.notes force row level security;
create policy notes_tenant on weft.notes
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- 4. The scope of a contact. The record scope of 0011, which now knows the
-- contacts too: a contact is in its site and is its assignee's own.
create or replace function weft.record_scope(p_kind text, p_record uuid, out sites uuid[], out assignee uuid)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    if p_kind = 'user' then
      if exists (select from weft_auth.users u where u.id = p_record) then
        sites := weft.person_sites(p_record);
        assignee := p_record;
      end if;
    elsif p_kind = 'site' then
      if exists (select from weft.sites s where s.id = p_record) then
        sites := array[p_record];
      end if;
    elsif p_kind = 'contact' then
      select array[c.site_id], c.assignee into sites, assignee
        from weft.contacts c
       where c.id = p_record;
    end if;
  end
  $$;

-- A record of a resource that lives at sites is someone's own by assignment
-- (scope "own") only while they work at one of its sites. A contact is one: a
-- salesperson moved to another site, or to none, no longer reads, notes or
-- changes the contacts assigned to them at the old one; who reaches them by
-- their site, or everywhere, still does. A record shared with a person stays
-- theirs wherever it is: a share names that one person on purpose, and is
-- taken back by removing it. People, sites, roles and the company stay as
-- they were.
alter table weft_meta.resources add column own_within_sites boolean not null default false;

update weft_meta.resources set own_within_sites = true where resource = 'contact';

-- The scope match of 0011, with "own" by assignment kept within the person's
-- sites for a resource that says so (weft_meta.resources.own_within_sites).
create or replace function weft.scope_matches(
  p_person uuid,
  p_scope text,
  p_resource text,
  p_record uuid,
  p_sites uuid[],
  p_assignee uuid
) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select case p_scope
      when 'all' then true
      when 'site' then coalesce(p_sites operator(pg_catalog.&&) weft.person_sites(p_person), false)
      when 'own' then
        (
          coalesce(p_assignee = p_person, false)
          and (
            not coalesce(
              (select r.own_within_sites from weft_meta.resources r where r.resource = p_resource),
              false
            )
            or coalesce(p_sites operator(pg_catalog.&&) weft.person_sites(p_person), false)
          )
        )
        or exists (
          select from weft.record_shares s
           where s.resource = p_resource and s.record_id = p_record and s.user_id = p_person
        )
      else false
    end
  $$;

-- The scope a record of kind p_kind will have when person p_person creates
-- it: a new contact is placed at one of the person's sites and assigned to
-- them. A person without sites places none, so only a bundle of scope "all"
-- covers it. Other kinds have none, as before.
create function weft.new_record_scope(p_kind text, p_person uuid, out sites uuid[], out assignee uuid)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    mine pg_catalog.uuid[];
  begin
    sites := null;
    assignee := null;
    if p_kind = 'contact' then
      mine := weft.person_sites(p_person);
      if pg_catalog.cardinality(mine) > 0 then
        sites := mine;
        assignee := p_person;
      end if;
    end if;
  end
  $$;

revoke all on function weft.new_record_scope(text, uuid) from public;

-- The admission of 0012, which now matches a call that creates a record
-- against the scope the new record will have (weft.new_record_scope()), and
-- never against a record that has the id already: whether the id names a
-- record, seen or not, does not change the answer.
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
    end if;
    return registered;
  end
  $$;

-- 5. The changes, each inside its admitted call.

-- The id of the contact created from seed p_seed: the first 16 bytes of the
-- SHA-256 of "weft.contact:" and the seed in text, as a version 8 id
-- (RFC 9562). The caller draws the seed at random, and learns the id before
-- the call; nobody can draw a seed for an id they choose. contactIdFromSeed()
-- of @weft/core computes the same.
create function weft.contact_id_from_seed(p_seed uuid) returns uuid
  language plpgsql
  immutable
  strict
  set search_path = ''
  as $$
  declare
    digest pg_catalog.bytea := pg_catalog.substr(
      pg_catalog.sha256(pg_catalog.convert_to('weft.contact:' || p_seed::pg_catalog.text, 'UTF8')),
      1, 16);
  begin
    digest := pg_catalog.set_byte(digest, 6, (pg_catalog.get_byte(digest, 6) & 15) | 128);
    digest := pg_catalog.set_byte(digest, 8, (pg_catalog.get_byte(digest, 8) & 63) | 128);
    return pg_catalog.encode(digest, 'hex')::pg_catalog.uuid;
  end
  $$;

revoke all on function weft.contact_id_from_seed(uuid) from public;

-- Creates contact p_contact for the proven person, assigned to them, at site
-- p_site, with an email address and a phone number when given. The id must be
-- the one seed p_seed gives (weft.contact_id_from_seed()); any other is
-- refused (42501) before anything is read, whether a contact has it or not.
-- One single bundle must create every field written (name, and source,
-- address, email, phone when given) on the new row; the site must be one of
-- the person's, unless that bundle is of scope "all". A missing site fails
-- with P0002.
create function weft.contact_create(
  p_call uuid,
  p_contact uuid,
  p_seed uuid,
  p_kind text,
  p_name text,
  p_source text,
  p_address text,
  p_site uuid,
  p_email text,
  p_phone text
) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.created', 'contact', p_contact);
    person pg_catalog.uuid := weft.require_person();
    written pg_catalog.text[] := array['name'];
  begin
    if p_contact is distinct from weft.contact_id_from_seed(p_seed) then
      raise exception 'a new contact takes the id its seed gives' using errcode = '42501';
    end if;
    if p_source is not null then
      written := written || 'source'::pg_catalog.text;
    end if;
    if p_address is not null then
      written := written || 'address'::pg_catalog.text;
    end if;
    if p_email is not null then
      written := written || 'email'::pg_catalog.text;
    end if;
    if p_phone is not null then
      written := written || 'phone'::pg_catalog.text;
    end if;
    if p_site is null or not exists (select from weft.sites s where s.id = p_site) then
      raise exception 'the site does not exist' using errcode = 'P0002';
    end if;
    if not weft.grant_covers(person, 'contact', 'create', written, null, array[p_site], person) then
      raise exception 'no single bundle of the person''s roles creates these fields of the contact'
        using errcode = '42501';
    end if;
    if not (p_site = any (weft.person_sites(person)))
       and not weft.grant_covers(person, 'contact', 'create', written, null, null, null) then
      raise exception 'the person places a contact only at one of their sites' using errcode = '42501';
    end if;
    insert into weft.contacts
      (company_id, id, kind, name, source, address, site_id, assignee, created_by)
    values
      (company, p_contact, p_kind, p_name, p_source, p_address, p_site, person, person);
    if p_email is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_contact, 'email', p_email);
    end if;
    if p_phone is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_contact, 'phone', p_phone);
    end if;
  end
  $$;

revoke all on function weft.contact_create(uuid, uuid, uuid, text, text, text, text, uuid, text, text) from public;

-- Adds a note of the proven person to contact p_contact. The admission
-- already matched the contact: a bundle updates its field "notes". A contact
-- that does not exist fails with P0002.
create function weft.contact_add_note(p_call uuid, p_contact uuid, p_body text) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.note_added', 'contact', p_contact);
    person pg_catalog.uuid := weft.require_person();
  begin
    if not exists (select from weft.contacts c where c.id = p_contact) then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    insert into weft.notes (company_id, contact_id, body, author)
    values (company, p_contact, p_body, person);
  end
  $$;

revoke all on function weft.contact_add_note(uuid, uuid, text) from public;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.contact.created', 1, 'contact', '{}', null, 'contact', 'create', '{name}', true),
  ('core.contact.note_added', 1, 'contact', '{}', null, 'contact', 'update', '{notes}', true);

-- 6. The reads, as the proven person may see them. Each one checks the
-- person's session again in the read itself (weft.require_full_person()).

-- The fields of a contact the person may not read, from the fields they may.
create function weft.contact_hidden(p_visible text[]) returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact' and not (rf.field = any (p_visible))
  $$;

revoke all on function weft.contact_hidden(text[]) from public;

-- The name of site p_site, when the viewer may read it.
create function weft.site_name_for(p_viewer uuid, p_site uuid) returns text
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select s.name
      from weft.sites s
     where s.id = p_site
       and 'name' = any (weft.visible_fields(p_viewer, 'site', s.id, array[s.id], null))
  $$;

revoke all on function weft.site_name_for(uuid, uuid) from public;

-- The name of person p_person, when the viewer may read it.
create function weft.person_name_for(p_viewer uuid, p_person uuid) returns text
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select u.name
      from weft_auth.users u
     where u.id = p_person
       and 'name' = any (
         weft.visible_fields(p_viewer, 'user', u.id, weft.person_sites(u.id), u.id)
       )
  $$;

revoke all on function weft.person_name_for(uuid, uuid) from public;

-- The contacts the proven person may see, at most p_limit (1 to 501: a page of
-- 500 and the one row that says there is more), sorted by the name they see
-- (in lowercase, the contacts whose name they may not read last) and then by
-- id. Every filter applies to what the person sees only: p_search (at most 200
-- characters) to the name, the email addresses and the phone numbers (by
-- their digits), p_kind, p_source, p_site and p_assignee to the row. p_email
-- is p_search as a whole address in the form the channels keep it (its domain
-- in ASCII, which core computes: the database has no IDNA), one more match
-- for the email addresses the person may read; it counts only with p_search,
-- so it never finds what p_search would not let through. p_after
-- goes on after that contact, in this order, by the name the person sees on
-- it; a contact they do not see, or none, starts the list again. "email" and
-- "phone" are the first of each kind; "hidden" lists the fields withheld from
-- that row.
create function weft.contacts_for(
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
               c.created_at as contact_created,
               weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee) as visible
          from weft.contacts c
      ), shown as (
        select s.contact_id, s.contact_kind,
               case when 'name' = any (s.visible) then s.contact_name end as shown_name,
               case when 'source' = any (s.visible) then s.contact_source end as shown_source,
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
             sh.contact_created,
             weft.contact_hidden(sh.visible)
        from shown sh
       where (p_kind is null or sh.contact_kind = p_kind)
         and (p_source is null or sh.shown_source = p_source)
         and (p_site is null or sh.contact_site = p_site)
         and (p_assignee is null or sh.contact_assignee = p_assignee)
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

revoke all on function weft.contacts_for(text, text, text, text, uuid, uuid, uuid, integer) from public;

-- Contact p_contact as the proven person may see it, or no row when they may
-- not see it (or it does not exist: the two are not told apart). "can_note"
-- says whether one bundle of the person updates its notes.
create function weft.contact_for(p_contact uuid)
  returns table (
    id uuid,
    kind text,
    name text,
    source text,
    address text,
    site_id uuid,
    site_name text,
    assignee uuid,
    assignee_name text,
    created_by uuid,
    created_by_name text,
    created_at timestamptz,
    hidden text[],
    can_note boolean
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
    found_contact weft.contacts%rowtype;
    visible pg_catalog.text[];
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    select c.* into found_contact from weft.contacts c where c.id = p_contact;
    if not found then
      return;
    end if;
    visible := weft.visible_fields(
      viewer, 'contact', found_contact.id, array[found_contact.site_id], found_contact.assignee
    );
    if pg_catalog.cardinality(visible) = 0 then
      return;
    end if;
    id := found_contact.id;
    kind := found_contact.kind;
    name := case when 'name' = any (visible) then found_contact.name end;
    source := case when 'source' = any (visible) then found_contact.source end;
    address := case when 'address' = any (visible) then found_contact.address end;
    site_id := found_contact.site_id;
    site_name := weft.site_name_for(viewer, found_contact.site_id);
    assignee := found_contact.assignee;
    assignee_name := weft.person_name_for(viewer, found_contact.assignee);
    created_by := found_contact.created_by;
    created_by_name := weft.person_name_for(viewer, found_contact.created_by);
    created_at := found_contact.created_at;
    hidden := weft.contact_hidden(visible);
    can_note := weft.grant_covers(
      viewer, 'contact', 'update', '{notes}', found_contact.id, array[found_contact.site_id],
      found_contact.assignee
    );
    return next;
  end
  $$;

revoke all on function weft.contact_for(uuid) from public;

-- The email addresses and phone numbers of contact p_contact the proven person
-- may read: none of a kind whose field they may not read.
create function weft.contact_channels_for(p_contact uuid)
  returns table (id uuid, kind text, value text)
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
    return query
      select ch.id, ch.kind, ch.value
        from weft.contact_channels ch
       where ch.contact_id = p_contact
         and ch.kind = any (coalesce(visible, '{}'))
       order by ch.kind, ch.created_at, ch.id;
  end
  $$;

revoke all on function weft.contact_channels_for(uuid) from public;

-- The notes of contact p_contact, newest first, when the proven person may
-- read its field "notes"; none otherwise.
create function weft.contact_notes_for(p_contact uuid)
  returns table (id uuid, body text, author uuid, author_name text, created_at timestamptz)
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
    if not ('notes' = any (coalesce(visible, '{}'))) then
      return;
    end if;
    return query
      select n.id, n.body, n.author, weft.person_name_for(viewer, n.author), n.created_at
        from weft.notes n
       where n.contact_id = p_contact
       order by n.created_at desc, n.id desc;
  end
  $$;

revoke all on function weft.contact_notes_for(uuid) from public;

-- The sites where the proven person may place a new contact: any site whose
-- name they read, with a bundle of scope "all" that creates contacts; else
-- their own sites, with a bundle that creates contacts there.
create function weft.contact_sites_for() returns table (id uuid, name text)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
    anywhere boolean;
    mine pg_catalog.uuid[];
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    anywhere := weft.grant_covers(viewer, 'contact', 'create', '{name}', null, null, null);
    mine := weft.person_sites(viewer);
    return query
      select s.id, s.name
        from weft.sites s
       where 'name' = any (weft.visible_fields(viewer, 'site', s.id, array[s.id], null))
         and (
           anywhere
           or (s.id = any (mine)
               and weft.grant_covers(viewer, 'contact', 'create', '{name}', null, array[s.id], viewer))
         )
       order by s.name, s.id;
  end
  $$;

revoke all on function weft.contact_sites_for() from public;

-- What stops the proven person from creating a contact at site p_site with
-- fields p_fields, before they try: "site" when they may not place a contact
-- there (a site that does not exist answers the same), "fields" when no single
-- bundle of theirs creates all of those fields on it, null otherwise. A person
-- whose call would not be admitted at all gets null too: their call is
-- refused as any other, and this function tells them nothing more.
create function weft.contact_create_problem(p_site uuid, p_fields text[]) returns text
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
    new_sites pg_catalog.uuid[];
    new_assignee pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    select s.sites, s.assignee into new_sites, new_assignee
      from weft.new_record_scope('contact', viewer) s;
    if not weft.grant_covers(viewer, 'contact', 'create', '{name}', null, new_sites, new_assignee) then
      return null;
    end if;
    if p_site is null
       or not exists (select from weft.sites s where s.id = p_site)
       or (not (p_site = any (weft.person_sites(viewer)))
           and not weft.grant_covers(viewer, 'contact', 'create', '{name}', null, null, null)) then
      return 'site';
    end if;
    if not weft.grant_covers(
      viewer, 'contact', 'create', array['name'] || coalesce(p_fields, '{}'), null, array[p_site], viewer
    ) then
      return 'fields';
    end if;
    return null;
  end
  $$;

revoke all on function weft.contact_create_problem(uuid, text[]) from public;

-- 7. Grants: the business role creates contacts and adds notes in a person's
-- name, and reads them as that person may.
grant execute on function weft.contact_create(uuid, uuid, uuid, text, text, text, text, uuid, text, text)
  to weft_business;
grant execute on function weft.contact_add_note(uuid, uuid, text) to weft_business;
grant execute on function weft.contacts_for(text, text, text, text, uuid, uuid, uuid, integer) to weft_business;
grant execute on function weft.contact_for(uuid) to weft_business;
grant execute on function weft.contact_channels_for(uuid) to weft_business;
grant execute on function weft.contact_notes_for(uuid) to weft_business;
grant execute on function weft.contact_sites_for() to weft_business;
grant execute on function weft.contact_create_problem(uuid, text[]) to weft_business;
