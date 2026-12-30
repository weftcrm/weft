-- SPDX-License-Identifier: AGPL-3.0-only
-- After an erasure the duplicate checks keep nothing made from the values of the
-- person. The check of the page of a contact (0017) kept the contact and a
-- digest of its name, addresses and numbers until its 10 minutes ended.
--
-- - The erasure clears both in its own transaction. The row stays and counts, so
--   erasing contacts gives no check back.
-- - While two contacts are merged, the page of the one that stays compares the
--   values of both. An undo clears its checks too: a later erasure of the other
--   contact could no longer tell which of them hold its values.
-- - A page locks its contact before it reads the values, so an erasure or an undo
--   either waits for the check and clears it, or comes first and leaves the page
--   nothing old to keep.
--
-- One function, one trigger and one function body: no constraint, column, grant,
-- argument or answer changes, and the previous program works on this database.

create function weft.forget_page_checks() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    -- Both or neither (duplicate_checks_keys).
    update weft.duplicate_checks set contact_id = null, keys_digest = null
     where company_id = new.company_id and contact_id in (new.id, old.merged_into);
    return null;
  end
  $$;

revoke all on function weft.forget_page_checks() from public;

create trigger forget_page_checks after update of erased_at, merged_into on weft.contacts
  for each row when (
    (old.erased_at is null and new.erased_at is not null)
    or (old.merged_into is not null and new.merged_into is null)
  )
  execute function weft.forget_page_checks();

-- As in 0017, and a page that makes a check locks its contact before it reads the
-- keys. One that makes none, as for an owner, locks nothing.
create or replace function weft.contact_duplicates_for(p_contact uuid)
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
    asks boolean;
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
    hints := weft.visible_fields(viewer, 'contact_duplicate', null, null, null);
    asks := 'exists' = any (hints)
      and not exists (
        select from weft.person_bundles(viewer) b
         where b.resource = 'contact' and b.operation = 'read' and b.scope = 'all'
           and b.fields operator(pg_catalog.@>) weft.contact_all_fields()
      );
    if asks then
      -- Before the keys, and before the lock and the rows of the budget: whoever
      -- erases or undoes a merge holds the contact first and those rows later.
      perform from weft.contacts c
        where c.id = p_contact and c.merged_into is null and c.erased_at is null
          for share;
      if not found then
        return;
      end if;
    end if;
    -- The keys of p_contact of the fields the person reads, read once, in a
    -- set order: both what a unit pays for and what is compared below.
    select pg_catalog.array_agg(k.kind order by k.kind, k.key),
           pg_catalog.array_agg(k.key order by k.kind, k.key)
      into mine_kinds, mine_keys
      from weft.duplicate_keys k
     where k.contact_id = p_contact and k.kind = any (visible);
    if asks and pg_catalog.cardinality(mine_kinds) > 0 then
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
