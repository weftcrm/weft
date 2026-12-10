-- SPDX-License-Identifier: AGPL-3.0-only
-- Company-wide duplicates (slice S16): telling a person that a contact they
-- are about to add, or one they look at, may already exist, also where they
-- cannot see it; and merging two contacts into one, with a real undo.
--
-- - weft.duplicate_keys holds, for each contact that was not merged into
--   another, the keys of its name, of each email address and of each phone
--   number, as weft.duplicate_name_key(), weft.duplicate_email_key() and
--   weft.duplicate_phone_key() make them. Triggers keep it in step with the
--   contacts and their channels. Two contacts are possible duplicates when
--   they share one key, exactly: a key is never matched in part, so no search
--   with a fragment or a wildcard finds anything. duplicateNameKey() and
--   duplicatePhoneKey() of @weft/core make the same keys; a test compares both
--   on the same values.
-- - The duplicate check (weft.contact_duplicate_check()) is the one place
--   where a person learns something of a contact they cannot see, and it is
--   narrow: for such a contact it answers only that one exists, the name of
--   its site and the name of the person it is assigned to, each when a bundle
--   of the resource "contact_duplicate" names it (the ready roles that add
--   contacts hold one, scope "all"). Never its id, its name or any other field
--   of it, and never more than one such contact. A contact the person sees is
--   answered with its id, as their list would show it. The check takes whole
--   values only (a name, an email address, a phone number of at least six
--   digits) and costs one unit of a budget per person: at most 30 checks in 10
--   minutes [proposal]; past it the check answers limited until the oldest
--   one leaves the window.
-- - On the page of a contact, weft.contact_duplicates_for() answers the same
--   about the other contacts that share a key of the fields the person reads
--   on it: no key of a field hidden from them is compared. Since a person may
--   add a contact with values of their choice and open its page, the line
--   about a contact they cannot see spends the same budget as the check, once
--   per contact and the very set of its keys the person reads there (a change
--   to a field hidden from them costs nothing; a key they come to read costs a
--   new unit); past it the page still reads, says that line waits, and names
--   no such contact.
-- - A person merges one contact (the absorbed one) into another (the one that
--   stays), core.contact.merged@1, only when they read every field of both and
--   one single bundle of their roles updates every field of both. The email
--   addresses and phone numbers the one that stays lacks, the notes and the
--   history of the status of the absorbed contact move to the one that stays;
--   each moved change of status keeps the contact it came from (merged_from).
--   The shares of the absorbed contact stay with it: a merge never lets anyone
--   read a contact they could not read before. The absorbed contact is kept,
--   marked as merged (merged_into), and reads as missing everywhere: lists,
--   pages, admissions and keys. weft.contact_merges and
--   weft.contact_merge_moves record every move, so the inverse,
--   core.contact.unmerged@1, moves back exactly what the merge moved and makes
--   the absorbed contact what it was, under the same rules of reading and of
--   the bundle, for the latest merge into a contact first, and only while
--   every moved row is still on the contact that stays as the merge left it,
--   every column of it (a digest of each row, cleared by the undo; no copy of
--   an email address or a phone number). The history of the status of 0016
--   keeps its columns; weft.contact_status_origins_for() says which changes
--   came with a merge.
--   Both run under the lock of the team and commit only with their fact,
--   which keeps the id of the absorbed contact for a year.

-- 1. The narrow grant of the duplicate check: who may learn that a contact
-- they cannot see exists, and its site and assignee.
insert into weft_meta.resources (resource) values ('contact_duplicate');

insert into weft_meta.resource_fields (resource, field)
values ('contact_duplicate', 'assignee'), ('contact_duplicate', 'exists'), ('contact_duplicate', 'site');

-- Who adds contacts learns of a possible duplicate in the whole company: the
-- owner, the site manager and the salesperson. [proposal, as the other
-- bundles]
insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  ('owner', 'contact_duplicate', 'read', '{exists,site,assignee}', 'all'),
  ('site_manager', 'contact_duplicate', 'read', '{exists,site,assignee}', 'all'),
  ('sales', 'contact_duplicate', 'read', '{exists,site,assignee}', 'all');

-- The companies that exist get the same bundle on those ready roles, with the
-- policy of the companies not forced for this copy alone, as in 0011 to 0016.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select company, r.id, 'contact_duplicate', 'read', '{exists,site,assignee}', 'all'
      from weft.roles r
     where r.company_id = company and r.ready_key in ('owner', 'site_manager', 'sales')
       and not exists (
         select from weft.role_grants x
          where x.company_id = company and x.role_id = r.id
            and x.resource = 'contact_duplicate' and x.operation = 'read'
       );
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- 2. The keys.

-- The key of a name: its compatibility decomposition (NFKD), without the
-- combining accents of U+0300 to U+036F, each character in lowercase by the
-- simple mapping of Unicode (the builtin collation pg_c_utf8, the same on
-- every server), cut into words at every separator (ASCII characters that
-- are not letters or digits, the Latin-1 signs, the multiplication and
-- division signs, the Ogham space mark U+1680, the general punctuation and
-- spaces of U+2000 to U+206F, the ideographic space and punctuation of U+3000
-- to U+3003, and U+FEFF: every space a JavaScript \s matches), and its
-- words sorted by their bytes and joined with one space. "Bianchi, Anna" and
-- "anna  BIANCHI" give "anna bianchi"; "Caffè" and "CAFFE" give "caffe". Null
-- when no word is left. duplicateNameKey() of @weft/core makes the same.
create function weft.duplicate_name_key(p_name text) returns text
  language sql
  immutable
  strict
  set search_path = ''
  as $$
    select pg_catalog.string_agg(w.word, ' ' order by w.word collate "C")
      from pg_catalog.regexp_split_to_table(
        pg_catalog.lower(
          pg_catalog.regexp_replace(
            pg_catalog.normalize(p_name, 'NFKD'), '[\u0300-\u036f]', '', 'g'
          ) collate pg_catalog.pg_c_utf8
        ),
        '[\u0001-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u00bf\u00d7\u00f7\u1680\u2000-\u206f\u3000-\u3003\ufeff]+'
      ) as w (word)
     where w.word <> ''
  $$;

revoke all on function weft.duplicate_name_key(text) from public;

-- The key of a phone number: its ASCII digits, without a leading 00 (the
-- international prefix written with zeros, so 0039 and +39 give the same
-- key). Null with fewer than six digits left: too short to say one number.
-- duplicatePhoneKey() of @weft/core makes the same.
create function weft.duplicate_phone_key(p_phone text) returns text
  language sql
  immutable
  strict
  set search_path = ''
  as $$
    select case when pg_catalog.length(d.key) >= 6 then d.key end
      from (
        select case when x.digits like '00%' then pg_catalog.substr(x.digits, 3) else x.digits end
          from (select pg_catalog.regexp_replace(p_phone, '[^0-9]', '', 'g')) as x (digits)
      ) as d (key)
  $$;

revoke all on function weft.duplicate_phone_key(text) from public;

-- The key of an email address: the address as weft.contact_channels keeps one
-- (lowercase, its domain in ASCII, which core computes: the database has no
-- IDNA), or null when it is not one, by the same check as a channel.
create function weft.duplicate_email_key(p_email text) returns text
  language sql
  immutable
  strict
  set search_path = ''
  as $$
    select case
      when e.value = pg_catalog.lower(e.value) and pg_catalog.length(e.value) <= 254
        and pg_catalog.length(pg_catalog.split_part(e.value, '@', 1)) <= 64
        and pg_catalog.length(pg_catalog.split_part(e.value, '@', 2)) <= 253
        and e.value operator(pg_catalog.~) ('^[a-z0-9!#$%&''*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&''*+/=?^_`{|}~-]+)*'
          '@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$')
      then e.value
    end
      from (select pg_catalog.btrim(p_email)) as e (value)
  $$;

revoke all on function weft.duplicate_email_key(text) from public;

-- 3. A contact merged into another, and the record of every merge.
alter table weft.contacts add column merged_into uuid;

alter table weft.contacts
  add constraint contacts_merged_into foreign key (company_id, merged_into)
    references weft.contacts (company_id, id),
  add constraint contacts_not_merged_into_itself check (merged_into is distinct from id);

create index contacts_merged_into on weft.contacts (company_id, merged_into)
  where merged_into is not null;

-- One row per merge: its call (the id), the contact that stays, the one
-- absorbed, who merged them and when, and, once undone, who undid it, when and
-- with which call. seq orders the merges as they were made: the latest merge
-- into a contact is undone first. An absorbed contact is in one merge that is
-- not undone at most.
create table weft.contact_merges (
  company_id uuid not null,
  id uuid not null primary key,
  survivor_id uuid not null,
  absorbed_id uuid not null,
  merged_by uuid not null references weft_auth.users (id),
  merged_at timestamptz not null default clock_timestamp(),
  seq bigint not null generated always as identity,
  undone_by uuid references weft_auth.users (id),
  undone_at timestamptz,
  undo_call uuid,
  constraint contact_merges_company_id_id_key unique (company_id, id),
  constraint contact_merges_survivor foreign key (company_id, survivor_id)
    references weft.contacts (company_id, id),
  constraint contact_merges_absorbed foreign key (company_id, absorbed_id)
    references weft.contacts (company_id, id),
  constraint contact_merges_call foreign key (company_id, id)
    references weft.team_effects (company_id, id),
  constraint contact_merges_undo_call foreign key (company_id, undo_call)
    references weft.team_effects (company_id, id),
  constraint contact_merges_two check (survivor_id <> absorbed_id),
  constraint contact_merges_undone check (
    (undone_at is null) = (undone_by is null) and (undone_at is null) = (undo_call is null)
  )
);

create unique index contact_merges_active on weft.contact_merges (company_id, absorbed_id)
  where undone_at is null;
create index contact_merges_survivor on weft.contact_merges (company_id, survivor_id, seq);

-- A change of status moved by a merge keeps the contact it came from, so its
-- history says which changes were the contact's own; null for its own ones.
alter table weft.contact_status_changes add column merged_from uuid;

alter table weft.contact_status_changes
  add constraint contact_status_changes_merged_from foreign key (company_id, merged_from)
    references weft.contacts (company_id, id);

-- What a merge moved: each channel, note and change of status it moved to the
-- contact that stays, by id; for a change of status, the contact it came from
-- before this merge (merged_from), which the undo gives back. digest is
-- weft.merge_move_digest() of the row as the merge left it, so an undo sees
-- whether anything in it changed since: a digest, never a copy of an email
-- address or a phone number, held only while the merge may be undone (a
-- successful undo clears it).
create table weft.contact_merge_moves (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  merge_id uuid not null,
  kind text not null,
  row_id uuid not null,
  digest text,
  merged_from uuid,
  constraint contact_merge_moves_company_id_id_key unique (company_id, id),
  constraint contact_merge_moves_merge foreign key (company_id, merge_id)
    references weft.contact_merges (company_id, id),
  constraint contact_merge_moves_kind check (kind in ('channel', 'note', 'status_change')),
  constraint contact_merge_moves_merged_from check (kind = 'status_change' or merged_from is null),
  constraint contact_merge_moves_once unique (company_id, merge_id, kind, row_id)
);

-- The keys of the contacts, kept by the triggers below.
create table weft.duplicate_keys (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  contact_id uuid not null,
  kind text not null,
  key text not null,
  constraint duplicate_keys_company_id_id_key unique (company_id, id),
  constraint duplicate_keys_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id) on delete cascade,
  constraint duplicate_keys_kind check (kind in ('name', 'email', 'phone')),
  constraint duplicate_keys_once unique (company_id, kind, key, contact_id)
);

create index duplicate_keys_contact on weft.duplicate_keys (company_id, contact_id);

-- The checks of each person, for the budget: when, never what. A check made
-- for the page of a contact names that contact (contact_id), one the person
-- sees, and the keys it compared, as a digest of them salted with the id of
-- the check (keys_digest), so reading the page again with the very same keys
-- costs nothing; a check of the form names neither. A row leaves once it is
-- out of the window, at the company's next check or jobs pass
-- (weft.sweep_duplicate_checks()). The digest is unkeyed: a copy of this
-- table can confirm a guessed key, so it is as sensitive as the contacts.
create table weft.duplicate_checks (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  person uuid not null references weft_auth.users (id) on delete cascade,
  checked_at timestamptz not null default clock_timestamp(),
  contact_id uuid,
  keys_digest text,
  constraint duplicate_checks_company_id_id_key unique (company_id, id),
  constraint duplicate_checks_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id) on delete cascade,
  constraint duplicate_checks_keys check ((contact_id is null) = (keys_digest is null))
);

create index duplicate_checks_person on weft.duplicate_checks (company_id, person, checked_at);
-- The sweep of a company's checks out of the window reads them by time.
create index duplicate_checks_expiry on weft.duplicate_checks (company_id, checked_at);

alter table weft.contact_merges enable row level security;
alter table weft.contact_merges force row level security;
create policy contact_merges_tenant on weft.contact_merges
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.contact_merge_moves enable row level security;
alter table weft.contact_merge_moves force row level security;
create policy contact_merge_moves_tenant on weft.contact_merge_moves
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.duplicate_keys enable row level security;
alter table weft.duplicate_keys force row level security;
create policy duplicate_keys_tenant on weft.duplicate_keys
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.duplicate_checks enable row level security;
alter table weft.duplicate_checks force row level security;
create policy duplicate_checks_tenant on weft.duplicate_checks
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Makes the keys of contact p_contact of company p_company again from its
-- name and channels; none for a contact merged into another, or gone. The
-- company is named for this work alone, as weft.contacts_first_status() does
-- (migration 0016), so an admin who bypasses row-level security keeps the keys
-- too.
create function weft.refresh_duplicate_keys(p_company uuid, p_contact uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  begin
    if p_company is null or p_contact is null then
      return;
    end if;
    perform pg_catalog.set_config('weft.company_id', p_company::pg_catalog.text, true);
    delete from weft.duplicate_keys k where k.company_id = p_company and k.contact_id = p_contact;
    insert into weft.duplicate_keys (company_id, contact_id, kind, key)
    select distinct p_company, p_contact, x.kind, x.key
      from (
        select 'name' as kind, weft.duplicate_name_key(c.name) as key
          from weft.contacts c
         where c.company_id = p_company and c.id = p_contact and c.merged_into is null
        union all
        select ch.kind,
               case ch.kind
                 when 'email' then weft.duplicate_email_key(ch.value)
                 else weft.duplicate_phone_key(ch.value)
               end
          from weft.contact_channels ch
          join weft.contacts c on c.company_id = ch.company_id and c.id = ch.contact_id
         where ch.company_id = p_company and ch.contact_id = p_contact and c.merged_into is null
      ) as x
     where x.key is not null;
    perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  end
  $$;

revoke all on function weft.refresh_duplicate_keys(uuid, uuid) from public;

create function weft.contacts_duplicate_keys() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.refresh_duplicate_keys(new.company_id, new.id);
    return null;
  end
  $$;

revoke all on function weft.contacts_duplicate_keys() from public;

create trigger contacts_duplicate_keys
  after insert or update of name, merged_into on weft.contacts
  for each row execute function weft.contacts_duplicate_keys();

create function weft.contact_channels_duplicate_keys() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if tg_op in ('UPDATE', 'DELETE') then
      perform weft.refresh_duplicate_keys(old.company_id, old.contact_id);
    end if;
    if tg_op in ('INSERT', 'UPDATE') then
      perform weft.refresh_duplicate_keys(new.company_id, new.contact_id);
    end if;
    return null;
  end
  $$;

revoke all on function weft.contact_channels_duplicate_keys() from public;

create trigger contact_channels_duplicate_keys
  after insert or update or delete on weft.contact_channels
  for each row execute function weft.contact_channels_duplicate_keys();

-- The contacts that exist get their keys, company by company.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
  contact pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    for contact in select c.id from weft.contacts c where c.company_id = company loop
      perform weft.refresh_duplicate_keys(company, contact);
    end loop;
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- 4. Who may merge.

-- The digest of row p_row of the channels (p_kind 'channel'), the notes
-- ('note') or the history of the status ('status_change'): SHA-256 of the
-- whole row as JSON, every column with it, read in UTC so that a session's
-- time zone changes nothing; null when there is no such row.
create function weft.merge_move_digest(p_kind text, p_row uuid) returns text
  language plpgsql
  stable
  security definer
  set search_path = ''
  set timezone to 'UTC'
  as $$
  declare
    found pg_catalog.jsonb;
  begin
    case p_kind
      when 'channel' then
        select pg_catalog.to_jsonb(ch) into found from weft.contact_channels ch where ch.id = p_row;
      when 'note' then
        select pg_catalog.to_jsonb(n) into found from weft.notes n where n.id = p_row;
      when 'status_change' then
        select pg_catalog.to_jsonb(h) into found from weft.contact_status_changes h where h.id = p_row;
      else
        return null;
    end case;
    if found is null then
      return null;
    end if;
    return pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(found::pg_catalog.text, 'UTF8')), 'hex'
    );
  end
  $$;

revoke all on function weft.merge_move_digest(text, uuid) from public;

-- Whether one single bundle of p_person covers operation p_operation on every
-- field of p_fields of both records: weft.grant_covers() of 0011 for two
-- records at once.
create function weft.grant_covers_both(
  p_person uuid,
  p_resource text,
  p_operation text,
  p_fields text[],
  p_record_a uuid,
  p_sites_a uuid[],
  p_assignee_a uuid,
  p_record_b uuid,
  p_sites_b uuid[],
  p_assignee_b uuid
) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.cardinality(p_fields), 0) > 0
       and pg_catalog.array_position(p_fields, null) is null
       and exists (
         select from weft.person_bundles(p_person) b
          where b.resource = p_resource
            and b.operation = p_operation
            and b.fields operator(pg_catalog.@>) p_fields
            and weft.scope_matches(p_person, b.scope, p_resource, p_record_a, p_sites_a, p_assignee_a)
            and weft.scope_matches(p_person, b.scope, p_resource, p_record_b, p_sites_b, p_assignee_b)
       )
  $$;

revoke all on function weft.grant_covers_both(uuid, text, text, text[], uuid, uuid[], uuid, uuid, uuid[], uuid)
  from public;

-- Every field of a contact (weft_meta.resource_fields), sorted.
create function weft.contact_all_fields() returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact'
  $$;

revoke all on function weft.contact_all_fields() from public;

-- Whether p_person may merge contact p_absorbed into contact p_survivor: two
-- different contacts, neither merged into another, of which they read every
-- field, and one single bundle of their roles updates every field of both.
create function weft.contact_merge_allowed(p_person uuid, p_survivor uuid, p_absorbed uuid)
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
           );
  end
  $$;

revoke all on function weft.contact_merge_allowed(uuid, uuid, uuid) from public;

-- Whether p_person has the authority to undo the merge of contact p_absorbed
-- into contact p_survivor now, whatever became of the rows it moved: it is
-- the latest merge into p_survivor that is not undone, p_survivor is not
-- merged into another, and the person would be allowed to merge the two if
-- p_absorbed were a contact of its own again (they read every field of both,
-- and one single bundle updates every field of both). It reads no moved row,
-- so the undo asks it before it locks any. The answer is that merge, or null.
create function weft.contact_undo_permitted(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns weft.contact_merges
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    fields pg_catalog.text[] := weft.contact_all_fields();
    survivor weft.contacts%rowtype;
    absorbed weft.contacts%rowtype;
    latest weft.contact_merges%rowtype;
  begin
    if p_person is null or p_survivor is null or p_absorbed is null then
      return null;
    end if;
    select c.* into survivor from weft.contacts c where c.id = p_survivor and c.merged_into is null;
    if not found then
      return null;
    end if;
    select c.* into absorbed from weft.contacts c where c.id = p_absorbed and c.merged_into = p_survivor;
    if not found then
      return null;
    end if;
    select m.* into latest
      from weft.contact_merges m
     where m.survivor_id = p_survivor and m.undone_at is null
     order by m.seq desc
     limit 1;
    if latest.id is null or latest.absorbed_id <> p_absorbed then
      return null;
    end if;
    if weft.visible_fields(
         p_person, 'contact', survivor.id, array[survivor.site_id], survivor.assignee
       ) operator(pg_catalog.@>) fields
       and weft.visible_fields(
         p_person, 'contact', absorbed.id, array[absorbed.site_id], absorbed.assignee
       ) operator(pg_catalog.@>) fields
       and weft.grant_covers_both(
         p_person, 'contact', 'update', fields,
         survivor.id, array[survivor.site_id], survivor.assignee,
         absorbed.id, array[absorbed.site_id], absorbed.assignee
       ) then
      return latest;
    end if;
    return null;
  end
  $$;

revoke all on function weft.contact_undo_permitted(uuid, uuid, uuid) from public;

-- Whether p_person may undo the merge of contact p_absorbed into contact
-- p_survivor now: weft.contact_undo_permitted() answers that merge, and every
-- row it moved is still as the merge left it, every column of it, on
-- p_survivor (its digest, which holds the contact too). One changed in any
-- way, removed or moved away since, and the merge stays as it is. The answer
-- is that merge, or null.
create function weft.contact_undoable_merge(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns weft.contact_merges
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    latest weft.contact_merges%rowtype;
  begin
    latest := weft.contact_undo_permitted(p_person, p_survivor, p_absorbed);
    if latest.id is null then
      return null;
    end if;
    if exists (
      select from weft.contact_merge_moves v
       where v.merge_id = latest.id
         and (
           v.digest is null
           or v.digest is distinct from weft.merge_move_digest(v.kind, v.row_id)
         )
    ) then
      return null;
    end if;
    return latest;
  end
  $$;

revoke all on function weft.contact_undoable_merge(uuid, uuid, uuid) from public;

-- 5. The admission of 0016, with a merged contact read as one that does not
-- exist: no person changes it, whatever their bundles. Every other rule is the
-- same.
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

-- 6. The merge and its inverse, each inside its admitted call.

-- Merges contact p_absorbed into contact p_survivor, for the proven person.
-- The admission already matched p_survivor: the person reads and one bundle
-- of theirs updates every field of it. Here, under the lock of the team and of
-- both rows, weft.contact_merge_allowed() must hold: a contact out of the
-- person's reading or writing, one that does not exist, one merged already
-- and the same contact twice are refused alike (42501). The channels
-- p_survivor lacks, the notes and the history of the status of p_absorbed
-- move to p_survivor; each moved change of status keeps the contact it came
-- from (merged_from, the first one when it moved before). The shares of
-- p_absorbed stay with it: no one reads p_survivor through them. p_absorbed is
-- marked as merged into p_survivor. Each move is recorded for the inverse,
-- with the digest of the row as it moved, and the fact keeps the id of
-- p_absorbed, which is also the answer.
create function weft.contact_merge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.merged', 'contact', p_survivor);
    person pg_catalog.uuid := weft.require_person();
  begin
    -- Both rows, locked in the order of their ids.
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    if not weft.contact_merge_allowed(person, p_survivor, p_absorbed) then
      raise exception 'no single bundle of the person''s roles merges these two contacts'
        using errcode = '42501';
    end if;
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

revoke all on function weft.contact_merge(uuid, uuid, uuid) from public;

-- Undoes the merge of contact p_absorbed into contact p_survivor, for the
-- proven person: weft.contact_undoable_merge() must answer that merge, else
-- the call is refused alike for every reason (42501), among them a row the
-- merge moved that changed, went or moved away since. Under the lock of the
-- team and of both contacts, weft.contact_undo_permitted() comes first: a
-- person without the authority, or a merge that is not the latest or does
-- not exist, is refused before any moved row is locked, so it never waits on
-- one. Then the merge and the rows it moved are locked, and only then
-- compared, so a write to one under way is waited for and seen. What the merge moved goes back to p_absorbed, each change of
-- status with the origin it had before, and p_absorbed is a contact of its
-- own again, with the shares it always kept; what was added to p_survivor
-- since (a note, a change of status) stays with it. The digests of the merge
-- are cleared: nothing needs them once it is undone. The fact keeps the id of
-- p_absorbed, which is also the answer.
create function weft.contact_unmerge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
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
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    permitted := weft.contact_undo_permitted(person, p_survivor, p_absorbed);
    if permitted.id is null then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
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

revoke all on function weft.contact_unmerge(uuid, uuid, uuid) from public;

-- A merge and its inverse read and update every field of a contact.
insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.contact.merged', 1, 'contact', '{}', 365, 'contact', 'update',
   '{address,email,name,notes,phone,source,status}', true),
  ('core.contact.unmerged', 1, 'contact', '{}', 365, 'contact', 'update',
   '{address,email,name,notes,phone,source,status}', true);

-- 7. The reads, as the proven person may see them. Each one checks the
-- person's session again in the read itself (weft.require_full_person()).

-- The digest of the keys p_keys of a page, salted with the id p_check of the
-- check that paid for them: SHA-256, so the row keeps no key.
create function weft.duplicate_keys_digest(p_check uuid, p_keys text) returns text
  language sql
  immutable
  set search_path = ''
  as $$
    select pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(p_check::pg_catalog.text || ':' || p_keys, 'UTF8')),
      'hex'
    )
  $$;

revoke all on function weft.duplicate_keys_digest(uuid, text) from public;

-- Removes the checks of every person of the current company that left the
-- window of 10 minutes, the oldest first and at most 100 per call, skipping a
-- row another call holds now (it goes on a later call); the number removed.
-- The cutoff is taken once, and the index of the company and the time serves
-- the scan. Every check, one that answers limited too (it commits), and every
-- pass of the jobs worker run it, so a row outlives its window only until
-- enough of the company's next checks or jobs passes, whoever made it.
create function weft.sweep_duplicate_checks() returns integer
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    cutoff pg_catalog.timestamptz :=
      pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => 10);
    swept pg_catalog.int4;
  begin
    with gone as (
      delete from weft.duplicate_checks d
       where d.id in (
         select o.id from weft.duplicate_checks o
          where o.company_id = company and o.checked_at <= cutoff
          order by o.checked_at
          limit 100
            for update skip locked
       )
      returning d.id
    )
    select pg_catalog.count(*)::pg_catalog.int4 into swept from gone;
    return swept;
  end
  $$;

revoke all on function weft.sweep_duplicate_checks() from public;
grant execute on function weft.sweep_duplicate_checks() to weft_jobs;

-- Spends one unit of the budget of person p_person of company p_company: 30
-- checks in 10 minutes, the same for every session of theirs and for the form
-- and the pages alike, counted one at a time under a lock of the person,
-- after the checks of the company out of the window are swept. True
-- when it was spent, false when the budget is spent already (nothing is
-- recorded then). For the page of contact p_contact, p_keys is the very set of
-- keys the page compares (its text, which the caller makes the same way for
-- the same set): true without spending when the person had that page answered
-- on that same set within the window, an answer they learnt already; any
-- other set is a new check.
create function weft.spend_duplicate_check(
  p_company uuid,
  p_person uuid,
  p_contact uuid,
  p_keys text
)
  returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    spent pg_catalog.int4;
    check_id pg_catalog.uuid;
    cutoff pg_catalog.timestamptz;
  begin
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('weft.duplicate_check:' || p_person::pg_catalog.text, 0)
    );
    cutoff := pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => 10);
    delete from weft.duplicate_checks d
     where d.person = p_person and d.checked_at <= cutoff;
    -- And those of everyone else of the company out of the window.
    perform weft.sweep_duplicate_checks();
    if p_contact is not null and p_keys is not null and exists (
      select from weft.duplicate_checks d
       where d.person = p_person and d.contact_id = p_contact
         and d.keys_digest = weft.duplicate_keys_digest(d.id, p_keys)
    ) then
      return true;
    end if;
    select pg_catalog.count(*)::pg_catalog.int4 into spent
      from weft.duplicate_checks d
     where d.person = p_person;
    if spent >= 30 then
      return false;
    end if;
    if p_contact is null or p_keys is null then
      insert into weft.duplicate_checks (company_id, person) values (p_company, p_person);
    else
      check_id := pg_catalog.gen_random_uuid();
      insert into weft.duplicate_checks (company_id, id, person, contact_id, keys_digest)
      values (
        p_company, check_id, p_person, p_contact, weft.duplicate_keys_digest(check_id, p_keys)
      );
    end if;
    return true;
  end
  $$;

revoke all on function weft.spend_duplicate_check(uuid, uuid, uuid, text) from public;

-- What the proven person learns of the contacts that hold a key of name
-- p_name, email address p_email or phone number p_phone, which they are about
-- to add. Each value is compared whole, by its key: a name, an email address
-- (as core writes one) and a phone number of at least six digits; a value
-- that gives no key is not compared, and nothing is checked or counted when
-- none does. Each check that compares something costs one unit of the
-- person's budget, 30 in 10 minutes: past it, one row says only that the
-- check waits (limited, every other column null or false) and nothing is
-- read. It is an answer, not an error, so the call commits, and with it the
-- sweep of the company's checks out of the window that the budget ran.
-- The rows: up to five contacts the person sees, matched on a field they read
-- on that contact (seen, with the id, the name as they read it, and the site
-- and the assignee as they read them), then at most one other (seen false),
-- with no id and no name: only the name of its site and the name of its
-- assignee, each when a bundle of the person of the resource
-- "contact_duplicate" names "site" or "assignee"; and nothing about it at all
-- without one that names "exists". A contact they see but matched only on a
-- field hidden from them counts as one they do not see, so the answer never
-- says what that field holds.
create function weft.contact_duplicate_check(p_name text, p_email text, p_phone text)
  returns table (
    seen boolean,
    contact_id uuid,
    name text,
    site_label text,
    assignee_display_name text,
    limited boolean
  )
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid;
    viewer pg_catalog.uuid;
    name_key pg_catalog.text;
    email_key pg_catalog.text;
    phone_key pg_catalog.text;
    hints pg_catalog.text[];
  begin
    company := weft.require_company();
    viewer := weft.require_full_person();
    if pg_catalog.length(p_name) > 200 or pg_catalog.length(p_email) > 254
       or pg_catalog.length(p_phone) > 40 then
      raise exception 'a duplicate check takes a name, an email address and a phone number of their usual length'
        using errcode = '22023';
    end if;
    name_key := weft.duplicate_name_key(p_name);
    email_key := weft.duplicate_email_key(p_email);
    phone_key := weft.duplicate_phone_key(p_phone);
    if name_key is null and email_key is null and phone_key is null then
      return;
    end if;
    if not weft.spend_duplicate_check(company, viewer, null, null) then
      return query
        select false, null::pg_catalog.uuid, null::pg_catalog.text, null::pg_catalog.text,
               null::pg_catalog.text, true;
      return;
    end if;
    hints := weft.visible_fields(viewer, 'contact_duplicate', null, null, null);
    return query
      with probe (kind, key) as (
        values ('name', name_key), ('email', email_key), ('phone', phone_key)
      ), matched as (
        select k.contact_id as found_id, k.kind as found_kind
          from probe p
          join weft.duplicate_keys k on k.kind = p.kind and k.key = p.key
         where p.key is not null
      ), judged as (
        select c.id as found_id, c.name as found_name, c.site_id as found_site,
               c.assignee as found_assignee, c.created_at as found_created,
               weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee) as visible,
               pg_catalog.array_agg(m.found_kind) as kinds
          from matched m
          join weft.contacts c on c.id = m.found_id
         where c.merged_into is null
         group by c.id
      )
      (select true, j.found_id,
              case when 'name' = any (j.visible) then j.found_name end,
              weft.site_name_for(viewer, j.found_site),
              weft.person_name_for(viewer, j.found_assignee),
              false
         from judged j
        where j.visible operator(pg_catalog.&&) j.kinds
        order by j.found_created, j.found_id
        limit 5)
      union all
      (select false, null::pg_catalog.uuid, null::pg_catalog.text,
              case when 'site' = any (hints) then
                (select s.name from weft.sites s where s.id = j.found_site) end,
              case when 'assignee' = any (hints) then
                (select u.name from weft_auth.users u where u.id = j.found_assignee) end,
              false
         from judged j
        where not (j.visible operator(pg_catalog.&&) j.kinds) and 'exists' = any (hints)
        order by j.found_created, j.found_id
        limit 1);
  end
  $$;

revoke all on function weft.contact_duplicate_check(text, text, text) from public;

-- The other contacts that share a key with contact p_contact, as the proven
-- person may see them: only keys of the fields of p_contact they read are
-- compared, and another contact counts as seen only when it matches on a
-- field they read on it too, so a field hidden from them reveals nothing. The
-- rows are those of weft.contact_duplicate_check(), the seen ones up to 20,
-- each with whether the person may merge it into p_contact; none when they do
-- not see p_contact, or it does not exist. The person may have chosen the
-- values of p_contact (they may add a contact and open its page), so the line
-- about a contact they do not see spends a unit of their budget, as a check
-- does (weft.spend_duplicate_check(), free when they read this page with
-- the very same keys already within the window). The keys of p_contact of the
-- fields they read are read once: the set paid for is the set compared, a key
-- written since waits for the next read. The line is not asked, and nothing
-- is spent, when it cannot be: they hold no bundle of "contact_duplicate"
-- that names "exists", p_contact has no key of a field they read, or one
-- bundle of theirs reads every field of every contact. Past the budget, the
-- seen rows come as always and one last row says only that the line waits
-- (limited, every other column null or false).
create function weft.contact_duplicates_for(p_contact uuid)
  returns table (
    seen boolean,
    contact_id uuid,
    name text,
    site_label text,
    assignee_display_name text,
    can_merge boolean,
    limited boolean
  )
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid;
    viewer pg_catalog.uuid;
    found_contact weft.contacts%rowtype;
    visible pg_catalog.text[];
    hints pg_catalog.text[];
    mine_kinds pg_catalog.text[];
    mine_keys pg_catalog.text[];
    hidden boolean := false;
    waits boolean := false;
  begin
    company := weft.require_company();
    viewer := weft.require_full_person();
    select c.* into found_contact from weft.contacts c where c.id = p_contact and c.merged_into is null;
    if not found then
      return;
    end if;
    visible := weft.visible_fields(
      viewer, 'contact', found_contact.id, array[found_contact.site_id], found_contact.assignee
    );
    if pg_catalog.cardinality(visible) = 0 then
      return;
    end if;
    -- The keys of p_contact of the fields the person reads, read once, in a
    -- set order: both what a unit pays for and what is compared below.
    select pg_catalog.array_agg(k.kind order by k.kind, k.key),
           pg_catalog.array_agg(k.key order by k.kind, k.key)
      into mine_kinds, mine_keys
      from weft.duplicate_keys k
     where k.contact_id = p_contact and k.kind = any (visible);
    hints := weft.visible_fields(viewer, 'contact_duplicate', null, null, null);
    if 'exists' = any (hints)
       and pg_catalog.cardinality(mine_kinds) > 0
       and not exists (
         select from weft.person_bundles(viewer) b
          where b.resource = 'contact' and b.operation = 'read' and b.scope = 'all'
            and b.fields operator(pg_catalog.@>) weft.contact_all_fields()
       ) then
      hidden := weft.spend_duplicate_check(
        company, viewer, p_contact,
        pg_catalog.to_jsonb(array[mine_kinds, mine_keys])::pg_catalog.text
      );
      waits := not hidden;
    end if;
    return query
      with mine as (
        select u.kind, u.key
          from rows from (pg_catalog.unnest(mine_kinds), pg_catalog.unnest(mine_keys)) as u (kind, key)
      ), matched as (
        select k.contact_id as found_id, k.kind as found_kind
          from mine m
          join weft.duplicate_keys k on k.kind = m.kind and k.key = m.key and k.contact_id <> p_contact
      ), judged as (
        select c.id as found_id, c.name as found_name, c.site_id as found_site,
               c.assignee as found_assignee, c.created_at as found_created,
               weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee) as seen_fields,
               pg_catalog.array_agg(m.found_kind) as kinds
          from matched m
          join weft.contacts c on c.id = m.found_id
         where c.merged_into is null
         group by c.id
      )
      (select true, j.found_id,
              case when 'name' = any (j.seen_fields) then j.found_name end,
              weft.site_name_for(viewer, j.found_site),
              weft.person_name_for(viewer, j.found_assignee),
              weft.contact_merge_allowed(viewer, p_contact, j.found_id),
              false
         from judged j
        where j.seen_fields operator(pg_catalog.&&) j.kinds
        order by j.found_created, j.found_id
        limit 20)
      union all
      (select false, null::pg_catalog.uuid, null::pg_catalog.text,
              case when 'site' = any (hints) then
                (select s.name from weft.sites s where s.id = j.found_site) end,
              case when 'assignee' = any (hints) then
                (select u.name from weft_auth.users u where u.id = j.found_assignee) end,
              false,
              false
         from judged j
        where not (j.seen_fields operator(pg_catalog.&&) j.kinds) and hidden
        order by j.found_created, j.found_id
        limit 1)
      union all
      select false, null::pg_catalog.uuid, null::pg_catalog.text, null::pg_catalog.text,
             null::pg_catalog.text, false, true
       where waits;
  end
  $$;

revoke all on function weft.contact_duplicates_for(uuid) from public;

-- The merges into contact p_contact that are not undone, latest first, as the
-- proven person may see them: only those of an absorbed contact they see,
-- with who merged it, when, and whether they may undo it now (the latest
-- merge only). The id and the name of the absorbed contact come only with a
-- merge the person may undo, the one thing they could do with them; for any
-- other merge both are null. None when they do not see p_contact.
create function weft.contact_merges_for(p_contact uuid)
  returns table (
    absorbed_id uuid,
    absorbed_name text,
    merged_by_name text,
    merged_at timestamptz,
    can_undo boolean
  )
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
    select c.* into found_contact from weft.contacts c where c.id = p_contact and c.merged_into is null;
    if not found or pg_catalog.cardinality(weft.visible_fields(
      viewer, 'contact', found_contact.id, array[found_contact.site_id], found_contact.assignee
    )) = 0 then
      return;
    end if;
    return query
      select case when u.can_undo then m.absorbed_id end,
             case when u.can_undo and 'name' = any (v.fields) then a.name end,
             weft.person_name_for(viewer, m.merged_by),
             m.merged_at,
             u.can_undo
        from weft.contact_merges m
        join weft.contacts a on a.company_id = m.company_id and a.id = m.absorbed_id
        cross join lateral (
          select weft.visible_fields(viewer, 'contact', a.id, array[a.site_id], a.assignee) as fields
        ) v
        cross join lateral (
          select (weft.contact_undoable_merge(viewer, p_contact, m.absorbed_id)).id is not null
                   as can_undo
        ) u
       where m.survivor_id = p_contact and m.undone_at is null
         and pg_catalog.cardinality(v.fields) > 0
       order by m.seq desc;
  end
  $$;

revoke all on function weft.contact_merges_for(uuid) from public;

-- What stops the proven person from merging contact p_absorbed into contact
-- p_survivor (p_undo false) or undoing that merge (p_undo true), before they
-- try: "merge" for any reason (a contact they do not see, one that does not
-- exist, one merged already, the same contact twice, a bundle that does not
-- cover both, a merge that is not the latest), null otherwise. The answer is
-- the same for every reason, so it says nothing of a contact they do not see.
create function weft.contact_merge_problem(p_survivor uuid, p_absorbed uuid, p_undo boolean)
  returns text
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
    if coalesce(p_undo, false) then
      if (weft.contact_undoable_merge(viewer, p_survivor, p_absorbed)).id is null then
        return 'merge';
      end if;
      return null;
    end if;
    if not weft.contact_merge_allowed(viewer, p_survivor, p_absorbed) then
      return 'merge';
    end if;
    return null;
  end
  $$;

revoke all on function weft.contact_merge_problem(uuid, uuid, boolean) from public;

-- The reads of 0015 and 0016, with a merged contact read as one that does not
-- exist: it is never listed, and its page, its channels, its notes, its status
-- and the history of its status read as those of a missing contact. Every
-- other rule is the same. The list of 0015 with eight arguments calls the one
-- with nine, so it follows.

create or replace function weft.contact_for(p_contact uuid)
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
    select c.* into found_contact from weft.contacts c where c.id = p_contact and c.merged_into is null;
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

create or replace function weft.contact_channels_for(p_contact uuid)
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
     where c.id = p_contact and c.merged_into is null;
    return query
      select ch.id, ch.kind, ch.value
        from weft.contact_channels ch
       where ch.contact_id = p_contact
         and ch.kind = any (coalesce(visible, '{}'))
       order by ch.kind, ch.created_at, ch.id;
  end
  $$;

create or replace function weft.contact_notes_for(p_contact uuid)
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
     where c.id = p_contact and c.merged_into is null;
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

-- The history of the status of 0016, with its very columns, so an app of
-- 0016 reads it as before while it runs on this database; a merged contact
-- has none.
create or replace function weft.contact_status_changes_for(p_contact uuid)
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
     where c.id = p_contact and c.merged_into is null;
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

-- Whether each change of that history came with a contact merged into
-- p_contact (merged), by its id: the changes weft.contact_status_changes_for()
-- gives the proven person, and none else.
create function weft.contact_status_origins_for(p_contact uuid)
  returns table (id uuid, merged boolean)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    return query
      select h.id, h.merged_from is not null
        from weft.contact_status_changes_for(p_contact) s
        join weft.contact_status_changes h on h.id = s.id;
  end
  $$;

revoke all on function weft.contact_status_origins_for(uuid) from public;

create or replace function weft.contact_status_for(p_contact uuid)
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
    select c.* into found_contact from weft.contacts c where c.id = p_contact and c.merged_into is null;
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

create or replace function weft.contacts_for(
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
       where c.id = p_after and c.merged_into is null;
      after_seen := coalesce(after_seen, false);
    end if;
    return query
      with seen as (
        select c.id as contact_id, c.kind as contact_kind, c.name as contact_name,
               c.source as contact_source, c.site_id as contact_site, c.assignee as contact_assignee,
               c.status_id as contact_status, c.created_at as contact_created,
               weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee) as visible
          from weft.contacts c
         where c.merged_into is null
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

-- 8. Grants: the business role checks for duplicates, reads them and the
-- merges of a contact, and merges or undoes a merge in a person's name.
grant execute on function weft.contact_duplicate_check(text, text, text) to weft_business;
grant execute on function weft.contact_duplicates_for(uuid) to weft_business;
grant execute on function weft.contact_merges_for(uuid) to weft_business;
grant execute on function weft.contact_merge_problem(uuid, uuid, boolean) to weft_business;
grant execute on function weft.contact_merge(uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_unmerge(uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_status_origins_for(uuid) to weft_business;
