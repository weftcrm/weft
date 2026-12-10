-- SPDX-License-Identifier: AGPL-3.0-only
-- Sites: the places a company works from (for example Milano and Torino).
--
-- Like every business table: company_id is required, (company_id, id) is unique
-- so that child tables can reference a site with a composite foreign key
-- (company_id, site_id), and row-level security is enabled and forced.

create table weft.sites (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  name text not null,
  created_at timestamptz not null default now(),
  constraint sites_company_id_id_key unique (company_id, id),
  constraint sites_name_not_blank check (btrim(name) <> '')
);

alter table weft.sites enable row level security;
alter table weft.sites force row level security;

create policy sites_tenant on weft.sites
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

grant select, insert on weft.sites to weft_runtime;
grant update (name) on weft.sites to weft_runtime;
grant select on weft.sites to weft_jobs;
