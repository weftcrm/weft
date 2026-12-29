-- SPDX-License-Identifier: AGPL-3.0-only
-- Used only by the return rehearsal: what most migrations add. Nobody has to declare any of it.
create index contacts_by_source on weft.contacts (company_id, source);
alter table weft.contacts add column source_note text check (char_length(source_note) <= 200);
create index contacts_by_source_note on weft.contacts (company_id, source_note, created_at desc);
create table weft.source_statistics (
  company_id uuid not null,
  source text not null,
  counted bigint generated always as identity,
  people integer not null check (people >= 0),
  primary key (company_id, source)
);
create unique index source_statistics_counted on weft.source_statistics (counted) where people > 0;
alter table weft.source_statistics enable row level security;
alter table weft.source_statistics force row level security;
create function weft.source_label(p_source text) returns text
language sql immutable set search_path = '' as $$ select pg_catalog.initcap(p_source) $$;
revoke all on function weft.source_label(text) from public;
insert into weft_meta.contact_sources (source, position)
  select 'fair', max(position) + 1 from weft_meta.contact_sources;
