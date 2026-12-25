// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the checked quote lines (0130), run by scripts/record-mutants.sh with
// MUTANT_SUITE=checked-lines. A mutant is caught only by the assertion it names.
import type { RecordMutant } from "./record-permission.mutants.ts";

const rules = "weft.line_rules(text)";
const check = "weft.line_check(jsonb,jsonb)";
const value = "weft.line_value(jsonb,jsonb)";
const lineClass = "weft.quote_line_class()";
const guard = "weft.quote_line_guard()";
const problem = "weft.quote_lines_problem(uuid,boolean,uuid)";
const add =
  "weft.quote_line_add_checked(uuid,uuid,uuid,text,jsonb,integer,text,integer,text,jsonb)";
const offer = "weft.quote_line_offer(uuid,text,jsonb,integer,text,integer,text)";
const sum = "weft.line_offer(jsonb,integer,text,jsonb,integer,text,integer,text)";
const box = "weft.quote_proposal(uuid,uuid,integer,text,jsonb)";
const home = "weft.quote_proposal_home(uuid[])";
const keyed = "weft.quote_proposal_key(uuid,uuid,uuid[],jsonb)";
const form = "weft.proposal_line(text,jsonb)";
const start = "weft.quote_proposal_start(uuid,uuid,uuid)";
const held = "weft.quote_with_customer(weft.quotes)";
const choices = "weft.line_choices(jsonb,jsonb)";
const link = "weft.price_link(uuid,uuid,text,jsonb)";
const amend = "weft.order_amend(jsonb,jsonb,jsonb,uuid)";
const kinds = "weft.catalog_line_kinds()";
const seen = "weft.price_seen(uuid,uuid,uuid,uuid,bigint,boolean,text,bigint,boolean)";
const amount = "weft.catalog_price_set(uuid,uuid,uuid,bigint)";

const REFUSES = "refuses a line that is not allowed and says why";
const OPEN = "keeps an open line in a draft that nobody can accept, sign or send";
const CONFIRMED = "saves only a line equal in every part to the summary made before the save";
const ARTICLE = "gives one answer on every way when the plugin changes the article of a draft";
const LATER = "never judges a free line by a kind that is declared later";
const FORM = "writes, saves and compares a text in one form";
const ONCE = "reads the card once for a quote, and never for ordinary lines";
const RACE = "keeps the old supplier link when the plugin stops while the new file is made";
const SHARE = "closes the supplier link of a draft whose line is no longer allowed";
const STOPPED = "says that the plugin is off, damaged or changed, and never blocks other quotes";
const WRITERS = "lets no other writer save a checked line or use its price";
const COPIES = "copies a line into a revision and checks it with the rules of that day";
const PERSON = "shows and saves a proposal only for a person who may quote for the contact";
const DRAFT = "adds a proposal to a draft of the same contact, once";
const FORGOTTEN = "finds a proposal after the history has forgotten its lines";
const COMPARES = "compares the lines of a key with the last revision of its quote";
const FREES = "frees a key only when its quote is cancelled";
const HIDES = "says only that a key exists to who may not read its quote";
const HELD = "adds no proposal to a quote that the customer already has";
const DISCOUNT = "applies the discount of a new quote by the rule of the company";
const WITHDRAWS = "withdraws a price without touching the quotes that hold it";
const LINKS = "links a price to one article once";
const NAMES = "names the articles of a price in the words of the card, to who may read prices";
const SEEN = "changes a price only while it is the one that the person saw";
const UPDATES = "follows a signed update and refuses to add or drop the check of a kind";

const mutant = (test: string, fails: string, fn: string, from: string, to: string) =>
  ({ test, fails, fn, from, to }) satisfies RecordMutant;
/** The assertion of the refused line, which is named after its data. */
const line = (model: string, width: number, ...parts: object[]) =>
  JSON.stringify({ model, width, parts });
const raw = { part: "whole", finish: "raw" };
const half = (part: string) => ({ part, finish: "raw" });

export const LINE_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  off: mutant(
    STOPPED,
    "state='disabled'",
    rules,
    "found_card.state is distinct from 'enabled'",
    "false",
  ),
  damaged: mutant(
    STOPPED,
    "integrity_failed=true",
    rules,
    "when found_card.integrity_failed",
    "when false",
  ),
  package: mutant(
    STOPPED,
    `manifest=manifest||'{"version":"9.0.0"}'`,
    rules,
    "found_card.signed is not true",
    "false",
  ),
  kind_gone: mutant(
    STOPPED,
    "kind gone",
    rules,
    `coalesce(found_card.rules,'{"problem":"plugin_changed"}')`,
    "found_card.rules",
  ),
  only_checked: mutant(STOPPED, "other state='disabled'", problem, "and x.checked", ""),
  withdrawn_row: mutant(
    REFUSES,
    line("pine", 80, { part: "whole", finish: "paint", colour: "red" }),
    check,
    "if gone then",
    "if false then",
  ),
  exact: mutant(
    REFUSES,
    line("oak", 80, { ...raw, colour: "white" }),
    check,
    "bool_or(hit and exact and state='allowed')",
    "bool_or(hit and state='allowed')",
  ),
  combination: mutant(
    REFUSES,
    line("pine", 80, { part: "whole", finish: "oil" }),
    check,
    "elsif allowed is not true then",
    "elsif false then",
  ),
  range: mutant(
    REFUSES,
    line("oak", 121, raw),
    value,
    "between (p_field->>'min')::integer and (p_field->>'max')::integer",
    ">=0",
  ),
  list: mutant(
    REFUSES,
    line("ash", 80, raw),
    value,
    "p_field->'values' ? (p_value#>>'{}')",
    "true",
  ),
  line_fields: mutant(
    REFUSES,
    JSON.stringify({ model: "oak", width: 80, parts: [raw], price: 100 }),
    check,
    "or plain-array(select x->>'key' from jsonb_array_elements(rules->'fields') x)<>'{}'",
    "",
  ),
  part_fields: mutant(
    REFUSES,
    line("oak", 80, { ...raw, note: "free text" }),
    check,
    "if unit-array(select x->>'key' from jsonb_array_elements(spec->'fields') x)<>'{}'",
    "if false",
  ),
  layout_when: mutant(
    REFUSES,
    line("oak", 80, half("left"), half("right")),
    check,
    "weft.line_match(l->'when',plain)\n        and",
    "",
  ),
  layout_count: mutant(
    REFUSES,
    line("oak", 80, raw, raw),
    check,
    "and jsonb_array_length(l->'parts')=jsonb_array_length(p_data->'parts')",
    "",
  ),
  layout_parts: mutant(
    REFUSES,
    line("oak", 100, half("left"), half("left")),
    check,
    "and l->'parts' <@ jsonb_path_query_array(p_data,'$.parts[*].part')",
    "",
  ),
  seen_price: mutant(
    REFUSES,
    "another price",
    add,
    "if offer is distinct from p_seen then",
    "if false then",
  ),
  seen_total: mutant(
    CONFIRMED,
    "priceId",
    add,
    "offer is distinct from p_seen",
    "offer->'amountMinor' is distinct from p_seen->'amountMinor'",
  ),
  seen_row: mutant(
    CONFIRMED,
    "priceId",
    add,
    "offer is distinct from p_seen",
    "offer-'priceId' is distinct from p_seen-'priceId'",
  ),
  seen_tax: mutant(
    CONFIRMED,
    "rateBps",
    add,
    "offer is distinct from p_seen",
    "offer-'rateBps' is distinct from p_seen-'rateBps'",
  ),
  seen_quantity: mutant(
    CONFIRMED,
    "quantity",
    add,
    "offer is distinct from p_seen",
    "offer-'quantity' is distinct from p_seen-'quantity'",
  ),
  seen_discount: mutant(
    CONFIRMED,
    "discountBps",
    add,
    "offer is distinct from p_seen",
    "offer-'discountBps' is distinct from p_seen-'discountBps'",
  ),
  seen_request: mutant(CONFIRMED, "pieces", sum, "'quantity',p_quantity", "'quantity',2"),
  quote_discount: mutant(
    CONFIRMED,
    "before tax",
    sum,
    "if p_snap->>'rule'='before_tax' then",
    "if false then",
  ),
  offer_right: mutant(
    "shows a summary only to a person who may add the line",
    "no role",
    offer,
    "if not found or not weft.catalog_can_read() then",
    "if false then",
  ),
  article_revision: mutant(
    ARTICLE,
    "revision",
    problem,
    "(l.line_kind,l.line_item) is distinct from (l.kind,verdict->'item')",
    "p_saving and false",
  ),
  article_paper: mutant(
    ARTICLE,
    "paper",
    problem,
    "(l.line_kind,l.line_item) is distinct from (l.kind,verdict->'item')",
    "p_saving and (l.line_kind,l.line_item) is distinct from (l.kind,verdict->'item')",
  ),
  later_kind: mutant(
    LATER,
    "copy enabled",
    problem,
    "and x.checked",
    "and (x.checked or exists(select from weft.quote_line_kinds k where k.key=x.kind and k.checked))",
  ),
  later_copy: mutant(LATER, "copy enabled", lineClass, "if not origin.checked and", "if false and"),
  later_new: mutant(LATER, "price enabled", lineClass, "coalesce(kind_checked,false)", "false"),
  later_other: mutant(
    LATER,
    "kind enabled",
    lineClass,
    "(origin.kind,origin.price_id) is not distinct from (new.kind,new.price_id)",
    "true",
  ),
  race: mutant(
    RACE,
    "issued",
    "weft.quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)",
    "perform weft.quote_lines_ready(q.id);",
    "",
  ),
  text_form: mutant(FORM, "it", check, "'it',weft.quote_line_text(it)", "'it',it"),
  card_once: mutant(ONCE, "checked quote", problem, "if not cards ? l.kind then", "if true then"),
  open: mutant(OPEN, "accept", problem, "when not p_saving and verdict ? 'open'", "when false"),
  early: mutant(
    OPEN,
    "before the upload",
    "weft.quote_require_totals(uuid,jsonb)",
    "perform weft.quote_lines_ready(p_quote);",
    "",
  ),
  sign: mutant(
    OPEN,
    "sign",
    "weft.quote_sign_problem(uuid,uuid,integer,uuid,uuid)",
    "if weft.quote_lines_problem(q.id) is not null then return 'lines'; end if;",
    "",
  ),
  status: mutant(
    OPEN,
    "status",
    "weft.quote_accept_guard()",
    "perform weft.quote_lines_ready(new.id);",
    "",
  ),
  share_live: mutant(
    SHARE,
    "link",
    "weft.quote_share_live(weft.quote_shares)",
    "if weft.quote_lines_problem(q.id) is not null then return false; end if;",
    "",
  ),
  share_source: mutant(
    SHARE,
    "source",
    "weft.quote_share_source(uuid)",
    "perform weft.quote_lines_ready(q.id);",
    "",
  ),
  outside: mutant(
    WRITERS,
    "outside",
    lineClass,
    "if outside then perform set_config('weft.company_id',new",
    "if false then perform set_config('weft.company_id',new",
  ),
  hand_price: mutant(WRITERS, "hand price", lineClass, "p.line_kind is not null", "false"),
  form: mutant(WRITERS, "form", "weft.quote_line_kinds_for()", "not k.checked and", ""),
  order_kind: mutant(WRITERS, "order kind", amend, "if k.checked or", "if"),
  order_price: mutant(
    WRITERS,
    "order price",
    amend,
    "(p.line_kind is not null or p.withdrawn_at is not null)",
    "p.withdrawn_at is not null",
  ),
  text: mutant(
    WRITERS,
    "text",
    problem,
    "or l.body not in (verdict#>>'{text,it}',verdict#>>'{text,en}')",
    "",
  ),
  amount: mutant(
    WRITERS,
    "amount",
    problem,
    "l.unit_minor is distinct from l.amount_minor",
    "false",
  ),
  guard: mutant(WRITERS, "text", guard, "if problem is not null then", "if false then"),
  copy_price: mutant(COPIES, "new price", guard, "o.position=new.position", "false"),
  copy_rules: mutant(
    COPIES,
    "revise",
    "weft.quote_revise(uuid,uuid,uuid)",
    "perform weft.quote_lines_ready(p_id, true);",
    "",
  ),
  copy_withdrawn: mutant(
    WITHDRAWS,
    "withdrawn copy",
    problem,
    "when p_line is not null and l.withdrawn_at is not null",
    "when l.withdrawn_at is not null",
  ),
  withdrawn_new: mutant(
    WITHDRAWS,
    "new line",
    sum,
    "if price.withdrawn_at is not null then",
    "if false then",
  ),
  withdrawn_other: mutant(
    WITHDRAWS,
    "other product",
    lineClass,
    "p.withdrawn_at is not null",
    "false",
  ),
  back_on_sale: mutant(
    WITHDRAWS,
    "clerk back",
    amount,
    "perform weft.price_owned(pr.id)",
    "perform pr.id",
  ),
  taken: mutant(
    LINKS,
    "taken",
    link,
    "and p.line_item=p_item and p.withdrawn_at is null",
    "and false",
  ),
  linked_once: mutant(LINKS, "again", link, "price.line_kind is not null or", ""),
  two_on_sale: mutant(
    LINKS,
    "two on sale",
    amount,
    "if found and exists (",
    "if false and exists (",
  ),
  fixed: mutant(
    UPDATES,
    "other card",
    "weft.quote_line_kinds_seed(uuid)",
    "if found.checked is distinct from (kind ? 'check') then",
    "if false then",
  ),
  kinds_read: mutant(
    NAMES,
    "no role",
    kinds,
    "if not weft.catalog_can_read() then return '[]'; end if;",
    "",
  ),
  kinds_item: mutant(
    NAMES,
    "only the fields of the article",
    kinds,
    "where r.rules->'item' ? (f.value->>'key')",
    "",
  ),
  seen_amount: mutant(SEEN, "amount after amount", seen, "p.amount_minor=p_amount", "true"),
  seen_state: mutant(
    SEEN,
    "amount after withdrawal",
    seen,
    "(p.withdrawn_at is not null)=p_withdrawn",
    "true",
  ),
  seen_kind: mutant(
    SEEN,
    "amount after link",
    seen,
    "p.line_kind is not distinct from p_kind",
    "true",
  ),
  seen_none: mutant(
    SEEN,
    "first prices",
    seen,
    "(p_amount is null or ",
    "(p_amount is null and false or ",
  ),
  seen_lock: mutant(
    SEEN,
    "amount after amount",
    seen,
    "perform weft.lock_team(weft.require_company());",
    "",
  ),
  seen_same: mutant(
    "leaves no trace of a change that finds the price as it asks",
    "same amount",
    seen,
    "p.amount_minor=p_next and",
    "false and",
  ),
  seen_caller: mutant(
    "leaves no trace of a change that finds the price as it asks",
    "another person",
    seen,
    "and a.actor_name=weft.require_person()::text",
    "",
  ),
  seen_person: mutant(SEEN, "no person", seen, "perform weft.require_web_credential();", ""),
  proposal_lines: mutant(
    PERSON,
    "no lines",
    box,
    "weft.grant_covers(person,'quote','update','{lines}',p_quote,array[c.site_id],c.assignee)",
    "true",
  ),
  proposal_quotes: mutant(PERSON, "no quotes", box, "weft.may_create_quote(c.id)", "true"),
  proposal_prices: mutant(PERSON, "no prices", box, "weft.catalog_can_read()", "true"),
  proposal_contact: mutant(
    DRAFT,
    "shown to another contact",
    box,
    "x.id=p_quote and x.contact_id=p_contact",
    "x.id=p_quote",
  ),
  proposal_draft: mutant(
    DRAFT,
    "cancelled",
    box,
    "if q.status is distinct from 'draft' then",
    "if q.id is null then",
  ),
  proposal_saved_contact: mutant(
    DRAFT,
    "saved to another contact",
    start,
    "x.id=p_quote and x.contact_id=p_contact",
    "x.id=p_quote",
  ),
  proposal_place: mutant(
    "saves a proposal in one place of the company, also when its lines are deleted",
    "deleted",
    home,
    "where f.line_id=any(p_ids)",
    "where false",
  ),
  proposal_live_lines: mutant(
    FORGOTTEN,
    "the lines are there",
    home,
    "where l.id=any(p_ids)",
    "where false",
  ),
  proposal_own_quote: mutant(
    FORGOTTEN,
    "the quote is there",
    home,
    "where q.id=any(p_ids)",
    "where false",
  ),
  key_parts: mutant(COMPARES, "another order", form, "jsonb_agg(x order by x)", "jsonb_agg(x)"),
  key_lines: mutant(
    COMPARES,
    "a line less",
    keyed,
    "when saved=asked then",
    "when saved@>asked then",
  ),
  key_by_hand: mutant(COMPARES, "lines by hand", keyed, "and o.id=any(p_lines)", ""),
  key_deleted: mutant(
    COMPARES,
    "a line deleted",
    keyed,
    "l.quote_id=latest.id",
    "l.quote_id=home.id",
  ),
  key_reused_position: mutant(
    COMPARES,
    "a place used again",
    keyed,
    "and l.kind=o.kind and l.data=o.data",
    "",
  ),
  key_revision: mutant(
    COMPARES,
    "revised",
    keyed,
    "order by q.revision desc",
    "order by q.revision",
  ),
  key_cancelled: mutant(
    FREES,
    "cancelled",
    keyed,
    "if latest.status='cancelled' then",
    "if false then",
  ),
  key_superseded: mutant(
    FREES,
    "superseded",
    keyed,
    "if latest.status='cancelled' then",
    "if home.status in ('cancelled','superseded') then",
  ),
  key_quotes: mutant(HIDES, "no quotes", keyed, "if shown is null then", "if false then"),
  key_reads_lines: mutant(
    HIDES,
    "no lines",
    keyed,
    "and weft.grant_covers(person,'quote','read','{lines}',q.id,array[c.site_id],c.assignee)",
    "",
  ),
  key_contact: mutant(
    HIDES,
    "another contact",
    keyed,
    "weft.quotes_for(p_contact)",
    "weft.quotes_for(null)",
  ),
  proposal_once: mutant(
    "finds a proposal that was saved and deleted while the second save waited",
    "under the lock",
    start,
    "if weft.quote_proposal_place(p_line) is not null then",
    "if false then",
  ),
  proposal_held: mutant(
    HELD,
    "save",
    start,
    "if weft.quote_with_customer(q) then",
    "if false then",
  ),
  proposal_held_shown: mutant(
    HELD,
    "shown",
    box,
    "if weft.quote_with_customer(q) then",
    "if false then",
  ),
  proposal_offered: mutant(HELD, "not offered", box, "and not weft.quote_with_customer(x)", ""),
  proposal_letter: mutant(
    HELD,
    "letter uncertain",
    held,
    "in ('sending','sent','uncertain')",
    "in ('sending','sent')",
  ),
  proposal_letter_sent: mutant(
    HELD,
    "letter sent",
    held,
    "in ('sending','sent','uncertain')",
    "in ('sending','uncertain')",
  ),
  proposal_signature: mutant(HELD, "signature", held, "r.state='open'", "r.state='signed'"),
  proposal_accepted: mutant(HELD, "accepted", held, "q.status='accepted'", "false"),
  proposal_total: mutant(
    "shows the total that the whole quote has after the save",
    "the total before",
    box,
    "before:=weft.quote_document_for(p_quote)->'lines'",
    "before:='[]'",
  ),
  proposal_text: mutant(
    "says why a proposed line cannot be saved and never repeats its text",
    "no text of the proposal",
    choices,
    "where weft.line_value(f.value,v.x)",
    "where v.x is not null",
  ),
  proposal_rule: mutant(
    DISCOUNT,
    "no discount rule",
    box,
    "if total<>0 and snap->>'rule'='none' then",
    "if false then",
  ),
  proposal_category: mutant(
    "shows a proposal without a quote exactly as the save then writes it",
    "category",
    box,
    "l->>'category' desc,c.ordinality",
    "l->>'category' desc,c.ordinality desc",
  ),
};
