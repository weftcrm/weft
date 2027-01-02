// SPDX-License-Identifier: AGPL-3.0-only
// The privileges the migrations grant to each runtime role, and nothing else. The
// runtime connection check (session.ts) refuses a connection whose role holds any
// other privilege on an object of its database, or when PUBLIC holds one, so an
// excess grant such as TRUNCATE (which row-level security does not govern) never
// reaches the app.
//
// Keep this list in step with the migrations: a migration that grants a runtime
// role something new adds it here. A database test compares a freshly migrated
// database with this list, both ways.
//
// Each entry is "<kind> <schema>.<object>[.<column>]: <PRIVILEGE>", where kind is
// table, view, materialized view, sequence, foreign table, column or function. A
// column entry is a column-level grant, such as UPDATE (name).
import { ASSISTANT_ROLE, BUSINESS_ROLE, INDEXER_ROLE, JOBS_ROLE, RUNTIME_ROLE } from "./roles.ts";

const WEB_CATALOG = [
  "function weft.catalog_surcharge_set(p_call uuid, p_list uuid, p_group text, p_name text, p_bps integer): EXECUTE",
  "function weft.catalog_product_create(p_call uuid, p_id uuid, p_name text): EXECUTE",
  "function weft.catalog_variant_create(p_call uuid, p_id uuid, p_product uuid, p_name text): EXECUTE",
  "function weft.catalog_price_list_create(p_call uuid, p_id uuid, p_name text, p_currency text, p_vat_included boolean): EXECUTE",
  "function weft.catalog_price_set(p_call uuid, p_list uuid, p_variant uuid, p_amount bigint): EXECUTE",
  "function weft.price_link(p_call uuid, p_price uuid, p_kind text, p_item jsonb): EXECUTE",
  "function weft.price_seen(p_call uuid, p_price uuid, p_list uuid, p_variant uuid, p_amount bigint, p_withdrawn boolean, p_kind text, p_next bigint, p_gone boolean): EXECUTE",
  "function weft.price_withdraw(p_call uuid, p_price uuid): EXECUTE",
  "function weft.catalog_regime_select(p_call uuid, p_regime text): EXECUTE",
  "function weft.catalog_regime_check(p_call uuid, p_plugin text): EXECUTE",
  "function weft.tax_regime_store(p_plugin_id text, p_document jsonb): EXECUTE",
  "function weft.tax_provider_present(): EXECUTE",
  "function weft.tax_div_half_up(p_num bigint, p_den bigint): EXECUTE",
];

/** Grants 0040 adds for weft_business. Earlier rollout tests exclude them. */
export const CATALOG_GRANTS: readonly string[] = [
  ...WEB_CATALOG,
  "function weft.tax_readiness(): EXECUTE",
  "function weft.tax_line(p_amount bigint, p_vat_included boolean, p_category text): EXECUTE",
  "function weft.catalog_products(): EXECUTE",
  "function weft.catalog_variants(): EXECUTE",
  "function weft.catalog_price_lists(): EXECUTE",
  "function weft.catalog_surcharges(): EXECUTE",
  "function weft.catalog_prices(): EXECUTE",
  "function weft.tax_regimes(): EXECUTE",
];

export const QUOTE_UPLOAD_GRANTS = [
  "function weft.quote_review_bind(p_turn uuid, p_upload uuid, p_pages integer, p_scans integer): EXECUTE",
  "function weft.quote_sheet_hold(p_upload uuid): EXECUTE",
  "function weft.quote_sheet_store(p_upload uuid, p_quote uuid, p_person uuid, p_sha256 bytea, p_size bigint, p_type text): EXECUTE",
  "function weft.quote_sheet_store_for_print(p_upload uuid, p_quote uuid, p_person uuid, p_sha256 bytea, p_size bigint, p_type text, p_print uuid): EXECUTE",
];

/** 0144_contact_handover to 0151_contact_handover_group for weft_business: who can receive a contact
 * or a group, who has it now, what a colleague may take, and the admitted calls of
 * core.contact.handed_over@1 and core.contact.taken@1. Earlier rollout tests exclude them. */
export const HANDOVER_GRANTS: readonly string[] = [
  "function weft.contact_card_take(p_contact uuid): EXECUTE",
  "function weft.contact_group_for(p_from uuid, p_to uuid, p_contacts uuid[]): EXECUTE",
  "function weft.contact_hand_over(p_call uuid, p_contact uuid, p_from uuid, p_to uuid, p_reason text, p_family text[]): EXECUTE",
  "function weft.contact_hand_over_group(p_call uuid, p_contact uuid, p_from uuid, p_to uuid, p_family text[], p_batch uuid): EXECUTE",
  "function weft.contact_handover_for(p_contact uuid, p_to uuid): EXECUTE",
  "function weft.contact_holder_for(p_contact uuid): EXECUTE",
  "function weft.contact_take(p_call uuid, p_contact uuid, p_from uuid, p_name text, p_email text, p_phone text, p_family text[], p_via uuid): EXECUTE",
  "function weft.contact_take_for(p_name text, p_email text, p_phone text): EXECUTE",
];

/** 0157_conversation_queue for weft_business: the list of the conversations, the choice of its
 * text, and "no reply needed". Earlier rollout tests exclude them. */
export const CONVERSATION_QUEUE_GRANTS: readonly string[] = [
  "function weft.conversation_queue_clear(p_thread uuid, p_undo boolean): EXECUTE",
  "function weft.conversation_queue_list(p_kind text, p_line_key text, p_search text, p_archived boolean, p_offset integer): EXECUTE",
  "function weft.conversation_start(p_contact uuid, p_channel uuid): EXECUTE",
  "function weft.conversation_start_for(p_contact uuid): EXECUTE",
  "function weft.conversation_text_set(p_show boolean): EXECUTE",
  "function weft.conversation_thread_state(p_thread uuid, p_phone text): EXECUTE",
];

/** 0159_contact_details for weft_business: what a person may correct, the admitted call of
 * core.contact.details_changed@1, and the SMS opt-outs of the numbers a contact had. Earlier
 * rollout tests exclude them. */
export const DETAILS_GRANTS: readonly string[] = [
  "function weft.contact_change_details(p_call uuid, p_contact uuid, p_changes jsonb): EXECUTE",
  "function weft.contact_details_for(p_contact uuid): EXECUTE",
  "function weft.sms_former_phones(p_contact uuid, p_site uuid): EXECUTE",
  "function weft.sms_opposed(p_keys bytea[]): EXECUTE",
];

/** 0163_plugin_cards for weft_business: a private package with the file that describes its export,
 * and that text for who manages the plugins. Earlier rollout tests exclude them. */
export const PLUGIN_CARD_GRANTS: readonly string[] = [
  "function weft.plugin_person_export(p_id text): EXECUTE",
  "function weft.plugin_private_install(p_card text, p_enable boolean, p_manifest_text text, p_digests jsonb, p_publisher_key text, p_package_digest text, p_code_digest text, p_review_mode text, p_approval jsonb, p_consent_digest text, p_person_export text): EXECUTE",
];

/** 0164_address_suggestions for weft_business: one counted request to the provider, what its last
 * answer means for the owner, the state of the field, and the switch of the owner. Earlier rollout
 * tests exclude them. */
export const ADDRESS_GRANTS: readonly string[] = [
  "function weft.address_problem(p_reference uuid, p_problem text): EXECUTE",
  "function weft.address_switch(p_reference uuid, p_notice text): EXECUTE",
  "function weft.address_ticket(p_notice text, p_contact uuid, p_session uuid, p_choice boolean): EXECUTE",
  "function weft.address_view(p_notice text): EXECUTE",
];

/** 0170_whatsapp_and_contact_mail for weft_business: the trace of WhatsApp opened from the card of a
 * contact. Earlier rollout tests exclude it. */
export const WHATSAPP_GRANTS: readonly string[] = [
  "function weft.contact_whatsapp_opened(p_call uuid, p_contact uuid): EXECUTE",
];

/** 0198_contact_field_values for weft_business: the form of the company's fields on a contact, and
 * where a merged contact went. Earlier rollout tests exclude them. */
export const CONTACT_VALUE_GRANTS: readonly string[] = [
  "function weft.contact_custom_form(p_contact uuid): EXECUTE",
  "function weft.contact_survivor_for(p_contact uuid): EXECUTE",
];

/** 0200_record_type_drafts for weft_business: what the form of a record type needs. Earlier rollout
 * tests exclude it. */
export const RECORD_DRAFT_GRANT = "function weft.record_type_draft(p_type uuid): EXECUTE";

/** 0204_record_forms for weft_business: a record with its links in pages, its form and the
 * search in its type. Assistants read the first one too. Earlier rollout tests exclude them. */
export const RECORD_FORM_GRANTS: readonly string[] = [
  "function weft.record_page(p_record uuid, p_after uuid): EXECUTE",
  "function weft.record_form(p_record uuid, p_after uuid): EXECUTE",
  "function weft.record_search(p_type uuid, p_text text, p_after uuid, p_link uuid): EXECUTE",
];

/** Controlled historical import grants (0068, 0071) for weft_business. Earlier rollout tests exclude them. */
export const IMPORT_GRANTS: readonly string[] = [
  "function weft.team_create_role(p_call uuid, p_id uuid, p_row jsonb): EXECUTE",
  "function weft.team_templates(): EXECUTE",
  "function weft.import_team(p_call uuid, p_id uuid, p_session uuid, p_token_hash bytea, p_batch text, p_table text, p_key text, p_version integer, p_row jsonb): EXECUTE",
  "function weft.agenda_options(): EXECUTE",
  "function weft.agenda_configure(p_input jsonb): EXECUTE",
  "function weft.activity_with_outcome(p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid, p_policy jsonb, p_code text): EXECUTE",
  "function weft.status_with_deadline(p_call uuid, p_contact uuid, p_status uuid, p_due timestamp with time zone): EXECUTE",
  "function weft.status_deadlines(p_contact uuid): EXECUTE",
  "function weft.import_timeline(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_version integer, p_row jsonb): EXECUTE",
  "function weft.payment_view(item uuid): EXECUTE",
  "function weft.receivables(shop uuid, after jsonb): EXECUTE",
  "function weft.refunds_due(shop uuid, after jsonb): EXECUTE",
  "function weft.claim_payment(p_call uuid, item uuid, request uuid, data jsonb): EXECUTE",
  "function weft.claim_historic_payment(p_call uuid, item uuid, request uuid, data jsonb): EXECUTE",
  "function weft.post_historic_payment(p_call uuid, item uuid, request uuid, data jsonb): EXECUTE",
  "function weft.post_payment(p_call uuid, item uuid, request uuid, data jsonb): EXECUTE",
  "function weft.import_payment(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, data jsonb): EXECUTE",
  "function weft.sales_originals(p_id uuid): EXECUTE",
  "function weft.sales_history(p_id uuid, p_contact uuid, p_number text, p_after_number text, p_after_revision integer): EXECUTE",
  "function weft.import_sales_revision(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb): EXECUTE",
  "function weft.import_asset(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb, p_bytes bytea): EXECUTE",
  "function weft.sheet_archive(p_contact uuid, p_sheet uuid): EXECUTE",
  "function weft.plugin_flow(p_plugin text, generation uuid, digest text, target_key jsonb, expected text, request_key uuid, fingerprint_key text, submission jsonb): EXECUTE",
  "function weft.plugin_flow(p_plugin text, generation uuid, digest text, target_key jsonb, expected text, request_key uuid, fingerprint_key text, submission jsonb, answers jsonb): EXECUTE",
  "function weft.open_rights(): EXECUTE",
  "function weft.open_purpose_erasures(): EXECUTE",
  "function weft.decide_purpose_item(p_item uuid, p_decision text, p_note text): EXECUTE",
  "function weft.remind_purpose_item(p_item uuid, p_on date): EXECUTE",
  "function weft.retained_sale_view(p_item uuid, p_reason text): EXECUTE",
  "function weft.decide_purpose_erasure(p_id uuid, p_decision text, p_note text): EXECUTE",
  "function weft.require_erasure_owner(): EXECUTE",
  "function weft.accept_weaker_erasure(p_plugin text): EXECUTE",
  "function weft.person_request(p_subject uuid, op text): EXECUTE",
  "function weft.set_asset_import_limit(p_bytes integer): EXECUTE",
  "function weft.asset_chunk(p_asset uuid, p_hash bytea, p_offset integer, p_download uuid): EXECUTE",
  "function weft.asset_link(p_asset uuid, p_hash bytea, p_seconds integer): EXECUTE",
  "function weft.asset_revoke(p_asset uuid): EXECUTE",
  "function weft.asset_authorized(p_asset uuid, p_hash bytea): EXECUTE",
  "function weft.asset_download(p_asset uuid, p_hash bytea): EXECUTE",
  "function weft.contact_private_assets(p_contact uuid): EXECUTE",
  "function weft.asset_view_chunk(p_asset uuid, p_contact uuid, p_offset integer): EXECUTE",
  "function weft.reserve_plugin_number(p_session uuid, p_token_hash bytea, p_batch_key text, p_plugin text, p_series text, p_number bigint): EXECUTE",
  "function weft.import_subject_record(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_version integer, p_row jsonb): EXECUTE",
  "function weft.import_session_open(p_id uuid, p_source text, p_adapter_kind text, p_adapter_version integer, p_batch_key text, p_token_hash bytea, p_valid_minutes integer): EXECUTE",
  "function weft.import_session_close(p_id uuid, p_token_hash bytea, p_state text): EXECUTE",
  "function weft.import_session_revoke(p_id uuid): EXECUTE",
  "function weft.import_session_read(p_id uuid, p_token_hash bytea): EXECUTE",
  "function weft.import_receipt_lookup(p_session uuid, p_token_hash bytea, p_source_table text, p_source_key text): EXECUTE",
  "function weft.import_resume_point(p_session uuid, p_token_hash bytea, p_source_table text): EXECUTE",
  "function weft.import_receipts_list(p_session uuid, p_token_hash bytea, p_source_table text, p_after uuid, p_limit integer): EXECUTE",
  "function weft.import_apply_contact(p_call uuid, p_session uuid, p_token_hash bytea, p_source_table text, p_source_key text, p_transform_version integer, p_fingerprint bytea, p_batch_key text, p_target_id uuid, p_kind text, p_name text, p_source text, p_address text, p_site uuid, p_assignee uuid, p_created_by uuid, p_created_at timestamp with time zone, p_email text, p_phone text, p_status_id uuid): EXECUTE",
  "function weft.import_contact_declared(p_call uuid, p_session uuid, p_token_hash bytea, p_source_table text, p_source_key text, p_transform_version integer, p_fingerprint bytea, p_batch_key text, p_target_id uuid, p_kind text, p_name text, p_source text, p_address text, p_site uuid, p_assignee uuid, p_created_by uuid, p_created_at timestamp with time zone, p_email text, p_phone text, p_status_id uuid, p_author_not_recorded boolean): EXECUTE",
  "function weft.import_record_contact_conflict(p_call uuid, p_session uuid, p_token_hash bytea, p_source_table text, p_source_key text, p_batch_key text): EXECUTE",
  "function weft.import_set_password_hash(p_call uuid, p_session uuid, p_token_hash bytea, p_source_table text, p_source_key text, p_transform_version integer, p_batch_key text, p_user_id uuid, p_password_hash text): EXECUTE",
];

/** Pre-existing imported credential runtime grants (0071) for weft_runtime. Earlier rollout tests exclude them. */
export const IMPORT_CREDENTIAL_RUNTIME_GRANTS: readonly string[] = [
  "table weft_auth.imported_credentials: SELECT",
  "function weft_auth.upgrade_imported_password(p_user_id uuid, p_expected_version integer, p_expected_hash_sha256 bytea, p_new_hash text): EXECUTE",
];

/** The quote grant of 0046 for weft_jobs. Earlier rollout tests exclude it. */
export const QUOTE_JOBS_GRANTS: readonly string[] = [
  "function weft.quote_print_reap(p_limit integer): EXECUTE",
];

const WEB_QUOTE = [
  "function weft.quote_edition_profile(): EXECUTE",
  "function weft.quote_edition_change(p_call uuid, p_input jsonb): EXECUTE",
  "function weft.quote_print_prepare(p_quote uuid, p_language text): EXECUTE",
  "function weft.quote_print_reserve_bound(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer, p_terms text, p_extras jsonb, p_edition jsonb): EXECUTE",
  "function weft.catalog_line_kinds(): EXECUTE",
  "function weft.quote_proposal_key(p_contact uuid, p_proposal uuid, p_lines uuid[], p_proposed jsonb): EXECUTE",
  "function weft.quote_proposal_place(p_line uuid): EXECUTE",
  "function weft.quote_proposal_start(p_quote uuid, p_contact uuid, p_line uuid): EXECUTE",
  "function weft.quote_proposal(p_contact uuid, p_quote uuid, p_discount integer, p_language text, p_lines jsonb): EXECUTE",
  "function weft.quote_line_offer(p_quote uuid, p_kind text, p_data jsonb, p_quantity integer, p_category text, p_discount integer, p_language text): EXECUTE",
  "function weft.quote_line_add_checked(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_data jsonb, p_quantity integer, p_category text, p_discount integer, p_language text, p_seen jsonb): EXECUTE",
  "function weft.sales_bind(p_plugin text, cap text, p_failed boolean): EXECUTE",
  "function weft.acceptance_checklist(p_steps text, p_version text): EXECUTE",
  "function weft.sales_options(): EXECUTE",
  "function weft.sales_resolve(consumer text, cap text): EXECUTE",
  "function weft.order_write(p_call uuid, p_quote uuid, p_previous uuid, p_change jsonb): EXECUTE",
  "function weft.order_complete(p_call uuid, p_quote uuid, p_seen uuid, p_line uuid, p_part text, p_values jsonb, p_by text, p_via text, p_on date): EXECUTE",
  "function weft.order_production(p_quote uuid): EXECUTE",
  "function weft.order_cancel(p_call uuid, p_quote uuid, p_seen text, p_reason text): EXECUTE",
  "function weft.order_cancel_view(p_quote uuid): EXECUTE",
  "function weft.quote_line_add_priced(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_discount integer, p_unit bigint, p_included boolean): EXECUTE",
  "function weft.quote_line_price(p_call uuid, p_quote uuid, p_line uuid, p_unit bigint, p_seen bigint, p_zero boolean): EXECUTE",
  "function weft.quote_line_prices(p_quote uuid): EXECUTE",
  "function weft.quote_line_discount(p_call uuid, p_quote uuid, p_line uuid, p_bps integer, p_minor bigint, p_seen_bps integer, p_seen_minor bigint, p_zero boolean): EXECUTE",
  "function weft.quote_discount_set(p_call uuid, p_quote uuid, p_bps integer, p_minor bigint, p_pay bigint, p_seen bigint, p_zero boolean): EXECUTE",
  "function weft.quote_line_add_custom(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_discount integer, p_unit bigint, p_less bigint, p_custom jsonb): EXECUTE",
  "function weft.quote_line_add_less(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_unit bigint, p_included boolean, p_less bigint): EXECUTE",
  "function weft.quote_with_lines(p_quote uuid, p_lines jsonb): EXECUTE",
  "function weft.quote_line_complete(p_call uuid, p_quote uuid, p_line uuid, p_part text, p_values jsonb): EXECUTE",
  "function weft.quote_can_accept(p_quote uuid): EXECUTE",
  "function weft.quote_accept(p_call uuid, p_quote uuid, p_upload uuid): EXECUTE",
  "function weft.quote_sheet_for(p_quote uuid): EXECUTE",
  "function weft.quote_review(p_quote uuid, p_op text, p_turn uuid, p_print uuid, p_pair jsonb): EXECUTE",
  "function weft.quote_sheet_choices(p_quote uuid): EXECUTE",
  "function weft.delivery_days(): EXECUTE",
  "function weft.delivery_days_change(p_call uuid, p_days integer): EXECUTE",
  "function weft.signer_rule(): EXECUTE",
  "function weft.signer_rule_change(p_call uuid, p_only boolean): EXECUTE",
  "function weft.quote_rule_change(p_call uuid, p_rule text): EXECUTE",
  "function weft.quote_line_remove(p_call uuid, p_quote uuid, p_line uuid): EXECUTE",
  "function weft.quote_revise(p_call uuid, p_quote uuid, p_id uuid): EXECUTE",
  "function weft.quote_cancel(p_call uuid, p_quote uuid): EXECUTE",
  "function weft.document_trim(p_text text): EXECUTE",
  "function weft.document_key(p_text text): EXECUTE",
  "function weft.document_series_for(): EXECUTE",
  "function weft.document_series_change(p_call uuid, p_quote_prefix text, p_quote_template text, p_order_prefix text, p_order_template text): EXECUTE",
  "function weft.print_settings_save(p_call uuid, p_terms text, p_details text, p_options jsonb): EXECUTE",
  "function weft.quote_print_reserve_texts(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer, p_terms text, p_extras jsonb): EXECUTE",
  "function weft.print_settings_for(): EXECUTE",
  "function weft.print_settings_change(p_call uuid, p_terms text, p_details text): EXECUTE",
  "function weft.quote_print_source(p_quote uuid): EXECUTE",
  "function weft.quote_print_reserve(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer): EXECUTE",
  "function weft.quote_print_reserve_terms(p_quote uuid, p_print uuid, p_sha256 bytea, p_byte_size bigint, p_language text, p_template_version integer, p_terms text): EXECUTE",
  "function weft.quote_print_hold(p_print uuid): EXECUTE",
  "function weft.quote_print_publish(p_call uuid, p_quote uuid, p_print uuid): EXECUTE",
  "function weft.quote_print_abandon(p_print uuid): EXECUTE",
  "function weft.quote_print_row(p_quote uuid, p_print uuid): EXECUTE",
  "function weft.quote_print_download(p_quote uuid, p_print uuid): EXECUTE",
  "function weft.plugin_document(p_mode text, p_quote uuid, p_options jsonb, p_bytes bytea): EXECUTE",
  "function weft.quote_share_settings_for(): EXECUTE",
  "function weft.quote_share_settings_change(p_call uuid, p_seconds integer, p_opens integer, p_fields jsonb, p_warning boolean): EXECUTE",
  "function weft.quote_letter_prepare(p_quote uuid): EXECUTE",
  "function weft.quote_letter_mail_targets(p_quote uuid): EXECUTE",
  "function weft.quote_letter_for(p_quote uuid): EXECUTE",
  "function weft.quote_letter_save(p_call uuid, p_quote uuid, p_body text): EXECUTE",
  "function weft.quote_letter_approve(p_call uuid, p_quote uuid, p_revision integer, p_hash bytea): EXECUTE",
  "function weft.quote_letter_begin_send(p_call uuid, p_quote uuid, p_revision integer, p_hash bytea, p_thread uuid, p_recipient text): EXECUTE",
  "function weft.quote_letter_finish_send(p_quote uuid, p_call uuid, p_outcome text): EXECUTE",
  "function weft.quote_letter_close_send(p_call uuid, p_quote uuid, p_attempt uuid, p_outcome text): EXECUTE",
  "function weft.quote_share_free_texts(p_quote uuid): EXECUTE",
  "function weft.quote_share_decide_text(p_call uuid, p_quote uuid, p_hash bytea, p_choice text, p_corrected text): EXECUTE",
  "function weft.quote_share_source(p_quote uuid): EXECUTE",
  "function weft.quote_share_preview(p_asset uuid, p_hash bytea): EXECUTE",
  "function weft.quote_share_issue(p_call uuid, p_quote uuid, p_bytes bytea, p_hash bytea, p_revision integer, p_fields jsonb, p_source bytea): EXECUTE",
  "function weft.quote_share_revoke(p_call uuid, p_quote uuid): EXECUTE",
  "function weft.quote_share_for(p_quote uuid): EXECUTE",
  "function weft.quote_email_view(p_quote uuid): EXECUTE",
  "function weft.quote_email_begin(p_call uuid, p_quote uuid, p_print uuid, p_revision integer, p_recipient text, p_subject text, p_body text, p_client_key text, p_mode text, p_asset uuid, p_pdf_bytes bytea, p_token_hash bytea, p_file_name text, p_seen_send uuid, p_seen_status text): EXECUTE",
  "function weft.quote_email_abandon(p_quote uuid, p_client_key text, p_reason text): EXECUTE",
  "function weft.quote_email_claim(p_send uuid, p_attachment jsonb): EXECUTE",
  "function weft.quote_email_live(p_send uuid, p_ref uuid, p_from text, p_to text, p_subject text, p_body text): EXECUTE",
  "function weft.quote_email_fail(p_send uuid): EXECUTE",
  "function weft.quote_email_finish(p_send uuid): EXECUTE",
];

/** Quote and order grants from 0043 through 0048 for weft_business. Earlier rollout tests exclude them. */
// Also includes the S41 provider grants so earlier rollouts omit them.
// The S42 checklist follows the same rollout boundary.
export const QUOTE_GRANTS: readonly string[] = [
  ...WEB_QUOTE,
  "function weft.sales_available(cap text): EXECUTE",
  "function weft.orders_for(): EXECUTE",
  "function weft.order_for(p_quote uuid, p_revision uuid): EXECUTE",
  "function weft.quote_line_add(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_discount integer): EXECUTE",
  "function weft.quote_create(p_call uuid, p_id uuid, p_contact uuid, p_deal uuid, p_title text, p_discount integer): EXECUTE",
  "function weft.quote_document_for(p_quote uuid): EXECUTE",
  "function weft.quote_rule(p_contact uuid): EXECUTE",
  "function weft.quotes_for(p_contact uuid): EXECUTE",
  "function weft.quote_lines_for(p_quote uuid): EXECUTE",
  "function weft.quote_line_kinds_for(): EXECUTE",
  "function weft.may_read_quotes(): EXECUTE",
  "function weft.may_create_quote(p_contact uuid): EXECUTE",
  "function weft.quote_writes_open(): EXECUTE",
  "function weft.quote_prints_for(p_quote uuid): EXECUTE",
];

const WEB_DEAL = [
  "function weft.deal_stage_create(p_call uuid, p_stage uuid, p_type text, p_parent uuid, p_label text, p_colour text): EXECUTE",
  "function weft.deal_stage_change(p_call uuid, p_stage uuid, p_label text, p_colour text): EXECUTE",
  "function weft.deal_stage_move(p_call uuid, p_stage uuid, p_direction text): EXECUTE",
  "function weft.manages_deal_stages(): EXECUTE",
];

/** Grants 0042 adds for weft_business. Earlier rollout tests exclude them. */
export const DEAL_GRANTS: readonly string[] = [
  ...WEB_DEAL,
  "function weft.deal_create(p_call uuid, p_id uuid, p_contact uuid, p_title text): EXECUTE",
  "function weft.deal_move(p_call uuid, p_deal uuid, p_stage uuid): EXECUTE",
  "function weft.deals_for(p_contact uuid): EXECUTE",
  "function weft.deal_stages_for(): EXECUTE",
  "function weft.may_read_deals(): EXECUTE",
  "function weft.may_create_deal(p_contact uuid): EXECUTE",
];

/** Directory totals, page and neighbours, introduced in 0041. */
export const DIRECTORY_GRANT =
  "function weft.contact_directory_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_status uuid, p_after uuid, p_limit integer, p_desc boolean, p_contact uuid): EXECUTE";

/** 0154_change_appointment, and 0155_shop_agenda. Earlier rollout tests exclude them. */
export const APPOINTMENT_GRANTS: readonly string[] = [
  "function weft.appointment_changes_for(p_ids uuid[]): EXECUTE",
  "function weft.agenda_shops(): EXECUTE",
  "function weft.agenda_for(p_day date, p_after uuid, p_site uuid): EXECUTE",
  "function weft.agenda_overdue(p_site uuid): EXECUTE",
  "function weft.agenda_days(p_from date, p_to date, p_visits boolean, p_site uuid): EXECUTE",
  "function weft.after_sales_day(p_day date, p_site uuid): EXECUTE",
  "function weft.contact_change_appointment(p_call uuid, p_contact uuid, p_operation text, p_activity uuid, p_revision uuid, p_local text, p_outcome text): EXECUTE",
  "function weft.contact_change_appointment(p_call uuid, p_contact uuid, p_operation text, p_activity uuid, p_revision uuid, p_local text, p_outcome text, p_assignee uuid): EXECUTE",
];

export const CONTACT_REPORT_GRANTS = [
  "function weft.contact_status_counts(): EXECUTE",
  "function weft.contact_counts(p_group text, p_site uuid, p_status uuid): EXECUTE",
];

/** 0150: the late tasks, the busy days, the contacts to call back and the ones worked on last. */
export const ROOM_GRANTS = [
  "function weft.agenda_overdue(): EXECUTE",
  "function weft.agenda_days(p_from date, p_to date, p_visits boolean): EXECUTE",
  "function weft.contact_directory_due(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_status uuid, p_after uuid, p_limit integer, p_desc boolean, p_contact uuid, p_due boolean): EXECUTE",
  "function weft.contacts_recent(p_limit integer): EXECUTE",
];

/** The opening hours of the sites. The reading of the free hours has no grant. */
export const SITE_HOURS_GRANTS = [
  "function weft.site_hours_for(): EXECUTE",
  "function weft.team_set_site_hours(p_call uuid, p_site uuid, p_mark text, p_data jsonb): EXECUTE",
];

/** The keys of the websites, what a website sends, and its requests on a contact. */
export const SITE_KEY_GRANTS = [
  "function weft.site_keys_for(): EXECUTE",
  "function weft.team_set_site_key(p_call uuid, p_site uuid, p_data jsonb): EXECUTE",
  "function weft.web_receive(p_key bytea, p_number uuid, p_content bytea, p_details jsonb): EXECUTE",
  "function weft.web_requests_for(p_contact uuid): EXECUTE",
];

/** The free hours that a website reads, its bookings, and the decision about one that is stuck. */
export const SITE_BOOKING_GRANTS = [
  "function weft.contact_settle_booking(p_call uuid, p_contact uuid, p_booking uuid, p_assignee uuid): EXECUTE",
  "function weft.web_ask(p_key bytea): EXECUTE",
  "function weft.web_book(p_key bytea, p_number uuid, p_content bytea, p_details jsonb, p_start timestamp with time zone, p_video boolean): EXECUTE",
  "function weft.web_slots(p_key bytea, p_from date, p_days integer): EXECUTE",
];

const READ_MIGRATIONS = [
  "table weft_meta.schema_migrations: SELECT",
  "function weft.current_company_id(): EXECUTE",
];

const WEB_PLUGINS = [
  "function weft.sms_settings_save(p_provider text, p_sender_id text, p_sealed_api_key bytea, p_sealed_webhook_secret bytea, p_webhook_proof bytea, p_key_id text, p_allowed_countries text[], p_daily_spend_cap_cents integer, p_estimated_cost_cents integer, p_max_per_actor_hour integer, p_max_per_phone_hour integer, p_max_per_site_hour integer, p_max_per_company_hour integer, p_phone_cooldown_seconds integer, p_code_ttl_seconds integer, p_max_per_actor_day integer, p_max_per_phone_day integer, p_code_reserve_percent integer, p_max_code_attempts integer): EXECUTE",
  "function weft.sms_settings_disconnect(): EXECUTE",
  "function weft.sms_template_save(p_key text, p_kind text, p_body text): EXECUTE",
  "function weft.sms_opposition_add(p_phone_key bytea): EXECUTE",
  "function weft.sms_contact_phone(cid uuid, site uuid): EXECUTE",
  "function weft.sms_test_start(p_effect_key text, p_site_id uuid, p_phone_key bytea, p_phone_country text, p_phone_last4 text, p_cost integer): EXECUTE",
  "function weft.sms_send_start(p_effect_key text, p_template_key text, p_target_ref text, p_site_id uuid, p_contact_id uuid, p_phone_key bytea, p_phone_country text, p_phone_last4 text): EXECUTE",
  "function weft.sms_send_finish(p_delivery_id uuid, p_outcome text, p_provider_message_id text, p_actual_cost_cents integer, p_parts integer, p_error_code text): EXECUTE",
  "function weft.sms_webhook_load(): EXECUTE",
  "function weft.sms_webhook_apply(p_proof bytea, p_nonce text, p_provider_message_id text, p_effect_key text, p_status text): EXECUTE",
  "function weft.sms_view(): EXECUTE",
  // 0122: the signature of a quote with a code sent by SMS (S93).
  "function weft.prove_signing(p_token text): EXECUTE",
  "function weft.quote_sign(p_call uuid, p_quote uuid, p_request uuid): EXECUTE",
  "function weft.quote_sign_channel(p_token_hash bytea): EXECUTE",
  "function weft.quote_sign_close(p_token_hash bytea): EXECUTE",
  "function weft.quote_sign_number(p_quote uuid, p_signer uuid, p_channel uuid, p_locale text): EXECUTE",
  "function weft.quote_sign_options(p_quote uuid): EXECUTE",
  "function weft.quote_sign_recheck(p_token_hash bytea): EXECUTE",
  "function weft.quote_sign_send(p_token_hash bytea, p_effect_key text, p_phone_key bytea, p_country text, p_last4 text, p_code_digest bytea): EXECUTE",
  "function weft.quote_sign_sent(p_token_hash bytea, p_delivery uuid, p_outcome text, p_provider_message_id text, p_actual_cost_cents integer, p_parts integer, p_error_code text): EXECUTE",
  "function weft.quote_sign_start(p_call uuid, p_quote uuid, p_request uuid, p_signer uuid, p_channel uuid, p_locale text, p_adult boolean, p_token_hash bytea, p_phone_key bytea, p_country text, p_last4 text): EXECUTE",
  "function weft.quote_sign_target(p_token_hash bytea): EXECUTE",
  "function weft.quote_sign_verify(p_token_hash bytea, p_phone_key bytea, p_code_digest bytea): EXECUTE",
  "function weft.quote_sign_view(p_token_hash bytea): EXECUTE",
  "function weft.quote_signature_for(p_quote uuid): EXECUTE",
  "function weft.meta_web(op text, d jsonb, secret bytea): EXECUTE",
  "function weft.meta_inbound(events jsonb, proof_key bytea, blocked bytea): EXECUTE",
  "function weft.calendar_web(op text, data jsonb, secret bytea): EXECUTE",
  "function weft.consent_file(p_receipt uuid): EXECUTE",
  "function weft.consent_history(p_token bytea, p_plugin text, p_subject uuid, p_purpose text): EXECUTE",
  "function weft.consent_internal(p_token bytea, p_plugin text, p_subject uuid, p_purpose text): EXECUTE",
  "function weft.consent_live(p_token bytea, p_plugin text, p_target uuid, p_subject uuid, p_purpose text): EXECUTE",
  "function weft.consent_options(p_subject uuid): EXECUTE",
  "function weft.consent_issue(p_subject uuid, p_plugin uuid, p_purpose text, p_channel text, p_role text, p_responder uuid, p_birth date, p_hash bytea, p_review boolean): EXECUTE",
  "function weft.consent_answer(p_hash bytea, p_answer boolean, p_message text, p_next bytea): EXECUTE",
  "function weft.consent_declare(p_subject uuid, p_plugin uuid, p_purpose text, p_reason text, p_session uuid, p_token bytea, p_batch text, p_subjects uuid[], p_digest text): EXECUTE",

  "function weft.after_sales_queue(p_closed boolean, p_offset integer, p_search text, p_choice_offset integer, p_focus uuid): EXECUTE",
  "function weft.after_sales_day(p_day date): EXECUTE",
  "function weft.after_sales_change(p_input jsonb): EXECUTE",
  "function weft.import_after_sales(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb): EXECUTE",
  "function weft.calls_today(p_offset integer): EXECUTE",
  "function weft.conversation_channel_upsert(p_call uuid, p_kind text, p_line_key text, p_label text): EXECUTE",
  "function weft.conversation_channel_set_active(p_call uuid, p_kind text, p_line_key text, p_active boolean): EXECUTE",
  "function weft.conversation_channels_list(): EXECUTE",
  "function weft.conversation_threads_list(p_kind text, p_line_key text, p_state text, p_contact_id uuid, p_offset integer): EXECUTE",
  "function weft.conversation_thread_read(p_thread_id uuid): EXECUTE",
  "function weft.conversation_message_receive(p_call uuid, p_kind text, p_line_key text, p_external_id text, p_peer_name text, p_peer_address text, p_peer_phone text, p_subject text, p_body text, p_contact_id uuid, p_origin text, p_label text, p_attachment_file_id uuid): EXECUTE",
  "function weft.conversation_message_send(p_call uuid, p_thread_id uuid, p_client_key text, p_body text, p_attachment_file_id uuid): EXECUTE",
  "function weft.conversation_alerts_list(): EXECUTE",
  "function weft.conversation_templates_list(p_kind text, p_channel text): EXECUTE",
  "function weft.conversation_template_save(p_call uuid, p_kind text, p_slug text, p_title text, p_body text, p_variables text[], p_channels text[]): EXECUTE",
  "function weft.conversation_sequence_save(p_call uuid, p_slug text, p_name text, p_trigger_kind text, p_channel_kind text, p_line_key text, p_steps jsonb, p_active boolean, p_filter jsonb): EXECUTE",
  "function weft.conversation_sequences_list(): EXECUTE",
  "function weft.conversation_sequence_enroll(p_call uuid, p_sequence_id uuid, p_contact_id uuid, p_thread_id uuid, p_activity_id uuid, p_start_at timestamp with time zone, p_intent uuid): EXECUTE",
  "function weft.conversation_sequence_enrollment_change(p_call uuid, p_enrollment_id uuid, p_op text, p_expected_revision uuid, p_now timestamp with time zone): EXECUTE",
  "function weft.conversation_sequence_enrollments_list(p_contact_id uuid): EXECUTE",
  "function weft.conversation_wait_rule_save(p_call uuid, p_unanswered_minutes integer, p_enabled boolean): EXECUTE",
  "function weft.conversation_wait_rule_read(): EXECUTE",
  "function weft.conversation_sequence_receipt(p_message uuid, p_receipt text): EXECUTE",
  "function weft.conversation_sequences_run_now(): EXECUTE",
  "function weft.import_conversation(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb): EXECUTE",
  "function weft.import_conversation_attachment(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb, p_bytes bytea): EXECUTE",
  "function weft.import_conversation_sequence(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb): EXECUTE",
  "function weft.automation_catalog(p_token text, p_person uuid, p_contact uuid): EXECUTE",
  "function weft.automation_composer(p_token text, p_person uuid, p_pick jsonb): EXECUTE",
  "function weft.automation_confirm(p_plugin text): EXECUTE",
  "function weft.automation_create(p_definition jsonb, p_revision uuid): EXECUTE",
  "function weft.automation_effect_preview(p_token text, p_person uuid, p_contact uuid, p_action text, p_resource text, p_data jsonb): EXECUTE",
  "function weft.automation_record_catalog(p_token text, p_person uuid, p_source jsonb): EXECUTE",
  "function weft.automation_task_preview(p_token text, p_person uuid, p_contact uuid, p_title text, p_data jsonb): EXECUTE",
  "function weft.automation_change(op text, definition jsonb, rule_id uuid, expected uuid, assignee uuid): EXECUTE",
  "function weft.ai_account(p_provider text, p_key text, p_new text, p_disconnect boolean): EXECUTE",
  "function weft.knowledge_change(op text, expected uuid, draft jsonb): EXECUTE",
  "function weft.knowledge_public(q text, ref uuid): EXECUTE",
  "function weft.knowledge_staff(q text, ref uuid, after_id uuid): EXECUTE",
  "function weft.cancel_unchanged_call(p_call uuid, p_contact uuid, p_fact uuid): EXECUTE",
  "function weft.record_ai(p_contact uuid, op text, data jsonb): EXECUTE",
  "function weft.record_ai_settings(change jsonb): EXECUTE",
  "function weft.record_ai_cards(p_reference uuid): EXECUTE",
  "function weft.record_ai_choice(ref uuid, expected uuid, version text): EXECUTE",
  "function weft.record_ai_tokens(revision uuid, inbound integer, outbound integer): EXECUTE",
  "function weft.direct_ai(op text, expected uuid, request_id uuid, payload jsonb, secret bytea): EXECUTE",
  "function weft.ai_health_subject(destination text, subject uuid): EXECUTE",
  "function weft.ai_health_card(caller uuid, destination text, people jsonb): EXECUTE",
  "function weft.ai_provider_tokens(revision uuid, inbound integer, outbound integer): EXECUTE",
  "function weft.ai_provider_choice(ref uuid, expected uuid, version text, supplier_name text, model_name text): EXECUTE",
  "function weft.ai_settings(): EXECUTE",
  "function weft.ai_configure(expected uuid, active boolean, cap integer, destination text, acknowledged boolean, provider text): EXECUTE",
  "function weft.automation_register(): EXECUTE",
  "function weft.sequence_holds(): EXECUTE",
  "function weft.sequence_run_now(): EXECUTE",
  "function weft.sequence_transfer(p_call uuid, p_id uuid, p_op text, p_revision uuid, p_owner uuid): EXECUTE",
  "function weft.automation_list(): EXECUTE",
  "function weft.web_receive(acct text, ver uuid, delivery text, event jsonb, media bytea): EXECUTE",
  "function weft.web_line(op text, data jsonb, cipher bytea): EXECUTE",
  "function weft.web_send(op text, ref uuid, args jsonb): EXECUTE",
  "function weft.web_reminder_settings(op text, data jsonb): EXECUTE",
  "function weft.web_reminder_status(p_kind text, p_ids uuid[]): EXECUTE",
  "function weft.wa_ingest(acct text, ver uuid, batch jsonb): EXECUTE",
  "function weft.wa_credentials(acct text): EXECUTE",
  "function weft.wa_attach(mid uuid, bytes bytea, filename text, mime text): EXECUTE",
  "function weft.wa_manage(op text, data jsonb, cipher bytea): EXECUTE",
  "function weft.wa_dispatch(op text, mid uuid, params jsonb): EXECUTE",
  "function weft.mail_claim(mid uuid, attachment jsonb): EXECUTE",
  "function weft.mail_configure(addr text, person uuid, site uuid, allow_reply boolean, purpose text, days integer): EXECUTE",
  "function weft.mail_finish(mid uuid): EXECUTE",
  "function weft.mail_gateway(installation uuid): EXECUTE",
  "function weft.mail_link(tid uuid, contact uuid): EXECUTE",
  "function weft.mail_live(mid uuid, ref uuid): EXECUTE",
  "function weft.mail_oppose(addr text): EXECUTE",
  "function weft.mail_revoke(box uuid): EXECUTE",
  "function weft.mail_settings(): EXECUTE",
  "function weft.mail_verify(tid uuid): EXECUTE",
  "function weft.mail_simulate(mail jsonb): EXECUTE",
  "function weft.mail_status(): EXECUTE",
  "function weft.inbound_change(p_plugin uuid, p_connector text, p_action text, p_old uuid, p_new uuid, p_key text, p_sealed bytea, p_hash bytea): EXECUTE",
  "function weft.inbound_list(): EXECUTE",
  "function weft.inbound_attempt(p_reference uuid, p_action text): EXECUTE",
  "function weft.inbound_accept(p_reference uuid, p_action text, p_event text, p_payload bytea, p_proof bytea): EXECUTE",
  "function weft.connector_delegation(p_reference uuid, p_action text, p_enable boolean): EXECUTE",
  "function weft.connector_status(p_plugin uuid, p_effect uuid): EXECUTE",
  "function weft.connector_response(p_plugin uuid, p_token bytea, p_target uuid, p_call jsonb, p_phase text, p_reference uuid, p_bytes bytea): EXECUTE",
  "function weft.effect_start(p_reference uuid, p_effect uuid): EXECUTE",
  "function weft.effect_finish(p_effect uuid, p_verified boolean): EXECUTE",
  "function weft.effect_pending(): EXECUTE",
  "function weft.connector_cards(p_plugin uuid, p_reference uuid): EXECUTE",
  "function weft.connector_change(p_plugin uuid, p_id text, p_old uuid, p_new uuid, p_origin text, p_key text, p_sealed bytea): EXECUTE",
  "function weft.plugin_install(p_card text): EXECUTE",
  "function weft.plugin_install(p_card text, p_enable boolean): EXECUTE",
  "function weft.plugin_change(p_operation text, p_plugin_id text): EXECUTE",
  "function weft.plugins_for(): EXECUTE",
  "function weft.plugin_declarations(p_plugin_id text, p_surface text): EXECUTE",
  "function weft.plugin_cards_for_reload(p_plugin_id text, p_slot text, p_known_slots text[]): EXECUTE",
  "function weft.plugin_slot(p_slot text, p_byte_limit integer): EXECUTE",
  "function weft.plugin_slot_cards(p_slot text, p_byte_limit integer): EXECUTE",
  "function weft.interactive_issue(p_hash bytea, p_plugin text, p_target uuid, p_publisher text, p_action text): EXECUTE",
  "function weft.interactive_person(p_plugin text): EXECUTE",
  "function weft.interactive_check(p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text, p_key uuid, p_input text, p_save boolean, p_read uuid[]): EXECUTE",
  "function weft.interactive_consent(p_token bytea, p_plugin text, p_target uuid, p_subject uuid, p_purpose text): EXECUTE",
  "function weft.interactive_record_list(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_fields text[], p_limit integer, p_after text): EXECUTE",
  "function weft.interactive_record_read(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text, p_fields text[]): EXECUTE",
  "function weft.interactive_record_series(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_prefix text): EXECUTE",
  "function weft.interactive_start(p_token bytea, p_plugin text, p_target uuid): EXECUTE",
  "function weft.interactive_record_write(p_token bytea, p_plugin text, p_target uuid, p_op text, p_resource text, p_record_key text, p_fields jsonb, p_expected_version integer, p_idempotency_key uuid): EXECUTE",
  "function weft.interactive_runner_person(p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text): EXECUTE",
  "function weft.personal_document_counts(): EXECUTE",
  "function weft.personal_document_export_live(p_subject uuid, p_documents uuid[]): EXECUTE",
  "function weft.personal_document_link(p_document uuid, p_contact uuid, p_act text, p_digest bytea): EXECUTE",
  "function weft.personal_document_linked(p_digest bytea): EXECUTE",
  "function weft.personal_document_read(p_document uuid): EXECUTE",
  "function weft.personal_document_remove(p_plugin text, p_accepted integer): EXECUTE",
  "function weft.personal_document_save(p_token bytea, p_plugin text, p_target uuid, p_id uuid, p_template text, p_lang text, p_content text): EXECUTE",
  "function weft.personal_document_use(p_document uuid, p_contact uuid, p_print boolean): EXECUTE",
  "function weft.personal_documents_of(p_contact uuid): EXECUTE",
  "function weft.plugin_context_issue(p_hash bytea, p_plugin text, p_operation text, p_target uuid, p_parent bytea, p_caller text, p_publisher text): EXECUTE",
  "function weft.plugin_context_project(p_hash bytea, p_plugin text, p_operation text, p_target uuid, p_fields text[]): EXECUTE",
  "function weft.plugin_context_release(p_hash bytea): EXECUTE",
  "function weft.plugin_runner_person(p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text): EXECUTE",
  "function weft.plugin_records_start(p_token bytea, p_plugin text, p_target uuid): EXECUTE",
  "function weft.plugin_runner_records_person(p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text): EXECUTE",
  "function weft.review_record(p_kind text, p_id uuid, p_reason text): EXECUTE",
  "function weft.add_subject_text(p_call uuid, p_contact uuid, p_policy jsonb, p_body text, p_kind text, p_local text, p_assignee uuid): EXECUTE",
  "function weft.plugin_record_list(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_fields text[], p_limit integer, p_after text): EXECUTE",
  "function weft.plugin_anchor(p_token bytea, p_plugin text, p_target uuid, p_source text, p_id uuid, p_type text, p_line text): EXECUTE",
  "function weft.plugin_number(p_token bytea, p_plugin text, p_target uuid, p_series text, p_resource text, p_key text, p_request uuid, p_assign boolean): EXECUTE",
  "function weft.plugin_record_read(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text, p_fields text[]): EXECUTE",
  "function weft.plugin_record_series(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_prefix text): EXECUTE",
  "function weft.plugin_record_write(p_token bytea, p_plugin text, p_target uuid, p_op text, p_resource text, p_record_key text, p_fields jsonb, p_expected_version integer, p_idempotency_key uuid): EXECUTE",
  "function weft.plugin_record_undo(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text, p_fact_id uuid): EXECUTE",
  "function weft.plugin_import_lock(p_plugin text, p_revision uuid): EXECUTE",
  "function weft.plugin_import_record(p_plugin text, p_kind text, p_version integer): EXECUTE",
  "function weft.plugin_import_version(p_plugin text, p_kind text, p_version integer): EXECUTE",
  "function weft.plugin_imports(p_plugin text): EXECUTE",
  "function weft.plugin_data_get(p_plugin_id text, p_resource text, p_key text): EXECUTE",
  "function weft.plugin_data_put(p_plugin_id text, p_resource text, p_key text, p_label text, p_value jsonb): EXECUTE",
  "function weft.plugin_search(p_plugin_id text, p_prefix text): EXECUTE",
  "function weft.plugin_integrity_candidate(p_id text): EXECUTE",
  "function weft.plugin_integrity_refuse(p_id text, p_publisher text, p_bad_package boolean): EXECUTE",
  "function weft.plugin_integrity_failures(): EXECUTE",
  "function weft.plugin_private_install(p_card text, p_enable boolean, p_manifest_text text, p_digests jsonb, p_publisher_key text, p_package_digest text, p_code_digest text, p_review_mode text, p_approval jsonb, p_consent_digest text): EXECUTE",
  "function weft.plugin_tool_settings(): EXECUTE",
  "function weft.plugin_write_set(p_id uuid, p_digest text, p_action text, p_enabled boolean): EXECUTE",
  "function weft.plugin_assistant_apply(p_call uuid, p_action text, p_target uuid, p_input jsonb): EXECUTE",
  "function weft.plugin_assistant_reverse(p_call uuid, p_target uuid, p_fact uuid): EXECUTE",
  "function weft.plugin_read_settings(): EXECUTE",
  "function weft.plugin_read_set(p_id uuid, p_digest text, p_action text, p_enabled boolean): EXECUTE",
  "function weft.plugin_private_for(p_plugin_id text): EXECUTE",
  "function weft.plugin_previous(p_id text): EXECUTE",
  "function weft.plugin_upgrade(p_id text, p_expected text, p_package jsonb): EXECUTE",
  "function weft.plugin_private_refuse(p_id text, p_publisher text, p_bad_package boolean): EXECUTE",
];

export const PLUGIN_GRANTS: Readonly<Record<string, readonly string[]>> = {
  [INDEXER_ROLE]: [],
  [RUNTIME_ROLE]: [],
  [JOBS_ROLE]: [
    "function weft.meta_job(ticket uuid, result jsonb): EXECUTE",
    "function weft.web_job(): EXECUTE",
    "function weft.report_mail_service(p_works boolean): EXECUTE",
    "function weft.calendar_job(v uuid, result jsonb): EXECUTE",
    "function weft.calendar_revoke_job(done uuid): EXECUTE",
    "function weft.mail_sweep(): EXECUTE",
    "function weft.wa_worker(ticket uuid, bytes bytea, filename text, mime text): EXECUTE",
    "function weft.web_reminder_send(op text, ref uuid, args jsonb): EXECUTE",
    "function weft.web_reminder_plan_batch(p_limit integer): EXECUTE",
    "function weft.ai_check(): EXECUTE",
    "function weft.ai_cleanup(p_key text, p_done uuid): EXECUTE",
    "function weft.ai_reserve(request_id uuid, amount integer, destination text, health boolean, provider text): EXECUTE",
    "function weft.ai_settle(request_id uuid, cost integer): EXECUTE",
    "function weft.sequence_restart(): EXECUTE",
    "function weft.automation_run(): EXECUTE",
    "function weft.conversation_sequence_worker_receipt(p_message uuid, p_receipt text): EXECUTE",
    "function weft.conversation_sequences_run_internal(p_now timestamp with time zone): EXECUTE",
    "function weft.refresh_calls(): EXECUTE",
    "function weft.plugin_job_queue(p_plugin_id text, p_job_key text): EXECUTE",
    "function weft.sweep_plugins(): EXECUTE",
    "function weft.sweep_purpose_erasures(): EXECUTE",
    "function weft.sweep_sales_review_reminders(): EXECUTE",
    "function weft.plugin_event_for(p_fact uuid): EXECUTE",
    "function weft.plugin_event_context_issue(p_installation uuid, p_fact uuid, p_token bytea, p_digest text, p_publisher text, p_version text): EXECUTE",
    "function weft.plugin_event_context_check(p_installation uuid, p_token bytea, p_digest text): EXECUTE",
    "function weft.plugin_event_context_take(p_installation uuid, p_token bytea, p_digest text): EXECUTE",
    "function weft.plugin_event_context_release(p_installation uuid, p_token bytea): EXECUTE",
    "function weft.plugin_event_create_record(p_installation uuid, p_token bytea, p_digest text, p_key uuid, p_resource text, p_record_key text, p_label text, p_value jsonb): EXECUTE",
    "function weft.plugin_integrity_live(p_id text, p_publisher text): EXECUTE",
    "function weft.plugin_integrity_quarantine(p_id text, p_publisher text, p_revision uuid): EXECUTE",
    "function weft.plugin_private_live(p_id text, p_publisher text): EXECUTE",
    "function weft.plugin_private_quarantine(p_id text, p_publisher text, p_revision uuid): EXECUTE",
  ],
  [BUSINESS_ROLE]: WEB_PLUGINS,
};

const ASSISTANT_READ = [
  "function weft.assistant_private_reads(): EXECUTE",
  "function weft.assistant_private_rows(p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_limit integer, p_ids uuid[]): EXECUTE",
  "function weft.assistant_plugin_installation(p_manifest jsonb): EXECUTE",
  "function weft.assistant_plugin_sales_rows(p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_limit integer, p_ids uuid[]): EXECUTE",
  "function weft.assistant_plugin_read(p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_contact uuid, p_fields text[]): EXECUTE",
  "function weft.confirmation_result(p_id uuid): EXECUTE",
  "function weft.assistant_admission(): EXECUTE",
  "function weft.agenda_for(p_day date, p_after uuid): EXECUTE",
  "function weft.catalog_price_lists(): EXECUTE",
  "function weft.catalog_surcharges(): EXECUTE",
  "function weft.catalog_prices(): EXECUTE",
  "function weft.catalog_products(): EXECUTE",
  "function weft.catalog_variants(): EXECUTE",
  "function weft.contact_activities_for(p_contact uuid, p_after uuid, p_people_prefix text): EXECUTE",
  "function weft.contact_channels_for(p_contact uuid): EXECUTE",
  "function weft.contact_create_problem(p_site uuid, p_fields text[]): EXECUTE",
  "function weft.contact_custom_for(p_contact uuid): EXECUTE",
  "function weft.contact_directory_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_status uuid, p_after uuid, p_limit integer, p_desc boolean, p_contact uuid): EXECUTE",
  "function weft.contact_duplicates_for(p_contact uuid): EXECUTE",
  "function weft.contact_files_for(p_contact uuid): EXECUTE",
  "function weft.contact_for(p_contact uuid): EXECUTE",
  "function weft.contact_merge_problem(p_survivor uuid, p_absorbed uuid, p_undo boolean): EXECUTE",
  "function weft.contact_merges_for(p_contact uuid): EXECUTE",
  "function weft.contact_notes_for(p_contact uuid): EXECUTE",
  "function weft.contact_relation_history_for(p_contact uuid): EXECUTE",
  "function weft.contact_relations_for(p_contact uuid, p_search text, p_after uuid): EXECUTE",
  "function weft.contact_sites_for(): EXECUTE",
  "function weft.contact_status_changes_for(p_contact uuid): EXECUTE",
  "function weft.contact_status_for(p_contact uuid): EXECUTE",
  "function weft.contact_status_origins_for(p_contact uuid): EXECUTE",
  "function weft.contact_statuses_for(): EXECUTE",
  "function weft.contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_after uuid, p_limit integer): EXECUTE",
  "function weft.contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_status uuid, p_after uuid, p_limit integer): EXECUTE",
  "function weft.deal_stages_for(): EXECUTE",
  "function weft.deals_for(p_contact uuid): EXECUTE",
  "function weft.disk_admits(p_kind text): EXECUTE",
  "function weft.disk_admits_action(p_action_id text): EXECUTE",
  "function weft.file_limits(): EXECUTE",
  "function weft.history_undo_target(p_kind text, p_anchor uuid, p_fact uuid): EXECUTE",
  "function weft.may_create_deal(p_contact uuid): EXECUTE",
  "function weft.may_create_quote(p_contact uuid): EXECUTE",
  "function weft.may_read_deals(): EXECUTE",
  "function weft.may_read_quotes(): EXECUTE",
  "function weft.my_bundles(): EXECUTE",
  "function weft.order_for(p_quote uuid, p_revision uuid): EXECUTE",
  "function weft.orders_for(): EXECUTE",
  "function weft.quote_document_for(p_quote uuid): EXECUTE",
  "function weft.quote_line_kinds_for(): EXECUTE",
  "function weft.quote_lines_for(p_quote uuid): EXECUTE",
  "function weft.quote_prints_for(p_quote uuid): EXECUTE",
  "function weft.quote_rule(p_contact uuid): EXECUTE",
  "function weft.quote_writes_open(): EXECUTE",
  "function weft.quotes_for(p_contact uuid): EXECUTE",
  "function weft.record_contract_limits(): EXECUTE",
  "function weft.record_for(p_record uuid): EXECUTE",
  "function weft.record_page(p_record uuid, p_after uuid): EXECUTE",
  "function weft.record_history_for(p_kind text, p_record uuid, p_after uuid): EXECUTE",
  "function weft.record_types_for(p_type uuid): EXECUTE",
  "function weft.records_for(p_version uuid, p_after uuid): EXECUTE",
  "function weft.roles_for(): EXECUTE",
  "function weft.sales_available(cap text): EXECUTE",
  "function weft.sites_for(): EXECUTE",
  "function weft.tax_line(p_amount bigint, p_vat_included boolean, p_category text): EXECUTE",
  "function weft.tax_readiness(): EXECUTE",
  "function weft.tax_regimes(): EXECUTE",
  "function weft.team_members(): EXECUTE",
  "function weft.prove_assistant(p_token text): EXECUTE",
  "function weft.assistant_quote_page(p_quote uuid): EXECUTE",
  "function weft.assistant_sales_enabled(): EXECUTE",
  "function weft.bind_assistant(p_token text): EXECUTE",
];
const ASSISTANT_WRITE = [
  "function weft.assistant_private_writes(): EXECUTE",
  "function weft.plugin_assistant_apply(p_call uuid, p_action text, p_target uuid, p_input jsonb): EXECUTE",
  "function weft.assistant_request(p_tool text, p_action text, p_target uuid, p_input jsonb, p_key text): EXECUTE",
  "function weft.assistant_write(p_tool text, p_record uuid, p_fact uuid): EXECUTE",
  "function weft.admit_person_action(p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid): EXECUTE",
  "function weft.cancel_unchanged_call(p_call uuid, p_contact uuid, p_fact uuid): EXECUTE",
  "function weft.contact_add_activity(p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid): EXECUTE",
  "function weft.contact_add_note(p_call uuid, p_contact uuid, p_body text): EXECUTE",
  "function weft.contact_become_customer(p_call uuid, p_contact uuid): EXECUTE",
  "function weft.contact_change_appointment(p_call uuid, p_contact uuid, p_operation text, p_activity uuid, p_revision uuid, p_local text, p_outcome text): EXECUTE",
  "function weft.contact_change_appointment(p_call uuid, p_contact uuid, p_operation text, p_activity uuid, p_revision uuid, p_local text, p_outcome text, p_assignee uuid): EXECUTE",
  "function weft.contact_change_phone(p_call uuid, p_contact uuid, p_channel uuid, p_phone text): EXECUTE",
  "function weft.contact_change_task(p_call uuid, p_contact uuid, p_operation text, p_task uuid, p_revision uuid, p_title text, p_local text, p_assignee uuid): EXECUTE",
  "function weft.contact_create(p_call uuid, p_contact uuid, p_seed uuid, p_kind text, p_name text, p_source text, p_address text, p_site uuid, p_email text, p_phone text): EXECUTE",
  "function weft.contact_custom_write(p_call uuid, p_action text, p_contact uuid, p_input jsonb): EXECUTE",
  "function weft.contact_file_restore(p_call uuid, p_contact uuid, p_file uuid): EXECUTE",
  "function weft.contact_relation_set(p_call uuid, p_contact uuid, p_related uuid, p_expected_revision uuid, p_type text, p_direction text): EXECUTE",
  "function weft.contact_set_status(p_call uuid, p_contact uuid, p_status uuid): EXECUTE",
  "function weft.deal_create(p_call uuid, p_id uuid, p_contact uuid, p_title text): EXECUTE",
  "function weft.deal_move(p_call uuid, p_deal uuid, p_stage uuid): EXECUTE",
  "function weft.fail_person_call(p_call_id uuid, p_owner text): EXECUTE",
  "function weft.finish_person_call(p_call_id uuid, p_body jsonb): EXECUTE",
  "function weft.open_person_attempt(p_call_id uuid, p_via text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid, p_owner text, p_lease_seconds integer): EXECUTE",
  "function weft.prepare_history_undo(p_call uuid, p_kind text, p_anchor uuid, p_fact uuid): EXECUTE",
  "function weft.quote_create(p_call uuid, p_id uuid, p_contact uuid, p_deal uuid, p_title text, p_discount integer): EXECUTE",
  "function weft.quote_line_add(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_discount integer): EXECUTE",
  "function weft.touch_person_attempt(p_call_id uuid, p_lease_seconds integer): EXECUTE",
  "function weft.record_assistant_use(p_connection uuid): EXECUTE",
];

export const CREDENTIAL_GRANTS = [
  "function weft.prove_confirmed_call(p_confirmation uuid, p_session text): EXECUTE",
  "function weft.sweep_assistants(): EXECUTE",
] as const;

export const BULK_STATUS_GRANT =
  "function weft.contact_set_status_many(p_call uuid, p_contacts uuid[], p_status uuid): EXECUTE";

export const PUSH_JOBS_GRANTS = [
  "function weft.connection_mail_target(p_effect uuid, p_owner text, p_claim_token uuid): EXECUTE",
  "function weft.connection_push_target(p_token uuid): EXECUTE",
  "function weft.confirmation_mail_target(p_effect uuid, p_owner text, p_claim_token uuid): EXECUTE",
  "function weft.claim_push(): EXECUTE",
  "function weft.push_target(p_token uuid): EXECUTE",
  "function weft.finish_push(p_token uuid, p_retry boolean, p_gone boolean): EXECUTE",
];

export const CONFIRMATION_GRANTS = [
  "function weft.push_devices_for(): EXECUTE",
  "function weft.push_subscribe(p_label text, p_locale text, p_endpoint text, p_key text, p_auth text): EXECUTE",
  "function weft.push_remove(p_device uuid): EXECUTE",
  "function weft.confirmed_input(p_call uuid): EXECUTE",
  "function weft.finish_confirmed_root(p_call uuid, p_owner text, p_body jsonb): EXECUTE",
  "function weft.finish_confirmed_step(p_call uuid, p_owner text, p_body jsonb): EXECUTE",
  "function weft.open_person_attempt(p_call_id uuid, p_via text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid, p_owner text, p_lease_seconds integer, p_parent uuid): EXECUTE",
  "function weft.review_confirmation(p_id uuid, p_decision text, p_nonce text, p_digest text): EXECUTE",
  "function weft.oauth_continue(p_rid bytea, p_client uuid, p_uri text, p_resource text, p_challenge bytea, p_requested text, p_state text, p_expires timestamp with time zone): EXECUTE",
  "function weft.oauth_consent_lock(p_rid bytea, p_nonce uuid): EXECUTE",
  "function weft.oauth_review(p_rid bytea): EXECUTE",
  "function weft.oauth_consent_issue(p_rid bytea, p_nonce uuid, p_level text, p_step bigint, p_check bytea, p_code bytea, p_locale text): EXECUTE",
  "function weft.assistant_key_form(): EXECUTE",
  "function weft.assistant_key_cancel(p_nonce uuid): EXECUTE",
  "function weft.assistant_key_lock(p_nonce uuid): EXECUTE",
  "function weft.assistant_key_issue(p_nonce uuid, p_name text, p_level text, p_days integer, p_step bigint, p_check bytea, p_hash bytea, p_locale text): EXECUTE",
  "function weft.assistant_settings(): EXECUTE",
  "function weft.assistant_policy(p_role uuid, p_enabled boolean): EXECUTE",
  "function weft.assistant_disconnect(p_connection uuid): EXECUTE",
  "function weft.assistant_language(p_locale text): EXECUTE",
] as const;

const WEB_CORE = [
  ...CONTACT_REPORT_GRANTS,
  ...CONFIRMATION_GRANTS,
  ...IMPORT_GRANTS,
  BULK_STATUS_GRANT,
  CREDENTIAL_GRANTS[0],
  "function weft.prove_session(p_token text): EXECUTE",
  "function weft.team_create_site(p_call uuid, p_site uuid, p_name text): EXECUTE",
  "function weft.team_create_person(p_call uuid, p_person uuid, p_name text, p_email text, p_password_hash text): EXECUTE",
  "function weft.team_set_roles(p_call uuid, p_person uuid, p_roles uuid[]): EXECUTE",
  "function weft.team_set_sites(p_call uuid, p_person uuid, p_sites uuid[]): EXECUTE",
  // 0012_grants_followup: the owner's lockout settings (S09), for a person
  // whose bundle covers them. The runtime role no longer runs them.
  "function weft.manages_lockout(): EXECUTE",
  "function weft.lockout_settings_for(): EXECUTE",
  "function weft.locked_accounts_for(): EXECUTE",
  "function weft.unlock_person_account(p_call_id uuid, p_user_id uuid): EXECUTE",
  "function weft.change_person_lockout_settings(p_call_id uuid, p_max_failures integer, p_window_minutes integer, p_lock_minutes integer): EXECUTE",
  // 0013_required_second_factor: who is active and has a second factor,
  // which roles require it, and the owner's changes of those.
  "function weft.team_access(): EXECUTE",
  "function weft.role_second_factor(): EXECUTE",
  "function weft.team_reset_second_factor(p_call uuid, p_person uuid): EXECUTE",
  "function weft.team_deactivate_person(p_call uuid, p_person uuid): EXECUTE",
  "function weft.team_reactivate_person(p_call uuid, p_person uuid): EXECUTE",
  "function weft.team_set_role_second_factor(p_call uuid, p_role uuid, p_required boolean): EXECUTE",
  // The owner reads the budget and authorises a larger cap, in their
  // own name, through the admitted call of core.disk.cap_authorised@1.
  "function weft.manages_disk_cap(): EXECUTE",
  "function weft.disk_budget_for(): EXECUTE",
  "function weft.audit_search_actor(p_call uuid, p_actor uuid, p_reason text, p_after uuid): EXECUTE",
  "function weft.audit_search_owner(): EXECUTE",
  "function weft.record_contract_write(p_call uuid, p_action text, p_target uuid, p_input jsonb): EXECUTE",
  "function weft.authorise_disk_cap(p_call uuid, p_cap bigint): EXECUTE",
  // 0016_contact_statuses: the statuses of the company, the status of a
  // contact and its history, read as the person may see them; the list of
  // contacts of 0015 with each status and a filter by it; a change of
  // status, the move to a customer status, and the owner's changes of the
  // statuses, in the person's own name through their admitted calls.
  "function weft.manages_contact_statuses(): EXECUTE",
  "function weft.contact_status_create(p_call uuid, p_status uuid, p_seed uuid, p_type text, p_parent uuid, p_label text, p_colour text): EXECUTE",
  "function weft.contact_status_change(p_call uuid, p_status uuid, p_label text, p_colour text): EXECUTE",
  "function weft.contact_status_move(p_call uuid, p_status uuid, p_direction text): EXECUTE",
  // 0017_duplicates: the duplicate check before adding a contact, the
  // possible duplicates and the merges of a contact, read as the person may
  // see them; what would stop a merge or its undo; and the admitted calls of
  // core.contact.merged@1 and core.contact.unmerged@1.
  "function weft.contact_duplicate_check(p_name text, p_email text, p_phone text): EXECUTE",
  "function weft.contact_merge(p_call uuid, p_survivor uuid, p_absorbed uuid): EXECUTE",
  "function weft.contact_unmerge(p_call uuid, p_survivor uuid, p_absorbed uuid): EXECUTE",
  ...HANDOVER_GRANTS,
  ...CONVERSATION_QUEUE_GRANTS,
  ...DETAILS_GRANTS,
  ...PLUGIN_CARD_GRANTS,
  ...ADDRESS_GRANTS,
  ...WHATSAPP_GRANTS,
  ...CONTACT_VALUE_GRANTS,
  RECORD_DRAFT_GRANT,
  ...RECORD_FORM_GRANTS,
  "function weft.contact_custom_publish(p_call uuid, p_target uuid, p_input jsonb): EXECUTE",
  "function weft.contact_custom_settings(): EXECUTE",
  // 0024_files: a person reads and changes files only through these
  // functions, and only for a contact their bundle already reaches.
  "function weft.contact_file_assert_read(p_contact uuid): EXECUTE",
  "function weft.contact_file_capabilities_for(p_contact uuid): EXECUTE",
  "function weft.contact_file_add(p_call uuid, p_contact uuid, p_file uuid, p_upload uuid, p_display_name text): EXECUTE",
  "function weft.contact_file_remove(p_call uuid, p_contact uuid, p_file uuid): EXECUTE",
  "function weft.contact_file_capability_create(p_call uuid, p_contact uuid, p_file uuid, p_capability uuid, p_token_hash bytea): EXECUTE",
  "function weft.contact_file_capability_revoke(p_call uuid, p_contact uuid, p_file uuid, p_capability uuid): EXECUTE",
  "function weft.contact_file_download(p_contact uuid, p_file uuid): EXECUTE",
  // 0027_notifications, granted by 0028: a person reads and changes only
  // their own notifications and preferences, taken from the proved session.
  "function weft.notifications_for(p_after uuid): EXECUTE",
  "function weft.notification_unread_count(): EXECUTE",
  "function weft.notification_entry(p_id uuid): EXECUTE",
  "function weft.notification_open(p_id uuid): EXECUTE",
  "function weft.notification_mark_read(p_id uuid): EXECUTE",
  "function weft.notifications_mark_all_read(): EXECUTE",
  "function weft.notification_preferences_for(): EXECUTE",
  "function weft.notification_preferences_set(p_kind text, p_in_app boolean, p_email boolean, p_locale text): EXECUTE",
  // 0029_appearance, granted by 0030: a person reads the appearance and
  // saves their own mode and shortcut switch, from the proved session; the
  // company theme changes only inside an admitted call, for a bundle that
  // updates it.
  "function weft.appearance_for(): EXECUTE",
  "function weft.person_appearance_set(p_mode text, p_single_key boolean): EXECUTE",
  "function weft.company_theme_set(p_call uuid, p_expected_revision uuid, p_accent text, p_label text, p_font text, p_size text, p_radius integer): EXECUTE",
];

const WEB_ONLY = new Set([
  ...WEB_CORE,
  ...WEB_CATALOG,
  ...WEB_DEAL,
  ...WEB_QUOTE,
  ...WEB_PLUGINS,
  ...ROOM_GRANTS,
  ...APPOINTMENT_GRANTS,
  ...SITE_HOURS_GRANTS,
  ...SITE_KEY_GRANTS,
  ...SITE_BOOKING_GRANTS,
]);

// These grants never accept a person proof.
export const OAUTH_BACKCHANNEL: readonly string[] = [
  "function weft.oauth_client(p_id uuid): EXECUTE",
  "function weft.oauth_register(p_name text, p_redirects text[], p_source bytea): EXECUTE",
  "function weft.oauth_redeem(p_client uuid, p_code bytea, p_verifier text, p_resource text, p_redirect text, p_access bytea, p_next bytea): EXECUTE",
  "function weft.oauth_rotate(p_client uuid, p_token bytea, p_resource text, p_level text, p_access bytea, p_next bytea): EXECUTE",
  "function weft.oauth_revoke(p_client uuid, p_token bytea): EXECUTE",
];

// Read-only bookkeeping published by the migration runner from 0190.
export const HISTORY_GRANT = "view weft.migration_history: SELECT";
export const INTENDED_GRANTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [ASSISTANT_ROLE]: Object.freeze([HISTORY_GRANT, ...ASSISTANT_READ, ...ASSISTANT_WRITE]),
  [INDEXER_ROLE]: Object.freeze([
    HISTORY_GRANT,
    "function weft.contact_index_batch(p_job uuid, p_owner text, p_attempt integer, p_after uuid): EXECUTE",
    "function weft.contact_index_limits(): EXECUTE",
    "function weft.contact_index_prepare(p_job uuid, p_owner text, p_attempt integer): EXECUTE",
    "function weft.contact_index_check(p_job uuid, p_owner text, p_attempt integer): EXECUTE",
    "function weft.contact_index_finish(p_job uuid, p_owner text, p_attempt integer, p_reason text): EXECUTE",
    "function weft.contact_index_cleanup_candidate(): EXECUTE",
    "function weft.contact_index_cleanup(p_id uuid): EXECUTE",
  ]),
  [RUNTIME_ROLE]: Object.freeze([
    ...OAUTH_BACKCHANNEL,
    ...READ_MIGRATIONS,
    // 0002_companies
    "table weft.companies: SELECT",
    "table weft.companies: INSERT",
    "column weft.companies.name: UPDATE",
    // 0003_sites: none since 0011_grants, which revokes them. Sites are read
    // and changed only through the functions of the business role.
    // 0004_audit: the app holds no privilege on the log's tables. It asks the
    // registry of the database whether it admits a call, writes facts only
    // through the audit writer, and reads nothing of the log but the
    // installation time.
    "function weft.admit_action(p_actor_kind text, p_actor_name text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid): EXECUTE",
    "function weft.record_action(p_call_id uuid, p_outcome text, p_actor_kind text, p_actor_name text, p_via text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid, p_body jsonb): EXECUTE",
    "function weft.installed_at(): EXECUTE",
    // 0005_owner: the sign-in tables, outside tenant policies. People and their
    // password accounts are only created (by the owner action), never changed
    // or removed by the app yet; sessions are opened, refreshed and closed.
    "table weft_auth.users: SELECT",
    "table weft_auth.users: INSERT",
    "table weft_auth.accounts: SELECT",
    "table weft_auth.accounts: INSERT",
    "table weft_auth.sessions: SELECT",
    "table weft_auth.sessions: INSERT",
    "table weft_auth.sessions: UPDATE",
    "table weft_auth.sessions: DELETE",
    // 0005_owner: install codes, by hash; issued, revoked and used.
    "table weft.install_codes: SELECT",
    "column weft.install_codes.company_id: INSERT",
    "column weft.install_codes.code_hash: INSERT",
    "column weft.install_codes.expires_at: INSERT",
    "column weft.install_codes.revoked_at: UPDATE",
    "column weft.install_codes.used_at: UPDATE",
    "column weft.install_codes.owner_user_id: UPDATE",
    // 0006_jobs: the app writes the pending attempt and the outbox, reconciles
    // one call it gave up on, and reads the latest ping. It holds no table
    // privilege on any of them.
    "function weft.open_action_attempt(p_call_id uuid, p_actor_kind text, p_actor_name text, p_via text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid, p_owner text, p_lease_seconds integer): EXECUTE",
    "function weft.touch_action_attempt(p_call_id uuid, p_lease_seconds integer): EXECUTE",
    "function weft.close_action_attempt(p_call_id uuid): EXECUTE",
    "function weft.reconcile_action_attempt(p_call_id uuid): EXECUTE",
    "function weft.append_outbox(p_kind text, p_payload jsonb): EXECUTE",
    "function weft.append_effect(p_effect_key text, p_payload jsonb): EXECUTE",
    "function weft.latest_ping(): EXECUTE",
    // 0007_two_factor: enrolment marks the person and keeps the sealed secret and
    // the hashes of the recovery codes; a sign-in step records the step accepted,
    // the count of wrong codes, the lock and a used recovery code. Nothing of the
    // second factor is removed by the app.
    "column weft_auth.users.two_factor_enabled: UPDATE",
    "column weft_auth.users.updated_at: UPDATE",
    "table weft_auth.two_factors: SELECT",
    "table weft_auth.two_factors: INSERT",
    "column weft_auth.two_factors.last_step: UPDATE",
    "column weft_auth.two_factors.failed_attempts: UPDATE",
    "column weft_auth.two_factors.locked_at: UPDATE",
    "table weft_auth.recovery_codes: SELECT",
    "table weft_auth.recovery_codes: INSERT",
    "column weft_auth.recovery_codes.used_at: UPDATE",
    // 0008_password_reset: a reset spends the link, revokes any other, sets the
    // password, raises the credential version and closes the sessions. The app
    // issues no link (the worker does, below), changes no hash, expiry or
    // version of a link, and removes none.
    "table weft_auth.password_resets: SELECT",
    "column weft_auth.password_resets.used_at: UPDATE",
    "column weft_auth.password_resets.revoked_at: UPDATE",
    "column weft_auth.users.credential_version: UPDATE",
    "column weft_auth.accounts.password: UPDATE",
    "column weft_auth.accounts.updated_at: UPDATE",
    // 0009_lockout: the app reads the thresholds and who is locked; it counts a
    // failure, queues a reset request within the budget of its address, and
    // carried out the owner's unlock and thresholds until 0012_grants_followup
    // gave them to the business role; each function is bound to an admitted
    // call of its action and its fact.
    "table weft_auth.lockout_settings: SELECT",
    "table weft_auth.account_locks: SELECT",
    "function weft.record_sign_in_failure(p_call_id uuid, p_email_hash bytea, p_user_id uuid, p_credential_version integer): EXECUTE",
    "function weft.record_secret_failure(p_call_id uuid, p_user_id uuid, p_check text, p_session_token text): EXECUTE",
    "function weft.request_password_reset(p_call_id uuid, p_email_hash bytea, p_locale text, p_link text): EXECUTE",
    // 0013_required_second_factor: what a session is now (full, restricted or
    // none), from the person and their roles, asked on every request that
    // carries one. Nothing on whether a person is active: only the team
    // functions of the business role change it.
    "function weft.session_standing(p_token text): EXECUTE",
    // 0014_disk_budget: every call asks whether it may grow the instance at
    // its disk cap before it is admitted.
    "function weft.disk_admits(p_kind text): EXECUTE",
    "function weft.disk_admits_action(p_action_id text): EXECUTE",
    // 0024_files, granted by 0025: the app registers an upload receipt, then
    // publishes or abandons the file after the bytes are linked. The business
    // role never holds these.
    "function weft.file_upload_store(p_upload uuid, p_sha256 bytea, p_byte_size bigint, p_media_type text): EXECUTE",
    ...QUOTE_UPLOAD_GRANTS,
    ...IMPORT_CREDENTIAL_RUNTIME_GRANTS,
    "function weft.file_upload_drop(p_upload uuid): EXECUTE",
    "function weft.file_publish(p_file uuid): EXECUTE",
    "function weft.file_publish_hold(p_file uuid): EXECUTE",
    "function weft.file_abandon(p_file uuid): EXECUTE",
    ...(PLUGIN_GRANTS[RUNTIME_ROLE] ?? []),
  ]),
  [JOBS_ROLE]: Object.freeze([
    CREDENTIAL_GRANTS[1],
    ...READ_MIGRATIONS,
    "table weft.companies: SELECT",
    // 0006_jobs: the worker reaches the queue only through these functions.
    "function weft.reconcile_expired_attempts(): EXECUTE",
    "function weft.dispatch_outbox(p_limit integer): EXECUTE",
    "function weft.claim_job(p_owner text, p_lease_seconds integer): EXECUTE",
    "function weft.finish_job(p_id uuid, p_owner text, p_attempt integer, p_state text, p_error text): EXECUTE",
    "function weft.sweep_jobs(p_backoff interval): EXECUTE",
    "function weft.unlock_effect(p_id uuid): EXECUTE",
    "function weft.record_ping(p_job_id uuid): EXECUTE",
    "function weft.claim_effect(p_owner text, p_lease_seconds integer): EXECUTE",
    "function weft.finish_effect(p_id uuid, p_owner text, p_claim_token uuid, p_state text, p_message_id text): EXECUTE",
    "function weft.hold_effect(p_id uuid, p_owner text, p_claim_token uuid): EXECUTE",
    "function weft.abandon_effect(p_id uuid, p_owner text, p_claim_token uuid): EXECUTE",
    "function weft.sweep_effects(): EXECUTE",
    "function weft.insert_schedule(p_kind text, p_payload jsonb, p_tz text, p_misfire_policy text, p_next_run_at timestamp with time zone, p_interval_seconds integer): EXECUTE",
    "function weft.lock_effect(p_id uuid): EXECUTE",
    "function weft.set_schedule_state(p_id uuid, p_state text): EXECUTE",
    "function weft.fire_schedules(p_grace interval): EXECUTE",
    // 0017_duplicates: the pass clears the duplicate checks of the company
    // that left their window.
    "function weft.sweep_duplicate_checks(): EXECUTE",
    "function weft.sweep_task_snapshots(): EXECUTE",
    "function weft.sweep_audit_retention(): EXECUTE",
    // 0024_files, granted by 0025: the worker deletes bytes whose retention
    // window has ended, finishes a publish the app did not, and prunes closed
    // links and unused upload receipts.
    "function weft.file_abandon(p_file uuid): EXECUTE",
    "function weft.file_drop_done(p_sha256 bytea): EXECUTE",
    "function weft.file_drop_hold(p_sha256 bytea): EXECUTE",
    "function weft.file_drop_retry(p_sha256 bytea): EXECUTE",
    "function weft.file_pending_drops(p_limit integer): EXECUTE",
    "function weft.file_prune_capabilities(p_limit integer): EXECUTE",
    "function weft.file_prune_uploads(p_limit integer): EXECUTE",
    "function weft.file_publish(p_file uuid): EXECUTE",
    "function weft.file_publish_hold(p_file uuid): EXECUTE",
    "function weft.file_reap(p_limit integer): EXECUTE",
    "function weft.file_unpublished(p_limit integer): EXECUTE",
    // 0046_quote_print: the same pass removes quote prints reserved and never
    // published, and queues their bytes.
    ...QUOTE_JOBS_GRANTS,
    ...PUSH_JOBS_GRANTS,
    // 0027_notifications, granted by 0028: the pass removes old and read
    // notifications in bounded batches, and the delivery asks, for a claimed
    // notification email, whether and to whom it may go.
    "function weft.sweep_notifications(): EXECUTE",
    "function weft.notification_mail_target(p_effect uuid, p_owner text, p_claim_token uuid): EXECUTE",
    // 0008_password_reset: the job of a reset request issues the link and
    // writes its mail, only through this function.
    "function weft.issue_password_reset(p_job_id uuid, p_owner text, p_attempt integer, p_reset_id uuid, p_token_hash bytea, p_valid_minutes integer, p_max_age_minutes integer): EXECUTE",
    // 0014_disk_budget: every call asks whether it may grow the instance at
    // its disk cap before it is admitted.
    "function weft.disk_admits(p_kind text): EXECUTE",
    "function weft.disk_admits_action(p_action_id text): EXECUTE",
    ...(PLUGIN_GRANTS[JOBS_ROLE] ?? []),
  ]),
  // 0011_grants: what the app reads and changes for a person. No table: the
  // role proves the person's session, reads only through the functions that
  // answer for that person, changes the team only through its admitted
  // actions, and reaches the action log only through the functions of the
  // person, never through those of the system (0004, 0006).
  [BUSINESS_ROLE]: Object.freeze([
    HISTORY_GRANT,
    ...WEB_CORE,
    // These functions also accept a delegated proof.
    "function weft.my_bundles(): EXECUTE",
    "function weft.team_members(): EXECUTE",
    "function weft.sites_for(): EXECUTE",
    "function weft.roles_for(): EXECUTE",
    "function weft.admit_person_action(p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid): EXECUTE",
    "function weft.open_person_attempt(p_call_id uuid, p_via text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid, p_owner text, p_lease_seconds integer): EXECUTE",
    "function weft.touch_person_attempt(p_call_id uuid, p_lease_seconds integer): EXECUTE",
    "function weft.finish_person_call(p_call_id uuid, p_body jsonb): EXECUTE",
    "function weft.fail_person_call(p_call_id uuid, p_owner text): EXECUTE",
    // 0014_disk_budget: every call asks whether it may grow the instance at
    // its disk cap before it is admitted.
    "function weft.disk_admits(p_kind text): EXECUTE",
    "function weft.disk_admits_action(p_action_id text): EXECUTE",
    "function weft.agenda_for(p_day date, p_after uuid): EXECUTE",
    "function weft.contact_change_phone(p_call uuid, p_contact uuid, p_channel uuid, p_phone text): EXECUTE",
    "function weft.history_undo_target(p_kind text, p_anchor uuid, p_fact uuid): EXECUTE",
    "function weft.prepare_history_undo(p_call uuid, p_kind text, p_anchor uuid, p_fact uuid): EXECUTE",
    "function weft.record_history_for(p_kind text, p_record uuid, p_after uuid): EXECUTE",
    "function weft.record_types_for(p_type uuid): EXECUTE",
    "function weft.record_for(p_record uuid): EXECUTE",
    "function weft.records_for(p_version uuid, p_after uuid): EXECUTE",
    "function weft.record_contract_limits(): EXECUTE",
    // 0015_contacts: a person's contacts, read as that person may see them,
    // a page at a time, and created or noted in their own name through the
    // admitted calls of core.contact.created@1 and core.contact.note_added@1,
    // with what would stop a creation said before it is tried.
    // The list of 0015 with its eight arguments, kept by 0016 as an alias for
    // the app of S14 during an upgrade.
    "function weft.contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_after uuid, p_limit integer): EXECUTE",
    "function weft.contact_for(p_contact uuid): EXECUTE",
    "function weft.contact_channels_for(p_contact uuid): EXECUTE",
    "function weft.contact_notes_for(p_contact uuid): EXECUTE",
    "function weft.contact_sites_for(): EXECUTE",
    "function weft.contact_create_problem(p_site uuid, p_fields text[]): EXECUTE",
    "function weft.contact_create(p_call uuid, p_contact uuid, p_seed uuid, p_kind text, p_name text, p_source text, p_address text, p_site uuid, p_email text, p_phone text): EXECUTE",
    "function weft.contact_activities_for(p_contact uuid, p_after uuid, p_people_prefix text): EXECUTE",
    "function weft.contact_add_activity(p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid): EXECUTE",
    "function weft.contact_change_task(p_call uuid, p_contact uuid, p_operation text, p_task uuid, p_revision uuid, p_title text, p_local text, p_assignee uuid): EXECUTE",
    "function weft.contact_add_note(p_call uuid, p_contact uuid, p_body text): EXECUTE",
    "function weft.contacts_for(p_search text, p_email text, p_kind text, p_source text, p_site uuid, p_assignee uuid, p_status uuid, p_after uuid, p_limit integer): EXECUTE",
    "function weft.contact_statuses_for(): EXECUTE",
    "function weft.contact_status_for(p_contact uuid): EXECUTE",
    "function weft.contact_status_changes_for(p_contact uuid): EXECUTE",
    "function weft.contact_set_status(p_call uuid, p_contact uuid, p_status uuid): EXECUTE",
    "function weft.contact_become_customer(p_call uuid, p_contact uuid): EXECUTE",
    "function weft.contact_duplicates_for(p_contact uuid): EXECUTE",
    "function weft.contact_merges_for(p_contact uuid): EXECUTE",
    "function weft.contact_merge_problem(p_survivor uuid, p_absorbed uuid, p_undo boolean): EXECUTE",
    "function weft.contact_status_origins_for(p_contact uuid): EXECUTE",
    // 0018_relations: masked links and a change admitted on both endpoints.
    "function weft.contact_relations_for(p_contact uuid, p_search text, p_after uuid): EXECUTE",
    "function weft.contact_custom_for(p_contact uuid): EXECUTE",
    "function weft.contact_custom_write(p_call uuid, p_action text, p_contact uuid, p_input jsonb): EXECUTE",
    "function weft.contact_relation_set(p_call uuid, p_contact uuid, p_related uuid, p_expected_revision uuid, p_type text, p_direction text): EXECUTE",
    "function weft.contact_relation_history_for(p_contact uuid): EXECUTE",
    "function weft.file_limits(): EXECUTE",
    "function weft.contact_files_for(p_contact uuid): EXECUTE",
    "function weft.contact_file_restore(p_call uuid, p_contact uuid, p_file uuid): EXECUTE",
    // 0040_catalog_tax: products, prices and the selected tax regime.
    ...CATALOG_GRANTS,
    ...DEAL_GRANTS,
    ...QUOTE_GRANTS,
    DIRECTORY_GRANT,
    ...ROOM_GRANTS,
    ...APPOINTMENT_GRANTS,
    ...SITE_HOURS_GRANTS,
    ...SITE_KEY_GRANTS,
    ...SITE_BOOKING_GRANTS,
    ...(PLUGIN_GRANTS[BUSINESS_ROLE] ?? []),
  ]),
});

export type FunctionClass =
  "assistant-read" | "assistant-write" | "web-only" | "oauth-backchannel" | "not-person";

/** Classify exact signatures, including overloads. Unknown functions are private. */
export function functionClass(grant: string): FunctionClass {
  if (ASSISTANT_READ.includes(grant)) return "assistant-read";
  if (ASSISTANT_WRITE.includes(grant)) return "assistant-write";
  if (WEB_ONLY.has(grant)) return "web-only";
  if (OAUTH_BACKCHANNEL.includes(grant)) return "oauth-backchannel";
  return "not-person";
}

// Review each table a policy or projection reaches, including indirect
// dependencies of procedural functions. Changes to proof validity are
// checked on every transaction. Content edits do not change grant scope.
export const READ_DEPENDENCIES = {
  grants: [
    "weft.roles",
    "weft.role_grants",
    "weft.user_roles",
    "weft.user_sites",
    "weft.record_shares",
    "weft.record_subjects",
    "weft.plugins",
    "weft_auth.users",
    "weft_meta.resources",
    "weft_meta.resource_fields",
  ],
  scope: ["weft.contacts", "weft.deals", "weft.quotes", "weft.records"],
  switch: ["weft.companies", "weft.private_plugin_packages"],
  proof: [
    "weft.assistant_connections",
    "weft.assistant_tokens",
    "weft.assistant_confirmation_steps",
    "weft.assistant_confirmations",
    "weft.assistant_connection_use",
    "weft.record_ai_policy",
    "weft.session_proofs",
    "weft_auth.sessions",
    "weft_auth.two_factors",
  ],
  data: [
    "weft.activities",
    "weft.after_sales",
    "weft.agenda_settings",
    "weft.audit_content",
    "weft.audit_facts",
    "weft.automation_results",
    "weft.calendar_accounts",
    "weft.calendar_history",
    "weft.company_themes",
    "weft.consent_declarations",
    "weft.consent_refusals",
    "weft.consent_receipts",
    "weft.consent_requests",
    "weft.contact_channels",
    "weft.contact_custom_fields",
    "weft.contact_custom_values",
    "weft.contact_merge_moves",
    "weft.contact_merges",
    "weft.contact_relation_facts",
    "weft.contact_relations",
    "weft.contact_status_changes",
    "weft.contact_statuses",
    "weft.conversation_channels",
    "weft.conversation_messages",
    "weft.conversation_sequence_enrollments",
    "weft.conversation_sequences",
    "weft.conversation_threads",
    "weft.deal_moves",
    "weft.deal_stages",
    "weft.document_series",
    "weft.duplicate_checks",
    "weft.duplicate_keys",
    "weft.file_capabilities",
    "weft.files",
    "weft.import_records",
    "weft.index_builds",
    "weft.mail_oppositions",
    "weft.mail_service",
    "weft.mailboxes",
    "weft.meta_forms",
    "weft.meta_requests",
    "weft.conversation_queues",
    "weft.wa_lines",
    "weft.wa_numbers",
    "weft.wa_oppositions",
    "weft.notes",
    "weft.notification_preferences",
    "weft.notifications",
    "weft.order_cancellations",
    "weft.order_completions",
    "weft.order_delivery",
    "weft.order_shop_checks",
    "weft.order_revisions",
    "weft.payment_events",
    "weft.sales_revisions",
    "weft.person_appearance",
    "weft.person_rights",
    "weft.personal_documents",
    "weft.plugin_company_records",
    "weft.plugin_contexts",
    "weft.plugin_sheets",
    "weft.prices",
    "weft.product_variants",
    "weft.products",
    "weft.plugin_data",
    "weft.plugin_documents",
    "weft.private_assets",
    "weft.purpose_erasure_items",
    "weft.purpose_erasures",
    "weft.purpose_runs",
    "weft.push_devices",
    "weft.quote_email_sends",
    "weft.quote_letters",
    "weft.quote_line_facts",
    "weft.quote_line_kinds",
    "weft.quote_lines",
    "weft.quote_prints",
    "weft.quote_share_settings",
    "weft.quote_share_texts",
    "weft.quote_shares",
    "weft.quote_signatures",
    "weft.quote_signing_requests",
    "weft.record_ai_events",
    "weft.record_links",
    "weft.record_type_versions",
    "weft.record_types",
    "weft.rights_replays",
    "weft.sales_print_settings",
    "weft.site_booking",
    "weft.site_hours",
    "weft.web_bookings",
    "weft.web_keys",
    "weft.web_requests",
    "weft.sites",
    "weft.task_changes",
    "weft.tax_regime_checks",
    "weft.tax_regime_documents",
    "weft.tax_regime_selection",
    "weft.web_reminder_numbers",
    "weft_auth.account_locks",
    "weft_auth.lockout_settings",
    "weft_index_data.keys",
    "weft_meta.actions",
    "weft_meta.contact_relation_types",
    "weft_meta.contact_status_colours",
    "weft_meta.disk_budget",
    "weft_meta.ready_roles",
  ],
} as const;
