// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the checked quote lines (0130), run by scripts/record-mutants.sh with
// MUTANT_SUITE=checked-lines. A mutant is caught only by the assertion it names.
import type { RecordMutant } from "./record-permission.mutants.ts";

const rules = "weft.line_rules(text)";
const check = "weft.line_check(text,jsonb)";
const value = "weft.line_value(jsonb,jsonb)";
const guard = "weft.quote_line_guard()";
const problem = "weft.quote_lines_problem(uuid)";
const add =
  "weft.quote_line_add_checked(uuid,uuid,uuid,text,jsonb,integer,text,integer,bigint,text)";
const link = "weft.price_link(uuid,uuid,text,jsonb)";
const amend = "weft.order_amend(jsonb,jsonb,jsonb,uuid)";
const amount = "weft.catalog_price_set(uuid,uuid,uuid,bigint)";

const REFUSES = "refuses a line that is not allowed and says why";
const OPEN = "keeps an open line in a draft that nobody can accept, sign or send";
const SHARE = "closes the supplier link of a draft whose line is no longer allowed";
const STOPPED = "says that the plugin is off, damaged or changed, and never blocks other quotes";
const WRITERS = "lets no other writer save a checked line or use its price";
const COPIES = "copies a line into a revision and checks it with the rules of that day";
const WITHDRAWS = "withdraws a price without touching the quotes that hold it";
const LINKS = "links a price to one article once";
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
    "card.id is null or card.state<>'enabled'",
    "card.id is null",
  ),
  damaged: mutant(
    STOPPED,
    "integrity_failed=true",
    rules,
    "if card.integrity_failed then",
    "if false then",
  ),
  package: mutant(
    STOPPED,
    `manifest=manifest||'{"version":"9.0.0"}'`,
    rules,
    "and g.manifest=card.manifest",
    "",
  ),
  kind_gone: mutant(
    STOPPED,
    "kind gone",
    rules,
    `coalesce(rules,'{"problem":"plugin_changed"}')`,
    "rules",
  ),
  only_checked: mutant(
    STOPPED,
    "other state='disabled'",
    problem,
    "and (x.data is not null\n    or exists(select from weft.quote_line_kinds k where k.key=x.kind and k.checked))",
    "",
  ),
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
    "price.amount_minor is distinct from p_seen",
    "false",
  ),
  open: mutant(OPEN, "accept", problem, "if verdict ? 'open' then", "if false then"),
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
  hand_kind: mutant(WRITERS, "hand kind", guard, "if l.data is null then", "if false then"),
  hand_price: mutant(
    WRITERS,
    "hand price",
    guard,
    "elsif price.line_kind is not null and not copied",
    "elsif false",
  ),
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
    guard,
    "or l.body not in (verdict#>>'{text,it}',verdict#>>'{text,en}')",
    "",
  ),
  amount: mutant(
    WRITERS,
    "amount",
    guard,
    "l.unit_minor is distinct from price.amount_minor",
    "false",
  ),
  article: mutant(
    WRITERS,
    "price",
    guard,
    "(price.line_kind,price.line_item) is distinct from (l.kind,verdict->'item')",
    "false",
  ),
  copy_price: mutant(COPIES, "new price", guard, "not copied and (l.unit_minor", "(l.unit_minor"),
  copy_rules: mutant(
    COPIES,
    "revise",
    guard,
    "problem:=verdict->>'problem';",
    "problem:=case when not copied then verdict->>'problem' end;",
  ),
  copy_withdrawn: mutant(
    WITHDRAWS,
    "withdrawn copy",
    guard,
    "and price.withdrawn_at is not null and not copied",
    "and price.withdrawn_at is not null",
  ),
  withdrawn_new: mutant(
    WITHDRAWS,
    "new line",
    add,
    "when price.withdrawn_at is not null then 'price_withdrawn'",
    "",
  ),
  withdrawn_other: mutant(
    WITHDRAWS,
    "other product",
    guard,
    "if problem is null and price.withdrawn_at is not null",
    "if false",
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
    "and p.line_item=item and p.withdrawn_at is null",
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
};
