-- SPDX-License-Identifier: AGPL-3.0-only
-- MCP exposes the official plugin only. A replacement capability binding
-- alone does not mean this company enabled Vendite.
create function weft.assistant_sales_enabled() returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_full_person();
  return exists (
    select from weft.plugins p where p.company_id = weft.require_company()
      and p.plugin_id = 'com.weft.vendite' and p.manifest->>'publisher' = 'weft'
      and p.state = 'enabled'
  );
end $$;
revoke all on function weft.assistant_sales_enabled() from public;
grant execute on function weft.assistant_sales_enabled() to weft_assistant;

-- Reuse the print history reader's site and field checks without fetching
-- the document, creating a print or issuing a download capability.
create function weft.assistant_quote_page(p_quote uuid) returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  return (weft.quote_print_quote(weft.require_full_person(), p_quote)).id;
exception when sqlstate 'P0002' then
  return null;
end $$;
revoke all on function weft.assistant_quote_page(uuid) from public;
grant execute on function weft.assistant_quote_page(uuid) to weft_assistant;

create or replace function weft.quote_create(
  p_call uuid, p_id uuid, p_contact uuid, p_deal uuid, p_title text, p_discount integer
) returns text[]
language plpgsql security definer set search_path = '' as $$
begin
  if (weft.current_proof()).credential is distinct from 'web' and p_discount is distinct from 0 then
    raise exception 'assistant_excluded' using errcode = '42501';
  end if;
  return weft.quote_create_base($1, $2, $3, $4, $5, $6);
end $$;

-- A priced line also inherits the document discount. Check the draft
-- after the writer has authorized and locked it, before returning the
-- receipt. Raising here rolls back the line and its effect together.
create or replace function weft.quote_line_add(
  p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text,
  p_quantity integer, p_category text, p_discount integer
) returns text[]
language plpgsql security definer set search_path = '' as $$
declare
  delegated boolean := (weft.current_proof()).credential is distinct from 'web';
  kept text[];
begin
  if delegated and p_discount is distinct from 0 then
    raise exception 'assistant_excluded' using errcode = '42501';
  end if;
  kept := weft.quote_line_add_base($1, $2, $3, $4, $5, $6, $7, $8, $9);
  if delegated and p_price is not null and exists (
    select from weft.quotes where id = p_quote and discount_bps <> 0
  ) then
    raise exception 'assistant_excluded' using errcode = '42501', detail = 'discount_web_only';
  end if;
  return kept;
end $$;
