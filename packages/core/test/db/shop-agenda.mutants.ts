// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the Agenda of a shop (0155): one for each guard.
// MUTANT_SUITE=shop-agenda scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const open = "weft.agenda_shop_open(uuid,uuid)";
const people = "weft.agenda_people(uuid,uuid)";
const day = "weft.agenda_for(date,uuid,uuid)";
const late = "weft.agenda_overdue(uuid)";
const marks = "weft.agenda_days(date,date,boolean,uuid)";
const visits = "weft.after_sales_day(date,uuid)";

const SHOPS = "offers the shops where the person reads the activities, by name";
const REFUSED = "refuses every read of a shop that the person cannot open, and names nothing";
const EVERYBODY = "shows the work of everybody in the shop with the name of each one";
const LATE = "counts the late tasks of the shop, and keeps the work of who left the company";
const NEVER = "never shows more than the person can read today";
const VISITS = "shows the visits of the shop that the person may open";
const TODAY = "opens on the day of the shop";
const PAGES = "reads a shop with 20 colleagues and 500 appointments in one day";

export const SHOP_AGENDA_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  site: mutant(SHOPS, "the other shop", open, "and s.id=any(weft.person_sites(p_person))", ""),
  right: mutant(SHOPS, "no right on the activities", open, "cardinality(r.scopes)>0 and", ""),
  refused: mutant(
    REFUSED,
    "day refused",
    people,
    "if weft.agenda_shop_open(p_person,p_site) is not true then",
    "if false then",
  ),
  refusedVisits: mutant(
    REFUSED,
    "visits refused",
    visits,
    "perform weft.agenda_people(viewer,p_site);",
    "",
  ),
  own: mutant(
    EVERYBODY,
    "only their own",
    people,
    "return array[p_person];",
    "return array(select u.id from weft_auth.users u);",
  ),
  dayShop: mutant(
    EVERYBODY,
    "one shop",
    day,
    "and (p_site is null or c.site_id=p_site)\n             and weft",
    "and weft",
  ),
  marksShop: mutant(EVERYBODY, "one shop", marks, "and (p_site is null or c.site_id = p_site)", ""),
  lateShop: mutant(LATE, "one shop", late, "and (p_site is null or c.site_id = p_site)", ""),
  about: mutant(
    NEVER,
    "about another person",
    day,
    "then true else weft.activity_origin_visible(person,t.a) end",
    "then true else true end",
  ),
  restricted: mutant(
    NEVER,
    "restricted",
    day,
    "and rs.record_id=a.id and rs.restricted)\n             and (after_time",
    "and rs.record_id=a.id and false)\n             and (after_time",
  ),
  visitsShop: mutant(VISITS, "one shop", visits, "else a.site_id=p_site end", "else true end"),
  visitsOwn: mutant(VISITS, "only their own", visits, "then a.assignee=viewer", "then true"),
  marksVisitsShop: mutant(
    VISITS,
    "one shop",
    marks,
    "else v.site_id = p_site end",
    "else true end",
  ),
  marksVisitsOwn: mutant(VISITS, "only their own", marks, "then v.assignee = person", "then true"),
  today: mutant(
    TODAY,
    "day of the shop",
    day,
    "weft.agenda_shop_today(company,person,p_site)",
    "weft.agenda_shop_today(company,person,null)",
  ),
  todayLate: mutant(
    TODAY,
    "late in the shop",
    late,
    "weft.agenda_shop_today(company, person, p_site)",
    "weft.agenda_shop_today(company, person, null)",
  ),
  next: mutant(
    PAGES,
    "next page",
    day,
    "a.id=p_after and (a.assignee=any(people)",
    "a.id=p_after and (a.assignee=person",
  ),
};
