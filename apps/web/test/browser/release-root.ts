// SPDX-License-Identifier: AGPL-3.0-only
// A release root of its own for one app process. It holds the files the runner
// fingerprint reads, a public key made for this run and a passing target
// report signed with that key. An app process started in its apps/web folder
// reads its barrier from here, so the test never depends on the repository's
// signed report. The private key stays in this process's memory.
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type BarrierReport,
  encodeEnvelope,
  reportBytes,
  runnerFingerprint,
  TARGET_REPORT,
} from "@weft/core/plugin-barrier";
import {
  digest,
  keyFingerprint,
  publicDer,
  TARGET_KEY,
} from "../../../../packages/core/src/plugin-runner/report-key.ts";
import { REPORT_PROBES } from "../../../../packages/core/src/plugin-runner/report-probes.ts";
import {
  TARGET_BASE,
  TARGET_DEADLINES,
  TARGET_LIMITS,
} from "../../../../packages/core/src/plugin-runner/target-profile.ts";

/** What runnerFingerprint reads. A missing one makes it throw, so the list cannot drift. */
const FINGERPRINTED = [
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
  "packages/core/migrations/0078_connectors.sql",
  "packages/core/src/connectors/accounts.ts",
  "packages/core/src/connectors/vault.ts",
  "packages/core/src/connectors/dispatch.ts",
  "packages/core/migrations/0079_plugin_reads.sql",
  "packages/core/migrations/0080_active_customers.sql",
  "packages/core/migrations/0081_company_records.sql",
  "packages/core/migrations/0082_line_extensions.sql",
  "packages/core/migrations/0083_inbox.sql",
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
  "packages/core/src/grants.ts",
  "packages/core/src/tools/mcp-name.ts",
  "packages/mcp/src/protocol.ts",
  "packages/mcp/src/server.ts",
  "packages/mcp/src/writes.ts",
  "packages/core/src/core-actions.ts",
  "packages/core/src/confirmations.ts",
  "plugins/vendite/release/manifest.json",
  "plugins/vendite/release/plugin.mjs",
  "packages/core/src/plugin-context.ts",
  "packages/core/src/plugin-integrity",
  "packages/core/src/plugins.ts",
  "packages/core/src/plugin-runner",
  "packages/core/src/version.ts",
  "packages/core/test/barrier",
  "packages/plugin-manifest/src",
  "packages/plugin-sdk/src",
  "pnpm-lock.yaml",
];

export interface ReleaseRoot {
  /** The folder an app process starts in, so repositoryRoot() finds this root. */
  readonly web: string;
  /** Changes a fingerprinted file: from now on the report is stale. */
  stale(): Promise<void>;
  remove(): Promise<void>;
}

export async function releaseRoot(source?: string): Promise<ReleaseRoot> {
  const root = await mkdtemp(join(tmpdir(), "weft-release-"));
  for (const path of FINGERPRINTED) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    // The disposable installation has the actual runner in its image.
    if (source) await cp(join(source, path), join(root, path), { recursive: true });
    else await writeFile(join(root, path), "fixture\n");
  }
  if (source && (await runnerFingerprint(root)) !== (await runnerFingerprint(source))) {
    await rm(root, { recursive: true, force: true });
    throw new Error("The installation fixture differs from the runner source");
  }
  const web = join(root, "apps/web");
  await mkdir(web, { recursive: true });
  const { privateKey } = generateKeyPairSync("ed25519");
  const publicKey = createPublicKey(privateKey);
  await mkdir(dirname(join(root, TARGET_KEY)), { recursive: true });
  await writeFile(
    join(root, TARGET_KEY),
    `${JSON.stringify({ active: publicDer(publicKey).toString("base64"), retired: [] }, null, 2)}\n`,
  );
  const fingerprint = await runnerFingerprint(root);
  if (source && fingerprint !== (await runnerFingerprint(source))) {
    await rm(root, { recursive: true, force: true });
    throw new Error("The release fixture does not match the installed runner inputs");
  }
  const report: BarrierReport = {
    schema: 1,
    environment: "target",
    commit: "a".repeat(40),
    fingerprint,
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
    status: "passed",
    failed_check: null,
    results: {
      ...Object.fromEntries(REPORT_PROBES.map((probe) => [probe, "recorded"])),
      wall_deadline: "wall_timeout",
      aggregate_memory: "oom_kill",
      aggregate_pids: "limit_hit",
      aggregate_cpu: "throttled",
      broker_network: "isolated",
      core_death: "lease_recovered_empty_cgroup",
      settings_deviations: "verified",
    },
  };
  const bytes = reportBytes(report);
  await writeFile(
    join(root, TARGET_REPORT),
    encodeEnvelope(
      report,
      digest(bytes),
      keyFingerprint(publicKey),
      sign(null, bytes, privateKey).toString("base64"),
    ),
  );
  return {
    web,
    stale: () => appendFile(join(root, "packages/core/src/plugins.ts"), "changed\n"),
    remove: () => rm(root, { recursive: true, force: true }),
  };
}
