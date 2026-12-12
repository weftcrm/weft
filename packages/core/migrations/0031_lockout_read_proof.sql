-- SPDX-License-Identifier: AGPL-3.0-only
-- Prove the session before scanning the locks. A join can skip its other side
-- when the lock scan returns no candidates, so it cannot enforce this proof.
create or replace function weft.locked_accounts_for()
  returns table (id uuid, name text, email text, locked_until timestamptz)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid := weft.require_full_person();
  begin
    return query
    select u.id, u.name, u.email, l.locked_until
      from weft_auth.account_locks l
      join weft_auth.users u on u.id = l.user_id
     where l.locked_until > pg_catalog.clock_timestamp()
       and weft.grant_covers(
         viewer, 'user', 'read', '{name,email,lock}', u.id, weft.person_sites(u.id), u.id
       )
     order by l.locked_until, u.id;
  end
  $$;
