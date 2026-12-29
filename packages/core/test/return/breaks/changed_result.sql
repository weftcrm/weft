-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: the function gives other columns.
drop function weft.delivery_days();
create function weft.delivery_days() returns table(lead_days integer, enabled boolean)
language sql stable security definer set search_path='' as $$ select 30, true $$;
revoke all on function weft.delivery_days() from public;
grant execute on function weft.delivery_days() to weft_business;
