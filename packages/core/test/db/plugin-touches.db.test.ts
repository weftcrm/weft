// SPDX-License-Identifier: AGPL-3.0-only
// What an official card says it reads and writes, against the code of the database.
//
// Two bounds. Every table that the functions of the plugin name themselves is in the lists, and
// everything in the lists is a table that those functions reach, directly or through others.
// The test reads the text of the functions, so it cannot see a query built while it runs, the
// work of a trigger, or whether a line ever runs. It proves nothing for a private plugin.
import { readFile } from "node:fs/promises";
import { TOUCHED_DATA, type TouchedData } from "@weft/plugin-manifest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { listedOfficialPlugins } from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

/** The word for each table that holds data of a shop. */
const WORDS: Partial<Record<TouchedData, string>> = {
  contacts: "contacts contact_channels contact_relations",
  statuses: "contact_statuses contact_status_changes",
  activities: "activities",
  consents: "consent_receipts consent_requests consent_declarations consent_versions",
  refusals: "consent_refusals mail_oppositions wa_oppositions sms_oppositions",
  messages: "conversation_messages conversation_threads quote_email_sends sms_deliveries sms_codes",
  sequences: "conversation_sequences conversation_sequence_enrollments",
  attachments: "conversation_attachments private_assets files file_uploads",
  notifications: "notifications conversation_alerts",
  products: "products product_variants",
  prices: "prices price_lists price_surcharges",
  deals: "deals deal_moves deal_stages",
  quotes:
    "quotes quote_lines quote_line_facts quote_letters quote_prints quote_paper_editions quote_sheet_reviews quote_shares quote_signatures quote_signing_requests sales_revisions",
  orders: "order_revisions order_completions order_cancellations order_delivery",
  payments: "payment_events",
  after_sales: "after_sales",
  documents: "plugin_documents personal_documents",
  own: `address_settings address_calls address_months
    call_queue call_refresh calendar_accounts calendar_history calendar_revocations
    meta_apps meta_forms meta_requests meta_quarantine mailboxes connector_inbox
    wa_lines wa_keys wa_events wa_numbers web_reminder_sites web_reminder_numbers
    sms_settings sms_templates sms_webhook_nonces quote_share_settings quote_share_texts
    sales_print_settings quote_line_kinds quote_edition_profiles quote_edition_decisions
    conversation_templates conversation_wait_rules
    conversation_choices conversation_queues conversation_channels`,
};
/** What Weft itself keeps to know who may do something, and what was done. Not data of a plugin. */
const WEFT = `companies sites roles role_grants user_roles user_sites record_shares plugins plugin_jobs
  plugin_contexts plugin_event_contexts action_attempts team_effects session_proofs audit_facts
  record_subjects record_types record_type_versions records connector_keys asset_import_limits
  import_sessions import_records activity_completion_events file_byte_drops plugin_sheets
  tax_regime_documents tax_regime_checks tax_regime_selection document_series document_counters
  document_numbers`;
/** A consent asked in a sheet is a record of the plugin that asked it. */
const BOTH: Record<string, TouchedData> = { plugin_company_records: "consents" };

const words = new Map<string, TouchedData>(Object.entries(BOTH));
for (const [word, tables] of Object.entries(WORDS))
  for (const table of tables.split(/\s+/)) words.set(table, word as TouchedData);
const weft = new Set(WEFT.split(/\s+/));

/** The functions of each plugin: their names, and the checks that it is on. */
const CODE: Record<string, { named: RegExp; opens?: string }> = {
  "active-customers": {
    named: /^(calls_|call_|refresh_calls|invalidate_call)/,
    opens: "calls_enabled",
  },
  "after-sales": { named: /^after_/, opens: "after_access" },
  conversations: { named: /^conversations?_/, opens: "conversations_enabled" },
  email: { named: /^mail_/, opens: "mail_enabled" },
  "google-address": { named: /^address_/, opens: "address_key" },
  "google-calendar": { named: /^calendar_/, opens: "calendar_enabled" },
  meta: { named: /^meta_/, opens: "meta_enabled" },
  sms: { named: /^sms_/, opens: "sms_enabled" },
  vendite: {
    // A payment is recorded only while Sales is on.
    named:
      /^(sales|quotes?|orders?|deals?|products?|variants?|prices?|catalog|payment)_|_payment$|^receivables$/,
    opens: "sales_provider",
  },
  "whatsapp-business": { named: /^wa_/, opens: "wa_enabled" },
  "whatsapp-web": { named: /^(wa|web)_/, opens: "wa_active" },
};

let db: TestDatabase;
const bodies = new Map<string, string>();

beforeAll(async () => {
  db = await createTestDatabase();
  const admin = await db.connect("admin");
  // The form and the bookings of a website are part of Weft. Their functions share a prefix with
  // WhatsApp Web, and one of them the whole name.
  const { rows } = await admin.query<{ name: string; body: string }>(
    `select proname as name, string_agg(regexp_replace(prosrc,'--[^\\n]*','','g'),E'\\n') as body
         from pg_proc where pronamespace='weft'::regnamespace
         and not (proname ~ '^web_' and (prosrc ~ 'weft\\.web_(keys|requests|bookings)\\M'
           or proname in ('web_notice','web_managers','web_today'))) group by proname`,
  );
  for (const { name, body } of rows) bodies.set(name, body);
});
afterAll(() => db?.drop());

/** The tables that these functions read and write in their own text. */
function tables(names: Iterable<string>) {
  const reads = new Set<string>();
  const writes = new Set<string>();
  for (const name of names) {
    const rest = (bodies.get(name) ?? "").replace(
      /\b(?:insert\s+into|update|delete\s+from)\s+(?:only\s+)?weft\.([a-z_]+)/gi,
      (_, table: string) => {
        writes.add(table);
        return "";
      },
    );
    for (const [, table = ""] of rest.matchAll(
      /\b(?:from|join)\s+(?:only\s+)?weft\.([a-z_]+)\b(?!\s*\()/gi,
    ))
      reads.add(table);
  }
  return { reads, writes };
}

function reached(from: readonly string[]) {
  const seen = new Set<string>();
  const queue = [...from];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (seen.has(name)) continue;
    seen.add(name);
    for (const [, called = ""] of (bodies.get(name) ?? "").matchAll(/weft\.([a-z_]+)\s*\(/g))
      if (bodies.has(called)) queue.push(called);
  }
  return seen;
}

const said = (found: ReadonlySet<string>) =>
  new Set([...found].filter((table) => words.has(table)).map((table) => words.get(table)));

it.each(Object.entries(CODE))("%s says what its functions do", (folder, { named, opens }) => {
  const touches = listedOfficialPlugins().find((plugin) => plugin.folder === folder)?.touches;
  if (!touches) throw new Error("No lists");
  const own = [...bodies.keys()].filter((name) => named.test(name));
  expect(own.length).toBeGreaterThan(1);
  const gated = [...bodies].filter(([, body]) => body.includes(`weft.${opens}(`)).map(([n]) => n);
  expect(gated.length).toBeGreaterThan(0);

  const direct = tables(own);
  // A new table needs a word, or a reason to be no data of the shop.
  const unknown = [...direct.reads, ...direct.writes].filter((t) => !words.has(t) && !weft.has(t));
  expect(unknown.join(" ")).toBe("");
  const all = tables(reached([...own, ...gated]));
  for (const op of ["reads", "writes"] as const) {
    const listed = new Set<unknown>(touches[op]);
    expect(
      [...said(direct[op])].filter((word) => !listed.has(word)),
      `${op} not said`,
    ).toEqual([]);
    const possible = said(all[op]);
    expect(
      [...listed].filter((word) => !possible.has(word as TouchedData)),
      `${op} only said`,
    ).toEqual([]);
  }
});

it("has a word or a reason for every official plugin", async () => {
  // These have no function of their own: two are the providers of the assistant, two hold taxes.
  const outside = {
    orbio: ["assistant"],
    surplus: ["assistant"],
    "tax-it": [],
    "tax-sm": [],
    "tax-included": [],
  };
  for (const { folder, touches } of listedOfficialPlugins()) {
    if (Object.hasOwn(CODE, folder)) continue;
    if (folder === "saluti") {
      // The sample states its grants, which are the only rights that it has.
      expect(touches).toBeUndefined();
      const card = JSON.parse(
        await readFile(
          new URL("../../../../plugins/saluti/release/manifest.json", import.meta.url),
          "utf8",
        ),
      );
      expect(card.data.grants.length).toBeGreaterThan(0);
      continue;
    }
    expect(touches).toMatchObject({
      reads: outside[folder as keyof typeof outside],
      writes: [],
    });
  }
  expect(new Set(words.values()).size + 1).toBe(TOUCHED_DATA.length);
});
