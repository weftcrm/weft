// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the price of a line that a person sets: one for each guard.
// MUTANT_SUITE=line-price scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const base =
  "weft.quote_line_add_base(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean,bigint,jsonb)";
const price = "weft.quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)";
const amend = "weft.order_amend(jsonb,jsonb,jsonb,uuid)";
const inverse = "weft.history_before_discounts(uuid,weft.audit_facts)";
const story = "weft.history_line_price(uuid,text)";

const EQUAL = "gives one amount everywhere: it before_tax";
const LIST = "sets a price for one customer and leaves the list and the other quotes alone";
const HISTORY = "says who set a price, from what to what, and undoes it to the same source";
const ORDER = "says in the history of an order the price that a change set";
const REFUSED = "refuses a negative price, a zero that nobody confirmed and text that nobody sees";
const HELD = "changes no price of a quote that the customer has, or that changed meanwhile";
const CUSTOMER = "never tells the customer the list price, nor that there was one";

const RIGHT = "never gives the list price to a person who may not read the price list";
const PLAIN = "keeps the discount of a line off a free line, on a quote and on an order";

export const PRICE_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  documentDiscount: mutant(
    EQUAL,
    "screen",
    "weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer,bigint)",
    "='before_tax'",
    "='never'",
  ),
  orderPrice: mutant(EQUAL, "changed order", amend, "coalesce(own,unit)", "coalesce(unit,own)"),
  orderList: mutant(
    EQUAL,
    "list price of the order line",
    "weft.order_store()",
    "nullif(p.amount_minor,(new.document->>'unitMinor')::bigint)",
    "null::bigint",
  ),
  revisionList: mutant(
    LIST,
    "list price of that day",
    "weft.quote_revise(uuid,uuid,uuid)",
    "line.list_minor, line.discount_minor",
    "null, line.discount_minor",
  ),
  addedList: mutant(
    HISTORY,
    "added with a price",
    base,
    "listed:=nullif(unit,p_unit)",
    "listed:=null",
  ),
  undoSource: mutant(
    HISTORY,
    "still for this customer",
    inverse,
    "or x.was_list_minor is not null",
    "",
  ),
  undoLatest: mutant(
    HISTORY,
    "only the last",
    inverse,
    "and (l.unit_minor,l.list_minor,l.price_id) is not distinct from (a.unit_minor,a.list_minor,a.price_id)",
    "",
  ),
  undoAdded: mutant(
    HISTORY,
    "the line is another one now",
    "weft.history_inverse_s36(uuid,weft.audit_facts)",
    "added.unit_minor,added.list_minor,",
    "current_line.unit_minor,current_line.list_minor,",
  ),
  silentList: mutant(
    HISTORY,
    "list price",
    story,
    "(a.price_id is null or a.list_minor is not null)",
    "true",
  ),
  silentOrder: mutant(
    ORDER,
    "list price",
    story,
    "(l.v->>'price_id' is null or r.list_minor is not null)",
    "true",
  ),
  unseen: mutant(REFUSED, "database", "weft.line_unseen(text)", "\\u200B-\\u200F", ""),
  unseenLine: mutant(
    REFUSED,
    "unseen in the database",
    base,
    "if weft.line_unseen(p_body)",
    "if false",
  ),
  unseenOrder: mutant(ORDER, "unseen in an order", amend, "if weft.line_unseen(body)", "if false"),
  heldPrice: mutant(HELD, "sent", price, "if weft.quote_with_customer(q)", "if false"),
  heldLine: mutant(HELD, "sent, free line", base, "if held then", "if false then"),
  seen: mutant(
    HELD,
    "another price on the page",
    price,
    "or l.unit_minor is distinct from p_seen",
    "",
  ),
  exported: mutant(
    CUSTOMER,
    "export without the list price",
    "weft.person_request(uuid,text)",
    "price_id,list_minor}",
    "price_id}",
  ),
  besideRight: mutant(
    RIGHT,
    "beside",
    "weft.quote_line_prices(uuid)",
    "case when weft.catalog_can_read() then x.listed::text end",
    "x.listed::text",
  ),
  storyRight: mutant(RIGHT, "history", story, "x.reads or not x.was_list", "true"),
  storyBackRight: mutant(RIGHT, "somebody went back", story, "x.reads or not x.now_list", "true"),
  backRight: mutant(
    RIGHT,
    "back to the list",
    price,
    "if p_unit is null and not reads",
    "if false",
  ),
  sameRight: mutant(RIGHT, "the same as the list", price, "if reads then", "if true then"),
  undoRight: mutant(
    RIGHT,
    "undo to the list",
    inverse,
    "or x.price_id is not null and x.was_list_minor is null and not weft.catalog_can_read()",
    "",
  ),
  freeDiscount: mutant(
    PLAIN,
    "quote",
    base,
    "if p_discount is distinct from 0 or p_less is not null then raise exception 'a free",
    "if false then raise exception 'a free",
  ),
  freeOrderDiscount: mutant(
    PLAIN,
    "order",
    amend,
    "if reduction<>0 or less is not null then raise exception 'a free",
    "if false then raise exception 'a free",
  ),
  removedList: mutant(
    PLAIN,
    "list price of a removal",
    "weft.order_store()",
    "and new.document->>'remove' is null",
    "",
  ),
};
