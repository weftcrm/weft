-- SPDX-License-Identifier: AGPL-3.0-only
-- Grants for the appearance functions of 0029, and the move of the stored
-- colour keys of the status badges. 0029 grants nothing: a process built for
-- S24 checks, on every new connection, that it holds only the grants it
-- already lists, and it draws the badges with the keys grey and orange. Apply
-- this file only after the S24 app and worker have been replaced.

-- The business role reads the appearance of the proved person, saves their
-- own mode and shortcut switch, and applies a company theme inside an
-- admitted call, which only a bundle that updates the theme may do.
grant execute on function weft.appearance_for() to weft_business;
grant execute on function weft.person_appearance_set(text, boolean) to weft_business;
grant execute on function weft.company_theme_set(uuid, uuid, text, text, text, text, integer)
  to weft_business;

-- The badges' palette of DESIGN.md: gray, blue, indigo, violet, teal, green,
-- amber, red. The stored grey becomes gray and orange becomes amber, in every
-- company and in the ready statuses, before the old keys are removed. The
-- policy of the statuses is not forced for this move alone.
alter table weft.contact_statuses no force row level security;
update weft.contact_statuses set colour = 'gray' where colour = 'grey';
update weft.contact_statuses set colour = 'amber' where colour = 'orange';
alter table weft.contact_statuses force row level security;
update weft_meta.ready_contact_statuses set colour = 'gray' where colour = 'grey';
update weft_meta.ready_contact_statuses set colour = 'amber' where colour = 'orange';
delete from weft_meta.contact_status_colours where colour in ('grey', 'orange');
update weft_meta.contact_status_colours set position = position + 100;
update weft_meta.contact_status_colours c
   set position = o.position
  from (values ('gray', 1), ('blue', 2), ('indigo', 3), ('violet', 4), ('teal', 5),
               ('green', 6), ('amber', 7), ('red', 8)) as o (colour, position)
 where c.colour = o.colour;
