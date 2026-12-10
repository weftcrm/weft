-- SPDX-License-Identifier: AGPL-3.0-only
-- Companies: the tenant root. Every business row belongs to one company, and its
-- company_id points here. v1 holds exactly one company per database.

create table weft.companies (
  id uuid not null default gen_random_uuid() primary key,
  name text not null,
  created_at timestamptz not null default now(),
  constraint companies_name_not_blank check (btrim(name) <> '')
);

-- v1 enforces one company: every row has the same index key, so a second row
-- is a unique violation, whatever its id and whoever inserts it.
create unique index companies_one_company on weft.companies ((true));

-- Row-level security, forced so that it binds the table owner too. A transaction
-- sees and writes only the company named by its context.
alter table weft.companies enable row level security;
alter table weft.companies force row level security;

create policy companies_tenant on weft.companies
  using (id = weft.current_company_id())
  with check (id = weft.current_company_id());

grant select, insert on weft.companies to weft_runtime;
grant update (name) on weft.companies to weft_runtime;
grant select on weft.companies to weft_jobs;
