// SPDX-License-Identifier: AGPL-3.0-only
// The runtime connection check against databases damaged on purpose. Each test
// has its own fresh database: grants, and defaults for a role in one database,
// belong to that database, so they never reach other test files. A default for a
// role in every database is set only on a throwaway role.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ASSISTANT_ROLE,
  BUSINESS_ROLE,
  COMPANY_SETTING,
  createPool,
  INTENDED_GRANTS,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  readDatabaseStatus,
  runtimeConnectionProblems,
  sessionGrants,
  UnsafeConnectionError,
} from "../../src/index.ts";
import { missingFunctions } from "../../src/session.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

const databases: TestDatabase[] = [];
const extraRoles: string[] = [];

async function freshDatabase(): Promise<TestDatabase> {
  const database = await createTestDatabase();
  databases.push(database);
  return database;
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()));
});

afterAll(async () => {
  if (extraRoles.length === 0) return;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    for (const role of extraRoles) {
      await admin.query(`drop role if exists ${admin.escapeIdentifier(role)}`);
    }
  } finally {
    await admin.end();
  }
});

/** The problems the runtime check finds for `role`, on a new connection to `url`. */
async function problemsAt(url: string, role: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await runtimeConnectionProblems(client, role);
  } finally {
    await client.end();
  }
}

const ROLES = [RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE, ASSISTANT_ROLE] as const;

/** The log lines of a process that starts now and opens two connections for each role. */
async function startLog(database: TestDatabase): Promise<string[]> {
  Reflect.deleteProperty(globalThis, Symbol.for("weft.missing-functions"));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    for (const role of [...ROLES, ...ROLES])
      expect(await poolRefusal(database.urlFor(role), role), role).toBeUndefined();
    return log.mock.calls.map((call) => call.join(" "));
  } finally {
    log.mockRestore();
  }
}

/** What a checked pool does with a new connection to `url`: the refusal, or nothing. */
async function poolRefusal(url: string, role: string = RUNTIME_ROLE): Promise<unknown> {
  const pool = createPool(url, { role });
  try {
    await pool.query("select 1");
    return undefined;
  } catch (error) {
    return error;
  } finally {
    await pool.end();
  }
}

describe("runtime connection check", () => {
  it("finds exactly the privileges the migrations grant, for every runtime role", async () => {
    const database = await freshDatabase();
    for (const role of [RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE, ASSISTANT_ROLE] as const) {
      const client = await database.connect(role);
      const held = await sessionGrants(client);
      expect(
        held.filter((grant) => grant.public || grant.grantable),
        role,
      ).toEqual([]);
      expect(held.map((grant) => grant.grant).sort(), role).toEqual(
        [...(INTENDED_GRANTS[role] ?? [])].sort(),
      );
      expect(await runtimeConnectionProblems(client, role), role).toEqual([]);
    }
  });

  it("refuses privileges no migration grants, held by the role or through PUBLIC", async () => {
    const database = await freshDatabase();
    const admin = await database.connect("admin");
    // TRUNCATE is not governed by row-level security: it empties every company's rows.
    await admin.query(`grant truncate on weft.sites to ${RUNTIME_ROLE}`);
    await admin.query(`grant update (company_id) on weft.sites to ${RUNTIME_ROLE}`);
    await admin.query(`grant update (name) on weft.companies to ${RUNTIME_ROLE} with grant option`);
    await admin.query("grant select on weft.companies to public");
    // A function keeps the default ACL, which lets PUBLIC execute it.
    await admin.query("create function public.helper() returns int language sql as 'select 1'");
    await admin.query(
      `alter default privileges for role weft_migrator in schema weft grant select on tables to ${RUNTIME_ROLE}`,
    );

    const found = await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE);

    expect(found.sort()).toEqual(
      [
        "the role holds table weft.sites: TRUNCATE, which no migration grants",
        "the role holds column weft.sites.company_id: UPDATE, which no migration grants",
        "the role holds column weft.companies.name: UPDATE with grant option",
        "PUBLIC holds table weft.companies: SELECT, which no migration grants",
        "PUBLIC holds function public.helper(): EXECUTE, which no migration grants",
        "the role holds default privileges on new tables in schema weft created by weft_migrator: SELECT, which no migration grants",
      ].sort(),
    );
    expect(await poolRefusal(database.urlFor(RUNTIME_ROLE))).toBeInstanceOf(UnsafeConnectionError);

    // Once the excess grants are gone, the runtime role passes again.
    await admin.query(`revoke truncate, update (company_id) on weft.sites from ${RUNTIME_ROLE}`);
    await admin.query(
      `revoke grant option for update (name) on weft.companies from ${RUNTIME_ROLE}`,
    );
    await admin.query("revoke select on weft.companies from public");
    await admin.query("revoke execute on function public.helper() from public");
    await admin.query(
      `alter default privileges for role weft_migrator in schema weft revoke select on tables from ${RUNTIME_ROLE}`,
    );
    expect(await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE)).toEqual([]);
  });

  it("names every function without its grant and keeps the connection open", async () => {
    const database = await freshDatabase();
    const admin = await database.connect("admin");
    const runtime = await database.connect(RUNTIME_ROLE);
    expect(await missingFunctions(runtime)).toEqual({ absent: "", noGrant: "" });
    expect(await startLog(database), "nothing to say").toEqual([]);
    const { rows } = await admin.query<{ list: string }>(
      "select string_agg(quote_ident(nspname), ', ') as list from pg_namespace where nspname like 'weft%'",
    );
    for (const role of ROLES)
      await admin.query(`revoke execute on all functions in schema ${rows[0]?.list} from ${role}`);
    const listed = ROLES.flatMap((role) =>
      (INTENDED_GRANTS[role] ?? [])
        .filter((grant) => grant.startsWith("function "))
        .map((grant) => `${role} ${grant.replace(": EXECUTE", "")}`),
    );
    const all = await missingFunctions(runtime, 10_000);
    expect(all.absent).toBe("");
    // A signature has commas of its own, so the names are compared in one text.
    expect(all.noGrant.length).toBe(listed.join(", ").length);
    for (const name of listed) expect(all.noGrant, name).toContain(name);
    const log = await startLog(database);
    expect(log, "one line").toHaveLength(1);
    expect(log[0]).toMatch(/^weft: grant missing: weft_.* \+\d+$/);
    // A privilege outside the list still refuses the connection.
    await admin.query(`grant truncate on weft.sites to ${RUNTIME_ROLE}`);
    expect(await poolRefusal(database.urlFor(RUNTIME_ROLE)), "excess").toMatchObject({
      problems: ["the role holds table weft.sites: TRUNCATE, which no migration grants"],
    });
  }, 30_000);

  it("works on a database whose migrations are not finished and says what is missing", async () => {
    const database = await createTestDatabase({ migrate: false });
    databases.push(database);
    const migrator = await database.connect(MIGRATOR_ROLE);
    const migrations = await loadShippedMigrations();
    const runtime = await database.connect(RUNTIME_ROLE);
    await migrate(migrator, migrations.slice(0, 24));
    // The files exist at 0024 and their grants come with 0025.
    const early = await missingFunctions(runtime, 10_000);
    expect(early.absent).toContain("function weft.price_withdraw(");
    expect(early.noGrant).toContain("weft_jobs function weft.file_abandon(p_file uuid)");
    const first = await startLog(database);
    expect(first, "one line at 0024").toHaveLength(1);
    expect(first[0]).toMatch(
      /^weft: migrations not finished, missing function weft.* \+\d+; no grant: weft_/,
    );

    await migrate(migrator, migrations.slice(0, 129));
    const late = await readDatabaseStatus(runtime);
    expect(late.migrations).toMatchObject({ applied: 129, upToDate: false });
    expect(late.functions.noGrant).toBe("");
    const { absent } = await missingFunctions(runtime, 10_000);
    // The database sorts these names by its own collation, so the test sorts them again.
    expect(absent.match(/function weft\.\w+/g)?.sort()).toEqual(
      [
        "address_problem",
        "address_switch",
        "address_ticket",
        "address_view",
        "after_sales_day",
        "agenda_days",
        "agenda_days",
        "agenda_for",
        "agenda_overdue",
        "agenda_overdue",
        "agenda_shops",
        "appointment_changes_for",
        "automation_catalog",
        "automation_composer",
        "automation_confirm",
        "automation_create",
        "automation_effect_preview",
        "automation_record_catalog",
        "automation_register",
        "automation_task_preview",
        "catalog_line_kinds",
        "catalog_surcharge_set",
        "catalog_surcharges",
        "claim_historic_payment",
        "contact_card_take",
        "contact_change_appointment",
        "contact_change_appointment",
        "contact_change_details",
        "contact_counts",
        "contact_custom_form",
        "contact_details_for",
        "contact_directory_due",
        "contact_group_for",
        "contact_hand_over",
        "contact_hand_over_group",
        "contact_handover_for",
        "contact_holder_for",
        "contact_settle_booking",
        "contact_status_counts",
        "contact_survivor_for",
        "contact_take",
        "contact_take_for",
        "contact_whatsapp_opened",
        "contacts_recent",
        "conversation_queue_clear",
        "conversation_queue_list",
        "conversation_start",
        "conversation_start_for",
        "conversation_text_set",
        "conversation_thread_state",
        "delivery_days",
        "delivery_days_change",
        "import_contact_declared",
        "interactive_check",
        "interactive_consent",
        "interactive_issue",
        "interactive_person",
        "interactive_record_list",
        "interactive_record_read",
        "interactive_record_series",
        "interactive_record_write",
        "interactive_runner_person",
        "interactive_start",
        "order_cancel",
        "order_cancel_view",
        "order_complete",
        "order_production",
        "personal_document_counts",
        "personal_document_export_live",
        "personal_document_link",
        "personal_document_linked",
        "personal_document_read",
        "personal_document_remove",
        "personal_document_save",
        "personal_document_use",
        "personal_documents_of",
        "plugin_import_lock",
        "plugin_import_record",
        "plugin_import_version",
        "plugin_imports",
        "plugin_person_export",
        "plugin_private_install",
        "plugin_record_series",
        "plugin_records_start",
        "post_historic_payment",
        "price_link",
        "price_seen",
        "price_withdraw",
        "print_settings_save",
        "quote_discount_set",
        "quote_edition_change",
        "quote_edition_profile",
        "quote_email_abandon",
        "quote_email_begin",
        "quote_email_claim",
        "quote_email_fail",
        "quote_email_finish",
        "quote_email_live",
        "quote_email_view",
        "quote_line_add_checked",
        "quote_line_add_custom",
        "quote_line_add_less",
        "quote_line_add_priced",
        "quote_line_complete",
        "quote_line_discount",
        "quote_line_offer",
        "quote_line_price",
        "quote_line_prices",
        "quote_print_prepare",
        "quote_print_reserve_bound",
        "quote_print_reserve_terms",
        "quote_print_reserve_texts",
        "quote_proposal",
        "quote_proposal_key",
        "quote_proposal_place",
        "quote_proposal_start",
        "quote_review",
        "quote_review_bind",
        "quote_sheet_choices",
        "quote_sheet_store_for_print",
        "quote_with_lines",
        "receivables",
        "record_form",
        "record_page",
        "record_search",
        "record_type_draft",
        "refunds_due",
        "remind_purpose_item",
        "report_mail_service",
        "retained_sale_view",
        "sales_originals",
        "sequence_holds",
        "sequence_restart",
        "sequence_run_now",
        "sequence_transfer",
        "signer_rule",
        "signer_rule_change",
        "site_hours_for",
        "site_keys_for",
        "sms_former_phones",
        "sms_opposed",
        "sweep_sales_review_reminders",
        "team_set_site_hours",
        "team_set_site_key",
        "web_ask",
        "web_book",
        "web_job",
        "web_receive",
        "web_requests_for",
        "web_slots",
      ].map((name) => `function weft.${name}`),
    );
    expect(late.functions.absent, "ten names and the rest").toMatch(/ \+140$/);
    expect(await startLog(database), "one line at 0129").toEqual([
      `weft: migrations not finished, missing ${late.functions.absent}; no grant: none`,
    ]);
    await migrate(migrator, migrations);
    expect((await readDatabaseStatus(runtime)).functions).toEqual({ absent: "", noGrant: "" });
    expect(await startLog(database), "finished").toEqual([]);
  }, 30_000);

  // Shared-runner CI duration reached 4410 ms, including database creation.
  it("refuses a session that starts with a company context, wherever it is set", async () => {
    const database = await freshDatabase();
    const admin = await database.connect("admin");
    const name = admin.escapeIdentifier(database.name);
    const company = randomUUID();
    await admin.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      company,
    ]);
    const startsWithContext = `the session starts with a company context (${COMPANY_SETTING} is set)`;

    // A default of the runtime role in this database.
    await admin.query(
      `alter role ${RUNTIME_ROLE} in database ${name} set ${COMPANY_SETTING} = '${company}'`,
    );
    expect(await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE)).toEqual([
      `a default of the role in this database sets ${COMPANY_SETTING}`,
      startsWithContext,
    ]);
    // Why it matters: outside withCompany() the preset company's rows are visible.
    const exposed = await database.connect(RUNTIME_ROLE);
    const visible = await exposed.query<{ n: number }>(
      "select count(*)::int as n from weft.companies",
    );
    expect(visible.rows[0]?.n).toBe(1);
    expect(await poolRefusal(database.urlFor(RUNTIME_ROLE))).toBeInstanceOf(UnsafeConnectionError);
    await admin.query(`alter role ${RUNTIME_ROLE} in database ${name} reset ${COMPANY_SETTING}`);

    // A default of the database, for every role.
    await admin.query(`alter database ${name} set ${COMPANY_SETTING} = '${company}'`);
    expect(await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE)).toEqual([
      `a default of the database sets ${COMPANY_SETTING}`,
      startsWithContext,
    ]);
    await admin.query(`alter database ${name} reset ${COMPANY_SETTING}`);

    // The connection options.
    const withOptions = new URL(database.urlFor(RUNTIME_ROLE));
    withOptions.searchParams.set("options", `-c ${COMPANY_SETTING}=${company}`);
    expect(await problemsAt(withOptions.toString(), RUNTIME_ROLE)).toEqual([
      `the session starts with a company context (${COMPANY_SETTING} is set by the connection options)`,
    ]);
    expect(await poolRefusal(withOptions.toString())).toBeInstanceOf(UnsafeConnectionError);

    // A default of a role in every database, on a throwaway role.
    const preset = `weft_c${randomBytes(4).toString("hex")}`;
    extraRoles.push(preset);
    const presetName = admin.escapeIdentifier(preset);
    await admin.query(`create role ${presetName} login nosuperuser noinherit`);
    await admin.query(`grant connect on database ${name} to ${presetName}`);
    await admin.query(`alter role ${presetName} set ${COMPANY_SETTING} = '${company}'`);
    const presetUrl = new URL(database.adminUrl);
    presetUrl.username = preset;
    presetUrl.password = "";
    expect(await problemsAt(presetUrl.toString(), preset)).toEqual([
      `a default of the role sets ${COMPANY_SETTING}`,
      startsWithContext,
    ]);

    // Without the defaults, the runtime role starts with no context and passes.
    const clean = await database.connect(RUNTIME_ROLE);
    const setting = await clean.query<{ value: string | null }>(
      "select pg_catalog.current_setting($1, true) as value",
      [COMPANY_SETTING],
    );
    expect(setting.rows[0]?.value ?? "").toBe("");
    expect(await runtimeConnectionProblems(clean, RUNTIME_ROLE)).toEqual([]);
  }, 15_000);
});
