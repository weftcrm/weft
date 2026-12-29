-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: the previous program calls this function
-- under its old name. The comparison of the catalogs has to find it before anything starts.
alter function weft.latest_ping() rename to newest_ping;
