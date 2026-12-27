// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the list of orders that are still to be paid: one for each guard.
// MUTANT_SUITE=receivables scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const list = "weft.receivables(uuid,jsonb)";
const due = "weft.payment_due(uuid)";
const date = "weft.plan_date(jsonb)";

const EQUAL = "lists each balance once, with the figures of its order page";
const RIGHTS = "shows only the orders that the person can open, and says that some may be missing";
const ALIKE =
  "resolves the rights once for the orders that are alike, and never mixes two that differ";
const NAMED = "names the buyer of an imported order also after a correction of the contact";
const SHOPS = "filters by shop, and counts only what it shows";
const GONE = "leaves out a paid order, and takes it back after a reversal";
const SHARED = "shows two orders of one quote as one row that takes no payment";
const DATES = "moves the date with the money: the oldest instalment first, and back on a reversal";
const MONTHS = "keeps the day of the first instalment, or the last one of a shorter month";
const ORDER = "puts the oldest date first, then the orders without a date, 50 at a time";
const LATE = "is late only after the agreed day in the shop, and never without one";
const PLAN = "takes a plan only with a date, or with the word that there is none yet";
const IMPORT = "imports the date of a plan, and refuses one that is not a day";

export const RECEIVABLE_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  native: mutant(EQUAL, "Weft order", list, "b.total>n.net", "b.total>n.net and b.imported"),
  revision: mutant(EQUAL, "rows", list, "desc,m.revision desc,m.id) m", "desc,m.revision,m.id) m"),
  buyer: mutant(
    NAMED,
    "corrected",
    list,
    "max(weft.sales_buyer(d,o.id,o.name))",
    "max((lower(btrim(o.name))=lower(btrim(d.payload#>>'{document,contact}')))::integer)",
  ),
  paid: mutant(GONE, "paid", list, "b.total>n.net", "b.total>=n.net"),
  nativeRight: mutant(RIGHTS, "native", list, "(c.merged_into is null and weft", "(true or weft"),
  importedRight: mutant(
    RIGHTS,
    "imported",
    list,
    "exists(select from weft.sales_history(k.id,null))",
    "true",
  ),
  everyRevision: mutant(
    RIGHTS,
    "earlier revision",
    list,
    "bool_and(r.opens))\n  ), chosen",
    "bool_or(r.opens))\n  ), chosen",
  ),
  site: mutant(ALIKE, "site", list, "row(c.site_id,c.assignee", "row(c.assignee"),
  own: mutant(ALIKE, "own", list, "c.assignee is not distinct from person,c.merged", "c.merged"),
  restricted: mutant(
    ALIKE,
    "restricted",
    list,
    "row(r.look,r.restricted,r.live)",
    "row(r.look,r.live)",
  ),
  ended: mutant(
    ALIKE,
    "ended",
    list,
    "row(r.look,r.restricted,r.live)",
    "row(r.look,r.restricted)",
  ),
  purpose: mutant(ALIKE, "purpose", list, "row(m.purpose,g.id,", "row(g.id,"),
  share: mutant(ALIKE, "share", list, "row(n.look,g.id)", "row(n.look)"),
  merged: mutant(ALIKE, "merged", list, "c.merged_into is null,g.id)", "g.id)"),
  partialRight: mutant(
    RIGHTS,
    "partial seller",
    list,
    "null,null,null) is not true",
    "null,null,null) is null",
  ),
  partialReview: mutant(RIGHTS, "partial review", list, "s.restricted and", "false and"),
  shop: mutant(SHOPS, "rows of the shop", list, "shop is null or shop=any(r.sites)", "true"),
  shared: mutant(SHARED, "shared", list, "s.numbers[2] is not null", "false"),
  covered: mutant(
    DATES,
    "first covered",
    due,
    "div(greatest(paid.net,0),div(p.amount,p.count))",
    "0",
  ),
  oldest: mutant(
    DATES,
    "part of the first",
    due,
    "div(greatest(paid.net,0),div(p.amount,p.count))",
    "ceil(greatest(paid.net,0)/div(p.amount,p.count))",
  ),
  reversal: mutant(DATES, "reopened", due, "then -e.amount", "then 0"),
  after: mutant(
    DATES,
    "money before the plan",
    due,
    "(e.recorded_at,e.id)>(p.recorded_at,p.id)",
    "true",
  ),
  latestPlan: mutant(DATES, "new plan", due, "e.recorded_at desc,e.id desc", "e.recorded_at,e.id"),
  lastPart: mutant(DATES, "last instalment", due, ",p.count-1)", ",p.count)"),
  months: mutant(MONTHS, "short month", due, "make_interval(months=>", "make_interval(days=>30*"),
  dated: mutant(
    ORDER,
    "all",
    list,
    "order by coalesce(c.due,'infinity')",
    "order by coalesce(c.due,'-infinity')",
  ),
  page: mutant(
    ORDER,
    "all",
    list,
    "c.day,c.root limit 51\n  ), doubt",
    "c.day,c.root limit 50\n  ), doubt",
  ),
  cursor: mutant(ORDER, "each once", list, "after->>'root' is null", "true"),
  late: mutant(LATE, "today", list, "p.due<weft", "p.due<=weft"),
  zone: mutant(
    LATE,
    "today",
    list,
    "weft.payment_today(p.contact)",
    "(now() at time zone 'UTC')::date",
  ),
  answer: mutant(
    PLAN,
    "no answer",
    "weft.post_payment(uuid,uuid,uuid,jsonb)",
    "weft.plan_date(data->'firstDue') and",
    "",
  ),
  range: mutant(PLAN, "far", date, "'2099-12-31'", "'9999-12-31'"),
  shape: mutant(PLAN, "shape", date, "'^[0-9]{4}-[0-9]{2}-[0-9]{2}$'", "'.'"),
  import: mutant(
    IMPORT,
    "no day",
    "weft.import_payment(uuid,bytea,text,text,text,jsonb)",
    "weft.plan_date(data->'firstDue')",
    "true",
  ),
  importKind: mutant(
    IMPORT,
    "receipt",
    "weft.import_payment(uuid,bytea,text,text,text,jsonb)",
    "(op='plan' and weft.plan_date",
    "(weft.plan_date",
  ),
};
