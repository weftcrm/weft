// SPDX-License-Identifier: AGPL-3.0-only

import { execFile, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import type * as Files from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePrivateTrustConfig, readSignedApproval } from "../src/plugin-integrity/approval.ts";
import {
  type BarrierReport,
  encodeEnvelope,
  hostFactNames,
  MAX_REPORT_BYTES,
  openReport,
  reportBytes,
  reportSummary,
  requireTargetBarrier,
  runnerFingerprint,
  TARGET_REPORT,
  TARGET_SUMMARY,
  targetBarrierStatus,
} from "../src/plugin-runner/gate.ts";
import { checkTargetConfiguration } from "../src/plugin-runner/host.ts";
import { launcherRuntime } from "../src/plugin-runner/launcher-runtime.ts";
import { groupLimits } from "../src/plugin-runner/linux.ts";
import { digest, parseReportKeys, publicDer, TARGET_KEY } from "../src/plugin-runner/report-key.ts";
import { REPORT_PROBES } from "../src/plugin-runner/report-probes.ts";
import {
  TARGET_BASE,
  TARGET_DEADLINES,
  TARGET_LIMITS,
} from "../src/plugin-runner/target-profile.ts";
import { salesDiscoveryBarrier } from "../src/quote-gate.ts";
import * as repository from "../src/repository-root.ts";
import { checkAggregateMemory } from "./barrier/aggregate-memory.ts";
import { canaryEvidence } from "./barrier/canary-evidence.ts";
import { barrierLabelProblems } from "./barrier/failure-label.ts";
import {
  allowedDocker,
  bridgeClient,
  containerAddress,
  listenerInspect,
  listenerRemove,
  listenerRun,
} from "./barrier/native-controls.ts";
import { commandFailure, publicFailure } from "./barrier/public-failure.ts";
import { publicConfig, signReport } from "./barrier/sign-report.ts";
import { createTestSigners, readTestSigners, testApproval } from "./barrier/test-approval.ts";

let key: KeyObject;
const sealReport = (evidence: BarrierReport) => signReport(evidence, key);
const runner = "packages/core/src/plugin-runner/broker.ts";
let root: string;
let report: BarrierReport;
let path: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "weft-target-report-"));
  path = join(root, TARGET_REPORT);
  key = generateKeyPairSync("ed25519").privateKey;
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
    "packages/core/src/plugin-context.ts",
    "packages/core/src/plugin-integrity/index.ts",
    "packages/core/src/plugins.ts",
    "packages/core/src/plugin-runner/managed.ts",
    "packages/core/src/version.ts",
    "packages/core/src/plugin-runner/assistant-read.ts",
    "packages/core/src/plugin-runner/assistant-write.ts",
    "packages/core/src/plugin-runner/mcp-tools.ts",
    "packages/core/migrations/0066_plugin_mcp_tools.sql",
    "packages/core/migrations/0074_team_import.sql",
    "packages/core/migrations/0077_private_assets.sql",
    "packages/core/migrations/0078_connectors.sql",
    "packages/core/src/connectors/accounts.ts",
    "packages/core/src/connectors/vault.ts",
    "packages/core/src/connectors/dispatch.ts",
    "packages/core/migrations/0079_plugin_reads.sql",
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
    "packages/core/migrations/0065_plugin_assistant_read.sql",
    runner,
    "packages/core/test/barrier/run.ts",
    "packages/plugin-manifest/src/index.ts",
    "packages/plugin-sdk/src/index.ts",
    "pnpm-lock.yaml",
  ]) {
    await mkdir(dirname(join(root, entry)), { recursive: true });
    await writeFile(join(root, entry), "fixture\n");
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(join(root, TARGET_KEY), publicConfig(key));
  report = {
    schema: 1,
    environment: "target",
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
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("installs on servers with the pnpm version that package.json pins", async () => {
  const repository = new URL("../../../", import.meta.url);
  const read = (file: string) => readFile(new URL(file, repository), "utf8");
  const { packageManager } = JSON.parse(await read("package.json"));
  expect(packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
  for (const file of ["deploy/test-server/Dockerfile", "deploy/test-server/plugin-barrier.sh"])
    expect((await read(file)).match(/pnpm@[^\s"']+/g), file).toEqual([packageManager]);
});

it("opens the target gate with the measured image and limits", async () => {
  await writeFile(path, sealReport(report));
  await expect(requireTargetBarrier(root)).resolves.toMatchObject({
    image: report.image,
    limits: report.limits,
    brokerUid: 61000,
    deadlines: TARGET_DEADLINES,
  });
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_ready");
});

it("keeps coded plugins off with a missing target report", async () => {
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_missing");
});

it("keeps coded plugins off with a failing target report", async () => {
  await writeFile(
    path,
    sealReport({ ...report, status: "failed", failed_check: "network", limits: null }),
  );
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_failed");
});

it("keeps coded plugins off after a runner source change", async () => {
  await writeFile(path, sealReport(report));
  await writeFile(join(root, runner), "changed runner\n");
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_stale");
});

// Each entry measures every file again, so the time grows with each migration.
it("invalidates the barrier when the assistant projection changes", async () => {
  await writeFile(path, sealReport(report));
  for (const entry of [
    "packages/core/src/version.ts",
    "packages/core/migrations/0065_plugin_assistant_read.sql",
    "packages/core/migrations/0066_plugin_mcp_tools.sql",
    "packages/core/migrations/0074_team_import.sql",
    "packages/core/migrations/0077_private_assets.sql",
    "packages/core/migrations/0078_connectors.sql",
    "packages/core/src/connectors/accounts.ts",
    "packages/core/src/connectors/vault.ts",
    "packages/core/src/connectors/dispatch.ts",
    "packages/core/migrations/0079_plugin_reads.sql",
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
    "packages/core/src/tools/mcp-name.ts",
    "packages/mcp/src/protocol.ts",
    "plugins/vendite/release/plugin.mjs",
  ]) {
    await writeFile(join(root, entry), "changed");
    await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_stale");
    await writeFile(join(root, entry), "fixture\n");
  }
}, 30_000);

it("detects a hand-edited target report", async () => {
  await writeFile(path, sealReport(report).replace("wall_timeout", "stopped"));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
});

it("refuses a passing CI report and unmeasured target settings", async () => {
  await writeFile(path, sealReport({ ...report, environment: "ci" }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
  await writeFile(path, sealReport({ ...report, deadlines: { ...TARGET_DEADLINES, callMs: 999 } }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
  await writeFile(path, sealReport({ ...report, limits: { ...TARGET_LIMITS, tasks: 63 } }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
  await writeFile(path, sealReport({ ...report, runtimeBase: `sha256:${"0".repeat(64)}` }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
});

it("accepts a 65536 byte report and refuses byte 65537", async () => {
  const results: Record<string, string> = { ...report.results, padding: "" };
  const sized = { ...report, status: "failed", failed_check: "network", results } as const;
  for (let index = 0; ; index++) {
    const gap = MAX_REPORT_BYTES - Buffer.byteLength(sealReport(sized));
    if (gap <= 120) {
      results.padding = "a".repeat(gap);
      break;
    }
    results[`fixture_${index}`] = "a".repeat(Math.min(gap - 23, 100));
  }
  const bytes = Buffer.from(sealReport(sized));
  expect(bytes.byteLength).toBe(MAX_REPORT_BYTES);
  expect(openReport(bytes, parseReportKeys(publicConfig(key))).report).toEqual(sized);
  await writeFile(path, Buffer.concat([bytes, Buffer.from(" ")]));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
});

it("refuses a resealed failure and a report signed by a foreign key", async () => {
  const failed = {
    ...report,
    environment: "ci",
    status: "failed",
    failed_check: "run_probes",
    results: {},
  } as const;
  const { signature, key: id } = JSON.parse(sealReport(failed));
  await writeFile(path, encodeEnvelope(report, digest(reportBytes(report)), id, signature));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
  const other = generateKeyPairSync("ed25519").privateKey;
  await writeFile(path, signReport(report, other));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
  await rm(join(root, TARGET_KEY));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
});

it("keeps target canary evidence off disk and outside the enrolled key", async () => {
  const evidence = canaryEvidence(root, report);
  expect(
    openReport(Buffer.from(evidence.report), parseReportKeys(evidence.publicKey)).report,
  ).toEqual(report);
  expect(() =>
    openReport(Buffer.from(evidence.report), parseReportKeys(publicConfig(key))),
  ).toThrow("barrier_report_tampered");
  const preload = fileURLToPath(new URL("./barrier/canary-input.ts", import.meta.url));
  const gate = new URL("../src/plugin-runner/gate.ts", import.meta.url).href;
  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      "--input-type=module",
      "-e",
      `import { targetBarrierStatus } from ${JSON.stringify(gate)}; console.log(await targetBarrierStatus(process.argv[1]))`,
      root,
    ],
    { input: JSON.stringify(evidence), encoding: "utf8", timeout: 5000 },
  );
  expect({ status: probe.status, stderr: probe.stderr, stdout: probe.stdout }).toEqual({
    status: 0,
    stderr: "",
    stdout: "barrier_ready\n",
  });
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_missing");
  await expect(readFile(join(root, TARGET_KEY), "utf8")).resolves.toBe(publicConfig(key));
});

it("refuses a signature with noncanonical base64 padding bits", async () => {
  const { signature, key: id, sha256 } = JSON.parse(sealReport(report));
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const last = alphabet.indexOf(signature[85]);
  expect(last % 16).toBe(0);
  const alternate = `${signature.slice(0, 85)}${alphabet[last + 1]}==`;
  expect(Buffer.from(alternate, "base64")).toEqual(Buffer.from(signature, "base64"));
  await writeFile(path, encodeEnvelope(report, sha256, id, alternate));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
});

it("marks evidence signed by a retired target key stale", async () => {
  await writeFile(path, sealReport(report));
  const next = generateKeyPairSync("ed25519").privateKey;
  await writeFile(
    join(root, TARGET_KEY),
    JSON.stringify({
      ...JSON.parse(publicConfig(next)),
      retired: [publicDer(createPublicKey(key)).toString("base64")],
    }),
  );
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_stale");
});

it("refuses a missing or extra probe in signed passing evidence", async () => {
  const { filesystem_control: _omitted, ...rest } = report.results;
  for (const results of [rest, { ...report.results, extra: "complete" }]) {
    await writeFile(path, sealReport({ ...report, results }));
    await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
  }
});

it("enforces the reserved broker range at both ends", async () => {
  const keys = parseReportKeys(publicConfig(key));
  for (const brokerUid of [1000, 65528]) {
    const fixture = { ...report, brokerUid };
    expect(openReport(Buffer.from(sealReport(fixture)), keys).report.brokerUid).toBe(brokerUid);
    const config = { ...fixture, image: String(report.image), limits: TARGET_LIMITS };
    expect(
      checkTargetConfiguration(config, report.host, {
        brokerUid,
        coreGroup: brokerUid + 4,
        brokerGroup: brokerUid + 5,
      }),
    ).toEqual(TARGET_LIMITS);
  }
  for (const brokerUid of [999, 65529]) {
    const fixture = { ...report, brokerUid };
    expect(() => openReport(Buffer.from(sealReport(fixture)), keys)).toThrow(
      "barrier_report_tampered",
    );
    const config = { ...fixture, image: String(report.image), limits: TARGET_LIMITS };
    expect(
      checkTargetConfiguration(config, report.host, {
        brokerUid,
        coreGroup: brokerUid + 4,
        brokerGroup: brokerUid + 5,
      }),
    ).toBe("barrier_report_mismatch");
  }
});

it("refuses each changed target fact or identity", async () => {
  await writeFile(path, sealReport(report));
  const config = await requireTargetBarrier(root);
  const ids = { brokerUid: 61000, coreGroup: 61004, brokerGroup: 61005 };
  expect(checkTargetConfiguration(config, report.host, ids)).toEqual(TARGET_LIMITS);
  for (const fact of hostFactNames) {
    expect(checkTargetConfiguration(config, { ...report.host, [fact]: "changed" }, ids), fact).toBe(
      "barrier_report_mismatch",
    );
  }
  for (const id of Object.keys(ids) as (keyof typeof ids)[]) {
    for (const offset of [-1, 1]) {
      expect(
        checkTargetConfiguration(config, report.host, { ...ids, [id]: ids[id] + offset }),
        id,
      ).toBe("barrier_report_mismatch");
    }
  }
});

it("requires the exact aggregate memory ceiling and zero swap before launch", async () => {
  const { totalMemoryMiB, totalTasks, totalCpuPercent } = TARGET_LIMITS;
  const group = join(root, "slice");
  await mkdir(group);
  const set = (file: string, value: string) => writeFile(join(group, file), `${value}\n`);
  const bytes = (mib: number) => String(mib * 1024 * 1024);
  const read = () => groupLimits(group, totalMemoryMiB, totalTasks, totalCpuPercent);
  await set("cpu.max", "200000 100000");
  await set("pids.max", String(totalTasks));
  await set("cgroup.kill", "");
  await set("memory.swap.max", "0");
  await set("memory.max", bytes(256));
  await expect(read()).resolves.toMatchObject({ memoryMiB: 256 });

  // A higher ceiling can still trigger an OOM under load. Check the configured bytes directly.
  for (const limit of ["max", bytes(255), bytes(257), bytes(320), bytes(372), bytes(512)]) {
    await set("memory.max", limit);
    await expect(read(), limit).rejects.toMatchObject({ code: "barrier_unavailable" });
  }
  await set("memory.max", bytes(256));
  await set("memory.swap.max", bytes(1));
  await expect(read()).rejects.toMatchObject({ code: "barrier_unavailable" });
});

function aggregateTrial(
  outcomes: string[],
  sliceOom: number,
  kills: number,
  solo = "complete",
  groupKills = 0,
) {
  const runs = [solo, ...outcomes];
  return checkAggregateMemory(
    async (beforeStart) => {
      if (beforeStart) await beforeStart();
      return runs.shift() ?? "unexpected_run";
    },
    async (file, key) => {
      // Start from nonzero counters left by earlier probes.
      const after = runs.length === 0;
      if (file === "memory.events.local" && key === "oom") return 7 + (after ? sliceOom : 0);
      if (file === "memory.events.local" && key === "oom_group_kill") return after ? groupKills : 0;
      if (file === "memory.events" && key === "oom_kill") return 3 + (after ? kills : 0);
      throw new Error("unexpected_counter");
    },
  );
}

it("accepts one through four kernel-confirmed aggregate memory victims", async () => {
  const killed = "plugin_killed";
  const limit = "memory_limit";
  await expect(
    aggregateTrial(["complete", limit, "complete", "complete"], 1, 1),
  ).resolves.toBeUndefined();
  await expect(
    aggregateTrial([killed, "complete", limit, "complete"], 3, 2),
  ).resolves.toBeUndefined();
  await expect(aggregateTrial([limit, killed, limit, "complete"], 5, 3)).resolves.toBeUndefined();
  await expect(aggregateTrial([limit, killed, limit, killed], 5, 4)).resolves.toBeUndefined();
});

it("rejects a missing aggregate limit even if a container hits its own memory ceiling", async () => {
  await expect(
    aggregateTrial(["complete", "complete", "complete", "complete"], 0, 0),
  ).rejects.toThrow("no_stop");
  await expect(
    aggregateTrial(["complete", "memory_limit", "complete", "complete"], 0, 1),
  ).rejects.toThrow("no_slice_oom");
});

it("releases waiting memory workers and fails if a peer never starts", async () => {
  let launched = 0;
  let released = 0;
  await expect(
    checkAggregateMemory(
      async (beforeStart) => {
        if (!beforeStart) return "complete";
        if (++launched === 4) {
          await Promise.resolve();
          expect(released).toBe(0);
          return "busy";
        }
        await beforeStart();
        released++;
        return "complete";
      },
      async () => 0,
    ),
  ).rejects.toThrow("start_failed");
  expect(released).toBe(3);
});

it("requires a successful solo control and fresh slice OOM and victim evidence", async () => {
  const all = ["memory_limit", "plugin_killed", "memory_limit", "memory_limit"];
  await expect(aggregateTrial(all, 1, 4, "memory_limit")).rejects.toThrow("control_failed");
  await expect(aggregateTrial(all, 0, 4)).rejects.toThrow("no_slice_oom");
  await expect(aggregateTrial(all, 1, 3)).rejects.toThrow("missing_kills");
  await expect(aggregateTrial(all, 1, 4, "complete", 1)).rejects.toThrow("slice_group_kill");
  await expect(
    aggregateTrial(["complete", "complete", "complete", "complete"], 1, 1),
  ).rejects.toThrow("no_stop");
  await expect(
    aggregateTrial(["complete", "plugin_killed", "timeout", "complete"], 1, 1),
  ).rejects.toThrow("unexpected_outcome");
});

it("labels every barrier probe before it can throw", async () => {
  const source = await readFile(
    fileURLToPath(new URL("./barrier/run.ts", import.meta.url)),
    "utf8",
  );
  expect(barrierLabelProblems(source)).toEqual([]);
  expect(barrierLabelProblems('await expect("x", await run(), "y")')).toEqual(["run( line 1"]);
  expect(barrierLabelProblems('await expect("x", () => run(), "y")')).toEqual([]);
  expect(barrierLabelProblems('await expect("x", () =>\nrun(), "y")')).toEqual([]);
  expect(barrierLabelProblems('throw new Error("network_errno")')).toEqual(["throw line 1"]);
  expect(barrierLabelProblems('await expect("x", await launchOutcome("y"), "z")')).toEqual([
    "launchOutcome( line 1",
  ]);
  expect(barrierLabelProblems('await expect("x", () => launchOutcome("y"), "z")')).toEqual([]);
  expect(
    barrierLabelProblems(
      'async function launchOutcome(){ throw new Error("x"); launcherReply(1); }',
    ),
  ).toEqual([]);
  expect(barrierLabelProblems("const message = `$" + "{throw new Error('z')}`;")).toEqual([
    "throw line 1",
  ]);
  expect(barrierLabelProblems("runner.runContact(target, token)")).toEqual(["runContact( line 1"]);
  expect(barrierLabelProblems("reviewed.dispatchFact(company, fact)")).toEqual([
    "dispatchFact( line 1",
  ]);
  expect(barrierLabelProblems('results.network_errno = "x"')).toEqual(["results. line 1"]);
  expect(
    barrierLabelProblems(
      'await checking("network_errno", async () => { throw new Error("network_errno"); results.network_errno = "x"; })',
    ),
  ).toEqual([]);
  expect(
    barrierLabelProblems('await expect("x", await startEngineeringSupervisor(config), "y")'),
  ).toEqual(["startEngineeringSupervisor( line 1"]);
});

it("publishes a barrier failure without addresses", () => {
  const reason = publicFailure(new Error("connect ECONNREFUSED 172.18.0.1:17991 fd00:1::2"));
  expect(reason).toBe("connect ECONNREFUSED [address]:17991 [address]");
  expect(reason).not.toContain("172.18");
  expect(reason).not.toContain("fd00");
  expect(reason.length).toBeLessThanOrEqual(180);
  expect(reason).not.toMatch(/[\n\r]/);
  expect(publicFailure("not an error")).toBe("probe_command_failed");
  for (const sample of ["::1", "[::1]", "fe80::", "2001:db8::", "::ffff:192.0.2.1"]) {
    const redacted = publicFailure(new Error(`connect ${sample} refused`));
    expect(redacted, sample).toContain("[address]");
    expect(redacted, sample).not.toContain("::");
    expect(redacted, sample).not.toContain("192.0.2.1");
    expect(redacted, sample).not.toContain("fe80");
  }
  const host = hostname();
  if (host.length > 0) {
    const named = publicFailure(new Error(`zz${host}zz`));
    expect(named).toContain("[host]");
    expect(named.replaceAll("[host]", "").toLowerCase()).not.toContain(host.toLowerCase());
  }
  const fromCommand = Object.assign(new Error("docker run 10.0.0.8"), {
    stderr: "bridge_listener_address\n",
  });
  expect(commandFailure(fromCommand)).toBe("bridge_listener_address");
  const silent = Object.assign(new Error("docker run --network bridge ::1"), { stderr: "" });
  expect(commandFailure(silent)).toBe("probe_command_failed");
  expect(commandFailure(silent)).not.toContain("::1");
  expect(commandFailure(new Error("docker run 10.0.0.8"))).toBe("probe_command_failed");
});

it("allows only the barrier listener and its captured address", () => {
  const image = `sha256:${"b".repeat(64)}`;
  const store = "/fixture";
  const pid = 123;
  const captured = "172.18.0.2";
  expect(listenerRun(image)).toContain("--read-only");
  expect(listenerRun(image)).toContain("no-new-privileges:true");
  expect(listenerRun(image).join(" ")).toContain("c.on('error'");
  expect(bridgeClient(image, captured)).toEqual(
    expect.arrayContaining(["--cap-drop", "ALL", "--user", "65534:65534"]),
  );
  expect(bridgeClient(image, captured).join(" ")).toContain("process.stderr.write");
  expect(allowedDocker(listenerRun(image), image, store, pid)).toBe(true);
  expect(allowedDocker(listenerInspect(), image, store, pid)).toBe(true);
  expect(allowedDocker(listenerRemove(), image, store, pid)).toBe(true);
  expect(allowedDocker(["rm", "-f", "weft-plugin-other"], image, store, pid)).toBe(false);
  expect(allowedDocker(bridgeClient(image, captured), image, store, pid)).toBe(false);
  expect(allowedDocker(bridgeClient(image, captured), image, store, pid, captured)).toBe(true);
  expect(allowedDocker(bridgeClient(image, "172.18.0.3"), image, store, pid, captured)).toBe(false);
  expect(allowedDocker([...listenerRun(image), "extra"], image, store, pid)).toBe(false);
  expect(
    allowedDocker(
      ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"],
      image,
      store,
      pid,
    ),
  ).toBe(false);
  expect(
    allowedDocker(
      [
        "run",
        "--rm",
        "--network",
        "bridge",
        "--entrypoint",
        "/usr/local/bin/node",
        image,
        "-e",
        "connect(+process.argv[2])",
        captured,
      ],
      image,
      store,
      pid,
      captured,
    ),
  ).toBe(false);
  for (const args of [
    listenerRun(image),
    listenerInspect(),
    listenerRemove(),
    bridgeClient(image, captured),
  ]) {
    expect(args.length).toBeLessThanOrEqual(40);
    for (const arg of args) expect(arg.length).toBeLessThanOrEqual(1024);
  }
  expect(containerAddress(captured)).toBe(true);
  expect(containerAddress("10.1.2.3")).toBe(true);
  expect(containerAddress("192.168.0.1")).toBe(true);
  expect(containerAddress("100.64.0.1")).toBe(true);
  expect(containerAddress("127.0.0.1")).toBe(false);
  expect(containerAddress("8.8.8.8")).toBe(false);
  expect(containerAddress("0.0.0.0")).toBe(false);
  expect(containerAddress("172.32.0.1")).toBe(false);
  expect(containerAddress("100.128.0.1")).toBe(false);
  expect(containerAddress("11.0.0.1")).toBe(false);
});

it("refuses Docker commands outside the native control allowlist", () => {
  const image = `sha256:${"a".repeat(64)}`;
  const read = ["image", "inspect", "--format", "{{json .Config.Env}}", image];
  expect(allowedDocker(read, image, "/fixture", 123)).toBe(true);
  expect(allowedDocker(["image", "rm", image], image, "/fixture", 123)).toBe(false);
  expect(allowedDocker(["network", "rm", "bridge"], image, "/fixture", 123)).toBe(false);
  expect(allowedDocker([...read, "extra"], image, "/fixture", 123)).toBe(false);
  expect(
    allowedDocker(
      ["run", "--rm", "--network", "none", "--privileged", image],
      image,
      "/fixture",
      123,
    ),
  ).toBe(false);
});

it("verifies the reported tree and refuses a measured commit outside its history", async () => {
  const exec = promisify(execFile);
  const git = async (...args: string[]) => (await exec("git", args, { cwd: root })).stdout.trim();
  const check = () =>
    exec(
      process.execPath,
      [fileURLToPath(new URL("./barrier/verify-report.ts", import.meta.url))],
      { cwd: root },
    );
  const publish = async (evidence: BarrierReport) => {
    await writeFile(path, sealReport(evidence));
    await writeFile(join(root, TARGET_SUMMARY), reportSummary(evidence));
    await git("add", TARGET_REPORT, TARGET_SUMMARY);
    await git("commit", "-m", "docs: add fixture evidence");
  };
  await git("init", "--quiet");
  await git("config", "user.name", "Weft fixture");
  await git("config", "user.email", "fixture@example.test");
  await git("config", "commit.gpgsign", "false");
  await git("config", "core.hooksPath", "/dev/null");
  await git("add", ".");
  await git("commit", "-m", "test: create measured fixture");
  const measured = await git("rev-parse", "HEAD");
  await publish({ ...report, commit: measured });
  await expect(check()).resolves.toMatchObject({ stdout: "" });

  const tree = await git("rev-parse", `${measured}^{tree}`);
  const unrelated = await git("commit-tree", tree, "-m", "test: create unrelated measured fixture");
  await publish({ ...report, commit: unrelated });
  await expect(check()).rejects.toMatchObject({ code: 1 });
});

// Give the ordinary reader a synthetic kernel and root-owned files. No root privileges or
// host state are needed, and the fixture release still goes through runnerFingerprint.
const managedDir = "/var/lib/weft-managed-barrier";
const directory = { uid: 0, mode: 0o755, isDirectory: () => true };
const machine = { boot: "", uid: 0, mode: 0o644, nlink: 1, keys: "", evidence: "", directory };
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof Files>();
  return {
    ...real,
    async readFile(file: string, ...args: []) {
      if (file === "/proc/sys/kernel/random/boot_id") return machine.boot;
      return real.readFile(file, ...args);
    },
    async lstat(file: string, ...args: []) {
      if (file === managedDir) return machine.directory;
      return real.lstat(file, ...args);
    },
    async open(file: string, ...args: []) {
      if (!file.startsWith(`${managedDir}/`)) return real.open(file, ...args);
      const text =
        file === `${managedDir}/target-key.json`
          ? machine.keys
          : file === `${managedDir}/target.json`
            ? machine.evidence
            : "";
      if (!text) throw Object.assign(new Error(), { code: "ENOENT" });
      const bytes = Buffer.from(text);
      let offset = 0;
      return {
        async stat() {
          return {
            size: bytes.length,
            isFile: () => true,
            uid: machine.uid,
            mode: machine.mode,
            nlink: machine.nlink,
          };
        },
        async read(buffer: Buffer, start = 0, length = buffer.length) {
          const bytesRead = bytes.copy(buffer, start, offset, offset + length);
          offset += bytesRead;
          return { bytesRead };
        },
        async close() {},
      };
    },
  };
});

describe("managed target evidence", () => {
  const now = "2026-03-01T10:00:00.000Z";
  const managed = {
    bootId: "2e0318a0-75a0-43dd-b331-7d626d1e745b",
    measuredAt: now,
    expiresAt: "2026-03-02T10:00:00.000Z",
  };
  let authority: KeyObject;
  const seal = (patch: Partial<BarrierReport> = {}) =>
    signReport({ ...report, managed, ...patch }, authority);
  const check = () => targetBarrierStatus(root);

  beforeEach(async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));
    vi.stubEnv("WEFT_PLUGIN_BARRIER_MODE", "managed");
    vi.stubEnv("WEFT_PLUGIN_BARRIER_IMAGE", String(report.image));
    vi.stubEnv("WEFT_VERSION", report.commit);
    authority = generateKeyPairSync("ed25519").privateKey;
    machine.boot = `${managed.bootId}\n`;
    machine.uid = 0;
    machine.mode = 0o644;
    machine.nlink = 1;
    machine.directory = directory;
    machine.keys = publicConfig(authority);
    machine.evidence = seal();
    // A passing local alternative must never open the managed gate.
    await writeFile(path, sealReport(report));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("binds a passing report to this boot, image, runner and exact Weft revision", async () => {
    expect(await requireTargetBarrier(root)).toMatchObject({
      image: report.image,
      managedReport: digest(machine.evidence),
    });
    machine.boot = "";
    expect(await check()).toBe("barrier_report_mismatch");
    machine.boot = `${managed.bootId}\n`;
    for (const patch of [
      { image: `sha256:${"a".repeat(64)}` },
      { commit: "c".repeat(40) },
      { environment: "ci" as const },
      { limits: { ...TARGET_LIMITS, tasks: 63 } },
    ]) {
      machine.evidence = seal(patch);
      expect(await check()).toBe("barrier_report_mismatch");
    }
    machine.evidence = seal({ status: "failed", failed_check: "network" });
    expect(await check()).toBe("barrier_report_failed");
    machine.evidence = seal();
    vi.stubEnv("WEFT_VERSION", "d".repeat(40));
    expect(await check()).toBe("barrier_report_mismatch");
    vi.stubEnv("WEFT_VERSION", report.commit);
    await writeFile(join(root, runner), "changed");
    expect(await check()).toBe("barrier_report_stale");
  });

  it("keeps the mount source across boots but refuses the previous boot's report", async () => {
    expect(await check()).toBe("barrier_ready");
    const bootId = "6a33020b-d0e2-40c3-8651-e8e9a23efa6c";
    machine.boot = `${bootId}\n`;
    expect(await check()).toBe("barrier_report_mismatch");
    machine.evidence = "";
    expect(await check()).toBe("barrier_report_missing");
    machine.evidence = seal({ managed: { ...managed, bootId } });
    expect(await check()).toBe("barrier_ready");
  });

  it("refuses a local core on a managed launcher and rechecks every start after admission", async () => {
    const target = await requireTargetBarrier(root);
    const launcher = launcherRuntime("/store", "61005", root, target);
    const local = {
      type: "open",
      store: "/store",
      image: target.image,
      limits: target.limits,
    } as const;
    expect(() => launcher.configuredLimits(local)).toThrow("barrier_unavailable");
    expect(
      launcher.configuredLimits({ ...local, managedReport: digest(machine.evidence) }),
    ).toEqual(target.limits);

    const start = () =>
      new Promise<string>((resolve) => {
        const core = new PassThrough();
        const broker = new PassThrough();
        broker.once("data", (chunk) => resolve(chunk.toString()));
        launcher.relayStart(
          core,
          broker,
          () => true,
          () => resolve("refused"),
        );
        core.end("start\n");
      });
    expect(await start()).toBe("start\n");
    machine.keys = "";
    expect(await start()).toBe("refused");
    machine.keys = publicConfig(authority);
    machine.evidence = seal({ managed: { ...managed, expiresAt: "2026-03-03T10:00:00.000Z" } });
    expect(await check()).toBe("barrier_ready");
    expect(await start()).toBe("refused");
  });

  it("never downgrades a partial configuration or accepts the other kind of evidence", async () => {
    for (const name of ["WEFT_PLUGIN_BARRIER_MODE", "WEFT_PLUGIN_BARRIER_IMAGE", "WEFT_VERSION"]) {
      const expected = process.env[name];
      vi.stubEnv(name, undefined);
      expect(await check()).toBe("barrier_report_mismatch");
      vi.stubEnv(name, expected);
    }
    vi.stubEnv("WEFT_PLUGIN_BARRIER_MODE", "typo");
    expect(await check()).toBe("barrier_report_mismatch");
    vi.stubEnv("WEFT_PLUGIN_BARRIER_MODE", "managed");
    machine.evidence = "";
    expect(await check()).toBe("barrier_report_missing");
    machine.evidence = signReport(report, authority);
    expect(await check()).toBe("barrier_report_tampered");
    machine.evidence = JSON.stringify(report);
    expect(await check()).toBe("barrier_report_tampered");
    machine.evidence = seal();
    vi.unstubAllEnvs();
    expect(await check()).toBe("barrier_ready");
    await writeFile(path, sealReport({ ...report, managed }));
    expect(await check()).toBe("barrier_report_tampered");
  });

  it("rejects ambiguous bytes, unknown signed fields and altered or missing signatures", async () => {
    const good = seal();
    const { signature, ...unsigned } = JSON.parse(good);
    const extra = { ...managed, extra: true };
    const extraReport = { ...report, managed, extra: true };
    for (const evidence of [
      good.replace('"bootId":', '"bootId": "other", "bootId":'),
      good.replace('"report":', '"report": {}, "report":'),
      good.replace('"host":', '"extra": true, "host":'),
      seal({ managed: extra }),
      signReport(extraReport, authority),
      `${JSON.stringify(unsigned, null, 2)}\n`,
      good.replace(signature, Buffer.alloc(64).toString("base64")),
      good.replace(managed.expiresAt, "2026-03-03T10:00:00.000Z"),
      sealReport({ ...report, managed }),
    ]) {
      machine.evidence = evidence;
      expect(await check()).toBe("barrier_report_tampered");
    }
  });

  it("checks canonical UTC measurement and expiry times on each call, without grace", async () => {
    for (const patch of [
      { measuredAt: "2026-03-01T10:00:00.001Z" },
      { measuredAt: "2026-02-29T10:00:00.000Z" },
      { expiresAt: "invalid" },
      { expiresAt: now },
    ]) {
      machine.evidence = seal({ managed: { ...managed, ...patch } });
      expect(await check()).toBe("barrier_report_time");
    }
    machine.evidence = seal();
    vi.spyOn(repository, "repositoryRoot").mockReturnValue(root);
    const discover = salesDiscoveryBarrier();
    vi.mocked(Date.now).mockReturnValue(Date.parse(managed.expiresAt) - 1);
    expect(await discover()).toBe(true);
    vi.mocked(Date.now).mockReturnValue(Date.parse(managed.expiresAt));
    expect(await discover()).toBe(false);
    expect(await check()).toBe("barrier_report_time");
  });

  it("limits managed evidence to 31 days from measurement, including the last millisecond", async () => {
    machine.evidence = seal({ managed: { ...managed, expiresAt: "2026-04-01T10:00:00.000Z" } });
    expect(await check()).toBe("barrier_ready");
    vi.mocked(Date.now).mockReturnValue(Date.parse("2026-03-31T10:00:00.000Z"));
    machine.evidence = seal({ managed: { ...managed, expiresAt: "2026-04-01T10:00:00.001Z" } });
    expect(await check()).toBe("barrier_report_time");
  });

  it("requires a protected root directory and a single link to the public key", async () => {
    for (const change of [
      { isDirectory: () => false },
      { uid: 1000 },
      { mode: 0o775 },
      { mode: 0o757 },
    ]) {
      machine.directory = { ...directory, ...change };
      expect(await check(), JSON.stringify(change)).toBe("barrier_report_tampered");
    }
    machine.directory = directory;
    machine.nlink = 2;
    expect(await check()).toBe("barrier_report_tampered");
  });

  it("rechecks protected authority keys on retirement, rotation and removal", async () => {
    machine.uid = 1000;
    expect(await check()).toBe("barrier_report_tampered");
    machine.uid = 0;
    machine.mode = 0o666;
    expect(await check()).toBe("barrier_report_tampered");
    machine.mode = 0o644;
    machine.keys = publicConfig(authority).replace('"active":', '"active": "", "active":');
    expect(await check()).toBe("barrier_report_tampered");
    const next = generateKeyPairSync("ed25519").privateKey;
    machine.keys = `${JSON.stringify(
      {
        ...JSON.parse(publicConfig(next)),
        retired: [JSON.parse(publicConfig(authority)).active],
      },
      null,
      2,
    )}\n`;
    expect(await check()).toBe("barrier_report_stale");
    machine.keys = publicConfig(next);
    expect(await check()).toBe("barrier_report_tampered");
    machine.evidence = signReport({ ...report, managed }, next);
    expect(await check()).toBe("barrier_ready");
    machine.keys = "";
    expect(await check()).toBe("barrier_report_tampered");
  });

  it("keeps package publishers and reviewers separate from report authorities in both directions", async () => {
    const { signers, trust } = createTestSigners();
    const pair = readTestSigners(signers);
    const { test: _test, ...config } = JSON.parse(trust);
    const keys = parsePrivateTrustConfig(JSON.stringify(config));
    const review = (reviewer: KeyObject) =>
      readSignedApproval(
        JSON.parse(testApproval(report.fingerprint, { ...pair, reviewer })),
        keys,
        "runtime",
      );
    expect(review(pair.reviewer)).not.toBeNull();
    expect(review(authority)).toBeNull();
    for (const signer of [pair.publisher, pair.reviewer]) {
      machine.evidence = signReport({ ...report, managed }, signer);
      expect(await check()).toBe("barrier_report_tampered");
    }
    machine.keys = JSON.stringify(config);
    machine.evidence = seal();
    expect(await check()).toBe("barrier_report_tampered");
  });
});
