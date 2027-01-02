// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { CONTACT_RELATION_CHANGED_REF } from "../../src/core-actions.ts";
import {
  ADDRESS_GRANTS,
  APPOINTMENT_GRANTS,
  BULK_STATUS_GRANT,
  CATALOG_GRANTS,
  CONFIRMATION_GRANTS,
  CONTACT_REPORT_GRANTS,
  CONTACT_VALUE_GRANTS,
  CONVERSATION_QUEUE_GRANTS,
  DEAL_GRANTS,
  DETAILS_GRANTS,
  DIRECTORY_GRANT,
  HANDOVER_GRANTS,
  IMPORT_GRANTS,
  PLUGIN_CARD_GRANTS,
  QUOTE_GRANTS,
  RECORD_DRAFT_GRANT,
  RECORD_FORM_GRANTS,
  ROOM_GRANTS,
  SITE_BOOKING_GRANTS,
  SITE_HOURS_GRANTS,
  SITE_KEY_GRANTS,
  WHATSAPP_GRANTS,
} from "../../src/grants.ts";
import {
  ActionDeniedError,
  addContactNote,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  MIGRATOR_ROLE,
  mergeContacts,
  RUNTIME_ROLE,
  readContact,
  readContactDuplicates,
  readContactRelations,
  readRoles,
  sessionGrants,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let milano: string;
let torino: string;
let anna: string;
let paolo: string;
let salesRole: string;
let upgradedMerge: [string, string];
let s16Grants: Set<string>;

async function actor(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  const migrator = await database.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  await migrate(migrator, migrations.slice(0, 17));
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE) });
  admin = await database.connect("admin");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(
      runtime,
      company,
      { code, name: "Marco", email: "marco@example.test" },
      passwordHash,
    ),
  );
  milano = await createSite(business, company, owner, "Milano");
  torino = await createSite(business, company, owner, "Torino");
  const sales = (await readRoles(business, company, owner)).find(
    (role) => role.readyKey === "sales",
  );
  if (sales === undefined) throw new Error("the sales role is missing");
  salesRole = sales.id;
  async function salesperson(name: string, siteId: string): Promise<WebActor> {
    const id = await createPerson(
      business,
      company,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, id, [salesRole]);
    await setPersonSites(business, company, owner, id, [siteId]);
    return actor(id);
  }
  giulia = await salesperson("Giulia", milano);
  luca = await salesperson("Luca", torino);
  anna = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  paolo = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Bianchi",
    siteId: torino,
  });
  upgradedMerge = [
    await createContact(business, company, owner, { kind: "person", name: "Anna", siteId: torino }),
    await createContact(business, company, owner, {
      kind: "person",
      name: "Paolo",
      siteId: torino,
    }),
  ];
  await addContactNote(
    business,
    company,
    owner,
    upgradedMerge[1],
    "Nota prima dell'aggiornamento.",
  );
  await mergeContacts(business, company, owner, ...upgradedMerge);
  s16Grants = new Set(
    (await sessionGrants(await database.connect(BUSINESS_ROLE))).map(({ grant }) => grant),
  );
  await migrate(migrator, migrations);
});

afterAll(async () => {
  await admin?.end();
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

function change(
  who: WebActor,
  contact: string,
  relatedId: string,
  expectedRevision: string | null,
  type: string | null,
  direction: "outgoing" | "incoming" | null = null,
) {
  return setContactRelation(business, company, who, contact, {
    relatedId,
    expectedRevision,
    type,
    direction,
  });
}

function view(who: WebActor, contact: string, search?: string, after?: string) {
  return readContactRelations(business, company, who, contact, search, after);
}

async function revision(contact: string, related: string): Promise<string> {
  const edge = (await view(owner, contact))?.relations.find(({ id }) => id === related);
  if (edge === undefined) throw new Error("the relation is missing");
  return edge.revision;
}

async function remove(contact: string, related: string) {
  await change(owner, contact, related, await revision(contact, related), null);
}

async function asPerson<T>(who: WebActor, run: (client: pg.PoolClient) => Promise<T>) {
  return withCompany(business, company, async (client) => {
    await client.query("select weft.prove_session($1)", [who.credential.session]);
    return run(client);
  });
}

async function attempt(client: pg.PoolClient, id: string, action: string, target: string) {
  await client.query(
    "select weft.open_person_attempt($1, 'web', $2, 1, 'contact', $3, 'relation-test', 60)",
    [id, action, target],
  );
}

it("keeps a salesperson's old-site contacts out of the picker after a move", async () => {
  const old = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Vecchia",
    siteId: milano,
  });
  await setPersonSites(business, company, owner, giulia.id, [torino]);
  try {
    const anchor = await createContact(business, company, giulia, {
      kind: "person",
      name: "Paolo Esempio",
      siteId: torino,
    });
    expect(await readContact(business, company, giulia, old)).toBeNull();
    expect((await view(giulia, anchor, "Anna"))?.candidates).toEqual([]);
  } finally {
    await setPersonSites(business, company, owner, giulia.id, [milano]);
  }
});

it("only offers readable contacts that the caller can link", async () => {
  const local = await createContact(business, company, giulia, {
    kind: "person",
    name: "Paolo Locale",
    siteId: milano,
  });
  const shared = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Condiviso",
    siteId: torino,
  });
  await admin.query(
    `insert into weft.record_shares (company_id, resource, record_id, user_id)
     values ($1, 'contact', $2, $3)`,
    [company, shared, giulia.id],
  );
  const candidates = (await view(giulia, anna, "Paolo"))?.candidates ?? [];
  expect(candidates.map(({ id }) => id)).toEqual([shared, local]);
  for (const candidate of candidates) {
    expect((await readContact(business, company, giulia, candidate.id))?.id).toBe(candidate.id);
    await change(giulia, anna, candidate.id, null, "family");
    await remove(anna, candidate.id);
  }
});

it("admits a new action version only when its unreadable update field is declared write-only", async () => {
  const action = "core.contact.relation_changed";
  await admin.query(
    `insert into weft_meta.actions
       (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
        grant_operation, grant_fields, changes_team)
     values ('core.contact.relation_changed', 2, 'contact', '{}', 365, 'contact',
             'update', '{relations}', true),
            ('core.contact.relation_probe', 1, 'contact', '{}', 365, 'contact',
             'update', '{relations}', true)`,
  );
  try {
    const admit = (id: string, version: number) =>
      asPerson(giulia, (client) =>
        client.query("select weft.admit_person_action($1, $2, 'contact', $3)", [id, version, anna]),
      );
    await expect(admit(action, 2)).resolves.toMatchObject({ rowCount: 1 });
    await expect(admit("core.contact.relation_probe", 1)).resolves.toMatchObject({ rowCount: 1 });
    await admin.query(
      "update weft_meta.resource_fields set write_only = false where resource = 'contact' and field = 'relations'",
    );
    try {
      for (const [id, version] of [
        [action, 1],
        [action, 2],
        ["core.contact.relation_probe", 1],
      ] as const) {
        await expect(admit(id, version)).rejects.toMatchObject({ code: "42501" });
      }
    } finally {
      await admin.query(
        "update weft_meta.resource_fields set write_only = true where resource = 'contact' and field = 'relations'",
      );
    }
    await expect(admit(action, 2)).resolves.toMatchObject({ rowCount: 1 });
  } finally {
    await admin.query(
      `delete from weft_meta.actions where (action_id, action_version)
        in (('core.contact.relation_changed', 2), ('core.contact.relation_probe', 1))`,
    );
  }
});

it("keeps a hidden relation through merge and undo without changing merge eligibility", async () => {
  const duplicate = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  const before = await readContactDuplicates(business, company, giulia, duplicate);
  expect(before.seen.map(({ id, canMerge }) => ({ id, canMerge }))).toEqual([
    { id: anna, canMerge: true },
  ]);
  await change(owner, anna, paolo, null, "family");
  expect((await view(giulia, anna))?.relations).toEqual([]);
  expect(await readContactDuplicates(business, company, giulia, duplicate)).toEqual(before);
  const original = (await view(owner, paolo))?.relations;
  await mergeContacts(business, company, giulia, duplicate, anna);
  expect(await view(owner, anna)).toBeNull();
  expect((await view(owner, paolo))?.relations).toEqual([]);
  expect((await view(owner, duplicate))?.relations).toEqual([]);
  await unmergeContacts(business, company, giulia, duplicate, anna);
  expect((await view(owner, paolo))?.relations).toEqual(original);
  expect((await view(giulia, anna))?.relations).toEqual([]);
  await remove(anna, paolo);
});

it("loads at most fifty eligible candidates after a two-character prefix search", async () => {
  const first = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Esempio",
    siteId: torino,
  });
  const { rows } = await admin.query<{ id: string; name: string }>(
    `insert into weft.contacts (company_id, id, kind, name, site_id, assignee, created_by)
     select $1, gen_random_uuid(), 'person', 'Anna Esempio ' || lpad(n::text, 2, '0'), $2, $3, $3
       from generate_series(1, 51) n
     returning id, name`,
    [company, torino, owner.id],
  );
  expect((await view(owner, first))?.candidates).toEqual([]);
  expect((await view(owner, first, "A"))?.candidates).toEqual([]);
  expect((await view(owner, first, "Anna%"))?.candidates).toEqual([]);
  await admin.query("begin");
  try {
    await admin.query("set local enable_seqscan = off");
    const { rows: plan } = await admin.query<{
      "QUERY PLAN": [{ Plan: { Plans: [{ "Index Name": string }] } }];
    }>(
      `explain (costs off, format json)
           select c.id from weft.contacts c where c.company_id = $1 and c.merged_into is null
            and lower(c.name) collate "C" like 'anna esempio%'
            order by lower(c.name) collate "C", c.id limit 51`,
      [company],
    );
    expect(plan[0]?.["QUERY PLAN"][0].Plan.Plans[0]["Index Name"]).toBe("contacts_relation_search");
  } finally {
    await admin.query("rollback");
  }
  const result = await view(owner, first, "Anna Esempio");
  expect(result?.candidates.map(({ id, name }) => ({ id, name }))).toEqual(rows.slice(0, 50));
  expect(result?.moreCandidates).toBe(true);
  const related = rows.map(({ id }) => id).sort();
  await admin.query(
    `insert into weft.contact_relations (company_id, first_id, second_id, type)
     select $1, least($2, id), greatest($2, id), 'related' from unnest($3::uuid[]) as p(id)`,
    [company, first, related],
  );
  const page = await view(owner, first);
  expect(page?.relations.map(({ id }) => id)).toEqual(related.slice(0, 50));
  expect(page?.next).toBe(related[49]);
  expect(
    (await view(owner, first, "", page?.next ?? undefined))?.relations.map(({ id }) => id),
  ).toEqual(related.slice(50));
  const hidden = await view(luca, first);
  expect(hidden?.relations).toEqual([]);
  expect(hidden?.next).toBeNull();
});

it("keeps the S16 SQL contract and undoes a populated merge after upgrading from 0017", async () => {
  const [survivor, absorbed] = upgradedMerge;
  const oldRows = await asPerson(owner, (client) =>
    client.query("select * from weft.contact_merges_for($1)", [survivor]),
  );
  const grants = await sessionGrants(await database.connect(BUSINESS_ROLE));
  expect(
    grants
      .map(({ grant }) => grant)
      .filter((grant) => !s16Grants.has(grant))
      .sort(),
  ).toEqual(
    [
      "view weft.migration_history: SELECT",
      "function weft.add_subject_text(p_call uuid, p_contact uuid, p_policy jsonb, p_body text, p_kind text, p_local text, p_assignee uuid): EXECUTE",
      "function weft.agenda_for(p_day date, p_after uuid): EXECUTE",
      "function weft.appearance_for(): EXECUTE",
      "function weft.audit_search_actor(p_call uuid, p_actor uuid, p_reason text, p_after uuid): EXECUTE",
      "function weft.audit_search_owner(): EXECUTE",
      "function weft.company_theme_set(p_call uuid, p_expected_revision uuid, p_accent text, p_label text, p_font text, p_size text, p_radius integer): EXECUTE",
      "function weft.contact_activities_for(p_contact uuid, p_after uuid, p_people_prefix text): EXECUTE",
      "function weft.cancel_unchanged_call(p_call uuid, p_contact uuid, p_fact uuid): EXECUTE",
      "function weft.contact_add_activity(p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid): EXECUTE",
      "function weft.contact_change_phone(p_call uuid, p_contact uuid, p_channel uuid, p_phone text): EXECUTE",
      "function weft.contact_change_task(p_call uuid, p_contact uuid, p_operation text, p_task uuid, p_revision uuid, p_title text, p_local text, p_assignee uuid): EXECUTE",
      "function weft.contact_custom_for(p_contact uuid): EXECUTE",
      "function weft.contact_custom_publish(p_call uuid, p_target uuid, p_input jsonb): EXECUTE",
      "function weft.contact_custom_settings(): EXECUTE",
      "function weft.contact_custom_write(p_call uuid, p_action text, p_contact uuid, p_input jsonb): EXECUTE",
      "function weft.contact_file_add(p_call uuid, p_contact uuid, p_file uuid, p_upload uuid, p_display_name text): EXECUTE",
      "function weft.contact_file_assert_read(p_contact uuid): EXECUTE",
      "function weft.contact_file_capabilities_for(p_contact uuid): EXECUTE",
      "function weft.contact_file_capability_create(p_call uuid, p_contact uuid, p_file uuid, p_capability uuid, p_token_hash bytea): EXECUTE",
      "function weft.contact_file_capability_revoke(p_call uuid, p_contact uuid, p_file uuid, p_capability uuid): EXECUTE",
      "function weft.contact_file_download(p_contact uuid, p_file uuid): EXECUTE",
      "function weft.contact_file_remove(p_call uuid, p_contact uuid, p_file uuid): EXECUTE",
      "function weft.contact_file_restore(p_call uuid, p_contact uuid, p_file uuid): EXECUTE",
      "function weft.contact_files_for(p_contact uuid): EXECUTE",
      "function weft.contact_relation_history_for(p_contact uuid): EXECUTE",
      "function weft.contact_relation_set(p_call uuid, p_contact uuid, p_related uuid, p_expected_revision uuid, p_type text, p_direction text): EXECUTE",
      "function weft.contact_relations_for(p_contact uuid, p_search text, p_after uuid): EXECUTE",
      "function weft.file_limits(): EXECUTE",
      "function weft.history_undo_target(p_kind text, p_anchor uuid, p_fact uuid): EXECUTE",
      "function weft.notification_entry(p_id uuid): EXECUTE",
      "function weft.notification_mark_read(p_id uuid): EXECUTE",
      "function weft.notification_open(p_id uuid): EXECUTE",
      "function weft.notification_preferences_for(): EXECUTE",
      "function weft.notification_preferences_set(p_kind text, p_in_app boolean, p_email boolean, p_locale text): EXECUTE",
      "function weft.notification_unread_count(): EXECUTE",
      "function weft.notifications_for(p_after uuid): EXECUTE",
      "function weft.notifications_mark_all_read(): EXECUTE",
      "function weft.person_appearance_set(p_mode text, p_single_key boolean): EXECUTE",
      "function weft.plugin_cards_for_reload(p_plugin_id text, p_slot text, p_known_slots text[]): EXECUTE",
      "function weft.automation_catalog(p_token text, p_person uuid, p_contact uuid): EXECUTE",
      "function weft.automation_composer(p_token text, p_person uuid, p_pick jsonb): EXECUTE",
      "function weft.automation_confirm(p_plugin text): EXECUTE",
      "function weft.automation_create(p_definition jsonb, p_revision uuid): EXECUTE",
      "function weft.automation_effect_preview(p_token text, p_person uuid, p_contact uuid, p_action text, p_resource text, p_data jsonb): EXECUTE",
      "function weft.automation_record_catalog(p_token text, p_person uuid, p_source jsonb): EXECUTE",
      "function weft.automation_task_preview(p_token text, p_person uuid, p_contact uuid, p_title text, p_data jsonb): EXECUTE",
      "function weft.automation_change(op text, definition jsonb, rule_id uuid, expected uuid, assignee uuid): EXECUTE",
      "function weft.ai_account(p_provider text, p_key text, p_new text, p_disconnect boolean): EXECUTE",
      "function weft.ai_provider_tokens(revision uuid, inbound integer, outbound integer): EXECUTE",
      "function weft.knowledge_change(op text, expected uuid, draft jsonb): EXECUTE",
      "function weft.knowledge_public(q text, ref uuid): EXECUTE",
      "function weft.knowledge_staff(q text, ref uuid, after_id uuid): EXECUTE",
      "function weft.record_ai(p_contact uuid, op text, data jsonb): EXECUTE",
      "function weft.record_ai_settings(change jsonb): EXECUTE",
      "function weft.record_ai_cards(p_reference uuid): EXECUTE",
      "function weft.record_ai_choice(ref uuid, expected uuid, version text): EXECUTE",
      "function weft.record_ai_tokens(revision uuid, inbound integer, outbound integer): EXECUTE",
      "function weft.direct_ai(op text, expected uuid, request_id uuid, payload jsonb, secret bytea): EXECUTE",
      "function weft.ai_health_card(caller uuid, destination text, people jsonb): EXECUTE",
      "function weft.ai_health_subject(destination text, subject uuid): EXECUTE",
      "function weft.ai_provider_choice(ref uuid, expected uuid, version text, supplier_name text, model_name text): EXECUTE",
      "function weft.ai_settings(): EXECUTE",
      "function weft.ai_configure(expected uuid, active boolean, cap integer, destination text, acknowledged boolean, provider text): EXECUTE",
      "function weft.automation_register(): EXECUTE",
      "function weft.sequence_holds(): EXECUTE",
      "function weft.sequence_run_now(): EXECUTE",
      "function weft.sequence_transfer(p_call uuid, p_id uuid, p_op text, p_revision uuid, p_owner uuid): EXECUTE",
      "function weft.automation_list(): EXECUTE",
      "function weft.calendar_web(op text, data jsonb, secret bytea): EXECUTE",
      "function weft.meta_inbound(events jsonb, proof_key bytea, blocked bytea): EXECUTE",
      "function weft.meta_web(op text, d jsonb, secret bytea): EXECUTE",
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
      "function weft.inbound_change(p_plugin uuid, p_connector text, p_action text, p_old uuid, p_new uuid, p_key text, p_sealed bytea, p_hash bytea): EXECUTE",
      "function weft.inbound_list(): EXECUTE",
      "function weft.inbound_attempt(p_reference uuid, p_action text): EXECUTE",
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
      "function weft.inbound_accept(p_reference uuid, p_action text, p_event text, p_payload bytea, p_proof bytea): EXECUTE",
      "function weft.consent_file(p_receipt uuid): EXECUTE",
      "function weft.consent_history(p_token bytea, p_plugin text, p_subject uuid, p_purpose text): EXECUTE",
      "function weft.consent_internal(p_token bytea, p_plugin text, p_subject uuid, p_purpose text): EXECUTE",
      "function weft.consent_live(p_token bytea, p_plugin text, p_target uuid, p_subject uuid, p_purpose text): EXECUTE",
      "function weft.consent_options(p_subject uuid): EXECUTE",
      "function weft.consent_issue(p_subject uuid, p_plugin uuid, p_purpose text, p_channel text, p_role text, p_responder uuid, p_birth date, p_hash bytea, p_review boolean): EXECUTE",
      "function weft.consent_answer(p_hash bytea, p_answer boolean, p_message text, p_next bytea): EXECUTE",
      "function weft.consent_declare(p_subject uuid, p_plugin uuid, p_purpose text, p_reason text, p_session uuid, p_token bytea, p_batch text, p_subjects uuid[], p_digest text): EXECUTE",
      "function weft.connector_delegation(p_reference uuid, p_action text, p_enable boolean): EXECUTE",
      "function weft.connector_status(p_plugin uuid, p_effect uuid): EXECUTE",
      "function weft.connector_response(p_plugin uuid, p_token bytea, p_target uuid, p_call jsonb, p_phase text, p_reference uuid, p_bytes bytea): EXECUTE",
      "function weft.effect_start(p_reference uuid, p_effect uuid): EXECUTE",
      "function weft.effect_finish(p_effect uuid, p_verified boolean): EXECUTE",
      "function weft.effect_pending(): EXECUTE",
      "function weft.connector_cards(p_plugin uuid, p_reference uuid): EXECUTE",
      "function weft.connector_change(p_plugin uuid, p_id text, p_old uuid, p_new uuid, p_origin text, p_key text, p_sealed bytea): EXECUTE",
      "function weft.after_sales_queue(p_closed boolean, p_offset integer, p_search text, p_choice_offset integer, p_focus uuid): EXECUTE",
      "function weft.after_sales_day(p_day date): EXECUTE",
      "function weft.after_sales_change(p_input jsonb): EXECUTE",
      "function weft.import_after_sales(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb): EXECUTE",
      "function weft.calls_today(p_offset integer): EXECUTE",
      "function weft.conversation_alerts_list(): EXECUTE",
      "function weft.conversation_channel_set_active(p_call uuid, p_kind text, p_line_key text, p_active boolean): EXECUTE",
      "function weft.conversation_channel_upsert(p_call uuid, p_kind text, p_line_key text, p_label text): EXECUTE",
      "function weft.conversation_channels_list(): EXECUTE",
      "function weft.conversation_message_receive(p_call uuid, p_kind text, p_line_key text, p_external_id text, p_peer_name text, p_peer_address text, p_peer_phone text, p_subject text, p_body text, p_contact_id uuid, p_origin text, p_label text, p_attachment_file_id uuid): EXECUTE",
      "function weft.conversation_message_send(p_call uuid, p_thread_id uuid, p_client_key text, p_body text, p_attachment_file_id uuid): EXECUTE",
      "function weft.conversation_sequence_enroll(p_call uuid, p_sequence_id uuid, p_contact_id uuid, p_thread_id uuid, p_activity_id uuid, p_start_at timestamp with time zone, p_intent uuid): EXECUTE",
      "function weft.conversation_sequence_enrollment_change(p_call uuid, p_enrollment_id uuid, p_op text, p_expected_revision uuid, p_now timestamp with time zone): EXECUTE",
      "function weft.conversation_sequence_enrollments_list(p_contact_id uuid): EXECUTE",
      "function weft.conversation_sequence_receipt(p_message uuid, p_receipt text): EXECUTE",
      "function weft.conversation_sequence_save(p_call uuid, p_slug text, p_name text, p_trigger_kind text, p_channel_kind text, p_line_key text, p_steps jsonb, p_active boolean, p_filter jsonb): EXECUTE",
      "function weft.conversation_sequences_list(): EXECUTE",
      "function weft.conversation_sequences_run_now(): EXECUTE",
      "function weft.conversation_template_save(p_call uuid, p_kind text, p_slug text, p_title text, p_body text, p_variables text[], p_channels text[]): EXECUTE",
      "function weft.conversation_templates_list(p_kind text, p_channel text): EXECUTE",
      "function weft.conversation_thread_read(p_thread_id uuid): EXECUTE",
      "function weft.conversation_threads_list(p_kind text, p_line_key text, p_state text, p_contact_id uuid, p_offset integer): EXECUTE",
      "function weft.conversation_wait_rule_read(): EXECUTE",
      "function weft.conversation_wait_rule_save(p_call uuid, p_unanswered_minutes integer, p_enabled boolean): EXECUTE",
      "function weft.import_conversation(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb): EXECUTE",
      "function weft.import_conversation_attachment(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb, p_bytes bytea): EXECUTE",
      "function weft.import_conversation_sequence(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_row jsonb): EXECUTE",
      "function weft.plugin_change(p_operation text, p_plugin_id text): EXECUTE",
      "function weft.interactive_issue(p_hash bytea, p_plugin text, p_target uuid, p_publisher text, p_action text): EXECUTE",
      "function weft.interactive_person(p_plugin text): EXECUTE",
      "function weft.interactive_check(p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text, p_key uuid, p_input text, p_save boolean, p_read uuid[]): EXECUTE",
      "function weft.interactive_consent(p_token bytea, p_plugin text, p_target uuid, p_subject uuid, p_purpose text): EXECUTE",
      "function weft.interactive_record_list(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_fields text[], p_limit integer, p_after text): EXECUTE",
      "function weft.interactive_record_read(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text, p_fields text[]): EXECUTE",
      "function weft.interactive_record_write(p_token bytea, p_plugin text, p_target uuid, p_op text, p_resource text, p_record_key text, p_fields jsonb, p_expected_version integer, p_idempotency_key uuid): EXECUTE",
      "function weft.interactive_record_series(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_prefix text): EXECUTE",
      "function weft.interactive_start(p_token bytea, p_plugin text, p_target uuid): EXECUTE",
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
      "function weft.plugin_data_get(p_plugin_id text, p_resource text, p_key text): EXECUTE",
      "function weft.plugin_data_put(p_plugin_id text, p_resource text, p_key text, p_label text, p_value jsonb): EXECUTE",
      "function weft.plugin_declarations(p_plugin_id text, p_surface text): EXECUTE",
      "function weft.plugin_import_lock(p_plugin text, p_revision uuid): EXECUTE",
      "function weft.plugin_import_record(p_plugin text, p_kind text, p_version integer): EXECUTE",
      "function weft.plugin_import_version(p_plugin text, p_kind text, p_version integer): EXECUTE",
      "function weft.plugin_imports(p_plugin text): EXECUTE",
      "function weft.plugin_install(p_card text): EXECUTE",
      "function weft.plugin_install(p_card text, p_enable boolean): EXECUTE",
      "function weft.plugin_integrity_candidate(p_id text): EXECUTE",
      "function weft.plugin_integrity_failures(): EXECUTE",
      "function weft.plugin_integrity_refuse(p_id text, p_publisher text, p_bad_package boolean): EXECUTE",
      "function weft.plugin_private_for(p_plugin_id text): EXECUTE",
      "function weft.plugin_previous(p_id text): EXECUTE",
      "function weft.plugin_upgrade(p_id text, p_expected text, p_package jsonb): EXECUTE",
      "function weft.plugin_private_install(p_card text, p_enable boolean, p_manifest_text text, p_digests jsonb, p_publisher_key text, p_package_digest text, p_code_digest text, p_review_mode text, p_approval jsonb, p_consent_digest text): EXECUTE",
      "function weft.plugin_private_refuse(p_id text, p_publisher text, p_bad_package boolean): EXECUTE",
      "function weft.plugin_read_set(p_id uuid, p_digest text, p_action text, p_enabled boolean): EXECUTE",
      "function weft.plugin_tool_settings(): EXECUTE",
      "function weft.plugin_write_set(p_id uuid, p_digest text, p_action text, p_enabled boolean): EXECUTE",
      "function weft.plugin_assistant_apply(p_call uuid, p_action text, p_target uuid, p_input jsonb): EXECUTE",
      "function weft.plugin_assistant_reverse(p_call uuid, p_target uuid, p_fact uuid): EXECUTE",
      "function weft.plugin_read_settings(): EXECUTE",
      "function weft.plugin_anchor(p_token bytea, p_plugin text, p_target uuid, p_source text, p_id uuid, p_type text, p_line text): EXECUTE",
      "function weft.plugin_number(p_token bytea, p_plugin text, p_target uuid, p_series text, p_resource text, p_key text, p_request uuid, p_assign boolean): EXECUTE",
      "function weft.plugin_record_list(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_fields text[], p_limit integer, p_after text): EXECUTE",
      "function weft.plugin_record_read(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text, p_fields text[]): EXECUTE",
      "function weft.plugin_record_series(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_prefix text): EXECUTE",
      "function weft.plugin_record_undo(p_token bytea, p_plugin text, p_target uuid, p_resource text, p_record_key text, p_fact_id uuid): EXECUTE",
      "function weft.plugin_record_write(p_token bytea, p_plugin text, p_target uuid, p_op text, p_resource text, p_record_key text, p_fields jsonb, p_expected_version integer, p_idempotency_key uuid): EXECUTE",
      "function weft.plugin_runner_person(p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text): EXECUTE",
      "function weft.plugin_records_start(p_token bytea, p_plugin text, p_target uuid): EXECUTE",
      "function weft.plugin_runner_records_person(p_token bytea, p_plugin text, p_target uuid, p_digest text, p_publisher text, p_version text): EXECUTE",
      "function weft.plugin_search(p_plugin_id text, p_prefix text): EXECUTE",
      "function weft.plugin_slot(p_slot text, p_byte_limit integer): EXECUTE",
      "function weft.plugin_slot_cards(p_slot text, p_byte_limit integer): EXECUTE",
      "function weft.plugins_for(): EXECUTE",
      "function weft.prepare_history_undo(p_call uuid, p_kind text, p_anchor uuid, p_fact uuid): EXECUTE",
      "function weft.record_contract_limits(): EXECUTE",
      "function weft.record_contract_write(p_call uuid, p_action text, p_target uuid, p_input jsonb): EXECUTE",
      "function weft.record_for(p_record uuid): EXECUTE",
      "function weft.record_history_for(p_kind text, p_record uuid, p_after uuid): EXECUTE",
      "function weft.record_types_for(p_type uuid): EXECUTE",
      "function weft.records_for(p_version uuid, p_after uuid): EXECUTE",
      "function weft.review_record(p_kind text, p_id uuid, p_reason text): EXECUTE",
      BULK_STATUS_GRANT,
      ...CONTACT_REPORT_GRANTS,
      DIRECTORY_GRANT,
      ...ROOM_GRANTS,
      ...APPOINTMENT_GRANTS,
      ...SITE_HOURS_GRANTS,
      ...SITE_KEY_GRANTS,
      ...SITE_BOOKING_GRANTS,
      ...CATALOG_GRANTS,
      ...CONFIRMATION_GRANTS,
      ...DEAL_GRANTS,
      ...IMPORT_GRANTS,
      ...HANDOVER_GRANTS,
      ...CONVERSATION_QUEUE_GRANTS,
      ...DETAILS_GRANTS,
      ...PLUGIN_CARD_GRANTS,
      ...ADDRESS_GRANTS,
      ...WHATSAPP_GRANTS,
      ...CONTACT_VALUE_GRANTS,
      RECORD_DRAFT_GRANT,
      ...RECORD_FORM_GRANTS,
      ...QUOTE_GRANTS,
      "function weft.prove_confirmed_call(p_confirmation uuid, p_session text): EXECUTE",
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
    ].sort(),
  );
  expect(oldRows.fields.map(({ name }) => name)).toEqual([
    "absorbed_id",
    "absorbed_name",
    "merged_by_name",
    "merged_at",
    "can_undo",
  ]);
  expect(
    oldRows.rows.map(({ absorbed_id, absorbed_name, can_undo }) => [
      absorbed_id,
      absorbed_name,
      can_undo,
    ]),
  ).toEqual([[absorbed, "Paolo", true]]);
  expect(await view(owner, absorbed)).toBeNull();
  await expect(change(owner, survivor, absorbed, null, "family")).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  await expect(change(owner, absorbed, survivor, null, "family")).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  await unmergeContacts(business, company, owner, survivor, absorbed);
  expect(
    (await readContact(business, company, owner, absorbed))?.notes.map(({ body }) => body),
  ).toEqual(["Nota prima dell'aggiornamento."]);
});

it("denies split relation grants and keeps renaming independent of linking", async () => {
  const role = randomUUID();
  await admin.query("insert into weft.roles (company_id, id, name) values ($1, $2, 'Prova')", [
    company,
    role,
  ]);
  await admin.query(
    `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
     values ($1, $2, 'contact', 'read', '{name}', 'all'),
            ($1, $2, 'contact', 'update', '{name}', 'all'),
            ($1, $2, 'contact', 'update', '{relations}', 'site'),
            ($1, $2, 'contact', 'update', '{relations}', 'own')`,
    [company, role],
  );
  const person = await createPerson(
    business,
    company,
    owner,
    { name: "Giulia", email: "giulia-prova@example.test" },
    passwordHash,
  );
  await setPersonRoles(business, company, owner, person, [role]);
  await setPersonSites(business, company, owner, person, [milano]);
  const viewer = await actor(person);
  await admin.query(
    `insert into weft.record_shares (company_id, resource, record_id, user_id)
     values ($1, 'contact', $2, $3)`,
    [company, paolo, person],
  );
  const denied = new ActionDeniedError(CONTACT_RELATION_CHANGED_REF, "database");
  await expect(change(viewer, anna, paolo, null, "family")).rejects.toThrow(denied);
  await admin.query(
    `delete from weft.role_grants where role_id = $1 and 'relations' = any (fields)`,
    [role],
  );
  await expect(change(viewer, anna, paolo, null, "family")).rejects.toThrow(denied);
  await admin.query(`delete from weft.role_grants where role_id = $1 and operation = 'update'`, [
    role,
  ]);
  await admin.query(
    `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
     values ($1, $2, 'contact', 'update', '{relations}', 'all')`,
    [company, role],
  );
  await change(viewer, anna, paolo, null, "family");
  await remove(anna, paolo);
});

it("denies merge, unmerge and a self-link at the DB boundary before endpoint locks", async () => {
  try {
    for (const [action, statement] of [
      ["core.contact.merged", "select weft.contact_merge($1, $2, $3)"],
      ["core.contact.unmerged", "select weft.contact_unmerge($1, $2, $3)"],
    ] as const) {
      if (action === "core.contact.unmerged") {
        await mergeContacts(business, company, owner, anna, paolo);
      }
      const blocker = await database.connect("admin");
      try {
        await blocker.query("begin");
        await blocker.query("select id from weft.contacts where id = $1 for update", [paolo]);
        await expect(
          asPerson(giulia, async (client) => {
            const call = randomUUID();
            await attempt(client, call, action, anna);
            await client.query("set local lock_timeout = '200ms'");
            await client.query(statement, [call, anna, paolo]);
          }),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await blocker.query("rollback");
        await blocker.end();
      }
    }
  } finally {
    if ((await readContact(business, company, owner, paolo)) === null) {
      await unmergeContacts(business, company, owner, anna, paolo);
    }
  }
  await expect(
    asPerson(giulia, async (client) => {
      const call = randomUUID();
      await attempt(client, call, "core.contact.relation_changed", anna);
      await client.query("select weft.contact_relation_set($1, $2, $2, null, 'family', null)", [
        call,
        anna,
      ]);
    }),
  ).rejects.toMatchObject({ code: "42501", message: "the relation change is not allowed" });
});

it("a relation across two sites never widens access", async () => {
  const beforeAnna = await view(giulia, anna, "Paolo Bianchi");
  const beforePaolo = await view(luca, paolo, "Anna");
  const hidden = { canAdd: true, relations: [], candidates: [], moreCandidates: false, next: null };
  expect(beforeAnna).toEqual(hidden);
  expect(beforePaolo).toEqual(hidden);
  await change(owner, anna, paolo, null, "family");
  expect(
    (await view(owner, anna))?.relations.map(({ id, name, type }) => [id, name, type]),
  ).toEqual([[paolo, "Paolo Bianchi", "family"]]);
  expect(
    (await view(owner, paolo))?.relations.map(({ id, name, type }) => [id, name, type]),
  ).toEqual([[anna, "Anna Bianchi", "family"]]);
  expect(await view(giulia, anna, "Paolo Bianchi")).toEqual(beforeAnna);
  expect(await view(luca, paolo, "Anna")).toEqual(beforePaolo);
  expect(await view(giulia, paolo)).toBeNull();
  expect(await readContact(business, company, giulia, paolo)).toBeNull();

  const denied = new ActionDeniedError(CONTACT_RELATION_CHANGED_REF, "database");
  const saved = await revision(anna, paolo);
  for (const related of [paolo, randomUUID()]) {
    await expect(change(giulia, anna, related, null, "family")).rejects.toThrow(denied);
    await expect(change(giulia, anna, related, saved, "related")).rejects.toThrow(denied);
    await expect(change(giulia, anna, related, saved, null)).rejects.toThrow(denied);
  }
  await remove(anna, paolo);
});

it("indexes one fact under both readable endpoints and hides it when either endpoint is hidden", async () => {
  const first = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna",
    siteId: milano,
  });
  const second = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo",
    siteId: torino,
  });
  await change(owner, first, second, null, "family");
  const id = await revision(first, second);
  const history = (viewer: WebActor, contact: string) =>
    asPerson(viewer, (client) =>
      client.query(
        "select fact_id, target_id, related_id, body from weft.contact_relation_history_for($1)",
        [contact],
      ),
    );
  const body = { previous: [second, id, null, null, "family", null] };
  expect((await history(owner, first)).rows).toEqual([
    { fact_id: id, target_id: first, related_id: second, body },
  ]);
  expect((await history(owner, second)).rows).toEqual([
    { fact_id: id, target_id: first, related_id: first, body },
  ]);
  expect((await history(giulia, first)).rows).toEqual([]);
  expect((await history(luca, second)).rows).toEqual([]);
});

it("audits reversible changes and refuses stale relation identities", async () => {
  const other = await createContact(business, company, giulia, {
    kind: "person",
    name: "Paolo Esempio",
    siteId: milano,
  });
  const first = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Esempio",
    siteId: milano,
  });
  await change(giulia, first, other, null, "family");
  const original = await revision(first, other);
  await change(giulia, first, other, original, null);
  const inverse = async (changed: string) => {
    const { rows } = await admin.query<{
      body: { previous: [string, string, string | null, "outgoing" | "incoming" | null] };
    }>("select body from weft.audit_content where fact_id = $1", [changed]);
    const body = rows[0]?.body;
    if (body === undefined) throw new Error("the inverse is missing");
    await change(giulia, first, ...(body.previous.slice(0, 4) as typeof body.previous));
  };
  const removed = await admin.query<{ revision: string }>(
    "select revision from weft.contact_relations where first_id = least($1::uuid, $2::uuid) and second_id = greatest($1, $2)",
    [first, other],
  );
  const deleted = removed.rows[0]?.revision;
  if (deleted === undefined) throw new Error("the removal revision is missing");
  await inverse(deleted);
  const restored = await revision(first, other);
  expect(restored).not.toBe(original);
  await expect(inverse(original)).rejects.toBeInstanceOf(ActionDeniedError);
  await expect(inverse(deleted)).rejects.toBeInstanceOf(ActionDeniedError);
  await change(giulia, first, other, restored, "related");
  await inverse(await revision(first, other));
  expect((await view(giulia, first))?.relations.map(({ type }) => type)).toEqual(["family"]);
  await remove(first, other);
});

it("masks a related name and requires a write grant even when both names are readable", async () => {
  const role = randomUUID();
  await admin.query("insert into weft.roles (company_id, id, name) values ($1, $2, $3)", [
    company,
    role,
    "Lettura di prova",
  ]);
  await admin.query(
    `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
     values ($1, $2, 'contact', 'read', '{address}', 'all')`,
    [company, role],
  );
  await setPersonRoles(business, company, owner, giulia.id, [salesRole, role]);
  await change(owner, anna, paolo, null, "family");
  try {
    expect(
      (await view(giulia, anna))?.relations.map(({ id, name, type, types }) => ({
        id,
        name,
        type,
        types,
      })),
    ).toEqual([{ id: paolo, name: null, type: "family", types: [] }]);
    await admin.query("update weft.role_grants set fields = '{name,address}' where role_id = $1", [
      role,
    ]);
    expect(
      (await view(giulia, anna))?.relations.map(({ id, name, type, types }) => ({
        id,
        name,
        type,
        types,
      })),
    ).toEqual([{ id: paolo, name: "Paolo Bianchi", type: "family", types: [] }]);
    await expect(
      change(giulia, anna, paolo, await revision(anna, paolo), "related"),
    ).rejects.toMatchObject({
      name: "ActionDeniedError",
      reason: "database",
    });
  } finally {
    await remove(anna, paolo);
    await setPersonRoles(business, company, owner, giulia.id, [salesRole]);
  }
});

it("applies the registered type rule and keeps writes behind the business functions", async () => {
  const shop = await createContact(business, company, giulia, {
    kind: "company",
    name: "Bottega Esempio",
    siteId: milano,
  });
  expect((await view(giulia, anna, "Bottega"))?.candidates).toEqual([
    {
      id: shop,
      name: "Bottega Esempio",
      siteName: "Milano",
      types: [{ key: "related", directed: false }],
    },
  ]);
  await expect(change(giulia, anna, shop, null, "family")).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  await change(giulia, anna, shop, null, "related");
  try {
    await admin.query(
      "insert into weft_meta.contact_relation_types values ('test_guardian', true, true)",
    );
    expect((await view(owner, anna, "Paolo Bianchi"))?.candidates).toEqual([
      {
        id: paolo,
        name: "Paolo Bianchi",
        siteName: "Torino",
        types: [
          { key: "family", directed: false },
          { key: "related", directed: false },
          { key: "test_guardian", directed: true },
        ],
      },
    ]);
    await expect(
      change(giulia, anna, shop, await revision(anna, shop), "test_guardian", "outgoing"),
    ).rejects.toBeInstanceOf(ActionDeniedError);
    await change(owner, anna, paolo, null, "test_guardian", "outgoing");
    try {
      expect((await view(owner, anna))?.relations.find(({ id }) => id === paolo)?.direction).toBe(
        "outgoing",
      );
      expect((await view(owner, paolo))?.relations.find(({ id }) => id === anna)?.direction).toBe(
        "incoming",
      );
    } finally {
      await remove(anna, paolo);
    }
  } finally {
    await admin.query("delete from weft_meta.contact_relation_types where key = 'test_guardian'");
    await remove(anna, shop);
  }

  await expect(business.query("select * from weft.contact_relations")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    runtime.query("select weft.contact_relations_for($1, '', null)", [anna]),
  ).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    withCompany(business, company, async (client) => {
      await client.query("select weft.prove_session($1)", [giulia.credential.session]);
      await client.query("select weft.contact_relation_set($1, $2, $3, null, 'related', null)", [
        randomUUID(),
        anna,
        shop,
      ]);
    }),
  ).rejects.toMatchObject({ code: "42501" });
});

it("denies a relation change if the session is revoked while it waits for the team lock", async () => {
  const session = await actor(owner.id);
  const blocker = await database.connect("admin");
  let write: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    write = change(session, anna, paolo, null, "family").catch((error: unknown) => error);
    await expect
      .poll(async () => {
        const { rows } = await admin.query<{ waiting: boolean }>(
          `select exists (
           select from pg_catalog.pg_stat_activity
            where datname = current_database() and wait_event = 'advisory'
              and query = 'select weft.contact_relation_set($1, $2, $3, $4, $5, $6) as previous'
         ) as waiting`,
        );
        return rows[0]?.waiting;
      })
      .toBe(true);
    await admin.query("delete from weft_auth.sessions where token = $1", [
      session.credential.session,
    ]);
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    const result = await write;
    expect(result).toBeInstanceOf(ActionDeniedError);
    expect(result).toMatchObject({ reason: "database" });
  }
  expect((await view(owner, anna))?.relations).toEqual([]);
});
