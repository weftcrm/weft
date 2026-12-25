// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the address suggestions (0164): one for each guard.
// MUTANT_SUITE=address scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const ticket = "weft.address_ticket(text,uuid,uuid,boolean)";
const key = "weft.address_key()";
const writer = "weft.address_writer(uuid,uuid)";
const view = "weft.address_view(text)";
const change = "weft.address_switch(uuid,text)";
const problem = "weft.address_problem(uuid,text)";

const ON = "asks only after the owner accepts, for the key and the text that they accepted";
const OWNER = "lets only the owner switch it, and only the owner read how it goes";
const WHO = "answers only a person who may write that address";
const OFF = "does nothing while the plugin is off";
const LIMITS = "counts each request, and stops for the address, the minute, the day and the month";
const ONCE = "lets no two requests at once pass the last one of the month";
const TOLD = "tells the owner of a refused key and a finished quota, and forgets it when it works";

export const ADDRESS_MUTANTS: Record<string, RecordMutant> = {
  notice: mutant(ON, "another notice", ticket, " and x.notice=p_notice", ""),
  formNotice: mutant(ON, "the form asks nothing", view, " and x.notice=p_notice", ""),
  key: mutant(ON, "another key", ticket, " and x.id=k.id", ""),
  inUse: mutant(
    ON,
    "only the key in use",
    change,
    "if (k.id=p_reference) is not true then return false; end if;",
    "",
  ),
  forgotten: mutant(
    ON,
    "no request stays",
    change,
    "delete from weft.address_calls where company_id=company;",
    "",
  ),
  owner: mutant(
    OWNER,
    "a seller",
    change,
    "weft.connector_owner()",
    "weft.require_web_credential()",
  ),
  read: mutant(
    OWNER,
    "what a seller reads",
    view,
    "case when weft.sales_owner(viewer) then",
    "case when true then",
  ),
  writer: mutant(
    WHO,
    "a contact of another shop",
    ticket,
    "if not weft.address_writer(viewer,p_contact) then",
    "if false then",
  ),
  contact: mutant(
    WHO,
    "a contact of another shop",
    writer,
    "'address'=any(weft.contact_details_open(p_person,c))",
    "true",
  ),
  created: mutant(
    WHO,
    "without the address",
    writer,
    "where weft.grant_covers(p_person,'contact','create','{name,address}',null,array[s.id],p_person)",
    "",
  ),
  enabled: mutant(OFF, "disabled", key, " and p.state='enabled'", ""),
  section: mutant(
    OFF,
    "no section",
    view,
    "p.manifest->>'publisher'='weft' and p.state='enabled'",
    "p.manifest->>'publisher'='weft'",
  ),
  search: mutant(LIMITS, "a choice needs a search", ticket, " or p_choice and mine.searches=0", ""),
  address: mutant(LIMITS, "twelve for one address", ticket, "mine.searches>=12", "false"),
  choice: mutant(LIMITS, "one choice", ticket, "mine.choices>0 or ", ""),
  minute: mutant(LIMITS, "thirty a minute", ticket, "mine.lately>=30", "false"),
  person: mutant(LIMITS, "another person goes on", ticket, " and c.person=viewer", ""),
  day: mutant(LIMITS, "three hundred a day", ticket, "mine.today>=300", "false"),
  kept: mutant(
    LIMITS,
    "the next day",
    ticket,
    "delete from weft.address_calls c where c.company_id=company and c.called_at<clock_timestamp()-interval '1 day';",
    "",
  ),
  month: mutant(LIMITS, "nine thousand a month", ticket, "used>=9000", "false"),
  months: mutant(
    LIMITS,
    "one month stays",
    ticket,
    "delete from weft.address_months m where m.company_id=company and m.month<this;",
    "",
  ),
  queue: mutant(ONCE, "five were left", ticket, " for update", ""),
  told: mutant(
    TOLD,
    "the owner reads it",
    problem,
    "where company_id",
    "where false and company_id",
  ),
  works: mutant(
    TOLD,
    "it works again",
    ticket,
    "troubled:=s.problem is not null;",
    "troubled:=false;",
  ),
};
