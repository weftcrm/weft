-- SPDX-License-Identifier: AGPL-3.0-only
-- An import that ends measures the tables it filled. Until PostgreSQL has statistics it can
-- choose a plan that reads a page in many seconds, and autovacuum may come minutes later.
create or replace function weft.import_session_close(p_id uuid, p_token_hash bytea, p_state text)
  returns timestamptz
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.import_require_owner();
    sess weft.import_sessions%rowtype;
    ended timestamptz;
  begin
    if p_state not in ('completed', 'aborted') then
      raise exception 'invalid import session close state' using errcode = '22023';
    end if;
    select s.* into sess
      from weft.import_sessions s
     where s.company_id = company and s.id = p_id
     for update;
    if sess.id is null or sess.token_hash is distinct from p_token_hash then
      raise exception 'import_session_refused' using errcode = '42501';
    end if;
    if sess.state <> 'open' then
      raise exception 'import_session_closed' using errcode = '42501';
    end if;
    update weft.import_sessions
       set state = p_state, closed_at = now(), closed_by = person
     where company_id = company and id = p_id
    returning closed_at into ended;
    -- An aborted import keeps the rows it wrote, so it is measured too. A table that another
    -- process is measuring, cleaning or indexing at this moment is left to that process.
    execute (
      select 'analyze (skip_locked) '
             || pg_catalog.string_agg(c.oid::pg_catalog.regclass::text, ', ' order by c.oid)
        from pg_catalog.pg_class c
       where c.relnamespace in ('weft'::pg_catalog.regnamespace, 'weft_auth'::pg_catalog.regnamespace)
         and c.relkind = 'r'
    );
    return ended;
  end
  $$;
