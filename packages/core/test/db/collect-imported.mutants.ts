// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the payments on imported orders: one for each guard.
// MUTANT_SUITE=collect-imported scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const entry = "weft.payment_entry(jsonb,date,text[])";
const today = "weft.payment_today(uuid)";
const collector = "weft.payment_collector(uuid,uuid)";
const claim = "weft.claim_historic_payment(uuid,uuid,uuid,jsonb)";
const post = "weft.post_historic_payment(uuid,uuid,uuid,jsonb)";
const view = "weft.payment_view(uuid)";

const ALL = "collects an order with nothing paid, in two payments, up to its total";
const ONCE = "makes one movement of one request, also when two calls carry it";
const WAITS = "lets a request wait while another call carries it, and posts only a claimed one";
const TWO = "does not let two people at once exceed the balance";
const UNDO = "undoes a payment with a reversal that names it and says why";
const WRONG = "refuses a reversal without a reason, or of what is not a payment of this order";
const VALUES = "takes only closed values, a whole amount, a confirmation and a day until today";
const QUOTE = "asks for means and day on a quote of Weft too";
const REVISIONS = "keeps one balance on the first revision, whichever revision is open";
const SHARED = "closes payments on two orders that share the total of one quote";
const SHOP = "answers a seller of another shop as for an order that does not exist";
const RIGHTS = "needs the right to change both the contact and the quotes, and Sales on";
const TRACE = "records the payment on the buyer, without the amount, and exports means and day";
const NAMED = "keeps the buyer of an order when somebody corrects the name of the contact";

export const COLLECT_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  means: mutant(
    VALUES,
    "means",
    entry,
    "data->>'means' in ('cash','card','transfer','cheque','financing')",
    "data->>'means' is not null",
  ),
  keys: mutant(VALUES, "note", entry, "='{}'::jsonb", " is not null"),
  since: mutant(VALUES, "before 2020", entry, "'2020-01-01'", "'2000-01-01'"),
  until: mutant(VALUES, "tomorrow", entry, "and today;", "and today+1;"),
  zone: mutant(VALUES, "today in the shop", today, "coalesce(s.time_zone,t.time_zone)", "'UTC'"),
  amount: mutant(VALUES, "amount", post, "'^[1-9][0-9]{0,29}$'", "'^-?[0-9]{1,30}$'"),
  kinds: mutant(VALUES, "plan", post, "op in ('receipt','reversal') and", "'count'<>'' and"),
  confirmed: mutant(VALUES, "confirmed", post, "and data->'confirmed'='true'::jsonb", ""),
  quoteEntry: mutant(
    QUOTE,
    "quote means",
    "weft.post_payment(uuid,uuid,uuid,jsonb)",
    "weft.payment_entry(data,(snapshot->>'today')::date,'{account}') is not true",
    "false",
  ),
  balance: mutant(ALL, "above", post, "room := (snapshot->>'total')::numeric-net", "room := 99999"),
  lock: mutant(TWO, "second", post, "  perform weft.lock_team(tenant);\n", ""),
  left: mutant(
    UNDO,
    "above what is left of it",
    post,
    "e.amount-coalesce(",
    "e.amount-0*coalesce(",
  ),
  payment: mutant(
    UNDO,
    "above the payment",
    post,
    "least(net-coalesce(held.amount,0),e.amount-",
    "least(net-coalesce(held.amount,0),net+e.amount-",
  ),
  received: mutant(
    UNDO,
    "above everything received",
    post,
    "least(net-coalesce(held.amount,0),",
    "least(99999,",
  ),
  reason: mutant(
    WRONG,
    "free reason",
    post,
    "data->>'reason' in ('mistake','refund','uncleared')",
    "data->>'reason' is not null",
  ),
  receipts: mutant(WRONG, "voided", post, "and e.kind='receipt'", ""),
  lineage: mutant(WRONG, "other order", post, "and e.lineage=root", ""),
  stale: mutant(
    REVISIONS,
    "stale",
    post,
    "data->>'revision' is distinct from snapshot->>'latest'",
    "false",
  ),
  root: mutant(
    REVISIONS,
    "carried once",
    post,
    "person,root,",
    "person,(snapshot->>'latest')::uuid,",
  ),
  unclaimed: mutant(WAITS, "unclaimed", post, "and payment_request=request", ""),
  pending: mutant(WAITS, "pending", claim, "and payment_request=request)", "and false)"),
  sameData: mutant(ONCE, "other amount", claim, "and prior.input=data", ""),
  samePerson: mutant(ONCE, "other person", claim, "prior.actor=person and", ""),
  sameOrder: mutant(ONCE, "other order", claim, "and prior.lineage::text=snapshot->>'lineage'", ""),
  shared: mutant(SHARED, "shared", view, "cardinality(shared)<2", "true"),
  closed: mutant(SHARED, "closed", post, "(snapshot->>'editable')::boolean and", ""),
  hidden: mutant(SHOP, "direct", claim, "(snapshot->>'historical')::boolean is not true", "false"),
  contact: mutant(
    RIGHTS,
    "without contact",
    collector,
    "weft.after_access_rights($1,c,case when not p.quoted then $2 end,true,c.site_id)",
    "true",
  ),
  quotes: mutant(
    RIGHTS,
    "without quote",
    collector,
    "and weft.grant_covers($1,'quote','update','{lines}',$2,array[c.site_id],c.assignee)",
    "",
  ),
  sales: mutant(RIGHTS, "Sales off", collector, "and weft.quote_sales_on()", ""),
  total: mutant(
    RIGHTS,
    "no total",
    collector,
    "r.payload#>>'{document,money,payableMinor}' is not null",
    "true",
  ),
  buyer: mutant(TRACE, "buyer", collector, "p.buyer desc,", ""),
  kept: mutant(
    NAMED,
    "corrected",
    "weft.sales_buyer(weft.sales_revisions,uuid,text)",
    "then 1",
    "then 0",
  ),
  keptOrder: mutant(
    NAMED,
    "another order",
    "weft.sales_buyer_kept()",
    "and lower(btrim(old.name))=lower(btrim(r.payload#>>'{document,contact}'))",
    "",
  ),
  keptNumber: mutant(
    NAMED,
    "another order",
    "weft.sales_buyer(weft.sales_revisions,uuid,text)",
    " and x.chain_key=r.chain_key",
    "",
  ),
  keptAfter: mutant(
    NAMED,
    "has the name",
    "weft.sales_buyer(weft.sales_revisions,uuid,text)",
    "then 2",
    "then 1",
  ),
  export: mutant(
    TRACE,
    "export",
    "weft.person_request(uuid,text)",
    "'means',e.input->'means'",
    "'means',null",
  ),
};
