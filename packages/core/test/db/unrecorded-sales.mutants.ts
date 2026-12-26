// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the contacts and documents that left something out (0175): one for each guard.
// MUTANT_SUITE=unrecorded-sales scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const contact =
  "weft.import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean)";
const sale = "weft.import_sales_revision(uuid,bytea,text,text,text,jsonb)";
const list = "weft.sales_history(uuid,uuid,text,text,integer)";
const collect = "weft.receivables(uuid,jsonb)";
const payments = "weft.payment_view(uuid)";
const kept = "weft.sales_payload(weft.sales_revisions)";
const moneys = "weft.payment_currencies(uuid)";
const plain = "weft.sales_label(text)";
const queue = "weft.after_sales_queue(boolean,integer,text,integer,uuid)";

const BEFORE = "keeps what was imported before the upgrade, and the same package answers the same";
const IGNORED = "does not read as a declaration what the version before ignored";
const TWO = "refuses money on a balance that already has two currencies, and says why";
const CENTS = "refuses money on a balance in a currency without cents, and reads it as before";
const ONE = "keeps one currency for all the documents of one balance";
const CONTACT = "stops a contact that has no author and does not say so, or says both";
const LEARNS = "imports a contact whose author is not recorded, and learns the author later";
const WHOLE = "merges, passes, exports and erases contacts and documents without an author";
const AUTHOR = "imports a document whose author is not recorded, with each of its revisions";
const TAXES = "takes a known total whose taxes were not recorded, and no tax beside it";
const LABEL = "gives an order without a number a label, which is never a number";
const PLAIN = "takes in a label only what every reader handles";
const SHARED = "keeps one balance for the orders of one quote, with and without a number";
const AFTER = "finds an order by its label in after-sales, and shows it as one";
const CONSTRAINT = "refuses in the database each of these holes on what was not imported";

const refused = (fails: string, from: string, to: string) =>
  mutant(LABEL, `label ${fails}`, sale, from, to);
const untaxed = (fails: string, from: string, to: string) =>
  mutant(TAXES, `taxes ${fails}`, sale, from, to);
const recorded = (table: string, name: string, fails: string, from: string, to: string) =>
  mutant(CONSTRAINT, fails, `constraint weft.${table} ${table}_${name}`, from, to);

export const SALES_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  contactBoth: mutant(
    CONTACT,
    "database both",
    contact,
    "when p_author_not_recorded then p_created_by is null",
    "when p_author_not_recorded then true",
  ),
  contactLater: mutant(
    LEARNS,
    "learned",
    contact,
    "coalesce(created_by, p_created_by)",
    "created_by",
  ),
  contactFirst: mutant(
    LEARNS,
    "another author",
    contact,
    "coalesce(created_by, p_created_by)",
    "coalesce(p_created_by, created_by)",
  ),
  contactReceipt: mutant(
    LEARNS,
    "another author in the history",
    contact,
    "returning created_by into p_created_by",
    "",
  ),
  contactBatch: mutant(
    CONTACT,
    "database no batch",
    contact,
    "if p_batch_key is null then",
    "if false then",
  ),
  contactHistory: mutant(
    LEARNS,
    "history",
    "weft.record_history_before_record_ai(text,uuid,uuid)",
    "when src.source is not null then '{\"originalAuthorNotRecorded\":true}'",
    "when false then '{}'",
  ),
  oldUnmerge: mutant(
    BEFORE,
    "merge repeated",
    "weft.history_merge_state(uuid,uuid,uuid)",
    "to_jsonb(c) - 'receipt_id'",
    "to_jsonb(c)",
  ),
  contactAuthor: recorded(
    "contacts",
    "author_recorded",
    "contact",
    "(created_by IS NOT NULL)",
    "true",
  ),
  saleAuthor: mutant(
    AUTHOR,
    "author missing",
    sale,
    "and weft.import_person_in_company(tenant,author,null) is not true)",
    "and author is not null and weft.import_person_in_company(tenant,author,null) is not true)",
  ),
  saleBoth: mutant(
    AUTHOR,
    "author both",
    sale,
    "not weft.import_unrecorded(p_row,'authorId','authorNotRecorded')",
    "not p_row ? 'authorNotRecorded'",
  ),
  saleExport: mutant(
    WHOLE,
    "exported",
    "weft.person_request(uuid,text)",
    "when r.author_not_recorded",
    "when false",
  ),
  sameRow: mutant(
    IGNORED,
    "same row with a label beside a number",
    sale,
    "if p_batch_key is not null and",
    "if false and",
  ),
  keptLabel: mutant(
    IGNORED,
    "read with a label beside a number",
    kept,
    "r.payload #- '{document,label}'",
    "r.payload",
  ),
  keptTaxes: mutant(
    IGNORED,
    "read with taxes declared false",
    kept,
    "named #- '{document,money,taxesNotRecorded}'",
    "named",
  ),
  keptAuthor: mutant(
    IGNORED,
    "read with an author declared",
    kept,
    "taxes-'authorNotRecorded'",
    "taxes",
  ),
  keptList: mutant(
    IGNORED,
    "listed with taxes declared",
    list,
    "when r.taxes_not_recorded",
    "when r.payload#>'{document,money,taxesNotRecorded}'='true'",
  ),
  keptExport: mutant(
    IGNORED,
    "exported before",
    "weft.person_request(uuid,text)",
    "when r.author_not_recorded",
    "when r.payload ? 'authorNotRecorded'",
  ),
  keptDocument: mutant(
    IGNORED,
    "exported before",
    "weft.person_request(uuid,text)",
    "weft.sales_payload(r)->'document'",
    "r.payload->'document'",
  ),
  currencyRefused: mutant(
    ONE,
    "paid order",
    sale,
    "if array_remove(",
    "if false and array_remove(",
  ),
  currencySilent: mutant(ONE, "no amount", sale, "and money->>'currency' is not null", ""),
  currencyOrders: mutant(ONE, "orders alone", moneys, "and o.quote_id=q.id", "and false"),
  currencyChain: mutant(ONE, "paid order", moneys, "select q.payload union all", ""),
  currencyView: mutant(TWO, "two currencies", payments, "if cardinality(currencies)>1", "if false"),
  currencyEditable: mutant(
    TWO,
    "two currencies",
    payments,
    "collector is not null and currencies is null",
    "collector is not null",
  ),
  currencyPaid: mutant(
    TWO,
    "new payment",
    "weft.post_historic_payment(uuid,uuid,uuid,jsonb)",
    "if snapshot ? 'currencies' then",
    "if false then",
  ),
  currencyImported: mutant(
    TWO,
    "imported payment",
    "weft.import_payment(uuid,bytea,text,text,text,jsonb)",
    "if cardinality(weft.payment_currencies(root))>1",
    "if false",
  ),
  centsView: mutant(
    CENTS,
    "no cents",
    payments,
    "if not weft.sales_currency(",
    "if false and not weft.sales_currency(",
  ),
  centsEditable: mutant(CENTS, "no cents", payments, "and uncounted is null", ""),
  centsPaid: mutant(
    CENTS,
    "new payment",
    "weft.post_historic_payment(uuid,uuid,uuid,jsonb)",
    "if snapshot ? 'currencyWithoutCents' then",
    "if false then",
  ),
  centsImported: mutant(
    CENTS,
    "imported payment",
    "weft.import_payment(uuid,bytea,text,text,text,jsonb)",
    "if not weft.sales_currency(",
    "if false and not weft.sales_currency(",
  ),
  currencyListed: mutant(TWO, "listed without a sum", collect, "or b.currencies is not null", ""),
  currencyNamed: mutant(
    TWO,
    "listed without a sum",
    collect,
    "case when m.currencies is null then m.currency end",
    "m.currency",
  ),
  currencyTotals: mutant(
    TWO,
    "no total of two currencies",
    collect,
    "where currencies is null and state",
    "where state",
  ),
  taxesDeclared: untaxed(
    "false",
    "weft.import_unrecorded(money,'vatMinor','taxesNotRecorded')",
    "money ? 'taxesNotRecorded'",
  ),
  taxesBeside: untaxed(
    "a rate",
    "and money-array['currency','payableMinor','taxesNotRecorded']='{}'",
    "",
  ),
  taxesCurrency: untaxed(
    "no currency",
    "if (jsonb_typeof(money->'currency')='string' and weft.sales_currency(money->>'currency')\n        and money-",
    "if (money-",
  ),
  taxesCents: untaxed(
    "no cents",
    "weft.sales_currency(money->>'currency')\n        and money-",
    "money->>'currency' ~ '^[A-Z]{3}$'\n        and money-",
  ),
  completeCents: mutant(
    TAXES,
    "library complete, no cents",
    sale,
    "weft.sales_currency(money->>'currency')\n      and jsonb_typeof(money->'regime')",
    "money->>'currency' ~ '^[A-Z]{3}$'\n      and jsonb_typeof(money->'regime')",
  ),
  taxesTotal: untaxed("no total", "    perform weft.sales_minor(money->'payableMinor');\n", ""),
  taxedLine: untaxed("a taxed line", "or untaxed or not", "or not"),
  taxesListed: mutant(TAXES, "list", list, "when r.taxes_not_recorded", "when false"),
  taxesCollected: mutant(
    TAXES,
    "to collect",
    collect,
    "r.taxes_not_recorded,m.currencies,true",
    "false,m.currencies,true",
  ),
  labelText: refused("empty", "and weft.sales_label(tag)", ""),
  labelSpaces: mutant(LABEL, "label spaces", plain, "label !~ '^ |  | $' and", ""),
  labelWide: mutant(LABEL, "label another space first", plain, "\\u00a1-", "\\u00a0-"),
  labelLong: mutant(LABEL, "label long", plain, "between 1 and 120", "> 0"),
  labelPrinted: mutant(PLAIN, "printed", plain, "\\u2116]", "\\u2116\\u2603]"),
  labelBoth: refused("both", "and not doc ? 'number' and", "and"),
  labelSequence: refused("a sequence", "array['year','sequence']", "array['year']"),
  labelYear: refused("a year", "array['year','sequence']", "array['sequence']"),
  labelTaken: refused("a number that exists", "n.number_key=weft.document_key(tag)", "false"),
  labelRevision: mutant(
    LABEL,
    "revision with another label",
    sale,
    "and r.label is not distinct from tag",
    "",
  ),
  labelCounter: mutant(
    LABEL,
    "label a number that exists",
    sale,
    "if previous is null and tag is not null then",
    "if false then",
  ),
  labelFound: mutant(
    LABEL,
    "found by its label",
    list,
    "p_number in (r.number,r.label)",
    "p_number=r.number",
  ),
  labelCollected: mutant(
    LABEL,
    "label to collect",
    collect,
    "m.number,m.label,r.taxes_not_recorded",
    "m.number,null::text,r.taxes_not_recorded",
  ),
  labelPaid: mutant(LABEL, "one balance", payments, "when tag is not null", "when false"),
  labelMovement: mutant(LABEL, "one balance", payments, "'label',r.label,", ""),
  labelChain: mutant(
    LABEL,
    "apart",
    "weft.payment_history_root(uuid)",
    "first.chain_key=coalesce(q.chain_key,r.chain_key)",
    "coalesce(first.number,first.label)=coalesce(q.number,q.label,r.number,r.label)",
  ),
  labelPages: mutant(
    LABEL,
    "page after 0",
    list,
    "r.chain_key>p_after_number",
    "r.number>p_after_number",
  ),
  sharedPaid: mutant(
    SHARED,
    "payments",
    "weft.payment_orders(uuid)",
    "select distinct r.chain_key",
    "select distinct '0'||r.number",
  ),
  sharedCollected: mutant(
    SHARED,
    "to collect",
    collect,
    "array_agg(distinct chain_key order by chain_key)",
    "array_agg(distinct '0'||number order by '0'||number)",
  ),
  afterFound: mutant(
    AFTER,
    "by label",
    queue,
    "strpos(lower(coalesce(o.number,o.label)),",
    "strpos(lower(o.number),",
  ),
  afterCase: mutant(AFTER, "case", queue, "'label',h.label,", ""),
  authorConstraint: recorded(
    "sales_revisions",
    "author_recorded",
    "author",
    "(receipt_id IS NOT NULL) AND",
    "",
  ),
  taxesConstraint: recorded(
    "sales_revisions",
    "taxes_recorded",
    "taxes",
    "(receipt_id IS NOT NULL) AND",
    "",
  ),
  centsConstraint: recorded(
    "sales_revisions",
    "taxes_recorded",
    "total without cents",
    "AND weft.sales_currency((payload #>> '{document,money,currency}'::text[]))",
    "",
  ),
  ...Object.fromEntries(
    [
      ["contacts", "contact"],
      ["sales_revisions", "sale"],
      ["notes", "note"],
      ["contact_status_changes", "status"],
      ["activities", "activity"],
    ].map(([table = "", row]) => [
      `receipt_${table}`,
      recorded(
        table,
        "receipt",
        `receipt of another ${row}`,
        "(company_id, receipt_id, id) REFERENCES weft.import_records(company_id, id, target_id)",
        "(company_id, receipt_id) REFERENCES weft.import_records(company_id, id)",
      ),
    ]),
  ),
  labelConstraint: recorded(
    "sales_revisions",
    "label",
    "label",
    "(receipt_id IS NOT NULL) AND",
    "",
  ),
  labelKind: recorded(
    "sales_revisions",
    "label",
    "label of a quote",
    "(kind = 'order'::text) AND",
    "",
  ),
  nameConstraint: recorded(
    "sales_revisions",
    "name",
    "two names",
    "(num_nonnulls(number, label) = 1)",
    "(num_nonnulls(number, label) >= 1)",
  ),
};
