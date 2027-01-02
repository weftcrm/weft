// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkManifestJson } from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { afterEach, expect, it, vi } from "vitest";
import {
  createPrivatePluginPackage,
  encodePrivateTrustConfig,
  parsePrivateTrustConfig,
} from "../src/plugin-integrity/private.ts";
import { sha256, writeArtefact } from "../src/plugin-runner/artefact-store.ts";
import { runnerFingerprint, TARGET_REPORT } from "../src/plugin-runner/gate.ts";
import { startTargetPluginRunner } from "../src/plugin-runner/index.ts";
import { TARGET_KEY } from "../src/plugin-runner/report-key.ts";
import { REPORT_PROBES } from "../src/plugin-runner/report-probes.ts";
import {
  TARGET_BASE,
  TARGET_DEADLINES,
  TARGET_LIMITS,
} from "../src/plugin-runner/target-profile.ts";
import { publicConfig, signReport } from "./barrier/sign-report.ts";

const runnerState = vi.hoisted(() => ({
  executed: 0,
  lastDigest: "",
}));

vi.mock("../src/plugin-runner/supervisor.ts", () => ({
  startEngineeringSupervisor: () => {
    throw new Error("engineering supervisor is unused");
  },
  startTargetSupervisor: async () => ({
    async run(work: {
      digest: string;
      token: string;
      result?: (value: unknown) => void;
      start: (emit: (input: unknown) => void, signal: AbortSignal) => Promise<void>;
    }) {
      runnerState.executed++;
      runnerState.lastDigest = work.digest;
      await work.start((input) => work.result?.(input), AbortSignal.timeout(5_000));
      return "complete";
    },
    async close() {
      return undefined;
    },
  }),
}));

const tempDirs: string[] = [];

afterEach(async () => {
  runnerState.executed = 0;
  runnerState.lastDigest = "";
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createReadyBarrierRoot() {
  const root = await mkdtemp(join(tmpdir(), "weft-private-runner-root-"));
  tempDirs.push(root);
  const barrierKey = generateKeyPairSync("ed25519").privateKey;
  for (const entry of [
    "deploy/test-server/plugin-barrier.sh",
    "deploy/test-server/compose.plugins.yaml",
    "deploy/test-server/install-plugin-launcher.sh",
    "deploy/test-server/weft-plugin-launcher-run.sh",
    "deploy/test-server/weft-plugin-launcher.service",
    "deploy/test-server/install.sh",
    "packages/core/migrations/0035_plugin_context.sql",
    "packages/core/migrations/0036_plugin_runner.sql",
    "packages/core/migrations/0037_plugin_integrity.sql",
    "packages/core/migrations/0065_plugin_assistant_read.sql",
    "packages/core/migrations/0066_plugin_mcp_tools.sql",
    "packages/core/migrations/0069_plugin_actions.sql",
    "packages/core/migrations/0073_private_plugin_packages.sql",
    "packages/core/migrations/0074_team_import.sql",
    "packages/core/migrations/0075_activity_outcomes.sql",
    "packages/core/migrations/0076_plugin_upgrade.sql",
    "packages/core/migrations/0077_private_assets.sql",
    "packages/core/migrations/0080_active_customers.sql",
    "packages/core/migrations/0081_company_records.sql",
    "packages/core/migrations/0082_line_extensions.sql",
    "packages/core/migrations/0083_inbox.sql",
    "packages/core/src/plugin-integrity/upgrade.ts",
    "packages/core/migrations/0078_connectors.sql",
    "packages/core/src/connectors/accounts.ts",
    "packages/core/src/connectors/vault.ts",
    "packages/core/src/connectors/dispatch.ts",
    "packages/core/migrations/0079_plugin_reads.sql",
    "packages/core/src/connectors/inbound.ts",
    "packages/core/src/connectors/effects.ts",
    "packages/core/src/connectors/responses.ts",
    "packages/core/src/connectors/meta-webhook.ts",
    "packages/core/migrations/0084_plugin_reviews.sql",
    "packages/core/migrations/0085_consent_links.sql",
    "packages/core/migrations/0086_plugin_numbers.sql",
    "packages/core/migrations/0087_import_dates.sql",
    "packages/core/migrations/0088_payments.sql",
    "packages/core/migrations/0089_after_sales.sql",
    "packages/core/migrations/0090_conversations.sql",
    "packages/core/migrations/0091_asset_import.sql",
    "packages/core/migrations/0092_conversation_sequences.sql",
    "packages/core/migrations/0093_company_scope.sql",
    "packages/core/migrations/0094_sequence_temporal_triggers.sql",
    "packages/core/migrations/0095_number_reservation.sql",
    "packages/core/migrations/0096_sequence_filters.sql",
    "packages/core/migrations/0097_subject_sites.sql",
    "packages/core/migrations/0098_ai_budget.sql",
    "packages/core/migrations/0099_conversation_attachments.sql",
    "packages/core/migrations/0100_model_viewer_assets.sql",
    "packages/core/migrations/0101_company_record_access.sql",
    "packages/core/migrations/0102_conversation_mail.sql",
    "packages/core/migrations/0103_personal_accounts.sql",
    "packages/core/migrations/0104_ai_provider_consent.sql",
    "packages/core/migrations/0105_connector_responses.sql",
    "packages/core/migrations/0106_google_calendar.sql",
    "packages/core/migrations/0107_person_rights.sql",
    "packages/core/migrations/0108_ai_provider_events.sql",
    "packages/core/migrations/0109_consent_requests.sql",
    "packages/core/migrations/0110_meta_leads.sql",
    "packages/core/migrations/0111_knowledge.sql",
    "packages/core/migrations/0112_whatsapp.sql",
    "packages/core/migrations/0113_record_assistant.sql",
    "packages/core/migrations/0114_internal_history.sql",
    "packages/core/migrations/0115_plugin_flows.sql",
    "packages/core/migrations/0116_sms.sql",
    "packages/core/migrations/0117_direct_ai.sql",
    "packages/core/migrations/0118_web_lines.sql",
    "packages/core/migrations/0119_consent_history_closed.sql",
    "packages/core/migrations/0120_record_ai_destinations.sql",
    "packages/core/migrations/0121_flow_structure.sql",
    "packages/core/migrations/0122_quote_signature.sql",
    "packages/core/migrations/0123_quote_letters.sql",
    "packages/core/migrations/0124_purpose_erasure.sql",
    "packages/core/migrations/0125_plugin_documents.sql",
    "packages/core/migrations/0126_original_owner.sql",
    "packages/core/migrations/0127_web_reminders.sql",
    "packages/core/migrations/0128_record_permission.sql",
    "packages/core/migrations/0129_technical_holder.sql",
    "packages/core/migrations/0130_checked_lines.sql",
    "packages/core/migrations/0131_interactive_operations.sql",
    "packages/core/migrations/0132_larger_card.sql",
    "packages/core/migrations/0133_record_series.sql",
    "packages/core/migrations/0134_sheet_access.sql",
    "packages/core/migrations/0135_interactive_person.sql",
    "packages/core/migrations/0137_linked_records.sql",
    "packages/core/migrations/0138_quote_proposal.sql",
    "packages/core/migrations/0139_settings_import.sql",
    "packages/core/migrations/0141_older_plugin_entries.sql",
    "packages/core/migrations/0142_merged_contacts.sql",
    "packages/core/migrations/0143_personal_documents.sql",
    "packages/core/migrations/0144_contact_handover.sql",
    "packages/core/migrations/0145_personal_document_links.sql",
    "packages/core/migrations/0146_contact_take.sql",
    "packages/core/migrations/0147_rights_people.sql",
    "packages/core/migrations/0148_person_erasure.sql",
    "packages/core/migrations/0149_person_export.sql",
    "packages/core/migrations/0151_contact_handover_group.sql",
    "packages/core/migrations/0152_proposal_key.sql",
    "packages/core/migrations/0153_production_parts.sql",
    "packages/core/migrations/0154_change_appointment.sql",
    "packages/core/migrations/0155_shop_agenda.sql",
    "packages/core/migrations/0156_opening_hours.sql",
    "packages/core/migrations/0157_conversation_queue.sql",
    "packages/core/migrations/0158_conversation_start.sql",
    "packages/core/migrations/0159_contact_details.sql",
    "packages/core/migrations/0160_collect_imported.sql",
    "packages/core/migrations/0161_receivables.sql",
    "packages/core/migrations/0162_site_key.sql",
    "packages/core/migrations/0163_plugin_cards.sql",
    "packages/core/migrations/0164_address_suggestions.sql",
    "packages/core/migrations/0165_site_booking.sql",
    "packages/core/migrations/0166_order_sheets.sql",
    "packages/core/migrations/0167_supplier_sheets.sql",
    "packages/core/migrations/0168_line_price.sql",
    "packages/core/migrations/0169_quote_discounts.sql",
    "packages/core/migrations/0170_whatsapp_and_contact_mail.sql",
    "packages/core/migrations/0171_plugin_start_order.sql",
    "packages/core/migrations/0172_contact_and_sales.sql",
    "packages/core/migrations/0173_unrecorded_author.sql",
    "packages/core/migrations/0174_order_cancellation.sql",
    "packages/core/migrations/0175_unrecorded_sales.sql",
    "packages/core/migrations/0176_tax_included_regime.sql",
    "packages/core/migrations/0177_balance_to_verify.sql",
    "packages/core/migrations/0178_unrecorded_original.sql",
    "packages/core/migrations/0179_sales_originals.sql",
    "packages/core/migrations/0180_named_signer.sql",
    "packages/core/migrations/0181_price_surcharges.sql",
    "packages/core/migrations/0182_quote_email.sql",
    "packages/core/migrations/0183_imported_order_cancellation.sql",
    "packages/core/migrations/0184_free_line_and_calendar.sql",
    "packages/core/migrations/0185_order_delivery.sql",
    "packages/core/migrations/0186_sales_erasure_hold.sql",
    "packages/core/migrations/0187_sales_erasure_recovery.sql",
    "packages/core/migrations/0188_replay_merge_chain.sql",
    "packages/core/migrations/0189_open_rights.sql",
    "packages/core/migrations/0190_contact_status_counts.sql",
    "packages/core/migrations/0191_long_sale_terms.sql",
    "packages/core/migrations/0192_erased_contact_reads.sql",
    "packages/core/migrations/0193_contact_field_preview.sql",
    "packages/core/migrations/0194_quote_privacy.sql",
    "packages/core/migrations/0195_latest_reprint.sql",
    "packages/core/migrations/0196_conversation_checks.sql",
    "packages/core/migrations/0197_erased_page_checks.sql",
    "packages/core/migrations/0198_contact_field_values.sql",
    "packages/core/migrations/0199_erased_import_digests.sql",
    "packages/core/migrations/0200_record_type_drafts.sql",
    "packages/core/migrations/0201_quote_editions.sql",
    "packages/core/migrations/0202_paper_review.sql",
    "packages/core/migrations/0203_payment_reversals.sql",
    "packages/core/migrations/0204_record_forms.sql",
    "packages/core/migrations/0205_automation_revisions.sql",
    "packages/core/migrations/0206_automation_catalog.sql",
    "packages/core/migrations/0207_automation_tasks.sql",
    "packages/core/migrations/0208_automation_effects.sql",
    "packages/core/migrations/0209_record_automations.sql",
    "packages/core/migrations/0210_contact_reports.sql",
    "packages/core/migrations/0211_sequence_responsibility.sql",
    "packages/core/migrations/0212_automation_service.sql",
    "packages/core/migrations/0213_automation_recovery.sql",
    "packages/core/migrations/0214_automation_composer.sql",
    "packages/core/src/plugin-context.ts",
    "packages/core/src/plugin-integrity/index.ts",
    "packages/core/src/plugin-integrity/private.ts",
    "packages/core/src/plugins.ts",
    "packages/core/src/plugin-runner/assistant-read.ts",
    "packages/core/src/plugin-runner/assistant-write.ts",
    "packages/core/src/plugin-runner/mcp-tools.ts",
    "packages/core/src/grants.ts",
    "packages/core/src/tools/mcp-name.ts",
    "packages/mcp/src/protocol.ts",
    "packages/mcp/src/server.ts",
    "packages/mcp/src/writes.ts",
    "packages/core/src/core-actions.ts",
    "packages/core/src/confirmations.ts",
    "plugins/vendite/release/manifest.json",
    "plugins/vendite/release/plugin.mjs",
    "packages/core/test/barrier/run.ts",
    "packages/plugin-manifest/src/index.ts",
    "packages/plugin-sdk/src/index.ts",
    "pnpm-lock.yaml",
  ]) {
    await mkdir(dirname(join(root, entry)), { recursive: true });
    await writeFile(join(root, entry), "fixture\n");
  }
  await mkdir(dirname(join(root, TARGET_REPORT)), { recursive: true });
  await writeFile(join(root, TARGET_KEY), publicConfig(barrierKey));
  const report = {
    schema: 1 as const,
    environment: "target" as const,
    commit: "a".repeat(40),
    fingerprint: await runnerFingerprint(root),
    host: {
      os: "Ubuntu 26.04 LTS",
      kernel: "7.0.0",
      arch: "x64",
      docker: "29.0.0",
      compose: "5.0.0",
      cgroup: "v2 systemd",
      controllers: "cpu memory pids",
      apparmor: "enabled",
      seccomp: "builtin",
      noNewPrivileges: "daemon default",
      yama: "1",
      unprivilegedUserns: "1",
      node: "24.0.0",
    },
    runtimeBase: TARGET_BASE,
    image: `sha256:${"b".repeat(64)}`,
    brokerUid: 61000,
    limits: TARGET_LIMITS,
    deadlines: TARGET_DEADLINES,
    status: "passed" as const,
    failed_check: null,
    results: {
      ...Object.fromEntries(REPORT_PROBES.map((probe) => [probe, "verified"])),
      wall_deadline: "wall_timeout",
      aggregate_memory: "oom_kill",
      aggregate_pids: "limit_hit",
      aggregate_cpu: "throttled",
      broker_network: "isolated",
      core_death: "lease_recovered_empty_cgroup",
      settings_deviations: "verified",
    },
  };
  await writeFile(join(root, TARGET_REPORT), signReport(report, barrierKey));
  return root;
}

it("runs a verified private code plugin on target with empty artefacts and refuses digest mismatch", async () => {
  const company = randomUUID();
  const pluginId = "com.example.bottega.runner";
  const releaseRoot = await createReadyBarrierRoot();
  const store = await mkdtemp(join(tmpdir(), "weft-private-runner-store-"));
  tempDirs.push(store);

  const publisherKeys = generateKeyPairSync("ed25519");
  const reviewerKeys = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewerKeys.publicKey,
      publishers: { bottega: [publisherKeys.publicKey] },
    }),
  );

  const manifestObj = {
    ...saluti,
    id: pluginId,
    version: "1.0.0",
    publisher: "bottega",
  };
  const code = "export function handle() { return { ok: true }; }\n";
  const codeDigest = sha256(code);
  await writeArtefact(store, codeDigest, Buffer.from(code, "utf8"), releaseRoot);

  const manifestText = JSON.stringify(manifestObj);
  const checkedManifest = checkManifestJson(manifestText);
  if (!checkedManifest.ok) throw new Error("expected valid manifest");
  const canonicalManifest = JSON.parse(JSON.stringify(checkedManifest.manifest));

  const pkg = createPrivatePluginPackage({
    companyId: company,
    files: { "manifest.json": manifestText, "plugin.mjs": code },
    publisherPrivateKey: publisherKeys.privateKey,
    reviewerPrivateKey: reviewerKeys.privateKey,
  });

  const liveRow = {
    manifest: canonicalManifest,
    verified_manifest: canonicalManifest,
    manifest_text: manifestText,
    digests: pkg.digests,
    revision: randomUUID(),
    publisher_key: pkg.publisherSignature.key,
    package_digest: pkg.packageDigest,
    code_digest: codeDigest,
    review_mode: "automatic",
    approval: pkg.approval,
  };

  const fakePool = {
    connect: async () => ({
      on: () => undefined,
      removeListener: () => undefined,
      release: () => undefined,
      async query(sql: string, args?: readonly unknown[]) {
        if (sql.includes("current_setting")) return { rows: [{ company: "" }], command: "SELECT" };
        if (sql === "begin") return { rows: [], command: "BEGIN" };
        if (sql === "commit") return { rows: [], command: "COMMIT" };
        if (sql === "rollback") return { rows: [], command: "ROLLBACK" };
        if (sql.includes("set_config"))
          return { rows: [{ company: args?.[1] ?? "" }], command: "SELECT" };
        if (sql.includes("statement_timeout")) return { rows: [], command: "SET" };
        if (sql.includes("pg_locks")) return { rows: [{ n: 0 }], command: "SELECT" };
        if (
          (sql.includes("count(*)") || sql.includes("select exists")) &&
          sql.includes("plugin_private_live")
        ) {
          return { rows: [{ result: true }], command: "SELECT" };
        }
        if (sql.includes("plugin_private_live")) {
          return { rows: [liveRow], command: "SELECT" };
        }
        throw new Error(`unexpected sql: ${sql}`);
      },
    }),
  };

  // 1. Target runner with empty `artefacts: {}` resolves and runs the live verified private plugin.
  const targetRunner = await startTargetPluginRunner(
    {
      releaseRoot,
      artefactStore: store,
      artefacts: {},
      privateOptions: { trust },
    },
    { business: fakePool as never, jobs: fakePool as never },
  );
  try {
    const outcome = await targetRunner.runDeclaredAction(company, pluginId, "bottega.ping@1");
    expect(outcome).toBe("invalid");
    expect(runnerState.executed).toBe(1);
    expect(runnerState.lastDigest).toBe(codeDigest);
    const result = vi.fn();
    const context = { phase: "calculate", line: { id: randomUUID() } };
    const values = { amount: 12.5 };
    expect(
      await targetRunner.runDeclaredAction(
        company,
        pluginId,
        "saluti.greeting.preview@1",
        { kind: "user", id: randomUUID(), credential: { kind: "web", session: "fixture" } },
        { packageDigest: pkg.packageDigest, values, interaction: { context, result } },
      ),
    ).toBe("complete");
    expect(result).toHaveBeenCalledWith({
      operation: "saluti.greeting.preview@1",
      context,
      values,
    });
    expect(runnerState.executed).toBe(2);
  } finally {
    await targetRunner.close();
  }

  // 2. Runner configured with a mismatched digest refuses to execute before supervisor.run.
  runnerState.executed = 0;
  const mismatchedRunner = await startTargetPluginRunner(
    {
      releaseRoot,
      artefactStore: store,
      artefacts: {
        [pluginId]: { publisher: "bottega", version: "1.0.0", digest: "f".repeat(64) },
      },
      privateOptions: { trust },
    },
    { business: fakePool as never, jobs: fakePool as never },
  );
  try {
    const outcome = await mismatchedRunner.runDeclaredAction(company, pluginId, "bottega.ping@1");
    expect(outcome).toBe("integrity_mismatch");
    expect(runnerState.executed).toBe(0);
  } finally {
    await mismatchedRunner.close();
  }

  // 3. Stale barrier report prevents execution on load.
  await writeFile(join(releaseRoot, "packages/core/src/plugins.ts"), "modified\n");
  const staleRunner = await startTargetPluginRunner(
    {
      releaseRoot,
      artefactStore: store,
      artefacts: {},
      privateOptions: { trust },
    },
    { business: fakePool as never, jobs: fakePool as never },
  );
  try {
    const outcome = await staleRunner.runDeclaredAction(company, pluginId, "bottega.ping@1");
    expect(outcome).toBe("barrier_report_stale");
    expect(runnerState.executed).toBe(0);
  } finally {
    await staleRunner.close();
  }
});
