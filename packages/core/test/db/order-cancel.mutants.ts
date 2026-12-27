// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the cancellation of an order. See record-permission.mutants.ts for the rules.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const cancel = "weft.order_cancel(uuid,uuid,text,text)";
const state = "weft.order_cancel_state(uuid,weft.quotes)";
const refunds = "weft.refunds_due(uuid,jsonb)";

const WHO = "lets the seller, the person responsible and the owner cancel, and nobody else";
const NONE = "cancels nothing without an order, or while Sales is off";
const MONEY =
  "leaves the money to a person: the rest to give back stays in sight until it is recorded";
const STOPS = "stops the deliveries and the visits that were not done, and leaves the ticket open";
const DELIVERED = "refuses an order that was delivered, also in part, and gives the case";
const STALE = "refuses a page that is no longer true: money, a revision, a delivery";
const BEHIND = "refuses a page when only what is behind its figures changed";
const PAGES = "turns the pages of the orders to give back, the oldest first, and names their shops";
const ONCE = "cancels once for a double click, for two people and for the page left open";
const AFTER = "takes no revision and no new case after the cancellation";
const SAYS = "says it in the list, in the history and in the export of the person";

export const ORDER_CANCEL_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  right: mutant(
    WHO,
    "no button",
    "weft.order_cancel_view(uuid)",
    "or not weft.quote_accept_allowed(p_quote)",
    "",
  ),
  order: mutant(NONE, "a draft", cancel, "if latest.id is null then", "if false then"),
  sales: mutant(NONE, "off", cancel, "if not weft.order_sales_on() then", "if false then"),
  collect: mutant(
    MONEY,
    "to collect",
    "weft.receivables(uuid,jsonb)",
    "x.company_id=tenant and x.quote_id=q.id",
    "false",
  ),
  total: mutant(
    MONEY,
    "to pay",
    "weft.payment_view(uuid)",
    "current_quote.status='cancelled' or weft.order_cancelled(current_quote.id)",
    "current_quote.status='cancelled'",
  ),
  shop: mutant(
    MONEY,
    "another shop",
    refunds,
    "l.id,array[c.site_id],c.assignee) is not true",
    "l.id,array[c.site_id],c.assignee) is null",
  ),
  filter: mutant(
    MONEY,
    "the shop of the filter",
    refunds,
    "shop is null or r.site_id=shop",
    "true",
  ),
  returned: mutant(MONEY, "all given back", refunds, "n.net>0", "n.net>=0"),
  delivery: mutant(STOPS, "a delivery", cancel, "('open','assigned','scheduled')", "('open')"),
  ticket: mutant(STOPS, "the ticket", cancel, "or x.kind='ticket' and x.state='scheduled'", ""),
  delivered: mutant(DELIVERED, "delivered", cancel, "state->>'delivered'='true'", "false"),
  access: mutant(
    DELIVERED,
    "no case",
    state,
    "and weft.after_access(viewer,c,done.order_id,false,done.site_id)",
    "",
  ),
  stale: mutant(STALE, "stale", cancel, "state->>'seen' is distinct from p_seen", "false"),
  movements: mutant(
    BEHIND,
    "a receipt and its reversal",
    state,
    "where e.company_id=q.company_id and e.lineage=q.lineage",
    "where e.company_id=q.company_id and e.lineage=q.lineage and e.kind='plan'",
  ),
  plan: mutant(
    BEHIND,
    "a new plan",
    state,
    "where e.company_id=q.company_id and e.lineage=q.lineage",
    "where e.company_id=q.company_id and e.lineage=q.lineage and e.kind<>'plan'",
  ),
  page: mutant(
    PAGES,
    "the next page",
    refunds,
    "(c.created_at,c.root)>(",
    "(c.created_at,c.root)>=(",
  ),
  instant: mutant(
    PAGES,
    "the same instant",
    refunds,
    "(c.created_at,c.root)>((after->>'at')::timestamptz,(after->>'root')::uuid)",
    "c.created_at>(after->>'at')::timestamptz",
  ),
  totals: mutant(
    PAGES,
    "the same total on each page",
    refunds,
    "from chosen group by currency",
    "from page group by currency",
  ),
  shops: mutant(
    PAGES,
    "every shop, also after a choice",
    refunds,
    "select r.site_id from readable r",
    "select r.site_id from chosen r",
  ),
  once: mutant(ONCE, "once", cancel, "if weft.order_cancelled(p_quote) then", "if false then"),
  revision: mutant(
    AFTER,
    "a revision",
    "weft.order_store()",
    "if weft.order_cancelled(new.quote_id) then",
    "if false then",
  ),
  "new-case": mutant(
    AFTER,
    "a new case",
    "weft.after_sales_order_open()",
    "r.company_id=new.company_id and r.id=new.order_id",
    "false",
  ),
  choices: mutant(
    AFTER,
    "the choices of a new case and the list of a plugin",
    "weft.orders_for()",
    "and not weft.order_cancelled(q.id)",
    "",
  ),
  list: mutant(SAYS, "the list", "weft.quotes_for(uuid)", "weft.order_cancelled(q.id)", "false"),
  history: mutant(
    SAYS,
    "the reason",
    "weft.record_history_for(text,uuid,uuid)",
    "r.item->>'action'='core.order.cancelled'",
    "false",
  ),
  "waiting-index": mutant(
    "looks for the messages that wait without reading all the old ones",
    "pages read",
    "weft.order_messages(uuid)",
    "m.delivery_status='queued' and m.web_appointment is not null",
    "m.delivery_status||''='queued' and m.web_appointment is not null",
  ),
};
