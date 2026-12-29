-- SPDX-License-Identifier: AGPL-3.0-only
-- Reading a conversation without a contact no longer runs out the duplicate
-- checks of the person (0017: 30 in 10 minutes, unchanged).
--
-- - WhatsApp and mailbox conversations never show the notice of a contact at
--   another site, so reading one makes no check.
-- - For any other conversation, the same person and the same conversation, with
--   its name, address and number unchanged, is one check within the window. A
--   free answer is always to a question already paid for; a change is a new
--   check, also when it puts a former value back.
-- - Past the budget the conversation says so (duplicateCheckLimited), instead
--   of leaving the notice out.
-- - A check keeps nothing made from a name, an address or a number, not even a
--   digest: only which rows it compared, by their random ids and a count of
--   changes. So an erasure has nothing to look for here, and a row that stays
--   past the window tells nobody's data.
--
-- Only additions and function bodies: no constraint, column, grant, argument or
-- answer that exists changes, so a signed return approval covers this migration
-- and the previous program works on this database (it ignores the new key).

-- How many times the name, address or number of a conversation changed; null
-- when they never did. The trigger counts, whoever writes, the previous program
-- and an erasure included.
alter table weft.conversation_threads add column peer_revision integer;

create function weft.conversation_peer_changed() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    new.peer_revision := coalesce(old.peer_revision, 0) + 1;
    return new;
  end
  $$;

revoke all on function weft.conversation_peer_changed() from public;

create trigger conversation_peer_changed before update on weft.conversation_threads
  for each row when (
    old.peer_name is distinct from new.peer_name
    or old.peer_address is distinct from new.peer_address
    or old.peer_phone is distinct from new.peer_phone
  )
  execute function weft.conversation_peer_changed();

-- What a conversation paid for: its id and peer_revision. A column of its own,
-- with contact_id and keys_digest null: the row is one check like the others, so
-- there is one count and one sweep for all of them.
alter table weft.duplicate_checks add column conversation_revision text;

-- The digests of values that the pages of contacts left in the last minutes.
-- The checks stay counted.
alter table weft.duplicate_checks no force row level security;
update weft.duplicate_checks set contact_id = null, keys_digest = null where contact_id is not null;
alter table weft.duplicate_checks force row level security;

-- As in 0017, but a key that stays keeps its row, so the id of a row stands for
-- one value of one contact: a value that changes gets a new id, and the ids of
-- the others say nothing of it. The rows are locked first, as when each was
-- removed and made again, so two changes of one contact still take turns.
create or replace function weft.refresh_duplicate_keys(p_company uuid, p_contact uuid) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
    kinds pg_catalog.text[];
    keys pg_catalog.text[];
  begin
    if p_company is null or p_contact is null then
      return;
    end if;
    perform pg_catalog.set_config('weft.company_id', p_company::pg_catalog.text, true);
    perform from weft.duplicate_keys k
      where k.company_id = p_company and k.contact_id = p_contact for update;
    select pg_catalog.array_agg(x.kind), pg_catalog.array_agg(x.key) into kinds, keys
      from (
        select 'name' as kind, weft.duplicate_name_key(c.name) as key
          from weft.contacts c
         where c.company_id = p_company and c.id = p_contact and c.merged_into is null
        union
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
    delete from weft.duplicate_keys k
     where k.company_id = p_company and k.contact_id = p_contact
       and not exists (
         select from rows from (pg_catalog.unnest(kinds), pg_catalog.unnest(keys)) as w (kind, key)
          where w.kind = k.kind and w.key = k.key
       );
    insert into weft.duplicate_keys (company_id, contact_id, kind, key)
    select p_company, p_contact, w.kind, w.key
      from rows from (pg_catalog.unnest(kinds), pg_catalog.unnest(keys)) as w (kind, key)
        on conflict (company_id, kind, key, contact_id) do nothing;
    perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  end
  $$;

-- As in 0017, and p_keys without p_contact is the revision of a conversation:
-- free when the person paid for that same one within the window. p_keys names
-- rows, never values. The form passes neither, so each of its checks counts. A
-- row out of the window never counts, also while someone else holds it.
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
         and case when p_contact is null then d.conversation_revision = p_keys
             else d.contact_id = p_contact
               and d.keys_digest = weft.duplicate_keys_digest(d.id, p_keys) end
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
      (company_id, id, person, contact_id, keys_digest, conversation_revision)
    values (
      p_company, check_id, p_person,
      case when p_keys is not null then p_contact end,
      case when p_contact is not null then weft.duplicate_keys_digest(check_id, p_keys) end,
      case when p_contact is null then p_keys end
    );
    return true;
  end
  $$;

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
      p_thread.id::pg_catalog.text || ':' || coalesce(p_thread.peer_revision, 0)::pg_catalog.text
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

-- The page of a contact pays for the ids of the keys it compares, not for the
-- keys. A conversation asks the question above.
do $patch$
declare
  patch record;
  body text;
begin
  for patch in select * from (values
    ('weft.contact_duplicates_for(uuid)',
     $x$    mine_keys pg_catalog.text[];$x$,
     $x$    mine_keys pg_catalog.text[];
    mine_ids pg_catalog.uuid[];$x$),
    ('weft.contact_duplicates_for(uuid)',
     $x$           pg_catalog.array_agg(k.key order by k.kind, k.key)
      into mine_kinds, mine_keys$x$,
     $x$           pg_catalog.array_agg(k.key order by k.kind, k.key),
           pg_catalog.array_agg(k.id order by k.id)
      into mine_kinds, mine_keys, mine_ids$x$),
    ('weft.contact_duplicates_for(uuid)',
     $x$pg_catalog.to_jsonb(array[mine_kinds, mine_keys])::pg_catalog.text$x$,
     $x$pg_catalog.to_jsonb(mine_ids)::pg_catalog.text$x$),
    ('weft.conversation_history(uuid)',
     $x$    select jsonb_build_object(
      'exists', true,
      'siteName', d.site_label,
      'assigneeName', d.assignee_display_name
    ) into dup_notice
    from weft.contact_duplicate_check(t.peer_name, t.peer_address, t.peer_phone) d
    where d.seen = false and not d.limited
    limit 1;$x$,
     '    dup_notice := weft.conversation_duplicate(viewer, t);'),
    ('weft.conversation_history(uuid)',
     $x$    'crossSiteDuplicate', dup_notice
  );$x$,
     $x$    'crossSiteDuplicate', null
  ) || coalesce(dup_notice, '{}');$x$)
  ) as patches(target, needle, replacement) loop
    body := pg_get_functiondef(patch.target::regprocedure);
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected definition of %', patch.target;
    end if;
    execute replace(body, patch.needle, patch.replacement);
  end loop;
end $patch$;
