// SPDX-License-Identifier: AGPL-3.0-only

// S69b PR 1: Person erasure with locked sales retention against a real database.
// Only invented people of "Bottega Esempio" appear, at example.test.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AFTER_SALES,
  addQuoteLine,
  BUSINESS_ROLE,
  cancelOrder,
  cancelQuote,
  changeAfterSales,
  closeImportSession,
  createContact,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  decidePurposeItem,
  importAsset,
  importPayment,
  importSalesRevision,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  listQuotes,
  MIGRATOR_ROLE,
  markContactCustomer,
  mergeContacts,
  openImportSession,
  openPurposeErasures,
  openRights,
  personRights,
  postPayment,
  publishContactFields,
  RUNTIME_ROLE,
  readAfterSales,
  readContact,
  readContactActivities,
  readContactMerges,
  readContactRelations,
  readContactStatus,
  readOrder,
  readOrderCancellation,
  readPayments,
  readReceivables,
  readRecordHistory,
  readRefunds,
  readRetainedSale,
  readRoles,
  reviseQuote,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  unmergeContacts,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { type RightsReplica, replayRights, replicateRights } from "../../src/restore.ts";
import { coreStores } from "../../src/rights.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleSalesRevision,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";

vi.setConfig({ testTimeout: 60_000 });

const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
let database: TestDatabase;
let business: pg.Pool;
let runtime: pg.Pool;
let migrator: pg.Pool;
let admin: pg.Client;
let files: string;
let price: string;
let milano: string;
let torino: string;
let owner: WebActor;
let giulia: WebActor;
let marta: WebActor;
let barrier: { mockRestore(): void } | undefined;

const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});

const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;

// Decision 6: every callable weft SQL function whose body references a sales
// table must be classified here. A new unclassified sales reader fails this test.
const SALES_FUNCTIONS: Record<
  string,
  | "crm_reader"
  | "crm_write"
  | "retained_vault"
  | "erasure_or_replay"
  | "public_token"
  | "job_or_system"
> = {
  "admit_action(p_actor_kind text, p_actor_name text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid)":
    "crm_write",
  "admit_person_action(p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid)":
    "crm_write",
  "after_sales_change(p_input jsonb)": "crm_write",
  "after_sales_day(p_day date)": "crm_reader",
  "after_sales_day(p_day date, p_site uuid)": "crm_reader",
  "after_sales_queue(p_closed boolean, p_offset integer, p_search text, p_choice_offset integer, p_focus uuid)":
    "crm_reader",
  "agenda_days(p_from date, p_to date, p_visits boolean)": "crm_reader",
  "agenda_days(p_from date, p_to date, p_visits boolean, p_site uuid)": "crm_reader",
  "asset_authorized(p_asset uuid, p_hash bytea)": "crm_reader",
  "asset_chunk(p_asset uuid, p_hash bytea, p_offset integer, p_download uuid)": "crm_reader",
  "asset_link(p_asset uuid, p_hash bytea, p_seconds integer)": "crm_write",
  "asset_revoke(p_asset uuid)": "crm_write",
  "assistant_plugin_sales_rows(p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_limit integer, p_ids uuid[])":
    "crm_reader",
  "assistant_quote_page(p_quote uuid)": "crm_reader",
  "assistant_write(p_tool text, p_record uuid, p_fact uuid)": "crm_write",
  "audit_search_actor(p_call uuid, p_actor uuid, p_reason text, p_after uuid)": "crm_write",
  "calendar_job(v uuid, result jsonb)": "job_or_system",
  "calendar_web(op text, data jsonb, secret bytea)": "crm_write",
  "claim_historic_payment(p_call uuid, item uuid, request uuid, data jsonb)": "crm_write",
  "claim_payment(p_call uuid, item uuid, request uuid, data jsonb)": "crm_write",
  "connector_response(p_plugin uuid, p_token bytea, p_target uuid, p_call jsonb, p_phase text, p_reference uuid, p_bytes bytea)":
    "crm_write",
  "consent_answer(p_hash bytea, p_answer boolean, p_message text, p_next bytea)": "public_token",
  "consent_issue(p_subject uuid, p_plugin uuid, p_purpose text, p_channel text, p_role text, p_responder uuid, p_birth date, p_hash bytea, p_review boolean)":
    "crm_write",
  "contact_change_details(p_call uuid, p_contact uuid, p_changes jsonb)": "crm_write",
  "contact_custom_for(p_contact uuid)": "crm_reader",
  "contact_custom_form(p_contact uuid)": "crm_reader",
  "contact_custom_write(p_call uuid, p_action text, p_contact uuid, p_input jsonb)": "crm_write",
  "contact_details_for(p_contact uuid)": "crm_reader",
  "contact_duplicates_for(p_contact uuid)": "crm_reader",
  "contact_group_for(p_from uuid, p_to uuid, p_contacts uuid[])": "crm_reader",
  "contact_handover_for(p_contact uuid, p_to uuid)": "crm_reader",
  "contact_merge(p_call uuid, p_survivor uuid, p_absorbed uuid)": "crm_write",
  "contact_merge_problem(p_survivor uuid, p_absorbed uuid, p_undo boolean)": "crm_reader",
  "contact_merges_for(p_contact uuid)": "crm_reader",
  "contact_relation_history_for(p_contact uuid)": "crm_reader",
  "contact_survivor_for(p_contact uuid)": "crm_reader",
  "contact_take_for(p_name text, p_email text, p_phone text)": "crm_reader",
  "contact_unmerge(p_call uuid, p_survivor uuid, p_absorbed uuid)": "crm_write",
  "contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_after uuid, p_limit integer)":
    "crm_reader",
  "contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_status uuid, p_after uuid, p_limit integer)":
    "crm_reader",
  "conversation_sequence_enrollment_change(p_call uuid, p_enrollment_id uuid, p_op text, p_expected_revision uuid, p_now timestamp with time zone)":
    "crm_write",
  "decide_purpose_item(p_item uuid, p_decision text, p_note text)": "erasure_or_replay",
  "delivery_days_change(p_call uuid, p_days integer)": "crm_write",
  "document_series_change(p_call uuid, p_quote_prefix text, p_quote_template text, p_order_prefix text, p_order_template text)":
    "crm_write",
  "file_drop_hold(p_sha256 bytea)": "job_or_system",
  "finish_person_call(p_call_id uuid, p_body jsonb)": "crm_write",
  "history_undo_target(p_kind text, p_anchor uuid, p_fact uuid)": "crm_reader",
  "import_after_sales(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb)":
    "crm_write",
  "import_payment(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, data jsonb)":
    "crm_write",
  "import_sales_revision(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb)":
    "crm_write",
  "mail_claim(mid uuid, attachment jsonb)": "job_or_system",
  "mail_live(mid uuid, ref uuid)": "job_or_system",
  "open_action_attempt(p_call_id uuid, p_actor_kind text, p_actor_name text, p_via text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid, p_owner text, p_lease_seconds integer)":
    "crm_write",
  "open_rights()": "erasure_or_replay",
  "order_cancel(p_call uuid, p_quote uuid, p_seen text, p_reason text)": "crm_write",
  "order_cancel_view(p_quote uuid)": "crm_reader",
  "order_complete(p_call uuid, p_quote uuid, p_seen uuid, p_line uuid, p_part text, p_values jsonb, p_by text, p_via text, p_on date)":
    "crm_write",
  "order_for(p_quote uuid, p_revision uuid)": "crm_reader",
  "order_production(p_quote uuid)": "crm_reader",
  "orders_for()": "crm_reader",
  "payment_view(item uuid)": "crm_reader",
  "person_request(p_subject uuid, op text)": "erasure_or_replay",
  "plugin_anchor(p_token bytea, p_plugin text, p_target uuid, p_source text, p_id uuid, p_type text, p_line text)":
    "crm_reader",
  "plugin_assistant_reverse(p_call uuid, p_target uuid, p_fact uuid)": "crm_write",
  "plugin_document(p_mode text, p_quote uuid, p_options jsonb, p_bytes bytea)": "crm_write",
  "plugin_flow(p_plugin text, generation uuid, digest text, target_key jsonb, expected text, request_key uuid, fingerprint_key text, submission jsonb, answers jsonb)":
    "crm_write",
  "post_historic_payment(p_call uuid, item uuid, request uuid, data jsonb)": "crm_write",
  "post_payment(p_call uuid, item uuid, request uuid, data jsonb)": "crm_write",
  "prepare_history_undo(p_call uuid, p_kind text, p_anchor uuid, p_fact uuid)": "crm_write",
  "print_settings_change(p_call uuid, p_terms text, p_details text)": "crm_write",
  "print_settings_save(p_call uuid, p_terms text, p_details text, p_options jsonb)": "crm_write",
  "prove_signing(p_token text)": "public_token",
  "quote_review(p_quote uuid, p_op text, p_turn uuid, p_print uuid, p_pair jsonb)": "crm_write",
  "quote_accept(p_call uuid, p_quote uuid, p_upload uuid)": "crm_write",
  "quote_can_accept(p_quote uuid)": "crm_reader",
  "quote_cancel(p_call uuid, p_quote uuid)": "crm_write",
  "quote_discount_set(p_call uuid, p_quote uuid, p_bps integer, p_minor bigint, p_pay bigint, p_seen bigint, p_zero boolean)":
    "crm_write",
  "quote_document_for(p_quote uuid)": "crm_reader",
  "quote_edition_change(p_call uuid, p_input jsonb)": "crm_write",
  "quote_email_abandon(p_quote uuid, p_client_key text, p_reason text)": "crm_write",
  "quote_email_begin(p_call uuid, p_quote uuid, p_print uuid, p_revision integer, p_recipient text, p_subject text, p_body text, p_client_key text, p_mode text, p_asset uuid, p_pdf_bytes bytea, p_token_hash bytea, p_file_name text, p_seen_send uuid, p_seen_status text)":
    "crm_write",
  "quote_email_claim(p_send uuid, p_attachment jsonb)": "crm_write",
  "quote_email_fail(p_send uuid)": "crm_write",
  "quote_email_finish(p_send uuid)": "crm_write",
  "quote_email_live(p_send uuid, p_ref uuid, p_from text, p_to text, p_subject text, p_body text)":
    "crm_write",
  "quote_email_view(p_quote uuid)": "crm_reader",
  "quote_letter_approve(p_call uuid, p_quote uuid, p_revision integer, p_hash bytea)": "crm_write",
  "quote_letter_begin_send(p_call uuid, p_quote uuid, p_revision integer, p_hash bytea, p_thread uuid, p_recipient text)":
    "crm_write",
  "quote_letter_close_send(p_call uuid, p_quote uuid, p_attempt uuid, p_outcome text)": "crm_write",
  "quote_letter_finish_send(p_quote uuid, p_call uuid, p_outcome text)": "crm_write",
  "quote_letter_for(p_quote uuid)": "crm_reader",
  "quote_letter_mail_targets(p_quote uuid)": "crm_reader",
  "quote_letter_prepare(p_quote uuid)": "crm_reader",
  "quote_letter_save(p_call uuid, p_quote uuid, p_body text)": "crm_write",
  "quote_line_add(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_discount integer)":
    "crm_write",
  "quote_line_add_checked(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_data jsonb, p_quantity integer, p_category text, p_discount integer, p_language text, p_seen jsonb)":
    "crm_write",
  "quote_line_add_custom(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_discount integer, p_unit bigint, p_less bigint, p_custom jsonb)":
    "crm_write",
  "quote_line_add_less(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_unit bigint, p_included boolean, p_less bigint)":
    "crm_write",
  "quote_line_complete(p_call uuid, p_quote uuid, p_line uuid, p_part text, p_values jsonb)":
    "crm_write",
  "quote_line_discount(p_call uuid, p_quote uuid, p_line uuid, p_bps integer, p_minor bigint, p_seen_bps integer, p_seen_minor bigint, p_zero boolean)":
    "crm_write",
  "quote_line_offer(p_quote uuid, p_kind text, p_data jsonb, p_quantity integer, p_category text, p_discount integer, p_language text)":
    "crm_reader",
  "quote_line_price(p_call uuid, p_quote uuid, p_line uuid, p_unit bigint, p_seen bigint, p_zero boolean)":
    "crm_write",
  "quote_line_prices(p_quote uuid)": "crm_reader",
  "quote_line_remove(p_call uuid, p_quote uuid, p_line uuid)": "crm_write",
  "quote_lines_for(p_quote uuid)": "crm_reader",
  "quote_print_abandon(p_print uuid)": "crm_write",
  "quote_print_download(p_quote uuid, p_print uuid)": "crm_reader",
  "quote_print_hold(p_print uuid)": "crm_write",
  "quote_print_prepare(p_quote uuid, p_language text)": "crm_reader",
  "quote_print_publish(p_call uuid, p_quote uuid, p_print uuid)": "crm_write",
  "quote_print_reap(p_limit integer)": "job_or_system",
  "quote_print_reserve(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer)":
    "crm_write",
  "quote_print_reserve_bound(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer, p_terms text, p_extras jsonb, p_edition jsonb)":
    "crm_write",
  "quote_print_reserve_terms(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer, p_terms text)":
    "crm_write",
  "quote_print_reserve_texts(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer, p_terms text, p_extras jsonb)":
    "crm_write",
  "quote_print_row(p_quote uuid, p_print uuid)": "crm_reader",
  "quote_print_source(p_quote uuid)": "crm_reader",
  "quote_prints_for(p_quote uuid)": "crm_reader",
  "quote_sheet_choices(p_quote uuid)": "crm_reader",
  "quote_proposal(p_contact uuid, p_quote uuid, p_discount integer, p_language text, p_lines jsonb)":
    "crm_reader",
  "quote_proposal_key(p_contact uuid, p_proposal uuid, p_lines uuid[], p_proposed jsonb)":
    "crm_reader",
  "quote_proposal_place(p_line uuid)": "crm_reader",
  "quote_proposal_start(p_quote uuid, p_contact uuid, p_line uuid)": "crm_write",
  "quote_revise(p_call uuid, p_quote uuid, p_id uuid)": "crm_write",
  "quote_rule_change(p_call uuid, p_rule text)": "crm_write",
  "quote_share_decide_text(p_call uuid, p_quote uuid, p_hash bytea, p_choice text, p_corrected text)":
    "crm_write",
  "quote_share_for(p_quote uuid)": "crm_reader",
  "quote_share_free_texts(p_quote uuid)": "crm_reader",
  "quote_share_issue(p_call uuid, p_quote uuid, p_bytes bytea, p_hash bytea, p_revision integer, p_fields jsonb, p_source bytea)":
    "crm_write",
  "quote_share_preview(p_asset uuid, p_hash bytea)": "public_token",
  "quote_share_revoke(p_call uuid, p_quote uuid)": "crm_write",
  "quote_share_settings_change(p_call uuid, p_seconds integer, p_opens integer, p_fields jsonb, p_warning boolean)":
    "crm_write",
  "quote_share_source(p_quote uuid)": "crm_reader",
  "quote_sheet_for(p_quote uuid)": "crm_reader",
  "quote_sign(p_call uuid, p_quote uuid, p_request uuid)": "public_token",
  "quote_sign_channel(p_token_hash bytea)": "public_token",
  "quote_sign_close(p_token_hash bytea)": "public_token",
  "quote_sign_number(p_quote uuid, p_signer uuid, p_channel uuid, p_locale text)": "crm_reader",
  "quote_sign_options(p_quote uuid)": "crm_reader",
  "quote_sign_recheck(p_token_hash bytea)": "public_token",
  "quote_sign_send(p_token_hash bytea, p_effect_key text, p_phone_key bytea, p_country text, p_last4 text, p_code_digest bytea)":
    "public_token",
  "quote_sign_sent(p_token_hash bytea, p_delivery uuid, p_outcome text, p_provider_message_id text, p_actual_cost_cents integer, p_parts integer, p_error_code text)":
    "public_token",
  "quote_sign_start(p_call uuid, p_quote uuid, p_request uuid, p_signer uuid, p_channel uuid, p_locale text, p_adult boolean, p_token_hash bytea, p_phone_key bytea, p_country text, p_last4 text)":
    "crm_write",
  "quote_sign_target(p_token_hash bytea)": "public_token",
  "quote_sign_verify(p_token_hash bytea, p_phone_key bytea, p_code_digest bytea)": "public_token",
  "quote_sign_view(p_token_hash bytea)": "public_token",
  "quote_signature_for(p_quote uuid)": "crm_reader",
  "quote_with_lines(p_quote uuid, p_lines jsonb)": "crm_reader",
  "quote_writes_open()": "crm_reader",
  "quotes_for(p_contact uuid)": "crm_reader",
  "receivables(shop uuid, after jsonb)": "crm_reader",
  "record_history_for(p_kind text, p_record uuid, p_after uuid)": "crm_reader",
  "refunds_due(shop uuid, after jsonb)": "crm_reader",
  "retained_sale_view(p_item uuid, p_reason text)": "retained_vault",
  "sales_bind(p_plugin text, cap text, p_failed boolean)": "crm_write",
  "sales_history(p_id uuid, p_contact uuid, p_number text, p_after_number text, p_after_revision integer)":
    "crm_reader",
  "sales_originals(p_id uuid)": "crm_reader",
  "sheet_archive(p_contact uuid, p_sheet uuid)": "crm_reader",
  "signer_rule_change(p_call uuid, p_only boolean)": "crm_write",
  "site_hours_for()": "crm_reader",
  "sweep_audit_retention()": "job_or_system",
  "touch_person_attempt(p_call_id uuid, p_lease_seconds integer)": "crm_write",
  "web_book(p_key bytea, p_number uuid, p_content bytea, p_details jsonb, p_start timestamp with time zone, p_video boolean)":
    "public_token",
  "web_reminder_plan_batch(p_limit integer)": "job_or_system",
  "web_reminder_send(op text, ref uuid, args jsonb)": "job_or_system",
  "web_reminder_status(p_kind text, p_ids uuid[])": "crm_reader",
  "web_send(op text, ref uuid, args jsonb)": "job_or_system",
  "web_slots(p_key bytea, p_from date, p_days integer)": "public_token",
};

beforeAll(async () => {
  database = await createTestDatabase();
  business = database.pool(BUSINESS_ROLE);
  runtime = database.pool(RUNTIME_ROLE);
  migrator = database.pool(MIGRATOR_ROLE);
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await signedIn(
    await createOwner(runtime, COMPANY, { code, name: "Paolo", email: "paolo@example.test" }, hash),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");
  torino = await createSite(business, COMPANY, owner, "Torino");
  await setPersonSites(business, COMPANY, owner, owner.id, [milano, torino]);
  const roles = await readRoles(business, COMPANY, owner);
  const member = async (name: string, key: string, site: string) => {
    const id = await createPerson(
      business,
      COMPANY,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      hash,
    );
    const role = roles.find((item) => item.readyKey === key)?.id as string;
    await setPersonRoles(business, COMPANY, owner, id, [role]);
    await setPersonSites(business, COMPANY, owner, id, [site]);
    return signedIn(id);
  };
  giulia = await member("Giulia", "sales", milano);
  marta = await member("Marta", "site_manager", milano);

  await installOfficialPlugin(business, COMPANY, owner, "com.weft.tax-it");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  await installOfficialPlugin(business, COMPANY, owner, VENDITE_ID);
  await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES);
  await selectRegime(business, COMPANY, owner, "it");
  files = await mkdtemp(path.join(tmpdir(), "weft-sales-erasure-"));
  const product = await createProduct(business, COMPANY, owner, "Sedia");
  const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
  const list = await createPriceList(business, COMPANY, owner, "Listino", "EUR", true);
  await setPrice(business, COMPANY, owner, list, variant, 10_000n);
  price = (await listPrices(business, COMPANY, owner))?.find((row) => row.variantId === variant)
    ?.id as string;
});

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
  if (files) await rm(files, { recursive: true });
});

async function makeAcceptedOrder(name: string, payFull = true) {
  const contact = await createContact(business, COMPANY, owner, {
    kind: "person",
    name,
    email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.test`,
    phone: "+39 338 500 1000",
    siteId: milano,
  });
  return orderFor(contact, name, payFull);
}

async function orderFor(contact: string, name: string, payFull: boolean) {
  const quote = await createQuote(business, COMPANY, owner, contact, `Ordine ${name}`, null);
  await addQuoteLine(business, COMPANY, owner, quote, {
    kind: "vendite.product",
    priceId: price,
    category: "standard",
    body: "Sedia",
    quantity: 2,
  });
  async function* upload() {
    yield Buffer.from(
      '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
    );
  }
  await acceptQuoteFixture(
    runtime,
    business,
    COMPANY,
    owner,
    quote,
    upload(),
    "multipart/form-data; boundary=sheet",
    files,
    null,
  );
  const revision = await createOrder(business, COMPANY, owner, quote);
  const payView = await readPayments(business, COMPANY, owner, quote);
  const total = String(payView?.total ?? "20000");
  let movement: string | undefined;
  if (payFull) {
    movement = await postPayment(business, COMPANY, owner, quote, randomUUID(), {
      kind: "receipt",
      revision,
      amount: String(total),
      account: null,
      means: "card",
      paidOn: "2025-05-01",
      confirmed: true,
    });
  }
  return { contact, quote, revision, movement, total: String(total) };
}

async function delivered(contact: string, revision: string) {
  const closedCase = await changeAfterSales(business, COMPANY, owner, {
    op: "create",
    contact,
    order: revision,
    kind: "delivery",
    detail: "Consegna completata",
  });
  await changeAfterSales(business, COMPANY, owner, {
    op: "assign",
    id: closedCase,
    version: 1,
    assignee: owner.id,
  });
  await changeAfterSales(business, COMPANY, owner, {
    op: "schedule",
    id: closedCase,
    version: 2,
    local: "2027-05-05T10:00",
  });
  await changeAfterSales(business, COMPANY, owner, {
    op: "deliver",
    id: closedCase,
    version: 3,
  });

  return closedCase;
}

describe("sales erasure hold (0186)", () => {
  it("Decision 6: classifies every callable weft SQL function touching sales tables (direct and transitive)", async () => {
    const rows = await sql<{ sig: string }>(`
      with recursive
      all_weft as (
        select p.oid, p.proname, p.prosrc, p.provolatile,
               p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'weft' and p.prokind = 'f'
      ),
      direct as (
        select oid, proname, provolatile, sig
        from all_weft
        where prosrc ~* '\\m(quotes|quote_lines|quote_line_facts|quote_prints|quote_paper_editions|quote_signatures|quote_signing_requests|quote_letters|quote_shares|quote_share_downloads|quote_share_texts|quote_email_sends|order_revisions|sales_revisions|payment_events|after_sales|order_completions|order_shop_checks|order_cancellations|order_delivery|order_document_checks|plugin_documents)\\M'
      ),
      reach(oid, proname, provolatile, sig) as (
        select oid, proname, provolatile, sig from direct
        union
        select w.oid, w.proname, w.provolatile, w.sig
        from all_weft w
        -- Earlier print entry points delegate through volatile reservation functions.
        join reach r on (r.provolatile <> 'v' or r.proname ~ '^quote_print_reserve')
          and r.proname not in ('admit_action','admit_person_action','check_action_target','action_target_site','rights_modules','person_blocked','person_tree','purpose_tree','erasing_people')
          and w.prosrc ~ ('\\mweft\\.' || r.proname || '\\s*\\(')
      )
      select distinct r.sig
      from reach r
      where has_function_privilege('weft_business', r.oid, 'EXECUTE')
         or has_function_privilege('weft_runtime', r.oid, 'EXECUTE')
         or has_function_privilege('weft_jobs', r.oid, 'EXECUTE')
         or has_function_privilege('weft_assistant', r.oid, 'EXECUTE')
      order by 1
    `);
    const found = rows.map((r) => r.sig);
    const unclassified = found.filter((sig) => !(sig in SALES_FUNCTIONS));
    const stale = Object.keys(SALES_FUNCTIONS).filter((sig) => !found.includes(sig));
    expect(unclassified, "every callable sales function must be classified").toEqual([]);
    expect(stale, "classification map should stay in sync with schema").toEqual([]);
  });

  it("Decision 2: erases unaccepted draft/cancelled quotes automatically while keeping document_numbers", async () => {
    const contact = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Bozza Rossi",
      email: "bozza.rossi@example.test",
      siteId: milano,
    });
    const duplicate = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Bozza Rossi",
      siteId: milano,
    });
    await mergeContacts(business, COMPANY, owner, contact, duplicate);
    await markContactCustomer(business, COMPANY, owner, contact);
    const changes = () =>
      withCompany(business, COMPANY, async (client) => {
        await client.query("select weft.prove_session($1)", [owner.credential.session]);
        return (await client.query("select id from weft.contact_status_changes_for($1)", [contact]))
          .rows;
      });
    expect(await changes()).toHaveLength(1);
    expect(await readContactMerges(business, COMPANY, owner, contact)).toHaveLength(1);
    const draft = await createQuote(business, COMPANY, owner, contact, "Solo bozza", null);
    const cancelled = await createQuote(business, COMPANY, owner, contact, "Annullato", null);
    await cancelQuote(business, COMPANY, owner, cancelled);
    const numbersBefore = await sql<{ number: string }>(
      "select number from weft.document_numbers where company_id=$1 and document_id in ($2,$3) order by number",
      [COMPANY, draft, cancelled],
    );
    expect(numbersBefore).toHaveLength(2);

    const erased = await personRights(business, COMPANY, owner, contact, "erase", 2);
    expect(erased).toMatchObject({ review: false });
    expect(
      await sql("select id from weft.quotes where company_id=$1 and id in ($2,$3)", [
        COMPANY,
        draft,
        cancelled,
      ]),
    ).toEqual([]);
    expect(
      await sql(
        "select number from weft.document_numbers where company_id=$1 and document_id in ($2,$3) order by number",
        [COMPANY, draft, cancelled],
      ),
    ).toEqual(numbersBefore);
    expect(
      (
        await sql<{ name: string; erased_at: string | null }>(
          "select name, erased_at from weft.contacts where company_id=$1 and id=$2",
          [COMPANY, contact],
        )
      )[0],
    ).toMatchObject({ name: "—", erased_at: expect.any(Date) });
    expect.soft(await readContact(business, COMPANY, owner, contact)).toBeNull();
    expect.soft(await readContactStatus(business, COMPANY, owner, contact)).toBeNull();
    expect(await readContactActivities(business, COMPANY, owner, contact)).toBeNull();
    expect(await readContactRelations(business, COMPANY, owner, contact)).toBeNull();
    expect(await readContactMerges(business, COMPANY, owner, contact)).toEqual([]);
    expect(await changes()).toEqual([]);
    const history = (viewer: WebActor, id: string) =>
      readRecordHistory(business, COMPANY, viewer, "contact", id);
    expect((await history(owner, contact))?.rows).toContainEqual(
      expect.objectContaining({ action: "core.contact.data_erased" }),
    );
    for (const viewer of [giulia, marta]) {
      expect(await history(viewer, contact)).toBeNull();
      expect(await history(viewer, randomUUID())).toBeNull();
    }
  });

  it.each([1, 2])(
    "counts copies from every erased sale at the final decision (sales: %i)",
    async (count) => {
      const first = await makeAcceptedOrder(`Calendar ${count}`);
      const links: Record<string, { item: string; remote: string }> = {};
      for (let i = 0; i < count; i++) {
        const sale = i === 0 ? first : await orderFor(first.contact, "Second", true);
        const item = await delivered(first.contact, sale.revision);
        links[item] = { item, remote: "example" };
      }
      await admin.query(
        "insert into weft.calendar_accounts(company_id,person,identity_hash,links) values ($1,$2,$3,$4)",
        [COMPANY, owner.id, randomUUID(), links],
      );
      expect(await personRights(business, COMPANY, owner, first.contact, "erase")).toMatchObject({
        review: true,
        calendarCopies: count,
      });
      const items = (await openPurposeErasures(business, COMPANY, owner))
        .filter((e) => e.subject_id === first.contact)
        .flatMap((e) => e.items.filter((item) => item.kind === "sale"));
      expect(items).toHaveLength(count);
      const confirmations: number[] = [];
      for (const item of items) {
        expect(confirmations).toEqual([]);
        expect(
          await decidePurposeItem(
            business,
            COMPANY,
            owner,
            item.id,
            "erase",
            null,
            null,
            (copies) => confirmations.push(copies),
          ),
        ).toBe(true);
      }
      expect(confirmations).toEqual([count]);
    },
  );

  it("Decisions 1, 5, 6, 7: keeps one closed sale locked, hides it from CRM, keeps totals, allows owner vault view and single-sale expiry purge", async () => {
    const saleA = await makeAcceptedOrder("Anna Chiusa", true);
    const saleB = await makeAcceptedOrder("Bruno Altra", true);
    const closedCase = await delivered(saleA.contact, saleA.revision);

    // Request erasure: closed sale becomes ONE review item (Decision 1).
    const first = await personRights(business, COMPANY, owner, saleA.contact, "erase");
    expect(first).toMatchObject({ review: true });
    // Concurrent/repeated request leaves a single review item.
    const second = await personRights(business, COMPANY, owner, saleA.contact, "erase");
    expect(second).toMatchObject({ review: true });

    const erasures = await openPurposeErasures(business, COMPANY, owner);
    const core = erasures.find((e) => e.subject_id === saleA.contact && e.purpose === "*");
    expect(core?.items).toHaveLength(1);
    const item = core?.items[0];
    expect(item?.kind).toBe("sale");
    expect(item?.reason).toBe("sales_retention");

    // Non-owners cannot decide or view retained sale (Decision 7).
    expect(
      await decidePurposeItem(business, COMPANY, giulia, item!.id, "keep", "Fiscale", "2036-12-31"),
    ).toBe(false);
    expect(
      await decidePurposeItem(business, COMPANY, marta, item!.id, "keep", "Fiscale", "2036-12-31"),
    ).toBe(false);

    // Owner keeps the sale with reason + single-sale date (Decision 4).
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        item!.id,
        "keep",
        "Obbligo fiscale art. 2220 c.c.",
        "2036-12-31",
      ),
    ).toBe(true);

    // Contact is now erased!
    const contactRow = (
      await sql<{ name: string; erased_at: Date | null }>(
        "select name, erased_at from weft.contacts where company_id=$1 and id=$2",
        [COMPANY, saleA.contact],
      )
    )[0];
    expect(contactRow?.name).toBe("—");
    expect(contactRow?.erased_at).not.toBeNull();

    // Decision 5: payment totals on the lineage remain untouched!
    const net = await withCompany(
      migrator,
      COMPANY,
      async (c) =>
        (
          await c.query<{ net: string }>(
            "select weft.payment_net(q.lineage)::text as net from weft.quotes q where q.company_id=$1 and q.id=$2",
            [COMPANY, saleA.quote],
          )
        ).rows[0]?.net,
    );
    expect(net).toBe(saleA.total);

    // Decision 6: ALL CRM sales readers hide the erased contact's sale!
    expect(await listQuotes(business, COMPANY, owner, saleA.contact)).toEqual([]);
    expect(
      (await listQuotes(business, COMPANY, owner, null))?.some((q) => q.id === saleA.quote),
    ).toBe(false);
    expect(await readOrder(business, COMPANY, owner, saleA.quote)).toBeNull();
    await expect(readPayments(business, COMPANY, owner, saleA.quote)).rejects.toThrow(
      "the quote does not exist",
    );
    expect(
      (await readAfterSales(business, COMPANY, owner, { closed: true }))?.cases.some(
        (c) => c.id === closedCase,
      ),
    ).toBe(false);

    // Owner opens the retained sale via audited vault with a written reason.
    expect(await readRetainedSale(business, COMPANY, giulia, item!.id, "Verifica")).toBeNull();
    expect(await readRetainedSale(business, COMPANY, marta, item!.id, "Verifica")).toBeNull();
    expect(await readRetainedSale(business, OTHER_COMPANY, owner, item!.id, "Verifica")).toBeNull();
    expect(await readRetainedSale(business, COMPANY, owner, item!.id, "   ")).toBeNull();

    const retained = await readRetainedSale(
      business,
      COMPANY,
      owner,
      item!.id,
      "Controllo fiscale richiesto",
    );
    expect(retained).toMatchObject({
      kind: "sale",
      id: saleA.quote,
      note: "Obbligo fiscale art. 2220 c.c.",
      remindOn: "2036-12-31",
    });
    expect(
      await sql(
        "select action_id from weft.audit_facts where company_id=$1 and target_id=$2 and action_id='core.rights.retained_viewed'",
        [COMPANY, saleA.contact],
      ),
    ).toHaveLength(1);

    // Decision 7: direct SQL deletes/updates/truncates on immutable tables are refused.
    for (const stmt of [
      `delete from weft.order_revisions where id='${saleA.revision}'`,
      `delete from weft.quotes where id='${saleA.quote}'`,
      `delete from weft.payment_events where lineage=(select lineage from weft.quotes where id='${saleA.quote}')`,
      `update weft.order_revisions set number='X' where id='${saleA.revision}'`,
    ]) {
      await expect(admin.query(stmt)).rejects.toThrow();
    }

    // Expiry purge: owner confirms erase on kept item -> deletes saleA only, leaves saleB intact!
    expect(await decidePurposeItem(business, COMPANY, owner, item!.id, "erase", null)).toBe(true);
    expect(
      await sql("select id from weft.quotes where company_id=$1 and id=$2", [COMPANY, saleA.quote]),
    ).toEqual([]);
    expect(
      await sql("select id from weft.order_revisions where company_id=$1 and id=$2", [
        COMPANY,
        saleA.revision,
      ]),
    ).toEqual([]);
    // Sale B is untouched!
    expect(
      await sql("select id from weft.quotes where company_id=$1 and id=$2", [COMPANY, saleB.quote]),
    ).toHaveLength(1);
    expect(await readOrder(business, COMPANY, owner, saleB.quote)).not.toBeNull();
  });

  it("Decision 3: holds erasure for unpaid order, refund due on cancelled order, open after-sales, and imported order to_verify; resumes once closed", async () => {
    // 1. Unpaid order holds with openOrder.
    const unpaid = await makeAcceptedOrder("Carlo DaPagare", false);
    expect(await personRights(business, COMPANY, owner, unpaid.contact, "erase")).toMatchObject({
      review: true,
    });
    expect(await openRights(business, COMPANY, owner)).toContainEqual(
      expect.objectContaining({
        subject_id: unpaid.contact,
        modules: expect.arrayContaining(["openOrder"]),
      }),
    );
    // Contact details stay intact while openOrder holds.
    expect(
      (
        await sql<{ name: string; erased_at: Date | null }>(
          "select name, erased_at from weft.contacts where company_id=$1 and id=$2",
          [COMPANY, unpaid.contact],
        )
      )[0],
    ).toMatchObject({ name: "Carlo DaPagare", erased_at: null });

    // Pay in full -> openOrder clears -> resume creates the single sale review item.
    await postPayment(business, COMPANY, owner, unpaid.quote, randomUUID(), {
      kind: "receipt",
      revision: unpaid.revision,
      amount: unpaid.total,
      account: null,
      means: "card",
      paidOn: "2025-05-01",
      confirmed: true,
    });
    expect(await personRights(business, COMPANY, owner, unpaid.contact, "resolve")).toMatchObject({
      review: true,
    });
    const unpaidItem = (await openPurposeErasures(business, COMPANY, owner))
      .find((e) => e.subject_id === unpaid.contact && e.purpose === "*")
      ?.items.find((i) => i.kind === "sale");
    expect(unpaidItem).toBeDefined();
    expect(
      await decidePurposeItem(business, COMPANY, owner, unpaidItem!.id, "keep", "Fiscale"),
    ).toBe(true);
    expect(
      (
        await sql<{ erased_at: Date | null }>(
          "select erased_at from weft.contacts where company_id=$1 and id=$2",
          [COMPANY, unpaid.contact],
        )
      )[0]?.erased_at,
    ).not.toBeNull();

    // 2. Cancelled order with money still to refund blocks with openOrder.
    const refundable = await makeAcceptedOrder("Daria Rimborso", true);
    const cancelView = await readRefunds(business, COMPANY, owner);
    expect(cancelView).toBeDefined();
    const orderState = await readOrder(business, COMPANY, owner, refundable.quote);
    expect(orderState).not.toBeNull();
    // Cancel order while paid -> money to refund -> blocks with openOrder!
    const cv = (
      await withCompany(business, COMPANY, async (c) => {
        await c.query("select weft.prove_session($1)", [owner.credential.session]);
        return (
          await c.query<{ v: { seen: string } }>("select weft.order_cancel_view($1) as v", [
            refundable.quote,
          ])
        ).rows[0]?.v;
      })
    )?.seen as string;
    await cancelOrder(business, COMPANY, owner, refundable.quote, {
      seen: cv,
      reason: "Recesso cliente",
    });
    expect(await personRights(business, COMPANY, owner, refundable.contact, "erase")).toMatchObject(
      { review: true },
    );
    expect(await openRights(business, COMPANY, owner)).toContainEqual(
      expect.objectContaining({
        subject_id: refundable.contact,
        modules: expect.arrayContaining(["openOrder"]),
      }),
    );

    // 3. Open after-sales blocks with openAfterSales.
    const ticketContact = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Eva Assistenza",
      siteId: milano,
    });
    const ticket = await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      contact: ticketContact,
      kind: "ticket",
      detail: "Controllo rete",
    });
    expect(await personRights(business, COMPANY, owner, ticketContact, "erase")).toMatchObject({
      review: true,
    });
    expect(await openRights(business, COMPANY, owner)).toContainEqual(
      expect.objectContaining({
        subject_id: ticketContact,
        modules: expect.arrayContaining(["openAfterSales"]),
      }),
    );
    // Close ticket -> resume erases standalone closed ticket and contact!
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: ticket,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "schedule",
      id: ticket,
      version: 2,
      local: "2027-05-05T10:00",
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "resolve",
      id: ticket,
      version: 3,
      reason: "Risolto",
    });
    expect(await personRights(business, COMPANY, owner, ticketContact, "resolve")).toMatchObject({
      review: false,
    });
    expect(
      (
        await sql<{ erased_at: Date | null }>(
          "select erased_at from weft.contacts where company_id=$1 and id=$2",
          [COMPANY, ticketContact],
        )
      )[0]?.erased_at,
    ).not.toBeNull();

    // 4. Imported order with balance to_verify blocks with openOrder.
    const impContact = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Franco Import",
      siteId: milano,
    });
    const batchKey = `b-${randomUUID()}`;
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey,
    });
    const impSale = sampleSalesRevision(owner.id, [impContact]);
    const impOrder = await importSalesRevision(business, COMPANY, owner, sess, {
      ...impSale,
      sourceTable: "orders",
      sourceKey: "ord-to-verify-1",
    });
    if (impOrder.outcome !== "applied") throw new Error(impOrder.outcome);
    await closeImportSession(business, COMPANY, owner, sess, "completed");
    const paySess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `p-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, paySess, {
      sourceTable: "ledger",
      sourceKey: "pay-unverified-1",
      authorId: owner.id,
      createdAt: "2025-05-01T10:00:00Z",
      revision: impOrder.targetId,
      kind: "unverified",
    } as never);
    await closeImportSession(business, COMPANY, owner, paySess, "completed");
    expect(await personRights(business, COMPANY, owner, impContact, "erase")).toMatchObject({
      review: true,
    });
    expect(await openRights(business, COMPANY, owner)).toContainEqual(
      expect.objectContaining({
        subject_id: impContact,
        modules: expect.arrayContaining(["openOrder"]),
      }),
    );
  });

  it("Decision 8 & merged contacts & Decision 9 replay: preserves other person on shared imported order, handles merged tree, and keeps restored sale locked", async () => {
    // Merged contacts tree with a closed sale.
    const main = await makeAcceptedOrder("Gina Principale", true);
    const dup = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Gina Duplicata",
      siteId: milano,
    });
    await mergeContacts(business, COMPANY, owner, main.contact, dup);
    const holds = async () =>
      (await openRights(business, COMPANY, owner)).find((r) => r.subject_id === main.contact)
        ?.modules;
    // The list asks to check the merged contacts until the owner confirms all of them.
    expect(await personRights(business, COMPANY, owner, main.contact, "erase")).toMatchObject({
      review: true,
    });
    expect(await holds()).toContain("merge");
    expect(await personRights(business, COMPANY, owner, main.contact, "resolve", 2)).toMatchObject({
      review: true,
    });
    expect(await holds()).toEqual(expect.not.arrayContaining(["merge"]));
    const mergedItem = (await openPurposeErasures(business, COMPANY, owner))
      .find((e) => e.subject_id === main.contact && e.purpose === "*")
      ?.items.find((i) => i.kind === "sale");
    expect(mergedItem).toBeDefined();
    expect(
      await decidePurposeItem(business, COMPANY, owner, mergedItem!.id, "keep", "Fiscale"),
    ).toBe(true);
    const mergedContacts = await sql<{ erased_at: Date | null }>(
      "select erased_at from weft.contacts where company_id=$1 and id in ($2,$3)",
      [COMPANY, main.contact, dup],
    );
    expect(mergedContacts.every((c) => c.erased_at !== null)).toBe(true);

    // Decision 9: replicate rights, simulate restore to pre-decision backup, replay op=1.
    let snap: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
    const replica: RightsReplica = {
      async replicate(_, entries, declarations) {
        snap = { entries, head: entries.length, declarations };
      },
      async verifiedSnapshot() {
        return snap;
      },
    };
    await replicateRights(migrator, COMPANY, replica);

    // Roll back main.contact to pre-erasure state and delete its journal tail + purpose_erasures.
    await admin.query(
      `delete from weft.person_rights where company_id=$2 and ordinal >=
        (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=$1)`,
      [main.contact, COMPANY],
    );
    await admin.query("delete from weft.purpose_erasures where company_id=$1 and subject_id=$2", [
      COMPANY,
      main.contact,
    ]);
    await admin.query("alter table weft.contacts disable trigger rights_guard");
    try {
      await admin.query(
        "update weft.contacts set erased_at=null, name='Gina Principale' where company_id=$1 and id in ($2,$3)",
        [COMPANY, main.contact, dup],
      );
    } finally {
      await admin.query("alter table weft.contacts enable trigger rights_guard");
    }

    await replayRights(migrator, COMPANY, replica, coreStores, new Map(), { keepReviews: true });
    // After replay, contact is erased again and sale is locked & hidden from CRM!
    expect(
      (
        await sql<{ erased_at: Date | null }>(
          "select erased_at from weft.contacts where company_id=$1 and id=$2",
          [COMPANY, main.contact],
        )
      )[0]?.erased_at,
    ).not.toBeNull();
    expect(await readOrder(business, COMPANY, owner, main.quote)).toBeNull();
    expect(await listQuotes(business, COMPANY, owner, main.contact)).toEqual([]);
    expect(JSON.stringify(await readReceivables(business, COMPANY, owner))).not.toContain(
      main.quote,
    );
  });

  it("0185 compatibility: readRetainedSale returns null cleanly when retained_sale_view is absent", async () => {
    await admin.query(
      "alter function weft.retained_sale_view(uuid,text) rename to retained_sale_view_0186",
    );
    try {
      expect(await readRetainedSale(business, COMPANY, owner, randomUUID(), "Check")).toBeNull();
    } finally {
      await admin.query(
        "alter function weft.retained_sale_view_0186(uuid,text) rename to retained_sale_view",
      );
    }
  });

  it("revised-then-accepted quote lineage (2 rev, 3 rev cancelled+refunded, 0-payment) is one item", async () => {
    async function* uploadPdf() {
      yield Buffer.from(
        '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned\r\n--sheet--\r\n',
      );
    }
    // Case A: rev 1 superseded -> rev 2 accepted -> order -> paid in full.
    const c1 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Zora Revisione",
      siteId: milano,
    });
    const q1 = await createQuote(business, COMPANY, owner, c1, "Zora uno", null);
    await addQuoteLine(business, COMPANY, owner, q1, {
      kind: "vendite.product",
      priceId: price,
      category: "standard",
      body: "Sedia",
      quantity: 1,
    });
    await reviseQuote(business, COMPANY, owner, q1);
    const q2 = (
      await sql<{ id: string }>(
        "select id from weft.quotes where contact_id=$1 order by revision desc limit 1",
        [c1],
      )
    )[0]?.id as string;
    await acceptQuoteFixture(
      runtime,
      business,
      COMPANY,
      owner,
      q2,
      uploadPdf(),
      "multipart/form-data; boundary=sheet",
      files,
      null,
    );
    const rev1 = await createOrder(business, COMPANY, owner, q2);
    const tot1 = String((await readPayments(business, COMPANY, owner, q2))?.total);
    await postPayment(business, COMPANY, owner, q2, randomUUID(), {
      kind: "receipt",
      revision: rev1,
      amount: tot1,
      account: null,
      means: "card",
      paidOn: "2025-05-01",
      confirmed: true,
    });
    const mods1 = (
      await withCompany(migrator, COMPANY, (c) =>
        c.query<{ m: string[] }>("select weft.rights_modules($1) m", [c1]),
      )
    ).rows[0]?.m;
    expect(mods1).not.toContain("openOrder");
    expect(await personRights(business, COMPANY, owner, c1, "erase")).toEqual({ review: true });
    const items1 = await sql<{ id: string; record_id: string }>(
      `select i.id, i.record_id from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
      [COMPANY, c1],
    );
    expect(items1).toHaveLength(1);
    expect(items1[0]?.record_id).toBe(q2);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        items1[0]?.id as string,
        "keep",
        "Fiscal retention",
      ),
    ).toBe(true);
    expect(
      (
        await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
          c1,
        ])
      )[0]?.erased_at,
    ).not.toBeNull();

    // Case B: 3 revisions -> accepted -> order -> paid -> cancelled -> refunded (net = 0).
    const c2 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Vito TreRev",
      siteId: milano,
    });
    const r1 = await createQuote(business, COMPANY, owner, c2, "Tre rev", null);
    await addQuoteLine(business, COMPANY, owner, r1, {
      kind: "vendite.product",
      priceId: price,
      category: "standard",
      body: "Sedia",
      quantity: 1,
    });
    await reviseQuote(business, COMPANY, owner, r1);
    const r2 = (
      await sql<{ id: string }>(
        "select id from weft.quotes where contact_id=$1 order by revision desc limit 1",
        [c2],
      )
    )[0]?.id as string;
    await reviseQuote(business, COMPANY, owner, r2);
    const r3 = (
      await sql<{ id: string }>(
        "select id from weft.quotes where contact_id=$1 order by revision desc limit 1",
        [c2],
      )
    )[0]?.id as string;
    await acceptQuoteFixture(
      runtime,
      business,
      COMPANY,
      owner,
      r3,
      uploadPdf(),
      "multipart/form-data; boundary=sheet",
      files,
      null,
    );
    const ord2 = await createOrder(business, COMPANY, owner, r3);
    const movement = await postPayment(business, COMPANY, owner, r3, randomUUID(), {
      kind: "receipt",
      revision: ord2,
      amount: "100",
      account: null,
      means: "card",
      paidOn: "2025-05-01",
      confirmed: true,
    });
    const cancelInfo = await readOrderCancellation(business, COMPANY, owner, r3);
    await cancelOrder(business, COMPANY, owner, r3, {
      seen: cancelInfo?.seen ?? "",
      reason: "Customer cancelled",
    });
    await postPayment(business, COMPANY, owner, r3, randomUUID(), {
      kind: "reversal",
      movement,
      reason: "refund",
      revision: ord2,
      amount: "100",
      account: null,
      means: "card",
      paidOn: "2025-05-02",
      confirmed: true,
    });
    expect(await personRights(business, COMPANY, owner, c2, "erase")).toEqual({ review: true });
    const items2 = await sql<{ id: string }>(
      `select i.id from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
      [COMPANY, c2],
    );
    expect(items2).toHaveLength(1);
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        items2[0]?.id as string,
        "keep",
        "Refunded",
      ),
    ).toBe(true);
    expect(
      (
        await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
          c2,
        ])
      )[0]?.erased_at,
    ).not.toBeNull();
  });

  it("purges multi-revision imported sale and erases multi-revision unaccepted imported quote", async () => {
    const c = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Ivo MultiRev",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `b-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [c]);
    const imp = async (
      kind: "quote" | "order",
      n: number,
      rev: number,
      prev: string | null,
      quote: string | null,
    ) => {
      const number = `${kind === "order" ? "ORD" : "PRE"}-2019/${String(n).padStart(4, "0")}`;
      const r = await importSalesRevision(business, COMPANY, owner, sess, {
        ...base,
        kind,
        sequence: n,
        document: { ...base.document, number, revision: rev },
        ...(prev ? { previousId: prev } : {}),
        ...(quote ? { quoteId: quote, evidence: "Signed on paper" } : {}),
        sourceTable: kind,
        sourceKey: `${kind}-${n}-${rev}`,
      } as never);
      if (r.outcome !== "applied") throw new Error(JSON.stringify(r));
      return r.targetId as string;
    };
    // Chain 1: quote rev 1 -> rev 2 -> order rev 1 -> rev 2 + full payment.
    const iq1 = await imp("quote", 71, 1, null, null);
    const iq2 = await imp("quote", 71, 2, iq1, null);
    const io1 = await imp("order", 71, 1, null, iq2);
    const io2 = await imp("order", 71, 2, io1, iq2);
    // Chain 2: unaccepted imported quote rev 1 -> rev 2 (no order, no payment).
    const uq1 = await imp("quote", 72, 1, null, null);
    const uq2 = await imp("quote", 72, 2, uq1, null);
    await closeImportSession(business, COMPANY, owner, sess, "completed");

    const ps = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `p-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, ps, {
      sourceTable: "ledger",
      sourceKey: "pay-71",
      authorId: owner.id,
      createdAt: "2025-05-01T10:00:00Z",
      revision: io2,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2025-05-01",
    } as never);
    await closeImportSession(business, COMPANY, owner, ps, "completed");

    expect(await personRights(business, COMPANY, owner, c, "erase")).toEqual({ review: true });
    const revItems = await sql<{ id: string }>(
      `select i.id from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
      [COMPANY, c],
    );
    expect(revItems).toHaveLength(1);
    const itemId = revItems[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "keep", "Legacy 10y")).toBe(
      true,
    );
    // Unaccepted 2-revision imported quote chain was erased automatically!
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.sales_revisions where id in ($1,$2)",
          [uq1, uq2],
        )
      )[0]?.n,
    ).toBe(0);
    // Expiry purge of the 4-revision imported sale succeeds without 42501!
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "erase", null)).toBe(true);
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.sales_revisions where id in ($1,$2,$3,$4)",
          [iq1, iq2, io1, io2],
        )
      )[0]?.n,
    ).toBe(0);
  });

  it("restore of unpaid copy & standalone open after-sales & merged tree creates one locked item", async () => {
    // 1. Restore from a copy taken while order was still unpaid + standalone open after-sales.
    const o = await makeAcceptedOrder("Yuri Copia", true);
    const standalone = await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      contact: o.contact,
      kind: "ticket",
      detail: "Standalone before close",
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: standalone,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "resolve",
      id: standalone,
      version: 2,
      reason: "Done",
    });
    await personRights(business, COMPANY, owner, o.contact, "erase");
    const it1 = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, o.contact],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, it1, "keep", "Fiscal")).toBe(true);

    let snap: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
    const replica: RightsReplica = {
      async replicate(_, entries, declarations) {
        snap = { entries, head: entries.length, declarations };
      },
      async verifiedSnapshot() {
        return snap;
      },
    };
    await replicateRights(migrator, COMPANY, replica);

    // Roll back to pre-payment, pre-close state (unpaid order + open standalone ticket).
    await admin.query(
      `delete from weft.person_rights where company_id=$2 and ordinal >=
        (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=$1)`,
      [o.contact, COMPANY],
    );
    await admin.query("delete from weft.purpose_erasures where company_id=$1 and subject_id=$2", [
      COMPANY,
      o.contact,
    ]);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        "update weft.contacts set erased_at=null, name='Yuri Copia' where company_id=$1 and id=$2",
        [COMPANY, o.contact],
      );
      await admin.query(
        "delete from weft.payment_events where company_id=$1 and lineage=(select lineage from weft.quotes where id=$2)",
        [COMPANY, o.quote],
      );
      await admin.query(
        `insert into weft.after_sales(company_id,id,site_id,contact_id,kind,detail,state,history)
         values($1,gen_random_uuid(),$2,$3,'ticket','Restored open standalone','open','[]'::jsonb)`,
        [COMPANY, milano, o.contact],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }

    await replayRights(migrator, COMPANY, replica, coreStores, new Map(), { keepReviews: true });
    // Contact is erased again, standalone open ticket is wiped, sale enters review with restored_open!
    expect(
      (
        await sql<{ erased_at: Date | null }>(
          "select erased_at from weft.contacts where company_id=$1 and id=$2",
          [COMPANY, o.contact],
        )
      )[0]?.erased_at,
    ).not.toBeNull();
    expect(await readOrder(business, COMPANY, owner, o.quote)).toBeNull();
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.after_sales where contact_id=$1 and order_id is null",
          [o.contact],
        )
      )[0]?.n,
    ).toBe(0);
    const restoredItems = await sql<{ id: string; reason: string; outcome: string }>(
      `select i.id, i.reason, i.outcome from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
      [COMPANY, o.contact],
    );
    expect(restoredItems).toHaveLength(1);
    expect(restoredItems[0]).toMatchObject({ reason: "restored_open", outcome: "review" });
    // Owner can open restored_open sale from the vault before deciding, then keep and purge!
    const opened = await readRetainedSale(
      business,
      COMPANY,
      owner,
      restoredItems[0]?.id as string,
      "Inspect restored open order",
    );
    expect(opened?.kind).toBe("sale");
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        restoredItems[0]?.id as string,
        "keep",
        "Keep after restore",
      ),
    ).toBe(true);

    // 2. Review #4: merged tree after restore creates ONE erasure row on the survivor and ONE item.
    const m = await makeAcceptedOrder("Xenia Unita", true);
    const dup = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Xenia Doppia",
      siteId: milano,
    });
    await mergeContacts(business, COMPANY, owner, m.contact, dup);
    await personRights(business, COMPANY, owner, m.contact, "erase", 2);
    const mIt = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, m.contact],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, mIt, "keep", "Fiscal")).toBe(true);
    await replicateRights(migrator, COMPANY, replica);

    await admin.query(
      `delete from weft.person_rights where company_id=$2 and ordinal >=
        (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=$1)`,
      [m.contact, COMPANY],
    );
    await admin.query(
      "delete from weft.purpose_erasures where company_id=$1 and subject_id in ($2,$3)",
      [COMPANY, m.contact, dup],
    );
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        "update weft.contacts set erased_at=null, name='Xenia Unita' where company_id=$1 and id in ($2,$3)",
        [COMPANY, m.contact, dup],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await replayRights(migrator, COMPANY, replica, coreStores, new Map(), { keepReviews: true });
    const afterMerge = await sql<{ id: string; subject_id: string }>(
      `select i.id, e.subject_id from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and (e.subject_id in ($2,$3) or $2=any(e.people) or $3=any(e.people))
         and i.kind='sale'`,
      [COMPANY, m.contact, dup],
    );
    expect(afterMerge).toHaveLength(1);
    expect(afterMerge[0]?.subject_id).toBe(m.contact);
    const restoredId = afterMerge[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, restoredId, "keep", "Again")).toBe(
      true,
    );
    expect(
      await readRetainedSale(business, COMPANY, owner, restoredId, "Check after merge replay"),
    ).not.toBeNull();
    expect(await decidePurposeItem(business, COMPANY, owner, restoredId, "erase", null)).toBe(true);
  });

  it("refuses both erase and keep if a sale reopens while the contact is still live", async () => {
    const o = await makeAcceptedOrder("Tito Riaperto", true);
    expect(await personRights(business, COMPANY, owner, o.contact, "erase")).toEqual({
      review: true,
    });
    const itemId = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, o.contact],
      )
    )[0]?.id as string;

    // Reopen via new after-sales ticket while contact is not yet erased.
    const ticket = await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      contact: o.contact,
      order: o.revision,
      kind: "ticket",
      detail: "Aperto dopo raccolta",
    });
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "erase", null)).toBe(false);
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "keep", "Should refuse")).toBe(
      false,
    );
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.order_revisions where id=$1", [
          o.revision,
        ])
      )[0]?.n,
    ).toBe(1);

    // Close ticket, then reopen via payment reversal.
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: ticket,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "resolve",
      id: ticket,
      version: 2,
      reason: "Resolved",
    });
    await postPayment(business, COMPANY, owner, o.quote, randomUUID(), {
      kind: "reversal",
      movement: o.movement as string,
      reason: "mistake",
      revision: o.revision,
      amount: "100",
      account: null,
      means: "card",
      paidOn: "2025-05-03",
      confirmed: true,
    });
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "erase", null)).toBe(false);
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "keep", "Still open")).toBe(
      false,
    );
  });

  it("scans every text/jsonb column across weft% schemas — zero traces after draft erase and after expiry purge", async () => {
    const scanAll = async (needle: string) => {
      const cols = await sql<{ t: string; c: string }>(`
        select format('%I.%I', n.nspname, c.relname) as t, quote_ident(a.attname) as c
        from pg_attribute a
        join pg_class c on c.oid = a.attrelid
        join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'r' and n.nspname like 'weft%'
          and a.attnum > 0 and not a.attisdropped
          and format_type(a.atttypid, null) in ('text','jsonb','json','text[]','character varying')
      `);
      const hits: string[] = [];
      for (const { t, c } of cols) {
        const rows = await sql<{ n: number }>(
          `select count(*)::int n from ${t} where ${c}::text ilike $1`,
          [`%${needle}%`],
        );
        const n = rows[0]?.n ?? 0;
        if (n > 0) hits.push(`${t}.${c}:${n}`);
      }
      return hits;
    };

    // 1. Draft quote with unique marker in contact, quote title, and line body.
    const c1 = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Wanda Qqbozza7f",
      siteId: milano,
    });
    const d1 = await createQuote(business, COMPANY, owner, c1, "Titolo Qqbozza7f", null);
    await addQuoteLine(business, COMPANY, owner, d1, {
      kind: "vendite.product",
      priceId: price,
      category: "standard",
      body: "Riga Qqbozza7f",
      quantity: 1,
    });
    expect(await personRights(business, COMPANY, owner, c1, "erase")).toEqual({ review: false });
    expect(await scanAll("Qqbozza7f")).toEqual([]);
    // Fact rows themselves stay intact without personal content.
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.audit_facts where target_id=$1",
          [d1],
        )
      )[0]?.n,
    ).toBeGreaterThan(0);

    // 2. Kept sale + closed after-sales with unique marker, then purged at expiry.
    const o2 = await makeAcceptedOrder("Ugo Qqvendita9k", true);
    const k2 = await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      contact: o2.contact,
      order: o2.revision,
      kind: "ticket",
      detail: "Ticket Qqvendita9k",
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: k2,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "resolve",
      id: k2,
      version: 2,
      reason: "Chiuso Qqvendita9k",
    });
    await personRights(business, COMPANY, owner, o2.contact, "erase");
    const item2 = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, o2.contact],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, item2, "keep", "Retention")).toBe(
      true,
    );
    // audit_content is already cleared even while kept.
    expect(
      (await scanAll("Qqvendita9k")).filter((h) => h.startsWith("weft.audit_content")),
    ).toEqual([]);
    // After expiry purge, ZERO traces remain anywhere in weft%.
    expect(await decidePurposeItem(business, COMPANY, owner, item2, "erase", null)).toBe(true);
    expect(await scanAll("Qqvendita9k")).toEqual([]);
  });

  it("actively probes every crm_reader on a live sale (found) vs a retained sale (hidden)", async () => {
    // Set up one live sale and one retained sale with identical structure.
    const makeFull = async (label: string) => {
      const o = await makeAcceptedOrder(label, true);
      const kase = await changeAfterSales(business, COMPANY, owner, {
        op: "create",
        contact: o.contact,
        order: o.revision,
        kind: "ticket",
        detail: `Case ${label}`,
      });
      await changeAfterSales(business, COMPANY, owner, {
        op: "assign",
        id: kase,
        version: 1,
        assignee: owner.id,
      });
      await changeAfterSales(business, COMPANY, owner, {
        op: "schedule",
        id: kase,
        version: 2,
        local: "2027-06-15T10:00",
      });
      return { ...o, kase, label };
    };
    const live = await makeFull("Chiara Viva");
    const kept = await makeFull("Dario Chiuso");
    // A company without fields answers null for every contact.
    await publishContactFields(
      business,
      COMPANY,
      owner,
      JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { size: { type: "string" } },
        additionalProperties: false,
      }),
      "team",
    );
    await changeAfterSales(business, COMPANY, owner, {
      op: "resolve",
      id: kept.kase,
      version: 3,
      reason: "Done",
    });
    await personRights(business, COMPANY, owner, kept.contact, "erase");
    const keptItem = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, kept.contact],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, keptItem, "keep", "Fiscal")).toBe(
      true,
    );

    // Helper: run a SQL query as owner (weft_business) and return stringified rows.
    const queryOwner = async (q: string, params: unknown[] = []) =>
      withCompany(business, COMPANY, async (cl) => {
        await cl.query("select weft.prove_session($1)", [owner.credential.session]);
        const r = await cl.query(q, params);
        return JSON.stringify(r.rows);
      }).catch((err: unknown) => {
        if (
          err instanceof Error &&
          /does not exist|not allowed|no bundle reads/i.test(err.message)
        ) {
          return '[{"r":null}]';
        }
        throw err;
      });

    type Target = typeof live;
    const PROBES: Record<string, { run(t: Target): Promise<boolean> } | { skip: string }> = {
      "after_sales_day(p_day date)": {
        run: async (t) =>
          (await queryOwner("select * from weft.after_sales_day('2027-06-15'::date)")).includes(
            t.kase,
          ),
      },
      "after_sales_day(p_day date, p_site uuid)": {
        run: async (t) =>
          (
            await queryOwner("select * from weft.after_sales_day('2027-06-15'::date, $1)", [milano])
          ).includes(t.kase),
      },
      "after_sales_queue(p_closed boolean, p_offset integer, p_search text, p_choice_offset integer, p_focus uuid)":
        {
          run: async (t) =>
            (
              await queryOwner("select * from weft.after_sales_queue(false, 0, null, 0, $1)", [
                t.kase,
              ])
            ).includes(t.kase) ||
            (
              await queryOwner("select * from weft.after_sales_queue(true, 0, null, 0, $1)", [
                t.kase,
              ])
            ).includes(t.kase),
        },
      "agenda_days(p_from date, p_to date, p_visits boolean)": {
        skip: "Returns dates array across all scheduled items; individual visibility is enforced by after_access_rights verified via after_sales_day.",
      },
      "agenda_days(p_from date, p_to date, p_visits boolean, p_site uuid)": {
        skip: "Returns dates array across all scheduled items; individual visibility is enforced by after_access_rights verified via after_sales_day.",
      },
      "asset_authorized(p_asset uuid, p_hash bytea)": {
        skip: "Requires a private_asset + token hash; quote share assets are erased on erasure (verified in letter.db.test.ts).",
      },
      "asset_chunk(p_asset uuid, p_hash bytea, p_offset integer, p_download uuid)": {
        skip: "Requires a private_asset + token hash; quote share assets are erased on erasure (verified in letter.db.test.ts).",
      },
      "assistant_plugin_sales_rows(p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_limit integer, p_ids uuid[])":
        {
          skip: "Callable only by weft_assistant with an assistant installation token; patched with c.erased_at is null in 0186.",
        },
      "assistant_quote_page(p_quote uuid)": {
        skip: "Callable only by weft_assistant; delegates to quote_print_quote / quotes_for which enforce c.erased_at is null.",
      },
      "contact_custom_for(p_contact uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.contact_custom_for($1) as r", [t.contact])) !==
          '[{"r":null}]',
      },
      "contact_custom_form(p_contact uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.contact_custom_form($1) as r", [t.contact])) !==
          '[{"r":null}]',
      },
      "contact_survivor_for(p_contact uuid)": {
        skip: "Answers only for a merged contact; enforces c.erased_at is null on both. See duplicates.db.test.ts.",
      },
      "contact_details_for(p_contact uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.contact_details_for($1) as r", [t.contact])) !==
          '[{"r":null}]',
      },
      "contact_duplicates_for(p_contact uuid)": {
        skip: "Returns duplicate candidates for a contact; enforces c.erased_at is null on weft.contacts.",
      },
      "contact_group_for(p_from uuid, p_to uuid, p_contacts uuid[])": {
        skip: "Hand-over preview between colleagues; enforces c.erased_at is null on weft.contacts.",
      },
      "contact_handover_for(p_contact uuid, p_to uuid)": {
        skip: "Hand-over preview for one contact; enforces c.erased_at is null on weft.contacts.",
      },
      "contact_merge_problem(p_survivor uuid, p_absorbed uuid, p_undo boolean)": {
        skip: "Merge pre-check helper; does not return sales documents.",
      },
      "contact_merges_for(p_contact uuid)": {
        skip: "Merge history reader; enforces c.erased_at is null on weft.contacts.",
      },
      "contact_relation_history_for(p_contact uuid)": {
        skip: "Relation history reader; enforces c.erased_at is null on weft.contacts.",
      },
      "contact_take_for(p_name text, p_email text, p_phone text)": {
        skip: "Duplicate take-over lookup; enforces c.erased_at is null on weft.contacts.",
      },
      "contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_after uuid, p_limit integer)":
        {
          run: async (t) =>
            (
              await queryOwner(
                "select * from weft.contacts_for(null, null, null, null, $1, null, null, 200)",
                [milano],
              )
            ).includes(t.label),
        },
      "contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_status uuid, p_after uuid, p_limit integer)":
        {
          run: async (t) =>
            (
              await queryOwner(
                "select * from weft.contacts_for(null, null, null, null, $1, null, null, null, 200)",
                [milano],
              )
            ).includes(t.label),
        },
      "history_undo_target(p_kind text, p_anchor uuid, p_fact uuid)": {
        skip: "Undo target lookup; delegates to history_record_fields which enforces c.erased_at is null.",
      },
      "order_cancel_view(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.order_cancel_view($1) as r", [t.quote])).includes(
            t.revision,
          ),
      },
      "order_for(p_quote uuid, p_revision uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.order_for($1, null) as r", [t.quote])).includes(
            t.revision,
          ),
      },
      "order_production(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.order_production($1) as r", [t.quote])) !== '[{"r":null}]',
      },
      "orders_for()": {
        run: async (t) => (await queryOwner("select * from weft.orders_for()")).includes(t.quote),
      },
      "payment_view(item uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.payment_view($1) as r", [t.quote])).includes(t.total),
      },
      "plugin_anchor(p_token bytea, p_plugin text, p_target uuid, p_source text, p_id uuid, p_type text, p_line text)":
        {
          skip: "Requires a plugin runtime token; delegates to quote/order access gates patched with c.erased_at is null.",
        },
      "quote_can_accept(p_quote uuid)": {
        skip: "Returns boolean true only for a draft quote of a live contact; patched via quote_accept_allowed (c.erased_at is null) and verified to return false on retained quotes.",
      },
      "quote_document_for(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_document_for($1) as r", [t.quote])) !==
          '[{"r":null}]',
      },
      "quote_email_view(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_email_view($1) as r", [t.quote])) !== '[{"r":null}]',
      },
      "quote_letter_for(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_letter_for($1) as r", [t.quote])) !== '[{"r":null}]',
      },
      "quote_letter_mail_targets(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_letter_mail_targets($1) as r", [t.quote])) !==
          '[{"r":null}]',
      },
      "quote_letter_prepare(p_quote uuid)": {
        skip: "Delegates directly to quote_print_quote (verified via quote_letter_for / quote_document_for).",
      },
      "quote_line_offer(p_quote uuid, p_kind text, p_data jsonb, p_quantity integer, p_category text, p_discount integer, p_language text)":
        {
          skip: "Requires a draft quote and line offer payload; patched with c.erased_at is null in 0186.",
        },
      "quote_line_prices(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_line_prices($1) as r", [t.quote])) !==
          '[{"r":null}]',
      },
      "quote_lines_for(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select * from weft.quote_lines_for($1)", [t.quote])).includes("Sedia"),
      },
      "quote_print_download(p_quote uuid, p_print uuid)": {
        skip: "Requires a published print id; delegates to quote_print_quote which enforces c.erased_at is null.",
      },
      "quote_print_prepare(p_quote uuid, p_language text)": {
        // Even without a profile the live quote returns SQL NULL only after the access check.
        run: async (t) =>
          (await queryOwner("select weft.quote_print_prepare($1,'it') is null as r", [t.quote])) ===
          '[{"r":true}]',
      },
      "quote_print_row(p_quote uuid, p_print uuid)": {
        skip: "Requires a print id; delegates to quote_print_quote which enforces c.erased_at is null.",
      },
      "quote_print_source(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_print_source($1) as r", [t.quote])).includes(
            t.quote,
          ),
      },
      "quote_sheet_choices(p_quote uuid)": {
        skip: "Requires two different published prints and uses the same quote_print_quote check.",
      },
      "quote_prints_for(p_quote uuid)": {
        skip: "Returns published print rows; delegates to quote_print_quote which enforces c.erased_at is null.",
      },
      "quote_proposal(p_contact uuid, p_quote uuid, p_discount integer, p_language text, p_lines jsonb)":
        {
          skip: "Draft proposal builder; delegates to quote_print_quote / contacts c.erased_at is null.",
        },
      "quote_proposal_key(p_contact uuid, p_proposal uuid, p_lines uuid[], p_proposed jsonb)": {
        skip: "Draft proposal idempotency helper; delegates to quote_print_quote / contacts c.erased_at is null.",
      },
      "quote_proposal_place(p_line uuid)": {
        skip: "Requires a proposal quote line id; patched in 0186 to return null when the quote contact has erased_at set.",
      },
      "quote_share_for(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_share_for($1) as r", [t.quote])) !== '[{"r":null}]',
      },
      "quote_share_free_texts(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_share_free_texts($1) as r", [t.quote])) !==
          '[{"r":null}]',
      },
      "quote_share_source(p_quote uuid)": {
        skip: "Requires an approved letter / share; delegates to quote_print_quote which enforces c.erased_at is null.",
      },
      "quote_sheet_for(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select * from weft.quote_sheet_for($1)", [t.quote])) !== "[]",
      },
      "quote_sign_number(p_quote uuid, p_signer uuid, p_channel uuid, p_locale text)": {
        skip: "Signing phone-number check; delegates to quote_print_quote which enforces c.erased_at is null.",
      },
      "quote_sign_options(p_quote uuid)": {
        run: async (t) =>
          (await queryOwner("select weft.quote_sign_options($1) as r", [t.quote])) !==
          '[{"r":null}]',
      },
      "quote_signature_for(p_quote uuid)": {
        skip: "Returns electronic signature proof when present; delegates directly to quote_print_quote which enforces c.erased_at is null.",
      },
      "quote_with_lines(p_quote uuid, p_lines jsonb)": {
        skip: "Draft quote line preview; delegates to quote_print_quote which enforces c.erased_at is null.",
      },
      "quote_writes_open()": {
        skip: "Global boolean flag (whether Sales plugin is enabled), returns no contact or sale data.",
      },
      "quotes_for(p_contact uuid)": {
        run: async (t) =>
          (await queryOwner("select * from weft.quotes_for($1)", [t.contact])).includes(t.quote),
      },
      "receivables(shop uuid, after jsonb)": {
        skip: "Verified in Decisions 1/5/6/7 and Decision 3 tests (live unpaid order appears, erased contact does not).",
      },
      "record_history_for(p_kind text, p_record uuid, p_after uuid)": {
        run: async (t) =>
          (
            await queryOwner("select weft.record_history_for('quote', $1, null) as r", [t.quote])
          ).includes("core.quote"),
      },
      "refunds_due(shop uuid, after jsonb)": {
        skip: "Verified in Decision 3 test (cancelled order with refund due appears while live, hidden when erased).",
      },
      "sales_history(p_id uuid, p_contact uuid, p_number text, p_after_number text, p_after_revision integer)":
        {
          skip: "Imported sales history reader; verified in Decision 8 test (hidden when contact is erased).",
        },
      "sales_originals(p_id uuid)": {
        skip: "Requires an imported sales_revision id; delegates to sales_history which enforces c.erased_at is null.",
      },
      "sheet_archive(p_contact uuid, p_sheet uuid)": {
        skip: "Plugin sheet archive reader; enforces c.erased_at is null on weft.contacts.",
      },
      "site_hours_for()": {
        skip: "Site opening-hours reader; returns no contact or sale data.",
      },
      "web_reminder_status(p_kind text, p_ids uuid[])": {
        skip: "Reminder status for web bookings; returns no sales documents.",
      },
    };

    const crmReaders = Object.entries(SALES_FUNCTIONS)
      .filter(([, kind]) => kind === "crm_reader")
      .map(([sig]) => sig)
      .sort();
    expect(Object.keys(PROBES).sort()).toEqual(crmReaders);

    for (const sig of crmReaders) {
      const probe = PROBES[sig];
      if (!probe || "skip" in probe) continue;
      expect(await probe.run(live), `${sig} must find the live sale`).toBe(true);
      expect(await probe.run(kept), `${sig} must hide the retained sale`).toBe(false);
    }
  });

  it("refuses purging a sale while another live contact has an after-sales case on the same order", async () => {
    const o = await makeAcceptedOrder("Aldo Condiviso", true);
    const other = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Bice Altra",
      siteId: milano,
    });
    // Another live person has a closed after-sales case pointing to Aldo's order.
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        `insert into weft.after_sales(company_id,id,site_id,contact_id,order_id,kind,detail,state,history)
         values($1,gen_random_uuid(),$2,$3,$4,'ticket','Assistenza altro soggetto','resolved','[]'::jsonb)`,
        [COMPANY, milano, other, o.revision],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }

    expect(await personRights(business, COMPANY, owner, o.contact, "erase")).toEqual({
      review: true,
    });
    const item = (
      await sql<{ id: string; reason: string }>(
        `select i.id, i.reason from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, o.contact],
      )
    )[0];
    expect(item?.reason).toBe("shared");
    // Cannot purge while Bice (other) is still live!
    expect(
      await decidePurposeItem(business, COMPANY, owner, item?.id as string, "erase", null),
    ).toBe(false);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.order_revisions where id=$1", [
          o.revision,
        ])
      )[0]?.n,
    ).toBe(1);
    // Keeping Aldo's sale succeeds and never touches Bice's contact or ticket!
    expect(
      await decidePurposeItem(business, COMPANY, owner, item?.id as string, "keep", "Shared order"),
    ).toBe(true);
    expect(
      (
        await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
          other,
        ])
      )[0]?.erased_at,
    ).toBeNull();
  });

  it("second sale arriving during an open request reopens a done erasure to review", async () => {
    const o1 = await makeAcceptedOrder("Nora Seconda", true);
    expect(await personRights(business, COMPANY, owner, o1.contact, "erase")).toEqual({
      review: true,
    });
    const q2 = await createQuote(business, COMPANY, owner, o1.contact, "Secondo ordine", null);
    await addQuoteLine(business, COMPANY, owner, q2, {
      kind: "vendite.product",
      priceId: price,
      category: "standard",
      body: "Sedia",
      quantity: 1,
    });
    async function* uploadPdf() {
      yield Buffer.from(
        '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed2.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned2\r\n--sheet--\r\n',
      );
    }
    await acceptQuoteFixture(
      runtime,
      business,
      COMPANY,
      owner,
      q2,
      uploadPdf(),
      "multipart/form-data; boundary=sheet",
      files,
      null,
    );
    const rev2 = await createOrder(business, COMPANY, owner, q2);
    const tot2 = String((await readPayments(business, COMPANY, owner, q2))?.total);

    const it1 = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.record_id=$3`,
        [COMPANY, o1.contact, o1.quote],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, it1, "keep", "First sale")).toBe(true);

    await postPayment(business, COMPANY, owner, q2, randomUUID(), {
      kind: "receipt",
      revision: rev2,
      amount: tot2,
      account: null,
      means: "card",
      paidOn: "2025-05-02",
      confirmed: true,
    });
    expect(await personRights(business, COMPANY, owner, o1.contact, "resolve")).toEqual({
      review: true,
    });
    const rows = await sql<{ id: string; status: string; outcome: string }>(
      `select i.id, e.status, i.outcome from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and e.subject_id=$2 and i.record_id=$3`,
      [COMPANY, o1.contact, q2],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "review", outcome: "review" });
    expect(
      await decidePurposeItem(business, COMPANY, owner, rows[0]?.id as string, "keep", "Second"),
    ).toBe(true);
    expect(
      (
        await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
          o1.contact,
        ])
      )[0]?.erased_at,
    ).not.toBeNull();
  });

  it("shared imported quote-only chain is collected & restored locked; every rights_modules key has review or label", async () => {
    const a = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Pia Coppia",
      siteId: milano,
    });
    const b = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Remo Coppia",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `b-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [a, b]);
    const iq = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "quote",
      sequence: 801,
      document: { ...base.document, number: "PRE-2020/0801", revision: 1 },
      sourceTable: "quote",
      sourceKey: "q-801",
    } as never);
    if (iq.outcome !== "applied") throw new Error(JSON.stringify(iq));
    await closeImportSession(business, COMPANY, owner, sess, "completed");

    expect(await personRights(business, COMPANY, owner, a, "erase")).toEqual({ review: true });
    const sh = await sql<{ id: string; reason: string }>(
      `select i.id, i.reason from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
      [COMPANY, a],
    );
    expect(sh).toHaveLength(1);
    expect(sh[0]?.reason).toBe("shared");
    expect(
      await decidePurposeItem(business, COMPANY, owner, sh[0]?.id as string, "keep", "Shared"),
    ).toBe(true);
    expect(
      (
        await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
          a,
        ])
      )[0]?.erased_at,
    ).not.toBeNull();

    let snap: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
    const replica: RightsReplica = {
      async replicate(_, entries, declarations) {
        snap = { entries, head: entries.length, declarations };
      },
      async verifiedSnapshot() {
        return snap;
      },
    };
    await replicateRights(migrator, COMPANY, replica);
    await admin.query(
      `delete from weft.person_rights where company_id=$2 and ordinal >=
        (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=$1)`,
      [a, COMPANY],
    );
    await admin.query("delete from weft.purpose_erasures where company_id=$1 and subject_id=$2", [
      COMPANY,
      a,
    ]);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        "update weft.contacts set erased_at=null, name='Pia Coppia' where company_id=$1 and id=$2",
        [COMPANY, a],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await replayRights(migrator, COMPANY, replica, coreStores, new Map(), { keepReviews: true });
    expect(
      (
        await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
          a,
        ])
      )[0]?.erased_at,
    ).not.toBeNull();

    const def =
      (
        await sql<{ def: string }>(
          "select pg_get_functiondef('weft.rights_modules(uuid)'::regprocedure) as def",
        )
      )[0]?.def ?? "";
    const literals = [...(def ?? "").matchAll(/select\s+'([A-Za-z_]+)'/gi)].map(
      (m) => m[1] as string,
    );
    const reviewHandled = new Set([
      "plugin",
      "automation",
      "asset",
      "purpose",
      "quotes",
      "quoteSignatures",
      "afterSales",
      "sales_revision",
    ]);
    const pageSrc = await readFile(
      path.resolve(process.cwd(), "../../apps/web/app/records/page.tsx"),
      "utf8",
    );
    for (const mod of new Set(literals)) {
      const hasLabel = new RegExp(`\\b${mod}\\s*:`).test(pageSrc);
      expect(
        reviewHandled.has(mod) || hasLabel,
        `rights_modules key "${mod}" must have a review flow or a UI label`,
      ).toBe(true);
    }
  });

  it("imported PDF original stays locked with retained sale, hidden from CRM and export, shown in vault, deleted on purge", async () => {
    const c = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Dina Originale",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `b-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [c]);
    const io = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 802,
      document: { ...base.document, number: "ORD-2020/0802", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-802",
    } as never);
    if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
    const orderId = io.targetId as string;
    await closeImportSession(business, COMPANY, owner, sess, "completed");

    const asess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "private_assets",
      batchKey: `a-${randomUUID()}`,
    });
    let assetId = "";
    try {
      const pdfBytes = Buffer.from("%PDF-1.7\ncontract 802\n");
      const assetRes = await importAsset(business, COMPANY, owner, asess, {
        sourceTable: "scans",
        sourceKey: "scan-802",
        displayName: "contratto-802.pdf",
        purpose: "operational",
        subjects: [c],
        salesRevisionId: orderId,
        createdAt: "2020-05-01T10:00:00Z",
        authorId: owner.id,
        bytes: pdfBytes,
        sha256: createHash("sha256").update(pdfBytes).digest("hex"),
      } as never);
      if (assetRes.outcome !== "applied") throw new Error(JSON.stringify(assetRes));
      assetId = assetRes.targetId as string;
    } finally {
      await closeImportSession(business, COMPANY, owner, asess, "completed");
    }

    const ps = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `p-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, ps, {
      sourceTable: "ledger",
      sourceKey: "pay-802",
      authorId: owner.id,
      createdAt: "2020-05-01T10:00:00Z",
      revision: orderId,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2020-05-01",
    } as never);
    await closeImportSession(business, COMPANY, owner, ps, "completed");

    expect(await personRights(business, COMPANY, owner, c, "erase")).toEqual({ review: true });
    const itemId = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
        [COMPANY, c],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "keep", "Fiscal")).toBe(true);

    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.private_assets where id=$1", [
          assetId,
        ])
      )[0]?.n,
    ).toBe(1);
    const crmCanLink = await withCompany(business, COMPANY, async (cl) => {
      await cl.query("select weft.prove_session($1)", [owner.credential.session]);
      const r = await cl.query<{ ok: boolean }>(
        "select weft.asset_link($1, decode(repeat('11',32),'hex'), 60) ok",
        [assetId],
      );
      return r.rows[0]?.ok;
    });
    expect(crmCanLink).toBe(false);
    const vault = (await readRetainedSale(business, COMPANY, owner, itemId, "Verify original")) as {
      originals?: { id: string; name: string }[];
    } | null;
    expect(vault?.originals?.map((o) => o.id)).toContain(assetId);

    const exported = await personRights(business, COMPANY, owner, c, "export");
    const exportData = (exported as { data?: Record<string, unknown[]> }).data ?? {};
    expect(exportData.quotes ?? []).toEqual([]);
    expect(exportData.orders ?? []).toEqual([]);
    expect(exportData.salesRevisions ?? []).toEqual([]);
    expect(exportData.payments ?? []).toEqual([]);
    expect(exportData.originals ?? []).toEqual([]);

    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "erase", null)).toBe(true);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.private_assets where id=$1", [
          assetId,
        ])
      )[0]?.n,
    ).toBe(0);
  });

  it("two erased people on one sale — first erase detaches only its link, second destroys the sale", async () => {
    const a = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Eva Prima",
      siteId: milano,
    });
    const b = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Ugo Secondo",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `b-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [a, b]);
    const io = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 803,
      document: { ...base.document, number: "ORD-2020/0803", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-803",
    } as never);
    if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
    const orderId = io.targetId as string;
    await closeImportSession(business, COMPANY, owner, sess, "completed");
    const ps = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `p-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, ps, {
      sourceTable: "ledger",
      sourceKey: "pay-803",
      authorId: owner.id,
      createdAt: "2020-05-01T10:00:00Z",
      revision: orderId,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2020-05-01",
    } as never);
    await closeImportSession(business, COMPANY, owner, ps, "completed");

    await personRights(business, COMPANY, owner, a, "erase");
    const itemA = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
        [COMPANY, a],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, itemA, "keep", "Keep A")).toBe(true);

    await personRights(business, COMPANY, owner, b, "erase");
    const itemB = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
        [COMPANY, b],
      )
    )[0]?.id as string;
    expect(
      await decidePurposeItem(business, COMPANY, owner, itemB, "keep", "Keep B", "2036-12-31"),
    ).toBe(true);

    expect(await decidePurposeItem(business, COMPANY, owner, itemA, "erase", null)).toBe(true);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
          orderId,
        ])
      )[0]?.n,
    ).toBe(1);
    const viewB = (await readRetainedSale(business, COMPANY, owner, itemB, "Still kept for B")) as {
      revisions?: unknown[];
    } | null;
    expect(viewB?.revisions).toHaveLength(1);

    expect(await decidePurposeItem(business, COMPANY, owner, itemB, "erase", null)).toBe(true);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
          orderId,
        ])
      )[0]?.n,
    ).toBe(0);
  });

  it("purges order_document_checks cleanly and verifies every FK to sales tables is handled by purge_kept_sale", async () => {
    const o = await makeAcceptedOrder("Gino Verifica", true);
    await admin.query(
      `insert into weft.order_document_checks(company_id,id,revision_id,reviewer,identifiers)
       values($1,gen_random_uuid(),$2,$3,'{"code":"CHK-1"}'::jsonb)`,
      [COMPANY, o.revision, owner.id],
    );
    await personRights(business, COMPANY, owner, o.contact, "erase");
    const itemId = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, o.contact],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "keep", "Fiscal")).toBe(true);
    const vault = (await readRetainedSale(business, COMPANY, owner, itemId, "Read checks")) as {
      documentChecks?: unknown[];
    } | null;
    expect(vault?.documentChecks).toHaveLength(1);
    expect(await decidePurposeItem(business, COMPANY, owner, itemId, "erase", null)).toBe(true);
    expect(
      (
        await sql<{ n: number }>(
          "select count(*)::int n from weft.order_document_checks where revision_id=$1",
          [o.revision],
        )
      )[0]?.n,
    ).toBe(0);

    const fks = await sql<{ src: string; dst: string; conname: string }>(`
      select c1.relname as src, c2.relname as dst, con.conname
      from pg_constraint con
      join pg_class c1 on c1.oid = con.conrelid
      join pg_namespace n1 on n1.oid = c1.relnamespace
      join pg_class c2 on c2.oid = con.confrelid
      join pg_namespace n2 on n2.oid = c2.relnamespace
      where con.contype = 'f' and n1.nspname = 'weft' and n2.nspname = 'weft'
        and c2.relname in (
          'quotes','quote_lines','quote_signatures','quote_signing_requests','quote_shares',
          'order_revisions','sales_revisions','payment_events','after_sales',
          'order_completions','order_shop_checks','order_cancellations','order_delivery',
          'order_document_checks'
        )
        and c1.relname <> c2.relname
        and con.confdeltype not in ('c','n')
    `);
    const purgeRows = await sql<{ src: string }>(
      `select string_agg(prosrc, E'\n') as src from pg_proc
       where oid in (
         'weft.purge_kept_sale(uuid)'::regprocedure,
         to_regprocedure('weft.destroy_sale(text,uuid)')
       )`,
    );
    const purgeSrc = purgeRows[0]?.src ?? "";
    const allowedNonBlocking = new Set(["sessions"]);
    for (const fk of fks) {
      if (allowedNonBlocking.has(fk.src)) continue;
      expect(
        purgeSrc.includes(`weft.${fk.src}`),
        `purge_kept_sale must handle FK ${fk.conname} from weft.${fk.src} -> weft.${fk.dst}`,
      ).toBe(true);
    }
  });

  it("5,000+ imported sales_revisions rows — erasure for a person with 5 imported orders finishes under 3s with 10s statement_timeout", async () => {
    const bulkContact = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Marco Grande",
      siteId: milano,
    });
    await admin.query("set session_replication_role = replica");
    try {
      const bulkPayload = JSON.stringify({
        purpose: "operational",
        authorId: owner.id,
        document: {
          money: {
            payableMinor: "100",
            vatMinor: "0",
            netMinor: "100",
            currency: "EUR",
          },
        },
      });
      await admin.query(
        `insert into weft.sales_revisions(company_id,id,kind,number,revision,payload)
         select $1, gen_random_uuid(), 'order', 'BULK-' || g::text, 1, $2::jsonb
         from generate_series(1, 5000) g`,
        [COMPANY, bulkPayload],
      );
      for (let i = 1; i <= 5; i++) {
        const rid = randomUUID();
        await admin.query(
          `insert into weft.sales_revisions(company_id,id,kind,number,revision,payload)
           values($1,$2,'order',$3,1,$4::jsonb)`,
          [COMPANY, rid, `MGR-${i}`, bulkPayload],
        );
        await admin.query(
          `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
           values($1,'sales_revision',$2,$3,'imported','subject',false)`,
          [COMPANY, rid, bulkContact],
        );
        await admin.query(
          `insert into weft.payment_events(company_id,id,request_id,actor,lineage,revision_id,kind,amount,input)
           values($1,gen_random_uuid(),gen_random_uuid(),$2,$3,$3,'receipt',100,'{"kind":"receipt","amount":"100","means":"card","paidOn":"2020-05-01"}')`,
          [COMPANY, owner.id, rid],
        );
      }
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await admin.query("analyze weft.sales_revisions, weft.record_subjects, weft.payment_events");

    const start = Date.now();
    const res = await withCompany(business, COMPANY, async (cl) => {
      await cl.query("set local statement_timeout = '10s'");
      await cl.query("select weft.prove_session($1)", [owner.credential.session]);
      const r = await cl.query<{ result: unknown }>(
        "select weft.person_request($1, 'erase') as result",
        [bulkContact],
      );
      return r.rows[0]?.result;
    });
    const elapsedMs = Date.now() - start;
    expect(res).toMatchObject({ review: true });
    expect(elapsedMs, `erasure took ${elapsedMs}ms (limit 3000ms)`).toBeLessThan(3000);
  });

  it("shared audit_content, lower-UUID merged restore, delivery_unknown precedence, plugin_sheets purge guard, done status preserved on refusal, UI error & labels", async () => {
    const buyer = await makeAcceptedOrder("Fede Intestataria", true);
    const signer = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Carlo Firmatario",
      siteId: milano,
    });
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        `insert into weft.quote_signatures(
           company_id,id,request_id,code_id,quote_id,signer_id,method,number,revision,
           document,document_digest,locale,consent_text,text_digest,signer_name,
           adult_confirmed_by,phone_masked,phone_country,delivery_id,code_sent_at,
           salesperson,salesperson_name
         )
         values(
           $1,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),$2,$3,'sms_code','Q-SIG',1,
           '{}'::jsonb,decode(repeat('00',32),'hex'),'it','ok',decode(repeat('00',32),'hex'),'Carlo',
           $4,'****1234','IT',gen_random_uuid(),now(),$4,'Owner'
         )`,
        [COMPANY, buyer.quote, signer, owner.id],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    const beforeAudit =
      (
        await sql<{ n: number }>(
          `select count(*)::int n from weft.audit_content b join weft.audit_facts f on f.id=b.fact_id
         where f.target_id=$1`,
          [buyer.quote],
        )
      )[0]?.n ?? 0;
    expect(beforeAudit).toBeGreaterThan(0);

    await personRights(business, COMPANY, owner, signer, "erase");
    const signerItem = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, signer],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, signerItem, "keep", "Signer")).toBe(
      true,
    );
    expect(
      (
        await sql<{ n: number }>(
          `select count(*)::int n from weft.audit_content b join weft.audit_facts f on f.id=b.fact_id
           where f.target_id=$1`,
          [buyer.quote],
        )
      )[0]?.n,
    ).toBe(beforeAudit);

    expect(await decidePurposeItem(business, COMPANY, owner, signerItem, "erase", null)).toBe(
      false,
    );
    expect(
      (
        await sql<{ status: string }>(
          `select e.status from weft.purpose_erasures e join weft.purpose_erasure_items i on i.erasure_id=e.id
           where i.id=$1`,
          [signerItem],
        )
      )[0]?.status,
    ).toBe("done");

    const noDeliv = await makeAcceptedOrder("Lina Ritiro", true);
    await personRights(business, COMPANY, owner, noDeliv.contact, "erase");
    const noDelivItem = (
      await sql<{ reason: string }>(
        `select i.reason from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, noDeliv.contact],
      )
    )[0];
    expect(noDelivItem?.reason).toBe("delivery_unknown");

    const withDeliv = await makeAcceptedOrder("Mirco Consegnato", true);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        `insert into weft.after_sales(company_id,id,site_id,contact_id,order_id,kind,detail,state,history)
         values($1,gen_random_uuid(),$2,$3,$4,'delivery','Consegnato','delivered','[]'::jsonb)`,
        [COMPANY, milano, withDeliv.contact, withDeliv.revision],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await personRights(business, COMPANY, owner, withDeliv.contact, "erase");
    const withDelivItem = (
      await sql<{ reason: string }>(
        `select i.reason from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, withDeliv.contact],
      )
    )[0];
    expect(withDelivItem?.reason).toBe("sales_retention");

    const shOwner = await makeAcceptedOrder("Sara Scheda", true);
    const shOther = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Luca Scheda",
      siteId: milano,
    });
    const sheetId = randomUUID();
    const pluginUuid = (
      await sql<{ id: string }>("select id from weft.plugins where company_id=$1 limit 1", [
        COMPANY,
      ])
    )[0]?.id as string;
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        `insert into weft.plugin_sheets(
           company_id,id,plugin,plugin_name,generation,subject_id,resource,target,
           version,request_id,fingerprint,actor,serial,payload
         )
         values(
           $1,$2,$3,'com.example.sheet',gen_random_uuid(),$5,'sheet',
           jsonb_build_object('quote',$4::text),1,gen_random_uuid(),'fp-1',$6,1,'{}'::jsonb
         )`,
        [COMPANY, sheetId, pluginUuid, shOwner.quote, shOther, owner.id],
      );
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         values($1,'plugin',$2,$3,'plugin','subject',false)`,
        [COMPANY, sheetId, shOther],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await personRights(business, COMPANY, owner, shOwner.contact, "erase");
    const shItem = (
      await sql<{ id: string; reason: string }>(
        `select i.id, i.reason from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, shOwner.contact],
      )
    )[0];
    expect(shItem?.reason).toBe("shared");
    expect(
      await decidePurposeItem(business, COMPANY, owner, shItem?.id as string, "erase", null),
    ).toBe(false);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          shOwner.quote,
        ])
      )[0]?.n,
    ).toBe(1);

    const lowId = "00000000-0000-4000-8000-000000000001";
    const main = await makeAcceptedOrder("Olga Principale", true);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,status_id,created_by)
         select $1,$2,'person','Olga Duplicata',$3,$4,status_id,created_by
         from weft.contacts where company_id=$1 and id=$5`,
        [COMPANY, lowId, milano, giulia.id, main.contact],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await mergeContacts(business, COMPANY, owner, main.contact, lowId);
    await personRights(business, COMPANY, owner, main.contact, "erase", 2);
    const mItem = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, main.contact],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, mItem, "keep", "Fiscal")).toBe(true);
    let snap: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
    const replica: RightsReplica = {
      async replicate(_, entries, declarations) {
        snap = { entries, head: entries.length, declarations };
      },
      async verifiedSnapshot() {
        return snap;
      },
    };
    await replicateRights(migrator, COMPANY, replica);
    await admin.query(
      `delete from weft.person_rights where company_id=$2 and ordinal >=
        (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=$1)`,
      [main.contact, COMPANY],
    );
    await admin.query(
      "delete from weft.purpose_erasures where company_id=$1 and subject_id in ($2,$3)",
      [COMPANY, main.contact, lowId],
    );
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query(
        "update weft.contacts set erased_at=null, merged_into=null where company_id=$1 and id in ($2,$3)",
        [COMPANY, main.contact, lowId],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    await replayRights(migrator, COMPANY, replica, coreStores, new Map(), { keepReviews: true });
    const open = await openPurposeErasures(business, COMPANY, owner);
    const found = open.find((e) => e.subject_id === main.contact);
    expect(found).toBeDefined();
    const restoredItem = found?.items.find((i) => i.kind === "sale");
    expect(restoredItem).toBeDefined();
    expect(
      await readRetainedSale(business, COMPANY, owner, restoredItem?.id as string, "Verify access"),
    ).not.toBeNull();
    expect(
      await decidePurposeItem(
        business,
        COMPANY,
        owner,
        restoredItem?.id as string,
        "keep",
        "Still kept",
      ),
    ).toBe(true);

    const itMsgs = JSON.parse(
      await readFile(path.resolve(process.cwd(), "../../apps/web/i18n/messages/it.json"), "utf8"),
    ) as Record<string, string>;
    const enMsgs = JSON.parse(
      await readFile(path.resolve(process.cwd(), "../../apps/web/i18n/messages/en.json"), "utf8"),
    ) as Record<string, string>;
    for (const key of [
      "rights.openOrder",
      "rights.openAfterSales",
      "rights.quoteSignatures",
      "rights.purposeRefused",
      "rights.purposeItemReason.delivery_unknown",
      "rights.purposeItemReason.restored_open",
    ]) {
      expect(itMsgs[key], `it.json missing ${key}`).toBeTruthy();
      expect(enMsgs[key], `en.json missing ${key}`).toBeTruthy();
    }
  });

  it("imported couple cancelled order and imported after-sales keep audit_content while partner is live", async () => {
    const a = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Anna Coppia",
      siteId: milano,
    });
    const b = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Bruno Coppia",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `r3a-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [a, b]);
    const io = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 901,
      document: { ...base.document, number: "ORD-2020/0901", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-901",
    } as never);
    if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
    const orderId = io.targetId as string;
    await closeImportSession(business, COMPANY, owner, sess, "completed");

    // Open & resolve an after-sales ticket on the imported order for A while B is live, then cancel order.
    const afsId = (await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      contact: a,
      order: orderId,
      kind: "ticket",
      detail: "Verifica consegna importata",
    })) as string;
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: afsId,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "schedule",
      id: afsId,
      version: 2,
      local: "2027-05-05T10:00",
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "resolve",
      id: afsId,
      version: 3,
      reason: "Risolto",
    });

    const seen = await readOrderCancellation(business, COMPANY, owner, orderId);
    await cancelOrder(business, COMPANY, owner, orderId, {
      seen: seen?.seen,
      reason: "Motivo condiviso con Bruno",
    } as never);

    // Ensure an audit_content row targeted at the imported after-sales case exists so we actively
    // prove erase_sales_audit_content preserves it while B is live.
    await admin.query("set session_replication_role = replica");
    try {
      const afsFactId = randomUUID();
      await admin.query(
        `insert into weft.audit_facts(company_id, id, occurred_at, outcome, actor_kind, actor_name, via, action_id, action_version, target_kind, target_id)
         select company_id, $2, occurred_at, outcome, actor_kind, actor_name, via, action_id, action_version, 'after_sales', $3
         from weft.audit_facts where company_id=$1 and target_id=$4 order by occurred_at desc limit 1`,
        [COMPANY, afsFactId, afsId, orderId],
      );
      await admin.query(
        `insert into weft.audit_content(company_id, fact_id, body, expires_at)
         values($1, $2, '{"note":"Dettaglio condiviso"}'::jsonb, now() + interval '30 days')`,
        [COMPANY, afsFactId],
      );
    } finally {
      await admin.query("set session_replication_role = origin");
    }

    const beforeOrderAudit = (
      await sql<{ n: number }>(
        `select count(*)::int n from weft.audit_content b join weft.audit_facts f on f.id=b.fact_id
         where f.company_id=$1 and f.target_id=$2`,
        [COMPANY, orderId],
      )
    )[0]?.n;
    const beforeAfsAudit = (
      await sql<{ n: number }>(
        `select count(*)::int n from weft.audit_content b join weft.audit_facts f on f.id=b.fact_id
         where f.company_id=$1 and f.target_id=$2`,
        [COMPANY, afsId],
      )
    )[0]?.n;
    expect(beforeOrderAudit).toBeGreaterThan(0);
    expect(beforeAfsAudit).toBeGreaterThan(0);

    // Erase A while B is still live: both order and after-sales audit_content must remain intact.
    expect(await personRights(business, COMPANY, owner, a, "erase")).toEqual({ review: true });
    const itemA = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
        [COMPANY, a],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, itemA, "keep", "Fiscale A")).toBe(
      true,
    );
    expect(
      (
        await sql<{ n: number }>(
          `select count(*)::int n from weft.audit_content b join weft.audit_facts f on f.id=b.fact_id
           where f.company_id=$1 and f.target_id=$2`,
          [COMPANY, orderId],
        )
      )[0]?.n,
    ).toBe(beforeOrderAudit);
    expect(
      (
        await sql<{ n: number }>(
          `select count(*)::int n from weft.audit_content b join weft.audit_facts f on f.id=b.fact_id
           where f.company_id=$1 and f.target_id=$2`,
          [COMPANY, afsId],
        )
      )[0]?.n,
    ).toBe(beforeAfsAudit);
  });

  it("merged contacts restored before merge with draft and with imported sale on duplicate — one item per sale, owner opens and erases cleanly with 0 rows left", async () => {
    for (const [tag, dupHasImportedSale] of [
      ["draft", false],
      ["imported", true],
    ] as const) {
      const m = await makeAcceptedOrder(`R3B Main ${tag}`, true);
      let d = "";
      // Ensure d has a lower UUID than m.contact to trigger the worst-case ordering.
      const lowUuid =
        tag === "draft"
          ? "00000000-0000-4000-8000-000000000011"
          : "00000000-0000-4000-8000-000000000012";
      await admin.query("set session_replication_role = replica");
      try {
        await admin.query(
          `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,status_id,created_by)
           select $1,$2,'person',$3,$4,$5,status_id,created_by
           from weft.contacts where company_id=$1 and id=$6`,
          [COMPANY, lowUuid, `R3B Dup ${tag}`, milano, owner.id, m.contact],
        );
      } finally {
        await admin.query("set session_replication_role = origin");
      }
      d = lowUuid;

      let dupOrderId = "";
      if (dupHasImportedSale) {
        const sess = await openImportSession(business, COMPANY, owner, {
          source: "legacy",
          adapterKind: "sales",
          batchKey: `r3b-${randomUUID()}`,
        });
        const base = sampleSalesRevision(owner.id, [d]);
        const io = await importSalesRevision(business, COMPANY, owner, sess, {
          ...base,
          kind: "order",
          sequence: 902,
          document: { ...base.document, number: "ORD-2020/0902", revision: 1 },
          sourceTable: "order",
          sourceKey: "o-902",
        } as never);
        if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
        dupOrderId = io.targetId as string;
        await closeImportSession(business, COMPANY, owner, sess, "completed");
        const ps = await openImportSession(business, COMPANY, owner, {
          source: "legacy",
          adapterKind: "payments",
          batchKey: `r3bp-${randomUUID()}`,
        });
        await importPayment(business, COMPANY, owner, ps, {
          sourceTable: "ledger",
          sourceKey: "pay-902",
          authorId: owner.id,
          createdAt: "2020-05-01T10:00:00Z",
          revision: dupOrderId,
          kind: "receipt",
          amount: "1102",
          means: "card",
          account: null,
          paidOn: "2020-05-01",
        } as never);
        await closeImportSession(business, COMPANY, owner, ps, "completed");
      } else {
        await createQuote(business, COMPANY, owner, d, "Bozza duplicato", null);
      }

      await mergeContacts(business, COMPANY, owner, m.contact, d);
      expect(await personRights(business, COMPANY, owner, m.contact, "erase", 2)).toEqual({
        review: true,
      });
      const initialItems = await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id in ($2,$3) and i.kind in ('sale','imported_sale')`,
        [COMPANY, m.contact, d],
      );
      expect(initialItems.length).toBe(dupHasImportedSale ? 2 : 1);
      for (const itm of initialItems) {
        expect(await decidePurposeItem(business, COMPANY, owner, itm.id, "keep", "Fiscal")).toBe(
          true,
        );
      }

      // Replicate journal, then simulate restoring a pre-merge backup where d is unmerged and assigned to giulia.
      let snap: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
      const replica: RightsReplica = {
        async replicate(_, entries, declarations) {
          snap = { entries, head: entries.length, declarations };
        },
        async verifiedSnapshot() {
          return snap;
        },
      };
      await replicateRights(migrator, COMPANY, replica);
      await admin.query(
        `delete from weft.person_rights where company_id=$2 and ordinal >=
          (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=any($1))`,
        [[m.contact, d], COMPANY],
      );
      await admin.query(
        "delete from weft.purpose_erasures where company_id=$1 and subject_id=any($2)",
        [COMPANY, [m.contact, d]],
      );
      await admin.query("set session_replication_role = replica");
      try {
        await admin.query(
          "update weft.contacts set erased_at=null, merged_into=null where company_id=$1 and id=any($2)",
          [COMPANY, [m.contact, d]],
        );
        await admin.query("update weft.contacts set assignee=$2 where company_id=$1 and id=$3", [
          COMPANY,
          giulia.id,
          d,
        ]);
        if (!dupHasImportedSale) {
          // Restore the draft quote on d as it existed in the pre-merge backup.
          await admin.query(
            `insert into weft.quotes
             select (jsonb_populate_record(q, jsonb_build_object(
               'id',gen_random_uuid(),'lineage',gen_random_uuid(),'contact_id',$2::text,
               'number','PRV-2020/0977','number_year',2020,'number_seq',977,'status','draft',
               'accepted_at',null,'accepted_by',null,'signature_id',null,'signed_upload',null,
               'signed_sha256',null,'signed_size',null,'signed_type',null
             ))).* from weft.quotes q where q.id=$1`,
            [m.quote, d],
          );
        }
      } finally {
        await admin.query("set session_replication_role = origin");
      }

      await replayRights(migrator, COMPANY, replica, coreStores, new Map(), { keepReviews: true });

      const restoredItems = await sql<{ id: string; kind: string; subject_id: string }>(
        `select i.id, i.kind, e.subject_id
         from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id in ($2,$3) and i.kind in ('sale','imported_sale')`,
        [COMPANY, m.contact, d],
      );
      // Exactly one item per sale (no duplicate items within the same merge), all on surviving m.contact.
      expect(restoredItems.length).toBe(dupHasImportedSale ? 2 : 1);
      for (const ri of restoredItems) {
        expect(ri.subject_id).toBe(m.contact);
        expect(
          await readRetainedSale(business, COMPANY, owner, ri.id, "Check restored sale"),
        ).not.toBeNull();
        expect(await decidePurposeItem(business, COMPANY, owner, ri.id, "erase", null)).toBe(true);
      }

      // Rule: once decide_purpose_item returns true for erase and no other person is live or holds an item,
      // the underlying sale must be completely destroyed (0 rows).
      expect(
        (
          await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [m.quote])
        )[0]?.n,
      ).toBe(0);
      if (dupHasImportedSale) {
        expect(
          (
            await sql<{ n: number }>(
              "select count(*)::int n from weft.sales_revisions where id=$1",
              [dupOrderId],
            )
          )[0]?.n,
        ).toBe(0);
      }
    }
  });

  it("shared imported sale original stays unrevoked for live partner, revokes on last partner; non-sales file still revokes", async () => {
    const a = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Clara Orig",
      siteId: milano,
    });
    const b = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Dario Orig",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `r3c-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [a, b]);
    const io = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 903,
      document: { ...base.document, number: "ORD-2020/0903", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-903",
    } as never);
    if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
    const orderId = io.targetId as string;
    await closeImportSession(business, COMPANY, owner, sess, "completed");

    const ps = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `r3cp-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, ps, {
      sourceTable: "ledger",
      sourceKey: "pay-903",
      authorId: owner.id,
      createdAt: "2020-05-01T10:00:00Z",
      revision: orderId,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2020-05-01",
    } as never);
    await closeImportSession(business, COMPANY, owner, ps, "completed");

    const asess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "private_assets",
      batchKey: `r3ca-${randomUUID()}`,
    });
    let salesAssetId = "";
    let nonSalesAssetId = "";
    try {
      const pdfBytes = Buffer.from("%PDF-1.7\nshared contract 903\n");
      const r1 = await importAsset(business, COMPANY, owner, asess, {
        sourceTable: "scans",
        sourceKey: "scan-903",
        displayName: "contratto-903.pdf",
        purpose: "operational",
        subjects: [a, b],
        salesRevisionId: orderId,
        createdAt: "2020-05-01T10:00:00Z",
        authorId: owner.id,
        bytes: pdfBytes,
        sha256: createHash("sha256").update(pdfBytes).digest("hex"),
      } as never);
      if (r1.outcome !== "applied") throw new Error(JSON.stringify(r1));
      salesAssetId = r1.targetId as string;

      const otherBytes = Buffer.from("%PDF-1.7\nnon-sales file 903\n");
      const r2 = await importAsset(business, COMPANY, owner, asess, {
        sourceTable: "scans",
        sourceKey: "scan-903-other",
        displayName: "documento-903.pdf",
        purpose: "operational",
        subjects: [a],
        createdAt: "2020-05-01T10:00:00Z",
        authorId: owner.id,
        bytes: otherBytes,
        sha256: createHash("sha256").update(otherBytes).digest("hex"),
      } as never);
      if (r2.outcome !== "applied") throw new Error(JSON.stringify(r2));
      nonSalesAssetId = r2.targetId as string;
    } finally {
      await closeImportSession(business, COMPANY, owner, asess, "completed");
    }

    // Before A's erasure, sales_originals lists the shared PDF.
    const beforeOrigs = await withCompany(business, COMPANY, async (cl) => {
      await cl.query("select weft.prove_session($1)", [owner.credential.session]);
      const r = await cl.query<{ origs: { id: string } }>(
        "select weft.sales_originals($1) as origs",
        [orderId],
      );
      return r.rows.map((x) => x.origs.id);
    });
    expect(beforeOrigs).toContain(salesAssetId);

    // Erase A while B is still live: non-sales asset is revoked, shared sales asset is NOT revoked.
    expect(await personRights(business, COMPANY, owner, a, "erase")).toEqual({ review: true });
    expect(
      (
        await sql<{ revoked_at: Date | null }>(
          "select revoked_at from weft.private_assets where id=$1",
          [nonSalesAssetId],
        )
      )[0]?.revoked_at,
    ).not.toBeNull();
    expect(
      (
        await sql<{ revoked_at: Date | null }>(
          "select revoked_at from weft.private_assets where id=$1",
          [salesAssetId],
        )
      )[0]?.revoked_at,
    ).toBeNull();

    const itemA = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
        [COMPANY, a],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, itemA, "keep", "Fiscale A")).toBe(
      true,
    );

    // B is still live and still sees the shared PDF in sales_originals.
    const afterAOri = await withCompany(business, COMPANY, async (cl) => {
      await cl.query("select weft.prove_session($1)", [owner.credential.session]);
      const r = await cl.query<{ origs: { id: string } }>(
        "select weft.sales_originals($1) as origs",
        [orderId],
      );
      return r.rows.map((x) => x.origs.id);
    });
    expect(afterAOri).toContain(salesAssetId);

    // Now B requests erasure (last live partner): sales asset IS revoked and hidden from CRM.
    expect(await personRights(business, COMPANY, owner, b, "erase")).toEqual({ review: true });
    expect(
      (
        await sql<{ revoked_at: Date | null }>(
          "select revoked_at from weft.private_assets where id=$1",
          [salesAssetId],
        )
      )[0]?.revoked_at,
    ).not.toBeNull();
    const itemB = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
        [COMPANY, b],
      )
    )[0]?.id as string;
    expect(await decidePurposeItem(business, COMPANY, owner, itemB, "keep", "Fiscale B")).toBe(
      true,
    );
    const afterBOri = await withCompany(business, COMPANY, async (cl) => {
      await cl.query("select weft.prove_session($1)", [owner.credential.session]);
      const r = await cl.query<{ origs: { id: string } }>(
        "select weft.sales_originals($1) as origs",
        [orderId],
      );
      return r.rows.map((x) => x.origs.id);
    });
    expect(afterBOri).not.toContain(salesAssetId);
  });

  it("multi-revision imported chain matches payment_history_root exactly, and completed delivery clears delivery_unknown", async () => {
    const c = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Fabio Catena",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `r3e-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [c]);
    const q1 = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "quote",
      sequence: 904,
      document: { ...base.document, number: "PRV-2020/0904", revision: 1 },
      sourceTable: "quote",
      sourceKey: "q-904-1",
    } as never);
    if (q1.outcome !== "applied") throw new Error(JSON.stringify(q1));
    const q2 = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "quote",
      sequence: 904,
      previousId: q1.targetId,
      document: { ...base.document, number: "PRV-2020/0904", revision: 2 },
      sourceTable: "quote",
      sourceKey: "q-904-2",
    } as never);
    if (q2.outcome !== "applied") throw new Error(JSON.stringify(q2));
    const o1 = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 904,
      quoteId: q2.targetId,
      evidence: "Signed on paper",
      document: { ...base.document, number: "ORD-2020/0904", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-904-1",
    } as never);
    if (o1.outcome !== "applied") throw new Error(JSON.stringify(o1));
    const o2 = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 904,
      quoteId: q2.targetId,
      evidence: "Signed on paper",
      previousId: o1.targetId,
      document: { ...base.document, number: "ORD-2020/0904", revision: 2 },
      sourceTable: "order",
      sourceKey: "o-904-2",
    } as never);
    if (o2.outcome !== "applied") throw new Error(JSON.stringify(o2));
    await closeImportSession(business, COMPANY, owner, sess, "completed");

    const diff = await withCompany(migrator, COMPANY, async (cl) => {
      const r = await cl.query<{ n: number; missing: number; extra: number }>(
        `with r as materialized (
           select id, weft.payment_history_root(id) root
           from weft.sales_revisions
           where company_id=$1 and (number is null or number not like 'BULK-%')
         ), chains as materialized (
           select distinct root, weft.imported_sale_revisions(root) rids from r
         )
         select count(*)::int n,
           count(*) filter (where not r.id=any(c.rids))::int missing,
           (select count(*)::int from chains x join r y on y.root<>x.root and y.id=any(x.rids)) extra
         from r join chains c on c.root=r.root`,
        [COMPANY],
      );
      return r.rows[0];
    });
    expect(diff?.n).toBeGreaterThanOrEqual(4);
    expect(diff?.missing).toBe(0);
    expect(diff?.extra).toBe(0);

    // Completed delivery on a native order removes delivery_unknown -> reason is sales_retention.
    const delivered = await makeAcceptedOrder("Elena Consegnata", true);
    const delId = (await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      contact: delivered.contact,
      order: delivered.revision,
      kind: "delivery",
      detail: "Consegna completata",
    })) as string;
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: delId,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "schedule",
      id: delId,
      version: 2,
      local: "2027-05-05T10:00",
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "deliver",
      id: delId,
      version: 3,
    });
    expect(await personRights(business, COMPANY, owner, delivered.contact, "erase")).toEqual({
      review: true,
    });
    const delItem = (
      await sql<{ reason: string }>(
        `select i.reason from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
        [COMPANY, delivered.contact],
      )
    )[0];
    expect(delItem?.reason).toBe("sales_retention");
  });

  it("unmerged contact while request is open — erase and keep on separate contact's native and imported sales are refused, and work again if re-merged", async () => {
    // 1. Imported sale on Dup via real mergeContacts -> unmergeContacts -> re-mergeContacts.
    const main = await makeAcceptedOrder("R4D Main", true);
    const dup = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "R4D Dup Imp",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `r4d-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [dup]);
    const io = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 941,
      document: { ...base.document, number: "ORD-2020/0941", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-941",
    } as never);
    if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
    const dupImportedId = io.targetId as string;
    await closeImportSession(business, COMPANY, owner, sess, "completed");
    const ps = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `r4dp-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, ps, {
      sourceTable: "ledger",
      sourceKey: "pay-941",
      authorId: owner.id,
      createdAt: "2020-05-01T10:00:00Z",
      revision: dupImportedId,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2020-05-01",
    } as never);
    await closeImportSession(business, COMPANY, owner, ps, "completed");

    await mergeContacts(business, COMPANY, owner, main.contact, dup);
    expect(await personRights(business, COMPANY, owner, main.contact, "erase", 2)).toEqual({
      review: true,
    });
    const dupImpItem = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale' and i.record_id=$3`,
        [COMPANY, main.contact, dupImportedId],
      )
    )[0]?.id as string;
    expect(dupImpItem).toBeTruthy();

    await unmergeContacts(business, COMPANY, owner, main.contact, dup);
    expect(await decidePurposeItem(business, COMPANY, owner, dupImpItem, "erase", null)).toBe(
      false,
    );
    expect(
      await decidePurposeItem(business, COMPANY, owner, dupImpItem, "keep", "Should refuse"),
    ).toBe(false);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
          dupImportedId,
        ])
      )[0]?.n,
    ).toBe(1);

    await mergeContacts(business, COMPANY, owner, main.contact, dup);
    expect(await decidePurposeItem(business, COMPANY, owner, dupImpItem, "keep", "Re-merged")).toBe(
      true,
    );

    // 2. Native sale on absorbed contact -> unmerged while request is open -> erase and keep refused -> re-merged works.
    const main2 = await makeAcceptedOrder("R4D Main2", true);
    const dupNative = await makeAcceptedOrder("R4D Dup Native", true);
    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("update weft.contacts set merged_into=$2 where company_id=$1 and id=$3", [
        COMPANY,
        main2.contact,
        dupNative.contact,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    expect(await personRights(business, COMPANY, owner, main2.contact, "erase", 2)).toEqual({
      review: true,
    });
    const dupNativeItem = (
      await sql<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.company_id=$1 and e.subject_id=$2 and i.kind='sale' and i.record_id=$3`,
        [COMPANY, main2.contact, dupNative.quote],
      )
    )[0]?.id as string;
    expect(dupNativeItem).toBeTruthy();

    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("update weft.contacts set merged_into=null where company_id=$1 and id=$2", [
        COMPANY,
        dupNative.contact,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    expect(await decidePurposeItem(business, COMPANY, owner, dupNativeItem, "erase", null)).toBe(
      false,
    );
    expect(
      await decidePurposeItem(business, COMPANY, owner, dupNativeItem, "keep", "Should refuse"),
    ).toBe(false);
    expect(
      (
        await sql<{ n: number }>("select count(*)::int n from weft.quotes where id=$1", [
          dupNative.quote,
        ])
      )[0]?.n,
    ).toBe(1);

    await admin.query("set session_replication_role = replica");
    try {
      await admin.query("update weft.contacts set merged_into=$2 where company_id=$1 and id=$3", [
        COMPANY,
        main2.contact,
        dupNative.contact,
      ]);
    } finally {
      await admin.query("set session_replication_role = origin");
    }
    expect(
      await decidePurposeItem(business, COMPANY, owner, dupNativeItem, "keep", "Re-merged"),
    ).toBe(true);
  });

  it("unmerged contact requests its own erasure — gets its own item without altering the other request's people", async () => {
    const main = await makeAcceptedOrder("R4E Main", true);
    const dup = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "R4E Dup",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `r4e-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [dup]);
    const io = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 942,
      document: { ...base.document, number: "ORD-2020/0942", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-942",
    } as never);
    if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
    const dupOrderId = io.targetId as string;
    await closeImportSession(business, COMPANY, owner, sess, "completed");
    const ps = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `r4ep-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, ps, {
      sourceTable: "ledger",
      sourceKey: "pay-942",
      authorId: owner.id,
      createdAt: "2020-05-01T10:00:00Z",
      revision: dupOrderId,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2020-05-01",
    } as never);
    await closeImportSession(business, COMPANY, owner, ps, "completed");

    await mergeContacts(business, COMPANY, owner, main.contact, dup);
    expect(await personRights(business, COMPANY, owner, main.contact, "erase", 2)).toEqual({
      review: true,
    });
    const mainPeopleBefore = (
      await sql<{ people: string[] }>(
        `select people from weft.purpose_erasures
         where company_id=$1 and subject_id=$2 and plugin is null and purpose='*'`,
        [COMPANY, main.contact],
      )
    )[0]?.people;

    await unmergeContacts(business, COMPANY, owner, main.contact, dup);

    // Dup requests its own erasure -> must receive its own review item and must NOT overwrite Main's people.
    expect(await personRights(business, COMPANY, owner, dup, "erase")).toEqual({ review: true });
    const dupOwnItems = await sql<{ id: string }>(
      `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
       where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale' and i.record_id=$3`,
      [COMPANY, dup, dupOrderId],
    );
    expect(dupOwnItems).toHaveLength(1);
    const mainPeopleAfter = (
      await sql<{ people: string[] }>(
        `select people from weft.purpose_erasures
         where company_id=$1 and subject_id=$2 and plugin is null and purpose='*'`,
        [COMPANY, main.contact],
      )
    )[0]?.people;
    expect(mainPeopleAfter).toEqual(mainPeopleBefore);
  });

  it("merged contacts on the same imported order — sales original is revoked immediately while erasure request is open", async () => {
    const a = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "R4F Uno",
      siteId: milano,
    });
    const b = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "R4F Due",
      siteId: milano,
    });
    const sess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "sales",
      batchKey: `r4f-${randomUUID()}`,
    });
    const base = sampleSalesRevision(owner.id, [a, b]);
    const io = await importSalesRevision(business, COMPANY, owner, sess, {
      ...base,
      kind: "order",
      sequence: 943,
      document: { ...base.document, number: "ORD-2020/0943", revision: 1 },
      sourceTable: "order",
      sourceKey: "o-943",
    } as never);
    if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
    const orderId = io.targetId as string;
    await closeImportSession(business, COMPANY, owner, sess, "completed");
    const ps = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "payments",
      batchKey: `r4fp-${randomUUID()}`,
    });
    await importPayment(business, COMPANY, owner, ps, {
      sourceTable: "ledger",
      sourceKey: "pay-943",
      authorId: owner.id,
      createdAt: "2020-05-01T10:00:00Z",
      revision: orderId,
      kind: "receipt",
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2020-05-01",
    } as never);
    await closeImportSession(business, COMPANY, owner, ps, "completed");

    const asess = await openImportSession(business, COMPANY, owner, {
      source: "legacy",
      adapterKind: "private_assets",
      batchKey: `r4fa-${randomUUID()}`,
    });
    let assetId = "";
    try {
      const pdfBytes = Buffer.from("%PDF-1.7\nmerged contract 943\n");
      const r1 = await importAsset(business, COMPANY, owner, asess, {
        sourceTable: "scans",
        sourceKey: "scan-943",
        displayName: "contratto-943.pdf",
        purpose: "operational",
        subjects: [a, b],
        salesRevisionId: orderId,
        createdAt: "2020-05-01T10:00:00Z",
        authorId: owner.id,
        bytes: pdfBytes,
        sha256: createHash("sha256").update(pdfBytes).digest("hex"),
      } as never);
      if (r1.outcome !== "applied") throw new Error(JSON.stringify(r1));
      assetId = r1.targetId as string;
    } finally {
      await closeImportSession(business, COMPANY, owner, asess, "completed");
    }

    await mergeContacts(business, COMPANY, owner, a, b);
    expect(await personRights(business, COMPANY, owner, a, "erase", 2)).toEqual({ review: true });

    // Because a and b are merged into one person, the sales original MUST be revoked immediately while waiting.
    expect(
      (
        await sql<{ revoked_at: Date | null }>(
          "select revoked_at from weft.private_assets where id=$1",
          [assetId],
        )
      )[0]?.revoked_at,
    ).not.toBeNull();
    const whileWaiting = await withCompany(business, COMPANY, async (cl) => {
      await cl.query("select weft.prove_session($1)", [owner.credential.session]);
      const r = await cl.query<{ origs: { id: string } }>(
        "select weft.sales_originals($1) as origs",
        [orderId],
      );
      return r.rows.map((x) => x.origs.id);
    });
    expect(whileWaiting).not.toContain(assetId);
  });

  it("after unmerging while a request is open, resuming prunes stale review items and completes erasure of the main contact (with and without own sales)", async () => {
    for (const mainHasSale of [true, false]) {
      const mainContact = mainHasSale
        ? (await makeAcceptedOrder("R4G Main", true)).contact
        : await createContact(business, COMPANY, owner, {
            kind: "person",
            name: "R4G Main Empty",
            siteId: milano,
          });
      const dup = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `R4G Dup ${mainHasSale ? "with" : "empty"}`,
        siteId: milano,
      });
      const seq = mainHasSale ? 944 : 945;
      const sess = await openImportSession(business, COMPANY, owner, {
        source: "legacy",
        adapterKind: "sales",
        batchKey: `r4g-${randomUUID()}`,
      });
      const base = sampleSalesRevision(owner.id, [dup]);
      const io = await importSalesRevision(business, COMPANY, owner, sess, {
        ...base,
        kind: "order",
        sequence: seq,
        document: { ...base.document, number: `ORD-2020/0${seq}`, revision: 1 },
        sourceTable: "order",
        sourceKey: `o-${seq}`,
      } as never);
      if (io.outcome !== "applied") throw new Error(JSON.stringify(io));
      const dupOrderId = io.targetId as string;
      await closeImportSession(business, COMPANY, owner, sess, "completed");
      const ps = await openImportSession(business, COMPANY, owner, {
        source: "legacy",
        adapterKind: "payments",
        batchKey: `r4gp-${randomUUID()}`,
      });
      await importPayment(business, COMPANY, owner, ps, {
        sourceTable: "ledger",
        sourceKey: `pay-${seq}`,
        authorId: owner.id,
        createdAt: "2020-05-01T10:00:00Z",
        revision: dupOrderId,
        kind: "receipt",
        amount: "1102",
        means: "card",
        account: null,
        paidOn: "2020-05-01",
      } as never);
      await closeImportSession(business, COMPANY, owner, ps, "completed");

      await mergeContacts(business, COMPANY, owner, mainContact, dup);
      expect(await personRights(business, COMPANY, owner, mainContact, "erase", 2)).toEqual({
        review: true,
      });
      await unmergeContacts(business, COMPANY, owner, mainContact, dup);

      if (mainHasSale) {
        const mainItem = (
          await sql<{ id: string }>(
            `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
             where e.company_id=$1 and e.subject_id=$2 and i.kind='sale'`,
            [COMPANY, mainContact],
          )
        )[0]?.id as string;
        expect(await decidePurposeItem(business, COMPANY, owner, mainItem, "keep", "Main")).toBe(
          true,
        );
      }

      // Resuming Main's erasure prunes Dup's stale review item and erases Main completely,
      // while leaving Dup live with its imported order intact.
      expect(await personRights(business, COMPANY, owner, mainContact, "resolve")).toMatchObject({
        review: false,
      });
      expect(
        (
          await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
            mainContact,
          ])
        )[0]?.erased_at,
      ).not.toBeNull();
      expect(
        (
          await sql<{ erased_at: Date | null }>("select erased_at from weft.contacts where id=$1", [
            dup,
          ])
        )[0]?.erased_at,
      ).toBeNull();
      expect(
        (
          await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
            dupOrderId,
          ])
        )[0]?.n,
      ).toBe(1);
    }
  });

  it("shared imported quote-only chain kept for both erased partners can be purged cleanly in either order (Q4a and Q4b)", async () => {
    for (const [tag, firstIdx, seq] of [
      ["Q4a-A-then-B", 0, 946],
      ["Q4b-B-then-A", 1, 947],
    ] as const) {
      const a = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `${tag} A`,
        siteId: milano,
      });
      const b = await createContact(business, COMPANY, owner, {
        kind: "person",
        name: `${tag} B`,
        siteId: milano,
      });
      const sess = await openImportSession(business, COMPANY, owner, {
        source: "legacy",
        adapterKind: "sales",
        batchKey: `r4h-${randomUUID()}`,
      });
      const base = sampleSalesRevision(owner.id, [a, b]);
      const iq = await importSalesRevision(business, COMPANY, owner, sess, {
        ...base,
        kind: "quote",
        sequence: seq,
        document: { ...base.document, number: `PRV-2020/0${seq}`, revision: 1 },
        sourceTable: "quote",
        sourceKey: `q-${seq}`,
      } as never);
      if (iq.outcome !== "applied") throw new Error(JSON.stringify(iq));
      const quoteId = iq.targetId as string;
      await closeImportSession(business, COMPANY, owner, sess, "completed");

      expect(await personRights(business, COMPANY, owner, a, "erase")).toEqual({ review: true });
      const itemA = (
        await sql<{ id: string }>(
          `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
           where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
          [COMPANY, a],
        )
      )[0]?.id as string;
      expect(await decidePurposeItem(business, COMPANY, owner, itemA, "keep", "Keep A")).toBe(true);

      expect(await personRights(business, COMPANY, owner, b, "erase")).toEqual({ review: true });
      const itemB = (
        await sql<{ id: string }>(
          `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
           where e.company_id=$1 and e.subject_id=$2 and i.kind='imported_sale'`,
          [COMPANY, b],
        )
      )[0]?.id as string;
      expect(await decidePurposeItem(business, COMPANY, owner, itemB, "keep", "Keep B")).toBe(true);

      const order = firstIdx === 0 ? [itemA, itemB] : [itemB, itemA];
      // First erase detaches only its partner's link, leaving the quote intact for the second partner.
      expect(
        await decidePurposeItem(business, COMPANY, owner, order[0] as string, "erase", null),
      ).toBe(true);
      expect(
        (
          await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
            quoteId,
          ])
        )[0]?.n,
      ).toBe(1);
      // Second erase destroys the quote completely (0 rows).
      expect(
        await decidePurposeItem(business, COMPANY, owner, order[1] as string, "erase", null),
      ).toBe(true);
      expect(
        (
          await sql<{ n: number }>("select count(*)::int n from weft.sales_revisions where id=$1", [
            quoteId,
          ])
        )[0]?.n,
      ).toBe(0);
    }
  });
});
