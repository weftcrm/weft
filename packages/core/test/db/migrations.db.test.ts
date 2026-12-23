// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadShippedMigrations, MIGRATION_LOCK, type Migration, migrate } from "../../src/admin.ts";
import { BUSINESS_ROLE, JOBS_ROLE, MIGRATOR_ROLE, RUNTIME_ROLE } from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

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
  "0124_plugin_documents",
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

describe("migration runner", () => {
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
