-- SPDX-License-Identifier: AGPL-3.0-only
-- The list of the alerts checks the access to one thread for each unread alert of the viewer.
-- In one query PostgreSQL could check every thread again for each alert, when it had no
-- statistics yet, and a list took many seconds. A materialized part comes first in any plan.
create or replace function weft.conversation_alerts_list()
returns table(id uuid, thread_id uuid, unread_count integer, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.conversations_enabled() then return; end if;
  return query
    with unread as materialized (
      select a.id, a.thread_id, a.unread_count, a.created_at, t as thread
      from weft.conversation_alerts a
      join weft.conversation_threads t on t.company_id = tenant and t.id = a.thread_id
      where a.company_id = tenant
        and a.recipient_id = viewer
        and a.read_at is null
    )
    select u.id, u.thread_id, u.unread_count, u.created_at
    from unread u
    where weft.conversation_thread_visible(viewer, u.thread)
    order by u.created_at desc, u.id;
end $$;
