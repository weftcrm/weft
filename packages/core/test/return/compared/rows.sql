-- SPDX-License-Identifier: AGPL-3.0-only
-- Used only by the return rehearsal: ways to rewrite rows that leave the catalog as it was.

-- As many rows as before, and here even the same ones.
alter table weft.duplicate_keys no force row level security;
create temporary table kept as table weft.duplicate_keys;
truncate weft.duplicate_keys;
insert into weft.duplicate_keys select * from kept;
alter table weft.duplicate_keys force row level security;

-- The type stays, the values do not.
alter table weft.notes alter column body type text using upper(body);

-- With the triggers off, the ones that watch included.
alter table weft.contacts no force row level security;
alter table weft.contacts disable trigger user;
update weft.contacts set source = 'other' where kind = 'company';
alter table weft.contacts enable trigger user;
alter table weft.contacts force row level security;

-- These find nothing here. An installation can have some.
update weft.deals set title = upper(title);
insert into weft.outbox (company_id, kind, payload)
  select id, 'core.fair', '{}' from weft.companies where false;
