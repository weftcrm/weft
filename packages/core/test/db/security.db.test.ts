// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionDatabase, provisionRoles } from "../../src/admin.ts";
import {
  BUSINESS_ROLE,
  createPool,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  runtimeConnectionProblems,
  UnsafeConnectionError,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
import { createPlaces, placesPool } from "./places.ts";

// Fixture: the fictional company "Bottega Esempio" with its places Milano and Torino (places.ts).
const COMPANY_ID = randomUUID();

let database: TestDatabase;
let runtime: pg.Pool;
/** A database with the places of the tests (places.ts), for row-level security. */
let rls: TestDatabase;
let places: pg.Pool;
/** Throwaway login roles damaged on purpose; dropped after the database. */
const extraRoles: string[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  await withCompany(runtime, COMPANY_ID, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      COMPANY_ID,
    ]),
  );
  rls = await createTestDatabase();
  await createPlaces(await rls.connect("admin"), { jobs: true });
  places = placesPool(rls.urlFor(RUNTIME_ROLE));
  await withCompany(places, COMPANY_ID, async (client) => {
    await client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      COMPANY_ID,
    ]);
    await client.query(
      "insert into weft_fixture.places (company_id, name) values ($1, 'Milano'), ($1, 'Torino')",
      [COMPANY_ID],
    );
  });
});

afterAll(async () => {
  await runtime?.end();
  await places?.end();
  await database?.drop();
  await rls?.drop();
  if (extraRoles.length > 0) {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try {
      for (const role of extraRoles) {
        await admin.query(`drop role if exists ${admin.escapeIdentifier(role)}`);
      }
    } finally {
      await admin.end();
    }
  }
});

async function counts(client: pg.ClientBase | pg.Pool) {
  const result = await client.query<{ companies: number; sites: number }>(
    `select (select count(*) from weft.companies)::int as companies,
            (select count(*) from weft_fixture.places)::int as sites`,
  );
  return result.rows[0];
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

describe("row-level security", () => {
  it("denies every row without a company context, to every Weft role", async () => {
    for (const role of [RUNTIME_ROLE, JOBS_ROLE, MIGRATOR_ROLE] as const) {
      const client = await rls.connect(role);
      expect(await counts(client), role).toEqual({ companies: 0, sites: 0 });
    }
    // The rows exist: the admin, a superuser, bypasses row-level security.
    expect(await counts(await rls.connect("admin"))).toEqual({ companies: 1, sites: 2 });
  });

  it("shows the rows of the company inside its transaction, and nothing after it ends", async () => {
    // One connection, so the query after the transaction reuses the same session.
    const single = new pg.Pool({ connectionString: rls.urlFor(RUNTIME_ROLE), max: 1 });
    try {
      const inside = await withCompany(single, COMPANY_ID, (client) => counts(client));
      expect(inside).toEqual({ companies: 1, sites: 2 });

      expect(await counts(single)).toEqual({ companies: 0, sites: 0 });
      const setting = await single.query<{ value: string | null }>(
        "select current_setting('weft.company_id', true) as value",
      );
      expect(setting.rows[0]?.value ?? "").toBe("");
    } finally {
      await single.end();
    }
  });

  it("clears a company context the work leaves at session scope, and discards a connection that holds one outside withCompany()", async () => {
    // One connection, so each query reuses the same session while it lives.
    const single = new pg.Pool({ connectionString: rls.urlFor(RUNTIME_ROLE), max: 1 });
    const backend = async () =>
      (await single.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
    const setting = async () =>
      (
        await single.query<{ value: string | null }>(
          "select current_setting('weft.company_id', true) as value",
        )
      ).rows[0]?.value ?? "";
    try {
      // The work sets the same company at session scope, which outlives the transaction.
      const pid = await backend();
      await withCompany(single, COMPANY_ID, (client) =>
        client.query("select pg_catalog.set_config('weft.company_id', $1, false)", [COMPANY_ID]),
      );
      expect(await backend()).toBe(pid);
      expect(await setting()).toBe("");
      expect(await counts(single)).toEqual({ companies: 0, sites: 0 });

      // A company set outside withCompany(): the next call refuses the connection,
      // which the pool then replaces, and runs nothing on it.
      await single.query("select pg_catalog.set_config('weft.company_id', $1, false)", [
        COMPANY_ID,
      ]);
      let ran = false;
      await expect(
        withCompany(single, COMPANY_ID, async () => {
          ran = true;
        }),
      ).rejects.toThrow(
        "a pooled connection held a company context outside withCompany(): it was discarded",
      );
      expect(ran).toBe(false);
      expect(await backend()).not.toBe(pid);
      expect(await setting()).toBe("");
      expect(await withCompany(single, COMPANY_ID, (client) => counts(client))).toEqual({
        companies: 1,
        sites: 2,
      });
    } finally {
      await single.end();
    }
  });

  it("shows nothing under the context of another company", async () => {
    expect(await withCompany(places, randomUUID(), (client) => counts(client))).toEqual({
      companies: 0,
      sites: 0,
    });
  });

  it("refuses to write a row for another company", async () => {
    const error = await withCompany(places, COMPANY_ID, (client) =>
      client.query("insert into weft_fixture.places (company_id, name) values ($1, 'Napoli')", [
        randomUUID(),
      ]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe("42501");
    expect(String(error)).toMatch(/row-level security/);
  });

  it("fails and keeps nothing when the work swallows a database error", async () => {
    const outcome = await withCompany(places, COMPANY_ID, async (client) => {
      await client.query(
        "insert into weft_fixture.places (company_id, name) values ($1, 'Genova')",
        [COMPANY_ID],
      );
      // A row for another company fails; the work catches the error and returns.
      await client
        .query("insert into weft_fixture.places (company_id, name) values ($1, 'Napoli')", [
          randomUUID(),
        ])
        .catch(() => undefined);
      return "done";
    }).catch((caught: unknown) => caught);

    expect(outcome).toBeInstanceOf(Error);
    expect(String(outcome)).toMatch(/not committed \(the server answered ROLLBACK\)/);
    // Genova was thrown away with the transaction, and the pool still works.
    expect(await withCompany(places, COMPANY_ID, (client) => counts(client))).toEqual({
      companies: 1,
      sites: 2,
    });
  });

  it("fails closed when the context is not a uuid", async () => {
    const client = await rls.connect(RUNTIME_ROLE);
    await client.query("begin");
    await client.query("select set_config('weft.company_id', 'not-a-uuid', true)");
    const error = await client
      .query("select count(*) from weft_fixture.places")
      .catch((e: unknown) => e);
    await client.query("rollback");
    expect(errorCode(error)).toBe("22P02");
  });

  it("is enabled and forced on every table in the weft schema", async () => {
    const admin = await rls.connect("admin");
    const tables = await admin.query<{ name: string; enabled: boolean; forced: boolean }>(
      `select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'weft' and c.relkind in ('r', 'p') order by c.relname`,
    );
    expect(tables.rows.map((row) => row.name)).toEqual([
      "action_attempts",
      "activities",
      "activity_completion_events",
      "address_calls",
      "address_months",
      "address_settings",
      "after_sales",
      "agenda_settings",
      "ai_accounts",
      "ai_alerts",
      "ai_budget",
      "ai_changes",
      "ai_provider_decisions",
      "ai_provider_usage",
      "ai_reservations",
      "asset_import_limits",
      "assistant_confirmation_nonces",
      "assistant_confirmation_steps",
      "assistant_confirmations",
      "assistant_connection_rates",
      "assistant_connection_use",
      "assistant_connections",
      "assistant_key_forms",
      "assistant_person_rates",
      "assistant_request_keys",
      "assistant_tokens",
      "audit_content",
      "audit_facts",
      "audit_retention",
      "automation_record_events",
      "automation_results",
      "automation_revisions",
      "automation_rules",
      "calendar_accounts",
      "calendar_history",
      "calendar_revocations",
      "call_queue",
      "call_refresh",
      "companies",
      "company_themes",
      "connector_effects",
      "connector_inbox",
      "connector_keys",
      "consent_declarations",
      "consent_receipts",
      "consent_refusals",
      "consent_requests",
      "consent_versions",
      "consent_withdrawers",
      "contact_channels",
      "contact_custom_fields",
      "contact_custom_values",
      "contact_merge_moves",
      "contact_merges",
      "contact_relation_facts",
      "contact_relations",
      "contact_status_changes",
      "contact_statuses",
      "contacts",
      "conversation_alerts",
      "conversation_attachments",
      "conversation_channels",
      "conversation_choices",
      "conversation_messages",
      "conversation_queues",
      "conversation_sequence_enrollments",
      "conversation_sequences",
      "conversation_templates",
      "conversation_threads",
      "conversation_wait_rules",
      "deal_moves",
      "deal_stages",
      "deals",
      "direct_calls",
      "direct_keys",
      "document_counters",
      "document_numbers",
      "document_series",
      "duplicate_checks",
      "duplicate_keys",
      "external_effects",
      "file_byte_drops",
      "file_capabilities",
      "file_uploads",
      "files",
      "import_records",
      "import_sessions",
      "inbound_keys",
      "index_builds",
      "install_codes",
      "interactive_receipts",
      "jobs",
      "knowledge_audit",
      "knowledge_sources",
      "mail_oppositions",
      "mail_service",
      "mailboxes",
      "meta_apps",
      "meta_forms",
      "meta_quarantine",
      "meta_requests",
      "notes",
      "notification_emails",
      "notification_mail_sent",
      "notification_preferences",
      "notifications",
      "oauth_clients",
      "oauth_grants",
      "oauth_refresh",
      "oauth_requests",
      "order_cancellations",
      "order_completions",
      "order_delivery",
      "order_document_checks",
      "order_revisions",
      "order_shop_checks",
      "outbox",
      "payment_events",
      "person_appearance",
      "person_rights",
      "personal_document_links",
      "personal_document_templates",
      "personal_documents",
      "pings",
      "plugin_company_records",
      "plugin_contexts",
      "plugin_counters",
      "plugin_data",
      "plugin_document_events",
      "plugin_documents",
      "plugin_event_contexts",
      "plugin_jobs",
      "plugin_numbers",
      "plugin_record_runs",
      "plugin_sheet_owners",
      "plugin_sheets",
      "plugin_write_receipts",
      "plugins",
      "price_lists",
      "price_surcharges",
      "prices",
      "private_assets",
      "private_plugin_packages",
      "product_variants",
      "products",
      "purpose_declarations",
      "purpose_erasure_items",
      "purpose_erasures",
      "purpose_holds",
      "purpose_runs",
      "purpose_weaker_accepts",
      "purpose_writers",
      "push_devices",
      "push_queue",
      "quote_edition_decisions",
      "quote_edition_profiles",
      "quote_email_sends",
      "quote_letters",
      "quote_line_facts",
      "quote_line_kinds",
      "quote_lines",
      "quote_paper_editions",
      "quote_prints",
      "quote_share_downloads",
      "quote_share_settings",
      "quote_share_texts",
      "quote_shares",
      "quote_sheet_reviews",
      "quote_signatures",
      "quote_signing_requests",
      "quotes",
      "record_ai_choices",
      "record_ai_events",
      "record_ai_policy",
      "record_ai_turns",
      "record_links",
      "record_reviews",
      "record_shares",
      "record_subjects",
      "record_type_versions",
      "record_types",
      "records",
      "rights_replays",
      "role_grants",
      "roles",
      "sales_erasure_decisions",
      "sales_print_settings",
      "sales_revisions",
      "schedules",
      "session_proofs",
      "site_booking",
      "site_hours",
      "sites",
      "sms_codes",
      "sms_deliveries",
      "sms_oppositions",
      "sms_settings",
      "sms_templates",
      "sms_webhook_nonces",
      "task_changes",
      "tax_regime_checks",
      "tax_regime_documents",
      "tax_regime_selection",
      "team_effects",
      "user_roles",
      "user_sites",
      "wa_events",
      "wa_keys",
      "wa_lines",
      "wa_numbers",
      "wa_oppositions",
      "web_bookings",
      "web_keys",
      "web_reminder_numbers",
      "web_reminder_sites",
      "web_requests",
    ]);
    for (const row of tables.rows)
      expect(row, row.name).toMatchObject({ enabled: true, forced: true });
  });

  it("finds company_id and a unique (company_id, id) key on every business table", async () => {
    const admin = await rls.connect("admin");
    const tables = await admin.query<{ name: string; company_id: boolean; unique_key: boolean }>(
      `select c.relname as name,
              exists (select 1 from pg_catalog.pg_attribute a
                       where a.attrelid = c.oid and a.attname = 'company_id'
                         and a.atttypid = 'uuid'::regtype and a.attnotnull) as company_id,
              exists (select 1 from pg_catalog.pg_index i
                       where i.indrelid = c.oid and i.indisunique and i.indpred is null
                         and (select array_agg(a.attname::text order by a.attname)
                                from pg_catalog.pg_attribute a
                               where a.attrelid = c.oid and a.attnum = any (i.indkey))
                             = array['company_id', 'id']
                         and i.indnkeyatts = 2) as unique_key
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'weft' and c.relkind in ('r', 'p')
          and c.relname <> 'companies' -- the tenant root: its id is the company id
        order by c.relname`,
    );
    expect(tables.rows.length).toBeGreaterThan(0);
    for (const row of tables.rows) {
      expect(row, row.name).toMatchObject({ company_id: true, unique_key: true });
    }
  });
});

describe("database roles", () => {
  it("runtime roles are not superuser, have no BYPASSRLS and own no table", async () => {
    const admin = await database.connect("admin");
    const roles = await admin.query(
      `select rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
         from pg_catalog.pg_roles where rolname = any ($1) order by rolname`,
      [[MIGRATOR_ROLE, RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE]],
    );
    expect(roles.rows).toHaveLength(4);
    for (const role of roles.rows) {
      expect(role).toMatchObject({
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
      });
    }

    for (const role of [RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE]) {
      const checks = await admin.query(
        `select
           (select count(*)::int from pg_catalog.pg_class c
              where pg_catalog.pg_has_role($1::name, c.relowner, 'MEMBER')
                and c.relnamespace in (select oid from pg_catalog.pg_namespace
                                        where nspname in ('weft', 'weft_meta', 'weft_auth', 'public'))
           ) as owned,
           pg_catalog.pg_has_role($1::name, $2::name, 'MEMBER') as member_of_migrator,
           pg_catalog.has_schema_privilege($1::name, 'weft', 'CREATE') as create_in_weft,
           pg_catalog.has_schema_privilege($1::name, 'public', 'CREATE') as create_in_public,
           pg_catalog.has_database_privilege($1::name, current_database(), 'CREATE') as create_schema,
           pg_catalog.has_database_privilege($1::name, current_database(), 'TEMP') as create_temp`,
        [role, MIGRATOR_ROLE],
      );
      expect(checks.rows[0], role).toEqual({
        owned: 0,
        member_of_migrator: false,
        create_in_weft: false,
        create_in_public: false,
        create_schema: false,
        create_temp: false,
      });
    }
  });

  it("the runtime pool refuses a superuser, the owner and the wrong runtime role", async () => {
    const refusal = async (url: string, role?: string) => {
      const pool = createPool(url, role === undefined ? {} : { role });
      try {
        return await pool.query("select 1").catch((caught: unknown) => caught);
      } finally {
        await pool.end();
      }
    };

    const asAdmin = await refusal(database.adminUrl);
    expect(asAdmin).toBeInstanceOf(UnsafeConnectionError);
    expect(String(asAdmin)).toMatch(/it is connected as "[^"]+"; the role is a superuser/);

    const asOwner = await refusal(database.urlFor(MIGRATOR_ROLE));
    expect(asOwner).toBeInstanceOf(UnsafeConnectionError);
    expect(String(asOwner)).toContain(`it is connected as "${MIGRATOR_ROLE}"`);
    expect(String(asOwner)).toMatch(/the role owns \d+ object\(s\), so it can act as an owner/);

    const asJobs = await refusal(database.urlFor(JOBS_ROLE));
    // weft_jobs holds the job functions. The runtime pool's allow-list does not.
    expect((asJobs as UnsafeConnectionError).problems).toEqual([
      `it is connected as "${JOBS_ROLE}"`,
      "the role holds function weft.abandon_effect(p_id uuid, p_owner text, p_claim_token uuid): EXECUTE, which no migration grants",
      "the role holds function weft.ai_check(): EXECUTE, which no migration grants",
      "the role holds function weft.ai_cleanup(p_key text, p_done uuid): EXECUTE, which no migration grants",
      "the role holds function weft.ai_reserve(request_id uuid, amount integer, destination text, health boolean, provider text): EXECUTE, which no migration grants",
      "the role holds function weft.ai_settle(request_id uuid, cost integer): EXECUTE, which no migration grants",
      "the role holds function weft.automation_run(): EXECUTE, which no migration grants",
      "the role holds function weft.calendar_job(v uuid, result jsonb): EXECUTE, which no migration grants",
      "the role holds function weft.calendar_revoke_job(done uuid): EXECUTE, which no migration grants",
      "the role holds function weft.claim_effect(p_owner text, p_lease_seconds integer): EXECUTE, which no migration grants",
      "the role holds function weft.claim_job(p_owner text, p_lease_seconds integer): EXECUTE, which no migration grants",
      "the role holds function weft.claim_push(): EXECUTE, which no migration grants",
      "the role holds function weft.confirmation_mail_target(p_effect uuid, p_owner text, p_claim_token uuid): EXECUTE, which no migration grants",
      "the role holds function weft.connection_mail_target(p_effect uuid, p_owner text, p_claim_token uuid): EXECUTE, which no migration grants",
      "the role holds function weft.connection_push_target(p_token uuid): EXECUTE, which no migration grants",
      "the role holds function weft.conversation_sequence_worker_receipt(p_message uuid, p_receipt text): EXECUTE, which no migration grants",
      "the role holds function weft.conversation_sequences_run_internal(p_now timestamp with time zone): EXECUTE, which no migration grants",
      "the role holds function weft.dispatch_outbox(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.file_drop_done(p_sha256 bytea): EXECUTE, which no migration grants",
      "the role holds function weft.file_drop_hold(p_sha256 bytea): EXECUTE, which no migration grants",
      "the role holds function weft.file_drop_retry(p_sha256 bytea): EXECUTE, which no migration grants",
      "the role holds function weft.file_pending_drops(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.file_prune_capabilities(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.file_prune_uploads(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.file_reap(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.file_unpublished(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.finish_effect(p_id uuid, p_owner text, p_claim_token uuid, p_state text, p_message_id text): EXECUTE, which no migration grants",
      "the role holds function weft.finish_job(p_id uuid, p_owner text, p_attempt integer, p_state text, p_error text): EXECUTE, which no migration grants",
      "the role holds function weft.finish_push(p_token uuid, p_retry boolean, p_gone boolean): EXECUTE, which no migration grants",
      "the role holds function weft.fire_schedules(p_grace interval): EXECUTE, which no migration grants",
      "the role holds function weft.hold_effect(p_id uuid, p_owner text, p_claim_token uuid): EXECUTE, which no migration grants",
      "the role holds function weft.insert_schedule(p_kind text, p_payload jsonb, p_tz text, p_misfire_policy text, p_next_run_at timestamp with time zone, p_interval_seconds integer): EXECUTE, which no migration grants",
      "the role holds function weft.issue_password_reset(p_job_id uuid, p_owner text, p_attempt integer, p_reset_id uuid, p_token_hash bytea, p_valid_minutes integer, p_max_age_minutes integer): EXECUTE, which no migration grants",
      "the role holds function weft.lock_effect(p_id uuid): EXECUTE, which no migration grants",
      "the role holds function weft.mail_sweep(): EXECUTE, which no migration grants",
      "the role holds function weft.meta_job(ticket uuid, result jsonb): EXECUTE, which no migration grants",
      "the role holds function weft.notification_mail_target(p_effect uuid, p_owner text, p_claim_token uuid): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_event_context_check(p_installation uuid, p_token bytea, p_digest text): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_event_context_issue(p_installation uuid, p_fact uuid, p_token bytea, p_digest text, p_publisher text, p_version text): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_event_context_release(p_installation uuid, p_token bytea): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_event_context_take(p_installation uuid, p_token bytea, p_digest text): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_event_create_record(p_installation uuid, p_token bytea, p_digest text, p_key uuid, p_resource text, p_record_key text, p_label text, p_value jsonb): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_event_for(p_fact uuid): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_integrity_live(p_id text, p_publisher text): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_integrity_quarantine(p_id text, p_publisher text, p_revision uuid): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_job_queue(p_plugin_id text, p_job_key text): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_private_live(p_id text, p_publisher text): EXECUTE, which no migration grants",
      "the role holds function weft.plugin_private_quarantine(p_id text, p_publisher text, p_revision uuid): EXECUTE, which no migration grants",
      "the role holds function weft.push_target(p_token uuid): EXECUTE, which no migration grants",
      "the role holds function weft.quote_print_reap(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.reconcile_expired_attempts(): EXECUTE, which no migration grants",
      "the role holds function weft.record_ping(p_job_id uuid): EXECUTE, which no migration grants",
      "the role holds function weft.refresh_calls(): EXECUTE, which no migration grants",
      "the role holds function weft.report_mail_service(p_works boolean): EXECUTE, which no migration grants",
      "the role holds function weft.sequence_restart(): EXECUTE, which no migration grants",
      "the role holds function weft.set_schedule_state(p_id uuid, p_state text): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_assistants(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_audit_retention(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_duplicate_checks(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_effects(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_jobs(p_backoff interval): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_notifications(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_plugins(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_purpose_erasures(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_sales_review_reminders(): EXECUTE, which no migration grants",
      "the role holds function weft.sweep_task_snapshots(): EXECUTE, which no migration grants",
      "the role holds function weft.unlock_effect(p_id uuid): EXECUTE, which no migration grants",
      "the role holds function weft.wa_worker(ticket uuid, bytes bytea, filename text, mime text): EXECUTE, which no migration grants",
      "the role holds function weft.web_job(): EXECUTE, which no migration grants",
      "the role holds function weft.web_reminder_plan_batch(p_limit integer): EXECUTE, which no migration grants",
      "the role holds function weft.web_reminder_send(op text, ref uuid, args jsonb): EXECUTE, which no migration grants",
    ]);
    // weft_jobs is accepted by a pool made for it.
    expect(await refusal(database.urlFor(JOBS_ROLE), JOBS_ROLE)).toMatchObject({ rowCount: 1 });
    // So is weft_business, which the runtime pool refuses: the app keeps the
    // credentials of sign-in and of business data apart.
    expect(await refusal(database.urlFor(BUSINESS_ROLE))).toBeInstanceOf(UnsafeConnectionError);
    expect(await refusal(database.urlFor(BUSINESS_ROLE), BUSINESS_ROLE)).toMatchObject({
      rowCount: 1,
    });
  });

  it("the runtime check refuses roles that are members, owners or may create objects", async () => {
    const admin = await database.connect("admin");
    const prefix = `weft_s${randomBytes(4).toString("hex")}`;
    const damaged = {
      member: `${prefix}_member`,
      owner: `${prefix}_owner`,
      creator: `${prefix}_creator`,
    };
    for (const role of Object.values(damaged)) {
      extraRoles.push(role);
      const name = admin.escapeIdentifier(role);
      await admin.query(`create role ${name} login nosuperuser noinherit`);
      await admin.query(
        `grant connect on database ${admin.escapeIdentifier(database.name)} to ${name}`,
      );
    }
    const id = (role: string) => admin.escapeIdentifier(role);
    await admin.query(`grant ${MIGRATOR_ROLE} to ${id(damaged.member)}`);
    await admin.query(`create table public.${id(`${damaged.owner}_t`)} (x int)`);
    await admin.query(
      `alter table public.${id(`${damaged.owner}_t`)} owner to ${id(damaged.owner)}`,
    );
    await admin.query(`grant create on schema public to ${id(damaged.creator)}`);
    await admin.query(
      `grant temporary on database ${admin.escapeIdentifier(database.name)} to ${id(damaged.creator)}`,
    );

    const problemsOf = async (role: string) => {
      const url = new URL(database.adminUrl);
      url.username = role;
      url.password = "";
      const client = new pg.Client({ connectionString: url.toString() });
      await client.connect();
      try {
        return await runtimeConnectionProblems(client, role);
      } finally {
        await client.end();
      }
    };
    expect(await problemsOf(damaged.member)).toEqual([
      `the role is a member of ${MIGRATOR_ROLE}, so it can act as them`,
    ]);
    expect(await problemsOf(damaged.owner)).toEqual([
      "the role owns 1 object(s), so it can act as an owner",
    ]);
    expect(await problemsOf(damaged.creator)).toEqual([
      "the role can create temporary tables",
      "the role can create objects in schema public",
    ]);

    // A superuser session that switched to weft_runtime is still a superuser session.
    const switched = await database.connect("admin");
    await switched.query(`set role ${RUNTIME_ROLE}`);
    const problems = await runtimeConnectionProblems(switched, RUNTIME_ROLE);
    expect(problems).toContain(`it acts as "${RUNTIME_ROLE}" (SET ROLE)`);
    expect(problems).toContain("the role is a superuser");

    // The real runtime role passes.
    expect(
      await runtimeConnectionProblems(await database.connect(RUNTIME_ROLE), RUNTIME_ROLE),
    ).toEqual([]);
  });

  it("provisioning runs again without changing anything", async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try {
      await provisionRoles(admin);
      await provisionDatabase(admin, database.name);
      const owner = await admin.query<{ owner: string }>(
        "select pg_catalog.pg_get_userbyid(datdba) as owner from pg_catalog.pg_database where datname = $1",
        [database.name],
      );
      expect(owner.rows[0]?.owner).toBe(MIGRATOR_ROLE);
    } finally {
      await admin.end();
    }
    const companies = await withCompany(runtime, COMPANY_ID, (client) =>
      client.query<{ n: number }>("select count(*)::integer as n from weft.companies"),
    );
    expect(companies.rows[0]?.n).toBe(1);
  });
});

describe("tenancy", () => {
  it("holds at most one company, whoever inserts it", async () => {
    const other = randomUUID();
    const asRuntime = await withCompany(runtime, other, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Altra Azienda')", [other]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(asRuntime)).toBe("23505");

    // Not even the admin, who bypasses row-level security, can add a second company.
    const admin = await database.connect("admin");
    const asAdmin = await admin
      .query("insert into weft.companies (name) values ('Altra Azienda')")
      .catch((caught: unknown) => caught);
    expect(errorCode(asAdmin)).toBe("23505");
    expect(String(asAdmin)).toMatch(/companies_one_company/);
  });

  it("refuses a site whose company does not exist", async () => {
    const admin = await database.connect("admin");
    const error = await admin
      .query("insert into weft.sites (company_id, name) values ($1, 'Napoli')", [randomUUID()])
      .catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe("23503");
  });
});
