-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: new orders still read this column.
alter table weft.companies drop column delivery_days;
