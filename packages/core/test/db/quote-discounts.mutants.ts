// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the discounts in the currency and of the rounding: one for each guard.
// MUTANT_SUITE=quote-discounts scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const split = "weft.split_minor(bigint,bigint[])";
const amounts = "weft.document_amounts(jsonb)";
const ofLine = "weft.quote_line_discount(uuid,uuid,uuid,integer,bigint,integer,bigint,boolean)";
const ofDocument = "weft.quote_discount_set(uuid,uuid,integer,bigint,bigint,bigint,boolean)";
const added =
  "weft.quote_line_add_less(uuid,uuid,uuid,text,uuid,text,integer,text,bigint,boolean,bigint)";
const open = "weft.quote_open(uuid)";
const changed = "weft.quote_lines_amounts()";
const order = "weft.order_amounts(jsonb,jsonb)";
const inverse = "weft.history_inverse(uuid,weft.audit_facts)";

const SPLIT = "loses and makes no cent, whatever the amounts and the order of the lines";
const EQUAL = "gives one amount everywhere: it after_tax mixed { rounding: 1n }";
const REMOVED = "removes the rounding when an amount changes, and says so until a person closes it";
const REVISION = "keeps a rounding in a revision only for the same total";
const REFUSED = "refuses a discount that does not fit, and a rounding upward";
const RULES = "stops where a rule for discounts does not say it";
const HISTORY = "tells who changed a discount, from what to what, and takes it back";
const HELD =
  "lets only who may write the lines give a discount, and keeps it from a quote that is out";
const FREE = "keeps a discount in the currency off a free line";
const FITS = "goes on without a document discount that no longer fits a new revision, and says so";
const ZERO = "asks to confirm a price that brings the total to zero";
const CLOSED = "offers no undo for the closed notice of a removed rounding";
const carry = "weft.quote_discounts_carry(weft.quotes,uuid)";
const EXPORT = "exports each discount for the person";

export const DISCOUNT_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  remainders: mutant(SPLIT, "totals", split, "s.remainder desc,", ""),
  lostCents: mutant(SPLIT, "totals", split, "(x.place<=p_amount-x.given)::integer", "0"),
  writtenOrder: mutant(
    SPLIT,
    "order",
    amounts,
    "array_agg(x.n order by x.rate,x.amount desc,x.n),array_agg(x.amount order by x.rate,x.amount desc,x.n)",
    "array_agg(x.n order by x.n),array_agg(x.amount order by x.n)",
  ),
  mixed: mutant(RULES, "the other kind of price", amounts, "if modes>1", "if false"),
  over: mutant(REFUSED, "document", amounts, "\n  if off>amount", "\n  if false"),
  upward: mutant(REFUSED, "rounding upward", ofDocument, "if p_pay>total", "if false"),
  lineOver: mutant(
    REFUSED,
    "line",
    "weft.line_money(jsonb,integer,bigint,boolean,text,integer,integer,bigint)",
    "if amount<0",
    "if false",
  ),
  zeroDocument: mutant(REFUSED, "zero of a document", ofDocument, "p_zero is not true", "false"),
  zeroLine: mutant(REFUSED, "line to zero", ofLine, "p_zero is not true", "false"),
  zeroAdded: mutant(
    REFUSED,
    "new line to zero",
    added,
    "if weft.quote_payable(p_quote)=0",
    "if false",
  ),
  seenTotal: mutant(
    REFUSED,
    "another total on the page",
    ofDocument,
    "if was is distinct from p_seen",
    "if false",
  ),
  seenDiscount: mutant(
    REFUSED,
    "another discount on the page",
    ofLine,
    "or (l.discount_bps,l.discount_minor) is distinct from (p_seen_bps,p_seen_minor)",
    "",
  ),
  stillFits: mutant(
    REFUSED,
    "line removed",
    changed,
    "if q.discount_minor is not null",
    "if false",
  ),
  staleRounding: mutant(REMOVED, "line added", changed, "if q.rounding_minor>0", "if false"),
  textRounding: mutant(
    REMOVED,
    "text and zero",
    changed,
    "and coalesce(new.gross_minor,0)<>coalesce(old.gross_minor,0)",
    "",
  ),
  staleOrder: mutant(
    EQUAL,
    "changed order",
    order,
    "if coalesce(weft.payment_total(plain),0)=weft.payment_total(p_prior)+cut",
    "if true",
  ),
  silentOrder: mutant(EQUAL, "the page says it", order, '\'{"roundingMinor":"0"}\'', "'{}'"),
  staleRevision: mutant(
    REVISION,
    "another rule",
    "weft.quote_discounts_carry(weft.quotes,uuid)",
    "weft.quote_payable(p_to)=was+p_from.rounding_minor",
    "true",
  ),
  carriedZero: mutant(
    FITS,
    "all of the prices: readable",
    carry,
    "weft.quote_payable(p_to)=0 and",
    "weft.quote_payable(p_to)<0 and",
  ),
  carriedSilent: mutant(
    FITS,
    "prices of two kinds: said",
    carry,
    "discount_removed=true",
    "discount_removed=null",
  ),
  carriedNone: mutant(
    FITS,
    "no rule: said",
    carry,
    "gone:=p_from.discount_bps>0 or p_from.discount_minor is not null or coalesce(p_from.rounding_minor,0)>0",
    "gone:=false",
  ),
  carriedHistory: mutant(
    FITS,
    "prices of two kinds: history",
    "weft.quote_revise(uuid,uuid,uuid)",
    "::text] || kept",
    "::text]",
  ),
  priceZero: mutant(
    ZERO,
    "price to zero",
    "weft.quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)",
    "p_zero is not true",
    "false",
  ),
  removedWhole: mutant(ZERO, "line removed", changed, "and tg_op='DELETE'", "and false"),
  closedUndo: mutant(
    CLOSED,
    "closed notice",
    inverse,
    "is not distinct from (k->>4,k->>5,k->>6)",
    "is null",
  ),
  held: mutant(HELD, "sent: document", open, "if weft.quote_with_customer(q)", "if false"),
  heldAdded: mutant(HELD, "sent: new line", added, "perform weft.quote_open(p_quote);", ""),
  approved: mutant(
    HELD,
    "approved again",
    ofDocument,
    "perform weft.quote_outdated(company,q.id);",
    "",
  ),
  undoLine: mutant(
    HISTORY,
    "only the last of the line",
    inverse,
    "and (l.discount_bps,l.discount_minor) is not distinct from (a.discount_bps,a.discount_minor)",
    "",
  ),
  undoDocument: mutant(
    HISTORY,
    "only the last of the document",
    inverse,
    "is distinct from (k->>4,k->>5,k->>6)",
    "is null",
  ),
  undoRounding: mutant(
    HISTORY,
    "another total",
    inverse,
    "or k->>2 not in ('','0') and weft.quote_payable(q.id)::text<>k->>7",
    "",
  ),
  undoAdded: mutant(
    HISTORY,
    "the line is another one now",
    "weft.history_inverse_s36(uuid,weft.audit_facts)",
    ",added.discount_bps,added.discount_minor",
    ",current_line.discount_bps,current_line.discount_minor",
  ),
  exported: mutant(
    EXPORT,
    "discount of the document",
    "weft.person_request(uuid,text)",
    "'discountMinor',q.discount_minor::text,",
    "",
  ),
  freeSaved: mutant(FREE, "in percent", ofLine, "if l.price_id is null", "if false"),
  freeOrder: mutant(
    FREE,
    "order",
    "weft.order_amend(jsonb,jsonb,jsonb,uuid)",
    "or less is not null then raise exception 'a free",
    "then raise exception 'a free",
  ),
};
