// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadShippedMigrations, MIGRATION_LOCK, type Migration, migrate } from "../../src/admin.ts";
import {
  BUSINESS_ROLE,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  sessionGrants,
} from "../../src/index.ts";
import { type Entry, inventory } from "../../src/return-catalog.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
import { planReturn, type Snapshot } from "../return/plan.ts";
import { MUTANTS } from "./purpose-erasure.mutants.ts";

const SHIPPED = [
  "0001_foundation",
  "0002_companies",
  "0003_sites",
  "0004_audit",
  "0005_owner",
  "0006_jobs",
  "0007_two_factor",
  "0008_password_reset",
  "0009_lockout",
  "0010_lockout_followup",
  "0011_grants",
  "0012_grants_followup",
  "0013_required_second_factor",
  "0014_disk_budget",
  "0015_contacts",
  "0016_contact_statuses",
  "0017_duplicates",
  "0018_relations",
  "0019_activities",
  "0020_record_history",
  "0021_record_type_contract",
  "0022_custom_fields",
  "0023_async_index_builds",
  "0024_files",
  "0025_file_grants",
  "0026_file_lifecycle",
  "0027_notifications",
  "0028_notification_grants",
  "0029_appearance",
  "0030_appearance_grants",
  "0031_lockout_read_proof",
  "0032_plugin_lifecycle",
  "0033_plugin_lifecycle_grants",
  "0034_plugin_slot",
  "0035_plugin_context",
  "0036_plugin_runner",
  "0037_plugin_integrity",
  "0038_vendite_settings",
  "0039_plugin_install_barrier",
  "0040_catalog_tax",
  "0041_contact_directory",
  "0042_deals",
  "0043_quotes",
  "0044_quote_money",
  "0045_quote_numbering",
  "0046_quote_print",
  "0047_quote_acceptance",
  "0048_orders",
  "0049_sales_bindings",
  "0050_acceptance",
  "0051_disk_data",
  "0052_acceptance_version",
  "0053_credentials",
  "0054_tool_catalogue",
  "0055_confirmations",
  "0056_confirmation_delivery",
  "0057_oauth",
  "0058_consent",
  "0059_assistant_reads",
  "0060_assistant_writes",
  "0061_personal_keys",
  "0062_assistant_sales",
  "0063_sales_reviews",
  "0064_contact_directory_reads",
  "0065_plugin_assistant_read",
  "0066_plugin_mcp_tools",
  "0067_plugin_card_reload",
  "0068_import_session",
  "0069_plugin_actions",
  "0070_record_subjects",
  "0071_import_credentials",
  "0072_automation",
  "0073_private_plugin_packages",
  "0074_team_import",
  "0075_activity_outcomes",
  "0076_plugin_upgrade",
  "0077_private_assets",
  "0078_connectors",
  "0079_plugin_reads",
  "0080_active_customers",
  "0081_company_records",
  "0082_line_extensions",
  "0083_inbox",
  "0084_plugin_reviews",
  "0085_consent_links",
  "0086_plugin_numbers",
  "0087_import_dates",
  "0088_payments",
  "0089_after_sales",
  "0090_conversations",
  "0091_asset_import",
  "0092_conversation_sequences",
  "0093_company_scope",
  "0094_sequence_temporal_triggers",
  "0095_number_reservation",
  "0096_sequence_filters",
  "0097_subject_sites",
  "0098_ai_budget",
  "0099_conversation_attachments",
  "0100_model_viewer_assets",
  "0101_company_record_access",
  "0102_conversation_mail",
  "0103_personal_accounts",
  "0104_ai_provider_consent",
  "0105_connector_responses",
  "0106_google_calendar",
  "0107_person_rights",
  "0108_ai_provider_events",
  "0109_consent_requests",
  "0110_meta_leads",
  "0111_knowledge",
  "0112_whatsapp",
  "0113_record_assistant",
  "0114_internal_history",
  "0115_plugin_flows",
  "0116_sms",
  "0117_direct_ai",
  "0118_web_lines",
  "0119_consent_history_closed",
  "0120_record_ai_destinations",
  "0121_flow_structure",
  "0122_quote_signature",
  "0123_quote_letters",
  "0124_purpose_erasure",
  "0125_plugin_documents",
  "0126_original_owner",
  "0127_web_reminders",
  "0128_record_permission",
  "0129_technical_holder",
  "0130_checked_lines",
  "0131_interactive_operations",
  "0132_larger_card",
  "0133_record_series",
  "0134_sheet_access",
  "0135_interactive_person",
  "0136_catalog_line_kinds",
  "0137_linked_records",
  "0138_quote_proposal",
  "0139_settings_import",
  "0140_conversation_alerts",
  "0141_older_plugin_entries",
  "0142_merged_contacts",
  "0143_personal_documents",
  "0144_contact_handover",
  "0145_personal_document_links",
  "0146_contact_take",
  "0147_rights_people",
  "0148_person_erasure",
  "0149_person_export",
  "0150_rooms_reads",
  "0151_contact_handover_group",
  "0152_proposal_key",
  "0153_production_parts",
  "0154_change_appointment",
  "0155_shop_agenda",
  "0156_opening_hours",
  "0157_conversation_queue",
  "0158_conversation_start",
  "0159_contact_details",
  "0160_collect_imported",
  "0161_receivables",
  "0162_site_key",
  "0163_plugin_cards",
  "0164_address_suggestions",
  "0165_site_booking",
  "0166_order_sheets",
  "0167_supplier_sheets",
  "0168_line_price",
  "0169_quote_discounts",
  "0170_whatsapp_and_contact_mail",
  "0171_plugin_start_order",
  "0172_contact_and_sales",
  "0173_unrecorded_author",
  "0174_order_cancellation",
  "0175_unrecorded_sales",
  "0176_tax_included_regime",
  "0177_balance_to_verify",
  "0178_unrecorded_original",
  "0179_sales_originals",
  "0180_named_signer",
  "0181_price_surcharges",
  "0182_quote_email",
  "0183_imported_order_cancellation",
  "0184_free_line_and_calendar",
  "0185_order_delivery",
  "0186_sales_erasure_hold",
  "0187_sales_erasure_recovery",
  "0188_replay_merge_chain",
  "0189_open_rights",
  "0190_contact_status_counts",
  "0191_long_sale_terms",
  "0192_erased_contact_reads",
  "0193_contact_field_preview",
  "0194_quote_privacy",
  "0195_latest_reprint",
  "0196_conversation_checks",
  "0197_erased_page_checks",
  "0198_contact_field_values",
  "0199_erased_import_digests",
  "0200_record_type_drafts",
  "0201_quote_editions",
  "0202_paper_review",
  "0203_payment_reversals",
  "0204_record_forms",
  "0205_automation_revisions",
  "0206_automation_catalog",
  "0207_automation_tasks",
  "0208_automation_effects",
  "0209_record_automations",
  "0210_contact_reports",
  "0211_sequence_responsibility",
  "0212_automation_service",
  "0213_automation_recovery",
  "0214_automation_composer",
];

const databases: TestDatabase[] = [];

async function emptyDatabase(): Promise<TestDatabase> {
  const database = await createTestDatabase({ migrate: false });
  databases.push(database);
  return database;
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()));
});

async function recorded(client: pg.ClientBase) {
  const result = await client.query<{ version: number; name: string; applied_at: Date }>(
    "select version, name, checksum, applied_at from weft_meta.schema_migrations order by version",
  );
  return result.rows;
}

async function tableExists(client: pg.ClientBase, name: string): Promise<boolean> {
  const result = await client.query<{ found: string | null }>(
    "select pg_catalog.to_regclass($1)::text as found",
    [name],
  );
  return result.rows[0]?.found !== null;
}

// Catalog scans have no guaranteed order. Internal triggers can share names,
// so compare complete rows and preserve duplicates across a rollback.
function sortedCatalog(entries: Entry[]) {
  return entries.map((row) => JSON.stringify(row)).sort();
}

/** Tables, columns, policies and grants of the Weft schemas, to compare two states. */
async function schemaFingerprint(client: pg.ClientBase): Promise<unknown[]> {
  const result = await client.query(
    `select c.relname, a.attname, a.atttypid::regtype::text as type, c.relacl::text as acl,
            (select string_agg(polname, ',' order by polname) from pg_catalog.pg_policy p
              where p.polrelid = c.oid) as policies
       from pg_catalog.pg_class c
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
       join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0
      where n.nspname in ('weft', 'weft_meta')
      order by c.relname, a.attnum`,
  );
  return result.rows;
}

describe("migration runner", { timeout: 30000 }, () => {
  it("limits the 0193 to 0194 isolation changes to the quote privacy objects", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      // Keep every grant and internal trigger, including repeated object names.
      const objects = new Map<string, string[]>();
      for (const { kind, name, checksum, attributes } of await inventory(admin)) {
        const key = `${kind} ${name}`;
        const rows = objects.get(key) ?? [];
        rows.push(JSON.stringify([checksum, attributes]));
        objects.set(key, rows);
      }
      return objects;
    };
    const before = await state(193);
    const after = await state(194);
    const changes: string[] = [];
    for (const [key, rows] of after) {
      const earlier = before.get(key);
      if (!earlier || JSON.stringify(earlier.sort()) !== JSON.stringify(rows.sort())) {
        changes.push(`${earlier ? "changed" : "added"} ${key.split("(")[0]}`);
      }
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added column weft.quote_prints.print_extras",
      "added column weft.quotes.paper_extras",
      "added column weft.sales_print_settings.print_options",
      "added column weft.sales_print_settings.texts_required_since",
      "added constraint weft.quote_prints.quote_prints_pair",
      "added constraint weft.quote_prints.quote_prints_print_extras_not_null",
      "added constraint weft.sales_print_settings.sales_print_settings_print_options_not_null",
      "added constraint weft.sales_print_settings.sales_print_settings_texts",
      "added function weft.print_extras",
      "added function weft.print_missing",
      "added function weft.print_pair_valid",
      "added function weft.print_settings_save",
      "added function weft.quote_print_reserve_texts",
      "added function weft.sign_document",
      "changed function weft.merge_move_digest",
      "changed function weft.person_request",
      "changed function weft.print_settings_for",
      "changed function weft.quote_email_begin",
      "changed function weft.quote_email_view",
      "changed function weft.quote_fixed",
      "changed function weft.quote_print_publish_open",
      "changed function weft.quote_print_reserve_terms",
      "changed function weft.quote_print_source",
      "changed function weft.quote_prints_fixed",
      "changed function weft.quote_sheet_choices",
      "changed function weft.quote_sign",
      "changed function weft.quote_sign_number",
      "changed function weft.quote_sign_recheck",
      "changed function weft.quote_sign_start",
      "changed function weft.quote_sign_text",
      "changed function weft.review_initial_plan",
      "changed function weft.review_line_change",
    ]);
  });

  it("limits the 0194 to 0195 isolation changes to the latest reprint", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      return new Map(
        (await inventory(admin)).map((o) => [
          `${o.kind} ${o.name}`,
          JSON.stringify([o.checksum, o.attributes]),
        ]),
      );
    };
    const before = await state(194);
    const after = await state(195);
    const changes: string[] = [];
    for (const [key, row] of after) {
      if (before.get(key) !== row)
        changes.push(`${before.has(key) ? "changed" : "added"} ${key.split("(")[0]}`);
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added column weft.quote_prints.reprinted_at",
      "changed function weft.quote_email_view",
      "changed function weft.quote_print_publish_open",
      "changed function weft.quote_print_row",
      "changed function weft.quote_prints_fixed",
      "changed function weft.quote_prints_for",
      "changed function weft.quote_sheet_choices",
    ]);
  });

  it("limits the 0195 to 0196 isolation changes to the duplicate checks of conversations", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      return new Map(
        (await inventory(admin)).map((o) => [
          `${o.kind} ${o.name}`,
          JSON.stringify([o.checksum, o.attributes]),
        ]),
      );
    };
    const before = await state(195);
    // The page of a contact made a check some minutes before the update, which leaves it as it is.
    await admin.query(`
      set session_replication_role=replica;
      insert into weft.duplicate_checks(company_id,person,contact_id,keys_digest)
        values(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),repeat('a',64));
      set session_replication_role=origin`);
    const after = await state(196);
    expect(
      (
        await admin.query(
          "select contact_id,keys_digest,conversation_revision from weft.duplicate_checks",
        )
      ).rows,
    ).toEqual([
      {
        contact_id: expect.any(String),
        keys_digest: "a".repeat(64),
        conversation_revision: null,
      },
    ]);
    const changes: string[] = [];
    for (const [key, row] of after) {
      if (before.get(key) !== row)
        changes.push(`${before.has(key) ? "changed" : "added"} ${key.split("(")[0]}`);
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added column weft.conversation_threads.peer_revision",
      "added column weft.duplicate_checks.conversation_revision",
      "added function weft.conversation_duplicate",
      "added function weft.conversation_peer_changed",
      "added function weft.duplicate_matches",
      "added trigger weft.conversation_threads.conversation_peer_changed",
      "changed function weft.contact_duplicate_check",
      "changed function weft.conversation_history",
      "changed function weft.spend_duplicate_check",
    ]);
  });

  it("limits the 0196 to 0197 isolation changes to the digests of an erased contact, and clears those of a contact erased before", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      return new Map(
        (await inventory(admin)).map((o) => [
          `${o.kind} ${o.name}`,
          JSON.stringify([o.checksum, o.attributes]),
        ]),
      );
    };
    const before = await state(196);
    // Merges of an erased and of a live contact, each with a digest of a moved row and one of an undo.
    const company = randomUUID();
    const [erased, live] = [randomUUID(), randomUUID()];
    await admin.query("set session_replication_role=replica");
    await admin.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [
      company,
    ]);
    for (const contact of [erased, live]) {
      await admin.query(
        `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id,erased_at)
           values($1,$2,'person','—',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),$3)`,
        [company, contact, contact === erased ? new Date() : null],
      );
      await admin.query(
        `with m as (insert into weft.contact_merges(company_id,id,survivor_id,absorbed_id,merged_by,undone_at,undone_by,undo_call)
             values($1,gen_random_uuid(),gen_random_uuid(),$2,gen_random_uuid(),now(),gen_random_uuid(),gen_random_uuid()) returning id,undo_call),
           v as (insert into weft.contact_merge_moves(company_id,merge_id,kind,row_id,digest)
             select $1,id,'channel',$2,repeat('a',64) from m)
         insert into weft.audit_content(company_id,fact_id,body,created_at,expires_at,undo_digest)
           select $1,undo_call,jsonb_build_object('previous',jsonb_build_array($2::text)),now(),now()+interval '1 day',repeat('b',64) from m`,
        [company, contact],
      );
    }
    // Checks of three pages and one of the form. `parted` was merged with the erased contact before,
    // so the check of its page can hold the values of both.
    const parted = randomUUID();
    await admin.query(
      `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
         values($1,$2,'person','—',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid())`,
      [company, parted],
    );
    await admin.query(
      `insert into weft.contact_merges(company_id,id,survivor_id,absorbed_id,merged_by,undone_at,undone_by,undo_call)
         values($1,gen_random_uuid(),$2,$3,gen_random_uuid(),now(),gen_random_uuid(),gen_random_uuid())`,
      [company, parted, erased],
    );
    const other = randomUUID();
    await admin.query(
      `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
         values($1,$2,'person','—',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid())`,
      [company, other],
    );
    const person = randomUUID();
    for (const contact of [erased, parted, other, null])
      await admin.query(
        `insert into weft.duplicate_checks(company_id,person,contact_id,keys_digest)
           values($1,$2,$3,case when $3::uuid is not null then repeat('c',64) end)`,
        [company, person, contact],
      );
    await admin.query("set session_replication_role=origin");
    const checks = async () =>
      (
        await admin.query(
          "select contact_id as contact, keys_digest is not null as digest from weft.duplicate_checks order by contact_id nulls last",
        )
      ).rows;
    expect(await checks()).toHaveLength(4);
    const after = await state(197);
    // All four still count.
    expect(await checks()).toEqual([
      { contact: other, digest: true },
      ...Array(3).fill({ contact: null, digest: false }),
    ]);
    expect(
      (
        await admin.query(
          `select v.row_id as contact, v.digest, b.undo_digest from weft.contact_merge_moves v
             join weft.contact_merges m on m.id=v.merge_id join weft.audit_content b on b.fact_id=m.undo_call
            order by v.digest nulls first`,
        )
      ).rows,
    ).toEqual([
      { contact: erased, digest: null, undo_digest: null },
      { contact: live, digest: "a".repeat(64), undo_digest: "b".repeat(64) },
    ]);
    const changes: string[] = [];
    for (const [key, row] of after) {
      if (before.get(key) !== row)
        changes.push(`${before.has(key) ? "changed" : "added"} ${key.split("(")[0]}`);
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added function weft.forget_erased_digests",
      "added function weft.forget_page_checks",
      "added trigger weft.contacts.forget_erased_digests",
      "added trigger weft.contacts.forget_page_checks",
      "changed function weft.assistant_request",
      "changed function weft.contact_duplicates_for",
    ]);
  });

  it("limits the 0197 to 0198 isolation changes to the values of contact fields", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      return new Map(
        (await inventory(admin)).map((o) => [
          `${o.kind} ${o.name}`,
          JSON.stringify([o.checksum, o.attributes]),
        ]),
      );
    };
    const before = await state(197);
    const after = await state(198);
    const changes: string[] = [];
    for (const [key, row] of after) {
      if (before.get(key) !== row)
        changes.push(`${before.has(key) ? "changed" : "added"} ${key.split("(")[0]}`);
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added function weft.contact_custom_form",
      "added function weft.contact_custom_revision",
      "added function weft.contact_survivor_for",
      "changed function weft.contact_custom_for",
      "changed function weft.contact_custom_write",
    ]);
  });
  it("limits the 0198 to 0199 isolation changes to the digests of imported rows", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      return new Map(
        (await inventory(admin)).map((o) => [
          `${o.kind} ${o.name}`,
          JSON.stringify([o.checksum, o.attributes]),
        ]),
      );
    };
    const before = await state(198);
    const after = await state(199);
    const changes: string[] = [];
    for (const [key, row] of after) {
      if (before.get(key) !== row)
        changes.push(`${before.has(key) ? "changed" : "added"} ${key.split("(")[0]}`);
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added function weft.forget_import",
      "added function weft.forget_imported_people",
      "added function weft.forget_imports",
      "added trigger weft.after_sales.forget_import",
      "added trigger weft.contacts.forget_import",
      "added trigger weft.conversation_messages.forget_import",
      "added trigger weft.payment_events.forget_import",
      "added trigger weft.plugin_company_records.forget_import",
      "added trigger weft.plugin_data.forget_import",
      "added trigger weft.record_subjects.forget_import",
      "changed function weft.import_contact_declared",
    ]);
  });
  it("limits the 0199 to 0200 isolation changes to the drafts of record types", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      return new Map(
        (await inventory(admin)).map((o) => [
          `${o.kind} ${o.name}`,
          JSON.stringify([o.checksum, o.attributes]),
        ]),
      );
    };
    const before = await state(199);
    const after = await state(200);
    const changes: string[] = [];
    for (const [key, row] of after) {
      if (before.get(key) !== row)
        changes.push(`${before.has(key) ? "changed" : "added"} ${key.split("(")[0]}`);
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added function weft.record_type_draft",
      "added function weft.record_type_name_clean",
      "added function weft.record_type_name_key",
      "added function weft.record_type_name_taken",
      "changed function weft.record_contract_inverse",
      "changed function weft.record_contract_write",
    ]);
  });

  it("rolls back all edition guards and grants together before retrying 0201", async () => {
    const db = await emptyDatabase();
    const migrator = await db.connect(MIGRATOR_ROLE);
    const admin = await db.connect("admin");
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 200);
    const prior = sortedCatalog(await inventory(admin));
    const broken = shipped.map((m) =>
      m.version === 201 ? { ...m, sql: `${m.sql}\nselect 1/0;` } : m,
    );
    await expect(migrate(migrator, broken, 201)).rejects.toThrow("division by zero");
    expect(sortedCatalog(await inventory(admin))).toEqual(prior);
    expect(await recorded(admin)).toHaveLength(200);
    expect((await migrate(migrator, shipped, 201)).applied).toEqual(["0201_quote_editions"]);
    expect((await migrate(migrator, shipped, 201)).applied).toEqual([]);
    const definitions =
      await admin.query(`select proname,pg_get_functiondef(oid) as body from pg_proc
      where pronamespace='weft'::regnamespace and proname in ('quote_fixed','quote_print_publish_open')`);
    const body = (name: string): string => definitions.rows.find((r) => r.proname === name).body;
    expect(body("quote_fixed")).toMatch(
      /quote_signature_current[\s\S]*return new;[\s\S]*new.paper_extras :=[\s\S]*quote_paper_check[\s\S]*delete from weft.file_uploads/,
    );
    expect(body("quote_print_publish_open")).toMatch(
      /quote_print_current[\s\S]*set published_at[\s\S]*set reprinted_at/,
    );
    const access = await admin.query(`select c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('weft_business',c.oid,'select,insert,update,delete') as direct
      from pg_class c where c.relnamespace='weft'::regnamespace
      and c.relname in ('quote_edition_profiles','quote_edition_decisions','quote_paper_editions')`);
    expect(access.rowCount).toBe(3);
    for (const row of access.rows)
      expect(row).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true, direct: false });
  });

  it("rolls back paper review as a unit and installs it exactly once", async () => {
    const db = await emptyDatabase();
    const migrator = await db.connect(MIGRATOR_ROLE);
    const admin = await db.connect("admin");
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 201);
    const before = sortedCatalog(await inventory(admin));
    const broken = shipped.map((m) =>
      m.version === 202 ? { ...m, sql: `${m.sql}\nselect 1/0;` } : m,
    );
    await expect(migrate(migrator, broken, 202)).rejects.toThrow("division by zero");
    expect(sortedCatalog(await inventory(admin))).toEqual(before);
    expect((await migrate(migrator, shipped, 202)).applied).toEqual(["0202_paper_review"]);
    expect((await migrate(migrator, shipped, 202)).applied).toEqual([]);
  });

  it("installs the reversal checks together without linking old rows", async () => {
    const db = await emptyDatabase();
    const migrator = await db.connect(MIGRATOR_ROLE);
    const admin = await db.connect("admin");
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 202);
    await admin.query(`with c as (insert into weft.companies(id,name) values (gen_random_uuid(),'Test') returning id)
      insert into weft.payment_events(company_id,request_id,actor,lineage,revision_id,kind,amount,input)
      select id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'reversal',1,
        '{"means":"cash","paidOn":"2025-02-01"}' from c`);
    const rows = async () => (await admin.query("select * from weft.payment_events")).rows;
    const [prior] = await rows();
    const before = await inventory(admin);
    const broken = shipped.map((m) =>
      m.version === 203 ? { ...m, sql: `${m.sql}\nselect 1/0;` } : m,
    );
    await expect(migrate(migrator, broken, 203)).rejects.toThrow("division by zero");
    expect(sortedCatalog(await inventory(admin))).toEqual(sortedCatalog(before));
    expect(await rows()).toEqual([prior]);
    expect((await migrate(migrator, shipped, 203)).applied).toEqual(["0203_payment_reversals"]);
    expect((await migrate(migrator, shipped, 203)).applied).toEqual([]);
    expect(await rows()).toEqual([{ ...prior, reversed_payment: null }]);
    const changed = [
      "function weft.payment_view(item uuid)",
      "function weft.post_historic_payment(p_call uuid, item uuid, request uuid, data jsonb)",
      "function weft.post_payment(p_call uuid, item uuid, request uuid, data jsonb)",
    ];
    const after = await inventory(admin);
    const unchanged = (rows: typeof before) =>
      sortedCatalog(
        rows.filter(
          (row) =>
            !changed.includes(`${row.kind} ${row.name}`) &&
            row.name !== "weft.payment_events.reversed_payment",
        ),
      );
    expect(unchanged(after)).toEqual(unchanged(before));
    expect(after.length).toBe(before.length + 1);
    for (const name of changed) {
      const entry = (rows: typeof before) => rows.find((row) => `${row.kind} ${row.name}` === name);
      expect(entry(after)?.checksum).not.toBe(entry(before)?.checksum);
    }
  });

  it("limits the 0203 to 0204 isolation changes to the forms of records", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const snapshots: Snapshot[] = [];
    const state = async (version: number) => {
      await migrate(migrator, shipped, version);
      const catalog = await inventory(admin);
      snapshots.push({ migration: shipped[version - 1]?.name ?? "", catalog, grants: [] });
      return new Map(
        catalog.map((o) => [`${o.kind} ${o.name}`, JSON.stringify([o.checksum, o.attributes])]),
      );
    };
    const before = await state(203);
    const after = await state(204);
    const changes: string[] = [];
    for (const [key, row] of after) {
      if (before.get(key) !== row)
        changes.push(`${before.has(key) ? "changed" : "added"} ${key.split("(")[0]}`);
      before.delete(key);
    }
    expect([...before.keys()]).toEqual([]);
    expect(changes.sort()).toEqual([
      "added function weft.record_form",
      "added function weft.record_has_text",
      "added function weft.record_label",
      "added function weft.record_page",
      "added function weft.record_search",
      "changed function weft.history_fact_visible",
      "changed function weft.record_contract_write",
      "changed function weft.record_links_have_space",
    ]);
    // A signed approval covers all of it: no function of the previous program gets another
    // form, language or attribute.
    expect(planReturn(snapshots).breaks).toEqual([]);
  });

  it("checks the additive catalog and the return barriers for native automation effects", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    const state = async (version: number): Promise<Snapshot> => {
      await migrate(migrator, shipped, version);
      return {
        migration: shipped[version - 1]?.name ?? "",
        catalog: await inventory(admin),
        grants: (await sessionGrants(await database.connect(BUSINESS_ROLE))).map(
          ({ grant }) => `${BUSINESS_ROLE} ${grant}`,
        ),
      };
    };
    const previous = await state(205);
    const catalog = await state(206);
    const plan = planReturn([previous, catalog]);
    expect(plan).toMatchObject({ breaks: [], reviews: [], added: [], replaced: [] });
    const names = [
      "weft.automation_catalog(p_token text, p_person uuid, p_contact uuid)",
      "weft.automation_create(p_definition jsonb, p_revision uuid)",
    ];
    expect(plan.functions.map((f) => f.signature).sort()).toEqual(names);
    expect(plan.grants.map((g) => g.grant).sort()).toEqual(
      names.map((name) => `function ${name}: EXECUTE`),
    );
    const native = await state(207);
    const tasks = planReturn([catalog, native]);
    expect(tasks.breaks.map((b) => b.object).sort()).toEqual([
      "column weft.automation_rules.installation",
      "column weft.automation_rules.plugin_revision",
      "constraint weft.automation_rules.automation_rules_installation_not_null",
      "constraint weft.automation_rules.automation_rules_plugin_revision_not_null",
    ]);
    expect(tasks.grants).toEqual([
      {
        role: BUSINESS_ROLE,
        grant:
          "function weft.automation_task_preview(p_token text, p_person uuid, p_contact uuid, p_title text, p_data jsonb): EXECUTE",
      },
    ]);
    const status = await state(208);
    const effects = planReturn([native, status]);
    expect(effects.breaks.map((b) => b.object).sort()).toEqual([
      "constraint weft.automation_rules.automation_binding",
      "constraint weft.automation_rules.automation_rules_value_check",
      "constraint weft.notifications.notifications_kind",
    ]);
    const namesOf = (entries: { signature: string }[]) =>
      entries.map((e) => e.signature.split("(")[0]).sort();
    expect(namesOf(effects.functions)).toEqual([
      "weft.apply_contact_custom",
      "weft.automation_effect_allowed",
      "weft.automation_effect_preview",
      "weft.notify_contact_status",
      "weft.status_readable",
    ]);
    expect(namesOf(effects.replaced)).toEqual([
      "weft.automation_access",
      "weft.automation_catalog",
      "weft.automation_change",
      "weft.automation_list",
      "weft.automation_run",
      "weft.contact_custom_write",
      "weft.erase_subject_before_purpose",
      "weft.history_fact_visible",
      "weft.notification_open",
      "weft.notification_view",
      "weft.notification_visible",
    ]);
    expect(effects.grants).toEqual([
      {
        role: BUSINESS_ROLE,
        grant:
          "function weft.automation_effect_preview(p_token text, p_person uuid, p_contact uuid, p_action text, p_resource text, p_data jsonb): EXECUTE",
      },
    ]);
    const saves = await state(209);
    const reportSchema = await state(210);
    const reports = planReturn([saves, reportSchema]);
    const sequences = await state(211);
    const responsibility = planReturn([reportSchema, sequences]);
    const serviceSchema = await state(212);
    const services = planReturn([sequences, serviceSchema]);
    const composer = planReturn([serviceSchema, await state(213), await state(214)]);
    expect(composer.breaks).toEqual([]);
    expect(namesOf(composer.functions)).toEqual([
      "weft.automation_composer",
      "weft.automation_confirm",
      "weft.automation_unreserved",
    ]);
    expect(composer.grants.map((g) => g.role)).toEqual([BUSINESS_ROLE, BUSINESS_ROLE]);
    expect(composer.grants.map((g) => g.grant.split("(")[0]).sort()).toEqual([
      "function weft.automation_composer",
      "function weft.automation_confirm",
    ]);
    expect(services).toMatchObject({ breaks: [], grants: [] });
    expect(services.added.map((a) => a.name)).toContain("weft.automation_rules.service_id");
    expect(services.replaced.map((f) => f.signature)).toContain("weft.automation_run()");
    expect(responsibility).toMatchObject({ breaks: [], replaced: [] });
    expect(responsibility.added).toHaveLength(11);
    expect(responsibility.functions).toHaveLength(11);
    expect(responsibility.grants).toHaveLength(4);
    expect(reports).toMatchObject({
      breaks: [],
      reviews: [{ object: "index weft.contacts.contacts_report" }],
      replaced: [],
    });
    expect(reports.added.map((a) => a.name)).toEqual(["weft.contacts.contacts_report"]);
    const signature = "weft.contact_counts(p_group text, p_site uuid, p_status uuid)";
    expect(reports.functions.map((f) => f.signature)).toEqual([signature]);
    expect(reports.grants).toEqual([
      { role: BUSINESS_ROLE, grant: `function ${signature}: EXECUTE` },
    ]);
    const records = planReturn([status, saves]);
    expect(records.breaks.map((b) => b.object).sort()).toEqual([
      "column weft.automation_rules.contact_id",
      "constraint weft.automation_rules.automation_binding",
      "constraint weft.automation_rules.automation_rules_contact_id_not_null",
      "constraint weft.automation_rules.automation_rules_trigger_ref_check",
      "constraint weft.notifications.notifications_kind",
      "internal weft.automation_record_events.automation_record_events_company_id_rule_id_fkey",
      "internal weft.automation_rules.automation_record_events_company_id_rule_id_fkey",
      "policy weft.automation_record_events.event_tenant",
    ]);
    expect(records.added).toHaveLength(34);
    expect(records.added).toContainEqual(
      expect.objectContaining({
        kind: "trigger",
        name: "weft.team_effects.automation_record_save",
      }),
    );
    expect(namesOf(records.functions)).toEqual([
      "weft.automation_record_allowed",
      "weft.automation_record_catalog",
      "weft.automation_record_readable",
      "weft.automation_record_scope",
      "weft.notify_record_saved",
      "weft.queue_record_save",
    ]);
    expect(namesOf(records.replaced)).toEqual([
      "weft.automation_access",
      "weft.automation_change",
      "weft.automation_list",
      "weft.automation_next",
      "weft.automation_run",
      "weft.history_fact_visible",
      "weft.notification_open",
      "weft.notification_view",
      "weft.notification_visible",
    ]);
    expect(records.grants).toEqual([
      {
        role: BUSINESS_ROLE,
        grant:
          "function weft.automation_record_catalog(p_token text, p_person uuid, p_source jsonb): EXECUTE",
      },
    ]);
  });

  it("preserves document guards and existing originals when upgrading through 0126", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    const admin = await database.connect("admin");
    const definition = async (signature: string): Promise<string> =>
      (await admin.query("select pg_get_functiondef($1::regprocedure) body", [`weft.${signature}`]))
        .rows[0].body;
    const withdrawal = "withdraw_evidence(uuid,boolean)";
    const inner = "withdraw_before_documents(uuid,boolean)";
    const rights = "person_request(uuid,text)";
    await migrate(migrator, shipped, 124);
    const purpose = await definition(withdrawal);
    await migrate(migrator, shipped, 125);
    const wrapper = await definition(withdrawal);
    const previous = await definition(inner);
    const exportBody = await definition(rights);
    await admin.query(`
      do $$
      declare tenant uuid:=gen_random_uuid();
      begin
        perform set_config('weft.company_id',tenant::text,false);
        insert into weft.companies(id,name) values(tenant,'Example');
        insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint)
          values(tenant,gen_random_uuid(),'operational','application/pdf','existing.pdf','existing',sha256('existing'));
      end $$`);
    await migrate(migrator, shipped, 126);
    // Undo only the two ownership edits and the export predicate. Everything
    // else, including the complete document wrapper, must match byte for byte.
    expect(
      (await admin.query("select owner_uncertain,original from weft.private_assets")).rows,
    ).toEqual([{ owner_uncertain: false, original: Buffer.from("existing") }]);
    expect(previous).toBe(
      purpose.replace("weft.withdraw_evidence(", "weft.withdraw_before_documents("),
    );
    expect(await definition(withdrawal)).toBe(wrapper);
    expect(
      (await definition(inner))
        .replace(
          "case when health and a.owner_uncertain then a.revoked_at else coalesce(a.revoked_at,clock_timestamp()) end",
          "coalesce(a.revoked_at,clock_timestamp())",
        )
        .replace(" and not a.owner_uncertain", ""),
    ).toBe(previous);
    expect(
      (await definition(rights)).replace(
        "and not weft.original_waits(h.id) and not weft.original_kept(h.id) ",
        "",
      ),
    ).toBe(exportBody);
  });

  it("reconciles active S94 duplicates before enforcing unique enrollment", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 93);
    const admin = await database.connect("admin");
    await admin.query(`
      do $$
      declare
        tenant uuid := gen_random_uuid();
        person uuid := gen_random_uuid();
        site uuid := gen_random_uuid();
        contact uuid := gen_random_uuid();
        seq uuid := gen_random_uuid();
        steps jsonb := '[{"delayMinutes":0,"body":"One"},{"delayMinutes":60,"body":"Two"}]';
      begin
        perform set_config('weft.company_id',tenant::text,true);
        insert into weft.companies(id,name) values(tenant,'Example');
        insert into weft_auth.users(id,name,email) values(person,'Owner','owner@example.test');
        insert into weft.sites(company_id,id,name) values(tenant,site,'Office');
        insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by)
          values(tenant,contact,'person','Contact',site,person,person);
        insert into weft.conversation_sequences(company_id,id,slug,name,trigger_kind,channel_kind,line_key,steps,created_by,updated_by)
          values(tenant,seq,'manual','Manual','manual','simulated','sales',steps,person,person);
        insert into weft.conversation_sequence_enrollments(company_id,sequence_id,contact_id,author_id,
          channel_kind,line_key,step_snapshot,name_snapshot,current_step,next_due_at,last_sent_at,intent_id)
          select tenant,seq,contact,person,'simulated','sales',steps,'Manual',n,now(),
                 case when n=2 then now() end,gen_random_uuid() from generate_series(1,2) n;
      end $$`);
    await migrate(migrator, shipped);
    const result = await admin.query(`
      select e.current_step,e.state,f.actor_name,c.body->>'stop_reason' as reason
      from weft.conversation_sequence_enrollments e
      left join weft.audit_content c on c.body->>'enrollment_id'=e.id::text
      left join weft.audit_facts f on f.id=c.fact_id order by e.current_step`);
    expect(result.rows).toEqual([
      {
        current_step: 1,
        state: "stopped_duplicate",
        actor_name: "sequence_lifecycle",
        reason: "duplicate_enrollment",
      },
      { current_step: 2, state: "active", actor_name: null, reason: null },
    ]);
  });

  // Shared-runner CI duration reached 4004 ms, including database creation.
  it("keeps existing mail suppressions as company-scoped digests on upgrade", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 104);
    await admin.query(`with tenant as (insert into weft.companies(name) values ('Example') returning id)
      insert into weft.mail_oppositions(company_id,address) select id,'stop@example.test' from tenant`);
    await migrate(migrator, shipped);
    const result = await admin.query(`select octet_length(address) as size,
      address=weft.mail_suppression_key(company_id,'stop@example.test') as matches,
      address=weft.mail_suppression_key(gen_random_uuid(),'stop@example.test') as cross_company
      from weft.mail_oppositions`);
    expect(result.rows).toEqual([{ size: 32, matches: true, cross_company: false }]);
  }, 15_000);

  // Refusals recorded before 0114 have no had_proof. 0124 classifies them once,
  // in batches, from what the evidence shows: proof kept as revoked, no proof
  // as a plain No, an erased person left alone.
  it("classifies old refusals once when 0124 runs on a database at 0119", {
    timeout: 120_000,
  }, async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = (await loadShippedMigrations()).map((migration) => {
      const mutant = MUTANTS[process.env.WEFT_PURPOSE_MUTANT ?? ""];
      if (mutant?.fn !== migration.name) return migration;
      if (!migration.sql.includes(mutant.from)) throw Error("mutant does not match");
      return { ...migration, sql: migration.sql.replace(mutant.from, () => mutant.to) };
    });
    await migrate(migrator, shipped, 119);
    const bulk = 12_000;
    await admin.query(
      `do $seed$
      declare
        tenant uuid := '00000000-0000-4000-8000-000000000001';
        person uuid := gen_random_uuid();
        site uuid := gen_random_uuid();
        installation uuid := gen_random_uuid();
        card jsonb := '{"id":"com.example.archive","data":{"consentEvidence":{"proof":"archive.proof",
          "state":"archive.state","purposes":["archive"],"healthPurposes":["archive"],
          "fields":{"purpose":"use","proofRef":"ref","revoked":"withdrawn","revokedAt":"when"}}}}';
      begin
        perform set_config('weft.company_id',tenant::text,true);
        insert into weft.companies(id,name) values(tenant,'Example');
        insert into weft_auth.users(id,name,email) values(person,'Owner','owner@example.test');
        insert into weft.sites(company_id,id,name) values(tenant,site,'Office');
        insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by)
          select tenant,('00000000-0000-4000-8000-00000000010'||n)::uuid,'person','Sample '||n,site,person,person
          from generate_series(1,4) n;
        -- Many refusals without evidence, to measure the batches.
        insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by)
          select tenant,gen_random_uuid(),'person','Bulk sample',site,person,person from generate_series(1,${bulk});
        -- Evidence as a plugin wrote it, without the checks of later releases.
        perform set_config('session_replication_role','replica',true);
        update weft.contacts set erased_at=clock_timestamp() where id='00000000-0000-4000-8000-000000000103';
        insert into weft.plugins(company_id,id,plugin_id,manifest,state)
          values(tenant,installation,'com.example.archive',card,'enabled');
        -- 1 kept a proof of the Yes it withdrew; 2 has a state record and no proof.
        insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value) values
          (tenant,'00000000-0000-4000-8000-000000000201',installation,'archive.state','s1','State',
            '{"use":"archive","ref":"p1","withdrawn":true}'),
          (tenant,'00000000-0000-4000-8000-000000000202',installation,'archive.proof','p1','Proof','{}'),
          (tenant,'00000000-0000-4000-8000-000000000203',installation,'archive.state','s2','State',
            '{"use":"archive","ref":"missing","withdrawn":true}');
        insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values
          (tenant,'plugin','00000000-0000-4000-8000-000000000201','00000000-0000-4000-8000-000000000101','plugin','State',true),
          (tenant,'plugin','00000000-0000-4000-8000-000000000202','00000000-0000-4000-8000-000000000101','plugin','Proof',true),
          (tenant,'plugin','00000000-0000-4000-8000-000000000203','00000000-0000-4000-8000-000000000102','plugin','State',true);
        insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version)
          select tenant,installation,'archive',('00000000-0000-4000-8000-00000000010'||n)::uuid,clock_timestamp(),'1'
          from generate_series(1,4) n;
        insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version)
          select tenant,installation,'archive',c.id,clock_timestamp(),'1' from weft.contacts c
          where c.company_id=tenant and c.name='Bulk sample';
      end $seed$`,
    );
    const started = performance.now();
    await migrate(migrator, shipped);
    const elapsed = performance.now() - started;
    await admin.query(
      "select set_config('weft.company_id','00000000-0000-4000-8000-000000000001',false)",
    );
    const rows = await admin.query<{ subject: string; had_proof: boolean | null }>(
      `select r.subject, r.had_proof from weft.consent_refusals r join weft.contacts c
       on c.company_id=r.company_id and c.id=r.subject where c.name<>'Bulk sample' order by c.name`,
    );
    expect(rows.rows.map((row) => row.had_proof)).toEqual([true, false, null, false]);
    const bulkRows = await admin.query<{ had_proof: boolean | null; count: string }>(
      `select r.had_proof, count(*) from weft.consent_refusals r join weft.contacts c
       on c.company_id=r.company_id and c.id=r.subject where c.name='Bulk sample' group by 1`,
    );
    expect(bulkRows.rows).toEqual([{ had_proof: false, count: String(bulk) }]);
    // The kept proof answers revoked, and a plain No stays a No.
    const status = await admin.query<{ status: string }>(
      `select weft.consent_status(c.id, p, 'archive') as status from weft.contacts c, weft.plugins p
       where c.name in ('Sample 1','Sample 2') order by c.name`,
    );
    expect(status.rows.map((row) => row.status)).toEqual(["revoked", "no"]);
    // 0120 to 0124 with 12 004 refusals; the measured time is in the pull request.
    console.info(`0120 to 0124 over ${bulk + 4} refusals: ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(60_000);
  });

  it("applies the shipped migrations in order as weft_migrator, which owns every table", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);

    const result = await migrate(migrator, await loadShippedMigrations());

    expect(result).toEqual({ applied: SHIPPED, alreadyApplied: 0 });
    expect((await recorded(migrator)).map((row) => row.name)).toEqual(SHIPPED);
    const owners = await migrator.query<{ owner: string }>(
      `select distinct pg_catalog.pg_get_userbyid(c.relowner) as owner
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('weft', 'weft_meta')`,
    );
    expect(owners.rows).toEqual([{ owner: MIGRATOR_ROLE }]);
  });

  it("migrates a fresh source archive without .git or a version", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    const exists = fs.existsSync;
    const files = vi
      .spyOn(fs, "existsSync")
      .mockImplementation((path) => (String(path).endsWith("/.git") ? false : exists(path)));
    vi.stubEnv("WEFT_VERSION", undefined);
    try {
      expect((await migrate(migrator, shipped)).applied).toEqual(SHIPPED);
      expect(files).toHaveBeenCalledWith(expect.stringMatching(/\.git$/));
    } finally {
      files.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps a legacy approval without inventing a missing audit fact", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 51);
    await admin.query(
      "insert into weft.companies (name, acceptance) values ('Example', '11111111')",
    );
    const version = "c".repeat(40);
    vi.stubEnv("WEFT_VERSION", version);
    try {
      await migrate(migrator, shipped);
      const result = await admin.query(
        "select acceptance, acceptance_approval from weft.companies",
      );
      expect(result.rows).toEqual([{ acceptance: "11111111", acceptance_approval: { version } }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is idempotent: a second run applies nothing and changes nothing", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped);
    const rowsBefore = await recorded(migrator);
    const schemaBefore = await schemaFingerprint(migrator);

    const second = await migrate(migrator, shipped);

    expect(second).toEqual({ applied: [], alreadyApplied: SHIPPED.length });
    expect(await recorded(migrator)).toEqual(rowsBefore);
    expect(await schemaFingerprint(migrator)).toEqual(schemaBefore);
  });

  it("caps pending migrations while validating every installed checksum", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    const staged = await migrate(migrator, shipped, 24);
    expect(staged.applied).toEqual(SHIPPED.slice(0, 24));
    await migrate(migrator, shipped);
    expect(await migrate(migrator, shipped, 24)).toEqual({
      applied: [],
      alreadyApplied: SHIPPED.length,
    });
    const changed = shipped.map((item) =>
      item.version === 25 ? { ...item, sql: `${item.sql}\n-- changed` } : item,
    );
    await expect(migrate(migrator, changed, 24)).rejects.toThrow("0025_file_grants differs");
  });

  it("lets one of two concurrent runs apply the migrations and the other none", async () => {
    const database = await emptyDatabase();
    const shipped = await loadShippedMigrations();
    const [first, second] = [
      await database.connect(MIGRATOR_ROLE),
      await database.connect(MIGRATOR_ROLE),
    ];

    const results = await Promise.all([migrate(first, shipped), migrate(second, shipped)]);

    const counts = results.map((result) => result.applied.length).sort();
    expect(counts).toEqual([0, SHIPPED.length]);
    expect(results.map((result) => result.alreadyApplied).sort()).toEqual([0, SHIPPED.length]);
    expect((await recorded(first)).map((row) => row.name)).toEqual(SHIPPED);
  });

  it("waits while another session holds the migration lock", async () => {
    const database = await emptyDatabase();
    const holder = await database.connect(MIGRATOR_ROLE);
    const runner = await database.connect(MIGRATOR_ROLE);
    const observer = await database.connect("admin");
    await holder.query("select pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1, 0))", [
      MIGRATION_LOCK,
    ]);

    const running = migrate(runner, await loadShippedMigrations());
    const deadline = Date.now() + 10_000;
    let waiting = 0;
    while (waiting === 0 && Date.now() < deadline) {
      const locks = await observer.query<{ waiting: number }>(
        `select count(*)::int as waiting from pg_catalog.pg_locks
          where locktype = 'advisory' and not granted
            and database = (select oid from pg_catalog.pg_database where datname = current_database())`,
      );
      waiting = locks.rows[0]?.waiting ?? 0;
    }
    expect(waiting).toBe(1);
    expect(await tableExists(observer, "weft_meta.schema_migrations")).toBe(false);

    await holder.query("select pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1, 0))", [
      MIGRATION_LOCK,
    ]);
    expect((await running).applied).toEqual(SHIPPED);
  });

  it("refuses a migration that changed after it was applied", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped);

    const edited = shipped.map((migration) =>
      migration.name === "0002_companies"
        ? { ...migration, sql: `${migration.sql}\n-- edited\n` }
        : migration,
    );

    await expect(migrate(migrator, edited)).rejects.toThrow(
      /migration 0002_companies differs from the one applied/,
    );
  });

  it("refuses a database that has migrations this code does not know", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped);

    await expect(migrate(migrator, shipped.slice(0, 2))).rejects.toThrow(
      /the database has migration 0003_sites, which this code does not know/,
    );
  });

  it("rolls back a failing migration completely and keeps the ones before it", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const version = SHIPPED.length + 1;
    const name = `${String(version).padStart(4, "0")}_broken`;
    const broken: Migration = {
      version,
      name,
      sql: "create table weft.half_done (id integer); select 1 / 0;",
    };

    await expect(migrate(migrator, [...(await loadShippedMigrations()), broken])).rejects.toThrow(
      `migration ${name} failed and was rolled back: division by zero`,
    );

    expect((await recorded(migrator)).map((row) => row.name)).toEqual(SHIPPED);
    expect(await tableExists(migrator, "weft.half_done")).toBe(false);
  });

  it("refuses to run as a superuser or as a runtime role", async () => {
    const database = await emptyDatabase();
    const shipped = await loadShippedMigrations();

    for (const role of ["admin", RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE] as const) {
      const client = await database.connect(role);
      await expect(migrate(client, shipped)).rejects.toThrow(
        /migrations must run as weft_migrator/,
      );
    }
    const observer = await database.connect("admin");
    expect(await tableExists(observer, "weft_meta.schema_migrations")).toBe(false);
  });
});
