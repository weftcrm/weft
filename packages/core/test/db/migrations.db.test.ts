// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadShippedMigrations, MIGRATION_LOCK, type Migration, migrate } from "../../src/admin.ts";
import { BUSINESS_ROLE, JOBS_ROLE, MIGRATOR_ROLE, RUNTIME_ROLE } from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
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

  // A shared runner needs seconds to reach 0127.
  it("keeps the owner's level of installed plugins and gives the owner the new permission", async () => {
    const database = await emptyDatabase();
    const migrator = await database.connect(MIGRATOR_ROLE);
    const admin = await database.connect("admin");
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 127);
    const types = ["lab.recipe", "lab.price"];
    // The card alone names lab.empty: it has no record.
    const card = (id: string) => ({
      id,
      data: {
        adds: { companyRecordTypes: [...types, "lab.empty"] },
        companySchemas: {
          "lab.empty": { scope: "company" },
          "lab.recipe": { scope: "company", access: "owner" },
          "lab.price": { scope: "company" },
        },
      },
    });
    const company = randomUUID();
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    await admin.query("insert into weft.companies(id,name) values($1,'Example')", [company]);
    // An installed card, and one uninstalled with its rows after it dropped its type.
    const plugins = await admin.query<{ id: string }>(
      `insert into weft.plugins(company_id,plugin_id,manifest,state,retain_until) values
        ($1,'com.example.lab',$2,'enabled',null),
        ($1,'com.example.kept',$3,'uninstalled_retained',now()+interval '9 days') returning id`,
      [company, card("com.example.lab"), card("com.example.kept")],
    );
    for (const { id } of plugins.rows)
      for (const type of types)
        await admin.query(
          `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
            values($1,$2,$3,'one','One','{}',true)`,
          [company, id, type],
        );
    await admin.query("update weft.plugins set manifest=$1 where plugin_id='com.example.kept'", [
      { id: "com.example.kept" },
    ]);
    // Sheets, documents and supplier links of before: nobody wrote which types they came from.
    const ids = Object.fromEntries(
      (
        await admin.query<{ plugin_id: string; id: string }>(
          "select plugin_id,id from weft.plugins",
        )
      ).rows.map((row) => [row.plugin_id, row.id]),
    );
    const lab = String(ids["com.example.lab"]);
    const kept = String(ids["com.example.kept"]);
    const gone = randomUUID();
    const quote = randomUUID();
    await admin.query("set session_replication_role=replica");
    const former = card("com.example.lab");
    former.data.adds.companyRecordTypes = ["lab.recipe", "lab.former"];
    await admin.query(
      `insert into weft.private_plugin_packages(company_id,plugin,plugin_id,publisher,version,manifest,
          manifest_text,digests,publisher_key,package_digest,review_mode,approval,consent_digest,consented_by,previous_package)
        values($1,$2,'com.example.lab','example','1.1.0',$3,'{}','{}',repeat('a',64),repeat('a',64),
          'automatic','{}',repeat('a',64),gen_random_uuid(),$4)`,
      [company, lab, card("com.example.lab"), { manifest: former }],
    );
    const line: Record<string, string> = {};
    const sheets: Record<string, string> = {};
    for (const [name, plugin] of Object.entries({ lab, kept, gone })) {
      line[name] = randomUUID();
      sheets[name] = (
        await admin.query(
          `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,subject_id,resource,target,
              version,request_id,fingerprint,actor,serial,payload)
            values($1,$2,$3,$2,gen_random_uuid(),'lab.sheet',$4,1,gen_random_uuid(),'x',gen_random_uuid(),1,'{}')
            returning id`,
          [
            company,
            plugin,
            `com.example.${name}`,
            {
              slot: "sales.quote.line",
              quote,
              line: line[name],
              ...(name === "kept" ? { access: "owner" } : {}),
            },
          ],
        )
      ).rows[0].id;
      await admin.query(
        `insert into weft.quote_shares(company_id,quote_id,asset_id,issuer,revision,seconds,max_opens,fields,
            source_hash,line_id,generation)
          values($1,$2,gen_random_uuid(),gen_random_uuid(),1,60,1,'{}',sha256('x'),$3,$4)`,
        [company, quote, line[name], plugin],
      );
    }
    await admin.query(
      `insert into weft.quote_shares(company_id,quote_id,asset_id,issuer,revision,seconds,max_opens,fields,source_hash)
        values($1,$2,gen_random_uuid(),gen_random_uuid(),1,60,1,'{}',sha256('x'))`,
      [company, quote],
    );
    const files = [
      ["sheet of the lab", "lab", [sheets.lab]],
      ["lost sheet of the lab", "lab", [randomUUID()]],
      ["sheet of a removed plugin", "gone", [sheets.gone]],
      ["no sheet", "gone", []],
    ] as const;
    for (const [name, plugin, from] of files)
      await admin.query(
        `insert into weft.plugin_documents(company_id,quote_id,actor,participants,owner_only,options,evidence,context_hash,original)
          values($1,$2,gen_random_uuid(),'{}',false,$3,$4,'x','x')`,
        [
          company,
          quote,
          { name },
          { plugin: `com.example.${plugin}`, bindings: from.map((sheetId) => ({ sheetId })) },
        ],
      );
    await admin.query("reset session_replication_role");
    const before = await admin.query(
      "select company_id,id,manifest,state,context_revision from weft.plugins order by id",
    );
    await migrate(migrator, shipped);

    // They take every company type still visible: the card, the version kept for a restore and
    // the records. A plugin that is gone leaves nothing to know: null, which only the owner reads.
    const everything = ["lab.empty", "lab.former", "lab.price", "lab.recipe"];
    expect(
      (await admin.query("select plugin_name,company_types from weft.plugin_sheets order by 1"))
        .rows,
    ).toEqual([
      { plugin_name: "com.example.gone", company_types: null },
      { plugin_name: "com.example.kept", company_types: ["lab.price", "lab.recipe"] },
      { plugin_name: "com.example.lab", company_types: everything },
    ]);
    expect(
      (
        await admin.query(
          "select options->>'name' as name,company_types,types_plugin from weft.plugin_documents order by 1",
        )
      ).rows,
    ).toEqual([
      { name: "lost sheet of the lab", company_types: everything, types_plugin: lab },
      { name: "no sheet", company_types: [], types_plugin: null },
      { name: "sheet of a removed plugin", company_types: null, types_plugin: null },
      { name: "sheet of the lab", company_types: everything, types_plugin: lab },
    ]);
    const links = await admin.query(
      "select line_id,company_types,types_plugin,owner_only from weft.quote_shares",
    );
    expect(Object.fromEntries(links.rows.map(({ line_id, ...row }) => [line_id, row]))).toEqual({
      [String(line.lab)]: { company_types: everything, types_plugin: lab, owner_only: false },
      [String(line.kept)]: {
        company_types: ["lab.price", "lab.recipe"],
        types_plugin: kept,
        owner_only: true,
      },
      [String(line.gone)]: { company_types: null, types_plugin: gone, owner_only: false },
      null: { company_types: null, types_plugin: null, owner_only: false },
    });
    // The guards of these tables are back after the backfill.
    expect(
      (
        await admin.query(
          `select tgname from pg_trigger where tgenabled='D' and tgrelid in
            ('weft.plugin_sheets'::regclass,'weft.plugin_documents'::regclass)`,
        )
      ).rows,
    ).toEqual([]);

    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    expect(
      (
        await admin.query(
          `select p.plugin_id,l.resource,l.level from weft.plugin_record_levels l
            join weft.plugins p on p.id=l.plugin where l.company_id=$1 order by 1,2`,
          [company],
        )
      ).rows,
    ).toEqual([
      { plugin_id: "com.example.kept", resource: "lab.recipe", level: "owner" },
      { plugin_id: "com.example.lab", resource: "lab.recipe", level: "owner" },
    ]);
    // Only the owner's role gets the permission, once.
    expect(
      (
        await admin.query(
          `select r.ready_key,g.operation,g.fields,g.scope from weft.role_grants g
            join weft.roles r on r.id=g.role_id where g.company_id=$1 and g.resource='plugin' and g.operation='read'`,
          [company],
        )
      ).rows,
    ).toEqual([{ ready_key: "owner", operation: "read", fields: ["reserved"], scope: "all" }]);
    expect(
      (
        await admin.query(
          "select company_id,id,manifest,state,context_revision from weft.plugins order by id",
        )
      ).rows,
    ).toEqual(before.rows);
    expect(
      (
        await admin.query(
          "select resource,owner_only,count(*)::int from weft.plugin_company_records group by 1,2 order by 1",
        )
      ).rows,
    ).toEqual([
      { resource: "lab.price", owner_only: false, count: 2 },
      { resource: "lab.recipe", owner_only: true, count: 2 },
    ]);
    // A later card opens the old records only as an update of a package, with an approval.
    const opened = card("com.example.lab");
    opened.data.companySchemas["lab.recipe"].access = "plugin.reserved";
    await expect(
      admin.query("update weft.plugins set manifest=$1 where plugin_id='com.example.lab'", [
        opened,
      ]),
    ).rejects.toMatchObject({ code: "23514", message: "record access cannot widen" });
    // The forced row policy of the companies is back after the backfill.
    expect(
      (
        await admin.query(
          "select relforcerowsecurity from pg_class where oid='weft.companies'::regclass",
        )
      ).rows,
    ).toEqual([{ relforcerowsecurity: true }]);
  }, 30_000);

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
