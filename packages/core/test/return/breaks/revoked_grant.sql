-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: the web app loses a function it calls.
revoke execute on function weft.delivery_days() from weft_business;
