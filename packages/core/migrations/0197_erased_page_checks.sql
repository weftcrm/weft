-- SPDX-License-Identifier: AGPL-3.0-only
-- After an erasure no digest made from the values of the person stays in the
-- duplicate checks, in the merges or in the requests of an assistant. A digest of
-- a phone number gives the number back to whoever tries them all.
--
-- 1. The check of the page of a contact (0017) kept the contact and a digest of its
--    name, addresses and numbers until a sweep removed the row.
-- 2. A merge (0017) keeps a digest of each row it moved, so an undo sees whether the
--    row changed. After an erasure there is nothing to undo, and it stayed for good.
-- 3. The request of an assistant to write a plugin record (0084) keeps a digest of
--    the label and the value (0060), which answers a repeated request. It stayed as
--    long as the request was open, and then until a sweep removed it.
--
-- The end of this file does the same for the contacts erased before it.
--
-- No constraint, column, grant or argument changes, and the previous program works
-- on this database.

-- 1. The duplicate checks.
--
-- - The erasure clears both in its own transaction. The row stays and counts, so
--   erasing contacts gives no check back.
-- - While two contacts are merged, the page of the one that stays compares the
--   values of both. An undo clears its checks too: a later erasure of the other
--   contact could no longer tell which of them hold its values.
-- - A page locks its contact before it reads the values, so an erasure or an undo
--   either waits for the check and clears it, or comes first and leaves the page
--   nothing old to keep.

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

-- 2 and 3. The merges and the requests of an assistant.
--
-- Without its digests a merge cannot be undone (0017), as after any change of what it
-- moved. An undone merge has none left, but the fact of the undo keeps a digest of
-- both contacts, to merge them again (0020): it goes too, also when only one of the
-- two is erased. The policies of the log let only a running erasure change it. Only a
-- plugin record puts text about a person in a request: the other tools send ids,
-- statuses and lines of a sale.
create function weft.forget_erased_digests() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    update weft.contact_merge_moves v set digest = null
      from weft.contact_merges m
     where v.company_id = new.company_id and v.digest is not null
       and m.company_id = v.company_id and m.id = v.merge_id
       and new.id in (m.survivor_id, m.absorbed_id);
    update weft.audit_content b set undo_digest = null
      from weft.contact_merges m
     where b.company_id = new.company_id and b.undo_digest is not null
       and m.company_id = b.company_id and m.undo_call = b.fact_id
       and new.id in (m.survivor_id, m.absorbed_id);
    delete from weft.assistant_request_keys k
     using weft.assistant_confirmation_steps s
     where k.company_id = new.company_id
       and s.company_id = k.company_id and s.confirmation = k.confirmation
       and s.action_id = 'core.plugin.record.reviewed' and s.target_id = new.id;
    return null;
  end
  $$;

revoke all on function weft.forget_erased_digests() from public;

create trigger forget_erased_digests after update of erased_at on weft.contacts
  for each row when (old.erased_at is null and new.erased_at is not null)
  execute function weft.forget_erased_digests();

-- As in 0060, and a new request on an erased contact is refused.
create or replace function weft.assistant_request(p_tool text,p_action text,p_target uuid,p_input jsonb,p_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  p weft.session_proofs := weft.current_proof();
  args text := weft.review_digest(jsonb_build_array(p_action,p_target,p_input));
  ident text := case when p_key is null then 'args:'||args else 'key:'||weft.review_digest(to_jsonb(p_key)) end;
  existing weft.assistant_request_keys;
  request uuid;
begin
  if p.credential is distinct from 'assistant' or p.level is distinct from 'write'
    or p_tool is null or p_action is null or length(p_key) not between 1 and 64
    or not exists(select from weft_meta.assistant_reviews where tool=p_tool and action_id=p_action) then
    raise exception 'invalid request' using errcode='42501';
  end if;
  -- Retries can read a live reservation without serializing unrelated changes.
  -- Recheck under the team lock on misses, including concurrent first requests.
  select * into existing from weft.assistant_request_keys
    where company_id=p.company_id and connection=p.connection and tool=p_tool and identity=ident
      and (reusable_after is null or reusable_after>clock_timestamp());
  if found then
    perform weft.check_assistant(p);
    if existing.digest<>args then raise exception 'request_key_conflict' using errcode='22023'; end if;
    return weft.confirmation_result(existing.confirmation);
  end if;
  perform weft.lock_team(p.company_id);
  perform from weft.assistant_connections where id=p.connection for share;
  perform weft.check_assistant(p);
  loop
    insert into weft.assistant_request_keys(company_id,connection,tool,identity,digest)
      values(p.company_id,p.connection,p_tool,ident,args) on conflict do nothing returning * into existing;
    exit when found;
    select * into existing from weft.assistant_request_keys
      where company_id=p.company_id and connection=p.connection and tool=p_tool and identity=ident for update;
    exit when found;
  end loop;
  if existing.confirmation is not null and
     (existing.reusable_after is null or existing.reusable_after>clock_timestamp()) then
    if existing.digest<>args then raise exception 'request_key_conflict' using errcode='22023'; end if;
    return weft.confirmation_result(existing.confirmation);
  end if;
  -- The erasure took the digests of the requests on this contact, so a repeated one is
  -- not recognised any more. It is refused, never asked again.
  if exists(select from weft.contacts c where c.company_id=p.company_id and c.id=p_target and c.erased_at is not null) then
    raise exception 'erased contact' using errcode='42501';
  end if;
  perform weft.assistant_write(p_tool);
  request := weft.request_confirmation(p_action,p_target,p_input);
  update weft.assistant_request_keys set confirmation=request,digest=args,reusable_after=null
    where company_id=p.company_id and connection=p.connection and tool=p_tool and identity=ident;
  return weft.confirmation_result(request);
end $$;

-- The contacts erased before this update, in the same three places.
--
-- - The checks stay and count. Those of an undone merge are cleared too, also when
--   nobody was erased: made before the undo, they can hold the values of the other
--   contact, and nothing in them tells.
-- - Without its key a repeated plugin request is a new one, which assistant_request
--   refuses above, whether the first was waiting for a person or had already run.
do $$
declare started boolean; c uuid; prior text := current_setting('weft.company_id', true);
begin
  alter table weft.companies no force row level security;
  for c in select id from weft.companies loop
    perform set_config('weft.company_id', c::text, true);
    update weft.duplicate_checks d set contact_id = null, keys_digest = null
     where d.company_id = c and d.contact_id is not null and (
       d.contact_id in (select e.id from weft.contacts e where e.company_id = c and e.erased_at is not null)
       or d.contact_id in (select unnest(array[m.survivor_id, m.absorbed_id])
                             from weft.contact_merges m where m.company_id = c and m.undone_at is not null));
    delete from weft.assistant_request_keys k
     using weft.assistant_confirmation_steps s, weft.contacts e
     where k.company_id = c and s.company_id = c and s.confirmation = k.confirmation
       and s.action_id = 'core.plugin.record.reviewed'
       and e.company_id = c and e.id = s.target_id and e.erased_at is not null;
    started := weft.purpose_engine_begin();
    update weft.contact_merge_moves v set digest = null
      from weft.contact_merges m
     where v.company_id = c and v.digest is not null
       and m.company_id = c and m.id = v.merge_id
       and (m.survivor_id in (select e.id from weft.contacts e where e.company_id = c and e.erased_at is not null)
         or m.absorbed_id in (select e.id from weft.contacts e where e.company_id = c and e.erased_at is not null));
    update weft.audit_content b set undo_digest = null
      from weft.contact_merges m
     where b.company_id = c and b.undo_digest is not null
       and m.company_id = c and m.undo_call = b.fact_id
       and (m.survivor_id in (select e.id from weft.contacts e where e.company_id = c and e.erased_at is not null)
         or m.absorbed_id in (select e.id from weft.contacts e where e.company_id = c and e.erased_at is not null));
    perform weft.purpose_engine_end(started);
  end loop;
  perform set_config('weft.company_id', coalesce(prior, ''), true);
  alter table weft.companies force row level security;
end
$$;
