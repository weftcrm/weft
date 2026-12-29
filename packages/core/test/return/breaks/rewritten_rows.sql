-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: the migration changes what was written and
-- leaves the schema as it was.
alter table weft.contacts no force row level security;
update weft.contacts set source = 'other' where kind = 'company';
alter table weft.contacts force row level security;
