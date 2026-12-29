-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: people are still accepted, new companies
-- are not. The rows that are already there stay, so the update itself succeeds.
alter table weft.contacts add constraint only_people check (kind <> 'company') not valid;
