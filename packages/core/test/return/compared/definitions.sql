-- SPDX-License-Identifier: AGPL-3.0-only
-- Used only by the return rehearsal: what the previous program relies on without naming it. Weft
-- has no type and no view of its own yet, so breaks.ts makes one of each first.
alter table weft.contacts alter column created_at set default clock_timestamp();
alter table weft.contacts disable trigger contacts_duplicate_keys;
alter policy contacts_tenant on weft.contacts using (true);
alter table weft.notes no force row level security;
create or replace view weft.rehearsal_view as select 2 as n;
alter type weft.rehearsal_mood add value 'bad';
