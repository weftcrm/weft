// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the payments and balances that nobody wrote down in full (0177): one for each guard.
// MUTANT_SUITE=balance-to-verify scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const pay = "weft.import_payment(uuid,bytea,text,text,text,jsonb)";
const sale = "weft.import_sales_revision(uuid,bytea,text,text,text,jsonb)";
const moved = "weft.import_moved(jsonb)";
const given = "weft.import_balance(uuid,jsonb)";
const amount = "weft.balance_amount(uuid,text)";
const orders = "weft.payment_orders(uuid)";
const state = "weft.balance_state(uuid)";
const holds = "weft.balance_confirmation(uuid)";
const net = "weft.payment_net(uuid)";
const due = "weft.payment_due(uuid)";
const who = "weft.payment_collector(uuid,uuid)";
const claim = "weft.claim_historic_payment(uuid,uuid,uuid,jsonb)";
const post = "weft.post_historic_payment(uuid,uuid,uuid,jsonb)";
const view = "weft.payment_view(uuid)";
const list = "weft.receivables(uuid,jsonb)";
const held = "weft.person_request(uuid,text)";

const BEFORE = "keeps what was imported before the upgrade, and says that its day is not known";
const HOLES = "imports a payment without its day, its means or its author, and says so";
const CONSTRAINT = "refuses in the database each of these holes on what was not imported";
const DOUBT = "keeps a balance to verify apart, with no amount due, until it is confirmed";
const CONFIRM = "confirms a balance once, with what is not recorded yet";
const BACK = "brings the balance back to verify when its confirmation is reversed, also of zero";
const UNKNOWN = "leaves to verify a document without a known total";
const QUOTES = "collects an accepted quote without an order only when its balance is confirmed";
const GIVEN = "takes a confirmed balance from the import, in the row of the document or on its own";
const RIGHTS = "lets only a person who manages the payments of the document confirm";
const PAGES = "shows the balances to verify 50 at a time, and by shop";
const EXPORT = "exports what is not known in the same way";
const SHARED = "keeps to verify two orders that share the total of one quote";
const LATER = "reverses a confirmation also when a second order of the quote is imported after it";
const OLD_FORM = "answers an old form as done only while its revision is the last and has a total";
const ERASED = "takes nothing for a contact whose data were erased";
const REVISED = "reverses a confirmation also when a later revision has no known total";
const PLAN = "counts a confirmation in an instalment plan as a payment";

const constraint = (name: string, fails: string, from: string, to: string) =>
  mutant(CONSTRAINT, fails, `constraint weft.payment_events payment_events_${name}`, from, to);

export const BALANCE_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  // The holes of a payment.
  viewDay: mutant(BEFORE, "our day", view, "e.receipt_id is not null and e.kind in", "e.kind in"),
  viewKnownDay: mutant(HOLES, "known day", view, "and e.input->>'paidOn' is null", ""),
  viewAuthor: mutant(
    HOLES,
    "all holes",
    view,
    "case when e.actor is null then",
    "case when false then",
  ),
  authorMissing: mutant(
    HOLES,
    "no author",
    pay,
    "(not weft.import_unrecorded(data,'authorId','authorNotRecorded')",
    "(author is not null and not weft.import_unrecorded(data,'authorId','authorNotRecorded')",
  ),
  movedChecked: mutant(HOLES, "means", pay, "if not weft.import_moved(data) then", "if false then"),
  movedFuture: mutant(
    HOLES,
    "day to come",
    moved,
    "(select (clock_timestamp() at time zone t.time_zone)::date from weft.companies t where t.id=weft.require_company())",
    "'3000-01-01'",
  ),
  movedOld: mutant(HOLES, "day too old", moved, "'1900-01-01'", "'0001-01-01'"),
  authorKept: constraint("author_recorded", "author", "actor IS NOT NULL", "true"),
  authorWord: constraint(
    "author_recorded",
    "author without a word",
    "((input -> 'authorNotRecorded'::text) = 'true'::jsonb)",
    "true",
  ),
  dayKept: constraint("moved", "day and means", "((input ->> 'paidOn'::text) IS NOT NULL)", "true"),
  meansKept: constraint(
    "moved",
    "day and means",
    "((input ->> 'means'::text) IS NOT NULL)",
    "true",
  ),
  doubtImported: constraint("unverified", "doubt", "receipt_id IS NOT NULL", "true"),
  documentReceipt: constraint("document", "document", "receipt_id IS NOT NULL", "true"),
  zeroPayment: constraint("amount_check", "zero", "amount > (0)::numeric", "amount >= 0"),

  // To verify: never money to collect.
  doubtTotal: mutant(
    DOUBT,
    "without a word",
    list,
    "where currencies is null and state is distinct from 'to_verify' group by currency",
    "where currencies is null group by currency",
  ),
  doubtRow: mutant(
    DOUBT,
    "in the row",
    list,
    "where c.state is distinct from 'to_verify' and (after->>'root' is null",
    "where (after->>'root' is null",
  ),
  doubtStored: mutant(
    DOUBT,
    "second run",
    sale,
    "return jsonb_build_object('outcome','skipped'",
    "insert into weft.payment_events(company_id,request_id,actor,lineage,revision_id,kind,input,receipt_id,from_document) select tenant,gen_random_uuid(),null,prior.target_id,prior.target_id,'unverified','{\"authorNotRecorded\":true}',prior.id,true; return jsonb_build_object('outcome','skipped'",
  ),
  doubtSaid: mutant(
    DOUBT,
    "said",
    view,
    "historical and weft.balance_state(root) is not null",
    "false",
  ),
  doubtPaid: mutant(
    DOUBT,
    "new payment",
    post,
    "if snapshot->>'balance'='to_verify' then raise exception 'balance to verify'; end if;",
    "",
  ),

  // The confirmation.
  less: mutant(CONFIRM, "less", amount, "if paid::numeric<net then", "if false then"),
  more: mutant(
    CONFIRM,
    "more",
    amount,
    "if paid::numeric>greatest(total,net) then",
    "if false then",
  ),
  part: mutant(CONFIRM, "confirmed", amount, "return paid::numeric-net;", "return paid::numeric;"),
  confirmKeys: mutant(
    CONFIRM,
    "unknown key",
    post,
    "if data-'{kind,revision,confirmed,paid}'::text[]<>'{}' then",
    "if false then",
  ),
  sameAgain: mutant(
    CONFIRM,
    "another person",
    claim,
    "if prior.input->>'paid'=data->>'paid' then return prior.id; end if;",
    "",
  ),
  otherAmount: mutant(
    CONFIRM,
    "another amount",
    amount,
    `weft.balance_state(root)='confirmed'`,
    "false",
  ),
  oldPage: mutant(CONFIRM, "old page", claim, "and data->>'paid'=snapshot->>'net' then", "then"),
  noDoubt: mutant(
    CONFIRM,
    "no doubt",
    post,
    "if snapshot->>'balance' is null then",
    "if false then",
  ),
  netCounts: mutant(
    CONFIRM,
    "confirmed",
    net,
    "kind in ('receipt','confirmation')",
    "kind in ('receipt')",
  ),

  // Its reversal.
  backHolds: mutant(BACK, "again to verify", holds, "and w.kind='withdrawal'", "and false"),
  backNet: mutant(
    BACK,
    "with a payment",
    net,
    "kind in ('reversal','withdrawal')",
    "kind in ('reversal')",
  ),
  backWhich: mutant(
    BACK,
    "another entry",
    post,
    "if (data->>'movement'=held.id::text) is not true then",
    "if held.id is null then",
  ),
  backKeys: mutant(
    BACK,
    "a part",
    post,
    "if data-'{kind,revision,confirmed,movement}'::text[]<>'{}' then",
    "if false then",
  ),
  backDoubt: mutant(
    GIVEN,
    "open again",
    state,
    "e.kind in ('unverified','confirmation')",
    "e.kind='unverified'",
  ),
  backRoom: mutant(
    BACK,
    "money of the confirmation",
    post,
    "least(net-coalesce(held.amount,0),",
    "least(net,",
  ),

  unknownTotal: mutant(
    UNKNOWN,
    "import",
    amount,
    "if (total is not null and cardinality(currencies)=1 and weft.sales_currency(currencies[1])) is not true then",
    "if false then",
  ),

  // A later revision whose total nobody knows.
  revisedHeld: mutant(
    REVISED,
    "said",
    who,
    "or (weft.balance_confirmation(weft.payment_history_root(r.id))).id is not null",
    "",
  ),
  revisedSaid: mutant(
    REVISED,
    "said",
    view,
    "case when total is null and currencies is null then 'to_verify' else weft.balance_state(root) end",
    "weft.balance_state(root)",
  ),
  revisedListed: mutant(
    REVISED,
    "in a list",
    list,
    "when m.state='confirmed' and m.currencies is null and",
    "when false and",
  ),
  revisedOnly: mutant(
    REVISED,
    "reversal of a payment",
    post,
    "and snapshot->>'total' is not null end",
    "end",
  ),
  formTotal: mutant(OLD_FORM, "no total", claim, "and snapshot->>'total' is not null", ""),
  formRevision: mutant(
    OLD_FORM,
    "older revision",
    claim,
    "and data->>'revision'=snapshot->>'latest'",
    "",
  ),

  // Several orders with one balance.
  sharedImport: mutant(
    SHARED,
    "import",
    amount,
    "if cardinality(weft.payment_orders(root))>1 then",
    "if false then",
  ),
  sharedPage: mutant(SHARED, "person", orders, "r.kind='order'", "r.kind='quote'"),
  laterReversal: mutant(
    LATER,
    "shared",
    view,
    "elsif weft.balance_state(root)='confirmed'",
    "elsif false",
  ),
  laterClosed: mutant(LATER, "shared", view, "and shared is null;", ";"),
  laterEach: mutant(
    LATER,
    "erased, quote",
    view,
    "where weft.payment_collector(person,d.id) is null",
    "where d.id=latest and weft.payment_collector(person,d.id) is null",
  ),
  laterRights: mutant(
    LATER,
    "reader",
    view,
    "historical and collector is not null and weft.balance_state(root)='confirmed'",
    "historical and weft.balance_state(root)='confirmed'",
  ),
  laterOnce: mutant(
    BACK,
    "taken back",
    view,
    "historical and collector is not null and weft.balance_state(root)='confirmed'",
    "historical and collector is not null",
  ),
  laterOpen: mutant(
    LATER,
    "twice",
    view,
    "elsif weft.balance_state(root)='confirmed' and not",
    "elsif not",
  ),
  laterAdmitted: mutant(LATER, "direct", post, "snapshot ? 'withdrawable'", "true"),
  laterOwn: mutant(
    LATER,
    "a payment",
    post,
    "snapshot ? 'withdrawable'",
    "(snapshot->>'editable')::boolean",
  ),

  // Quotes.
  quoteQuiet: mutant(
    QUOTES,
    "without a word",
    list,
    "where m.kind='order' or k.state is not null",
    "where true",
  ),
  quoteListed: mutant(
    QUOTES,
    "no longer the quote",
    list,
    "order by m.root,(m.kind='order') desc,m.revision desc,m.id",
    "order by m.root,(m.kind='order'),m.revision desc,m.id",
  ),
  quoteClosed: mutant(QUOTES, "closed", who, "p.declared and", ""),

  // From the import.
  givenTwice: mutant(
    GIVEN,
    "one more payment",
    pay,
    "if weft.balance_state(root)='confirmed' then",
    "if false then",
  ),
  givenDoubt: mutant(
    GIVEN,
    "doubt after",
    given,
    "if weft.balance_state(root)='confirmed' then",
    "if false then",
  ),
  givenKeys: mutant(GIVEN, "unknown key", given, "::text[]='{}' and", "::text[] is not null and"),
  givenMeans: mutant(GIVEN, "means", given, "and weft.import_moved(data)", ""),
  givenKind: mutant(
    GIVEN,
    "a kind",
    sale,
    "and not p_row->'balance' ?| array['kind','revision']",
    "",
  ),
  givenAuthor: mutant(
    GIVEN,
    "no day of the word",
    sale,
    "or weft.import_person_in_company(tenant,author,null))) is not true then",
    "or weft.import_person_in_company(tenant,author,null))) is false then",
  ),

  // Who, where and what leaves.
  erased: mutant(ERASED, "confirmation", who, "c.erased_at is null and", ""),
  rightsKind: mutant(
    RIGHTS,
    "as a payment",
    post,
    `case op when 'confirmation' then 'core.payment.balance_confirmed'
    when 'withdrawal' then 'core.payment.balance_reopened' else 'core.payment.historic_recorded' end`,
    "(select a.action_id from weft.action_attempts a where a.id=p_call)",
  ),
  pageCursor: mutant(PAGES, "rest", list, "after#>>'{verify,root}' is null", "true"),
  exportDay: mutant(EXPORT, "not known", held, `'{"dateNotRecorded":true}'::jsonb`, "'{}'::jsonb"),
  exportPaid: mutant(EXPORT, "word", held, "e.kind='confirmation'", "false"),
  planCounts: mutant(
    PLAN,
    "second instalment",
    due,
    "e.kind in ('receipt','confirmation')",
    "e.kind in ('receipt')",
  ),
};
