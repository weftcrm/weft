-- SPDX-License-Identifier: AGPL-3.0-only
-- Reading a conversation without a contact no longer runs out the duplicate
-- checks of the person (0017: 30 in 10 minutes, unchanged).
--
-- - WhatsApp and mailbox conversations never show the notice of a contact at
--   another site, so reading one makes no check.
-- - For any other conversation, the same person and the same set of keys within
--   the window is one check, as on the page of a contact. A free answer is
--   always to a question already paid for; another value is a new check.
-- - Past the budget the conversation says so (duplicateCheckLimited), instead
--   of leaving the notice out.
--
-- - Erasing a contact removes the digests a conversation left, not the checks.
--
-- Only additions and function bodies: no constraint, column, grant, argument or
-- answer that exists changes, so a signed return approval covers this migration
-- and the previous program works on this database (it ignores the new key).

-- What a conversation paid for, as keys_digest is for the page of a contact. A
-- column of its own, with contact_id and keys_digest null: the row is one check
-- like the others, so there is one count and one sweep for all of them. It
-- names no conversation: erasing one gives no check back.
alter table weft.duplicate_checks add column conversation_digest text;

-- As in 0017, and p_keys without p_contact is the set of keys of a
-- conversation: free when the person paid for that same set within the window.
-- The form passes neither, so each of its checks counts. A row out of the
-- window never counts, also while someone else holds it: nothing here waits for
-- a row, so a check and an erasure never wait for each other.
create or replace function weft.spend_duplicate_check(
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
    check_id pg_catalog.uuid := pg_catalog.gen_random_uuid();
    digest pg_catalog.text := weft.duplicate_keys_digest(check_id, p_keys);
    cutoff pg_catalog.timestamptz;
  begin
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('weft.duplicate_check:' || p_person::pg_catalog.text, 0)
    );
    cutoff := pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => 10);
    delete from weft.duplicate_checks d
     where d.id in (
       select o.id from weft.duplicate_checks o
        where o.person = p_person and o.checked_at <= cutoff
          for update skip locked
     );
    -- And those of everyone else of the company out of the window.
    perform weft.sweep_duplicate_checks();
    if p_keys is not null and exists (
      select from weft.duplicate_checks d
       where d.person = p_person and d.checked_at > cutoff
         and d.contact_id is not distinct from p_contact
         and case when p_contact is null then d.conversation_digest else d.keys_digest end
             = weft.duplicate_keys_digest(d.id, p_keys)
    ) then
      return true;
    end if;
    select pg_catalog.count(*)::pg_catalog.int4 into spent
      from weft.duplicate_checks d
     where d.person = p_person and d.checked_at > cutoff;
    if spent >= 30 then
      return false;
    end if;
    insert into weft.duplicate_checks
      (company_id, id, person, contact_id, keys_digest, conversation_digest)
    values (
      p_company, check_id, p_person,
      case when p_keys is not null then p_contact end,
      case when p_contact is not null then digest end,
      case when p_contact is null then digest end
    );
    return true;
  end
  $$;

-- An erased contact keeps its row, so no cascade sees the erasure. The digests
-- of its page go, and those of every conversation of the company: a salted
-- digest does not say whose values it holds, and a conversation may hold a
-- former number of the contact. The checks stay, so an erasure gives none back:
-- it only makes the next read of a conversation a new check. A row held by
-- someone else is on its way out (the sweep) and is skipped.
create function weft.forget_duplicate_digests() returns trigger
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    update weft.duplicate_checks d
       set contact_id = null, keys_digest = null, conversation_digest = null
     where d.id in (
       select o.id from weft.duplicate_checks o
        where o.company_id = new.company_id
          and (o.contact_id = new.id or o.conversation_digest is not null)
          for update skip locked
     );
    return null;
  end
  $$;

revoke all on function weft.forget_duplicate_digests() from public;

create trigger forget_duplicate_digests after update of erased_at on weft.contacts
  for each row when (old.erased_at is null and new.erased_at is not null)
  execute function weft.forget_duplicate_digests();

-- The contacts that hold one of these keys, as p_viewer may learn of them: the
-- rows of weft.contact_duplicate_check() (0017), moved here unchanged so that a
-- conversation asks the same question. The caller spends the check first.
create function weft.duplicate_matches(
  p_viewer uuid,
  p_name_key text,
  p_email_key text,
  p_phone_key text
)
  returns table (
    seen boolean,
    contact_id uuid,
    name text,
    site_label text,
    assignee_display_name text,
    limited boolean
  )
  language sql
  stable
  set search_path = ''
  as $$
  with granted (hints) as (
    select weft.visible_fields(p_viewer, 'contact_duplicate', null, null, null)
  ), probe (kind, key) as (
    values ('name', p_name_key), ('email', p_email_key), ('phone', p_phone_key)
  ), matched as (
    select k.contact_id as found_id, k.kind as found_kind
      from probe p
      join weft.duplicate_keys k on k.kind = p.kind and k.key = p.key
     where p.key is not null
  ), judged as (
    select c.id as found_id, c.name as found_name, c.site_id as found_site,
           c.assignee as found_assignee, c.created_at as found_created,
           weft.visible_fields(p_viewer, 'contact', c.id, array[c.site_id], c.assignee) as visible,
           pg_catalog.array_agg(m.found_kind) as kinds
      from matched m
      join weft.contacts c on c.id = m.found_id
     where c.merged_into is null
     group by c.id
  )
  (select true, j.found_id,
          case when 'name' = any (j.visible) then j.found_name end,
          weft.site_name_for(p_viewer, j.found_site),
          weft.person_name_for(p_viewer, j.found_assignee),
          false
     from judged j
    where j.visible operator(pg_catalog.&&) j.kinds
    order by j.found_created, j.found_id
    limit 5)
  union all
  (select false, null::pg_catalog.uuid, null::pg_catalog.text,
          case when 'site' = any (g.hints) then
            (select s.name from weft.sites s where s.id = j.found_site) end,
          case when 'assignee' = any (g.hints) then
            (select u.name from weft_auth.users u where u.id = j.found_assignee) end,
          false
     from judged j cross join granted g
    where not (j.visible operator(pg_catalog.&&) j.kinds) and 'exists' = any (g.hints)
    order by j.found_created, j.found_id
    limit 1);
$$;

revoke all on function weft.duplicate_matches(uuid, text, text, text) from public;

-- As in 0017, with its answer in weft.duplicate_matches().
create or replace function weft.contact_duplicate_check(p_name text, p_email text, p_phone text)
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
    return query
      select * from weft.duplicate_matches(viewer, name_key, email_key, phone_key);
  end
  $$;

-- What a conversation without a contact adds to its answer for p_viewer: the
-- contact they do not see, or that the check waits. Nothing is asked or spent
-- when the notice could not be shown: a WhatsApp or mailbox conversation, no
-- key, no right to learn of such a contact, or no contact hidden from them.
create function weft.conversation_duplicate(p_viewer uuid, p_thread weft.conversation_threads)
  returns jsonb
  language plpgsql
  volatile
  set search_path = ''
  as $$
  declare
    name_key pg_catalog.text := weft.duplicate_name_key(p_thread.peer_name);
    email_key pg_catalog.text := weft.duplicate_email_key(p_thread.peer_address);
    phone_key pg_catalog.text := weft.duplicate_phone_key(p_thread.peer_phone);
  begin
    if p_thread.contact_id is not null or p_thread.wa_peer is not null
       or (name_key is null and email_key is null and phone_key is null)
       or exists (
         select from weft.mailboxes b
          where b.company_id = p_thread.company_id and b.channel_id = p_thread.channel_id
       )
       or ('exists' = any (weft.visible_fields(p_viewer, 'contact_duplicate', null, null, null))) is not true
       or exists (
         select from weft.person_bundles(p_viewer) b
          where b.resource = 'contact' and b.operation = 'read' and b.scope = 'all'
            and b.fields operator(pg_catalog.@>) weft.contact_all_fields()
       ) then
      return '{}';
    end if;
    if not weft.spend_duplicate_check(
      p_thread.company_id, p_viewer, null,
      pg_catalog.jsonb_build_array(name_key, email_key, phone_key)::pg_catalog.text
    ) then
      return '{"duplicateCheckLimited": true}';
    end if;
    return coalesce((
      select pg_catalog.jsonb_build_object('crossSiteDuplicate', pg_catalog.jsonb_build_object(
               'exists', true, 'siteName', d.site_label, 'assigneeName', d.assignee_display_name))
        from weft.duplicate_matches(p_viewer, name_key, email_key, phone_key) d
       where not d.seen
       limit 1
    ), '{}');
  end
  $$;

revoke all on function weft.conversation_duplicate(uuid, weft.conversation_threads) from public;

do $patch$
declare
  body text := pg_get_functiondef('weft.conversation_history(uuid)'::regprocedure);
  patch record;
begin
  for patch in select * from (values
    ($x$    select jsonb_build_object(
      'exists', true,
      'siteName', d.site_label,
      'assigneeName', d.assignee_display_name
    ) into dup_notice
    from weft.contact_duplicate_check(t.peer_name, t.peer_address, t.peer_phone) d
    where d.seen = false and not d.limited
    limit 1;$x$,
     '    dup_notice := weft.conversation_duplicate(viewer, t);'),
    ($x$    'crossSiteDuplicate', dup_notice
  );$x$,
     $x$    'crossSiteDuplicate', null
  ) || coalesce(dup_notice, '{}');$x$)
  ) as patches(needle, replacement) loop
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected definition of conversation_history';
    end if;
    body := replace(body, patch.needle, patch.replacement);
  end loop;
  execute body;
end $patch$;
