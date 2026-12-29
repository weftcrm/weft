-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: the keys of the duplicates are made again,
-- as after a change to how they are written. The table is emptied, and then the migration forgets
-- to name the company, so row-level security shows it no contact. No row counts as changed.
truncate weft.duplicate_keys;
select weft.refresh_duplicate_keys(company_id, id) from weft.contacts where merged_into is null;
