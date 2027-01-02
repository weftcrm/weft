// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, verify } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { RunnerError } from "./errors.ts";
import { type Limits, limitsFor } from "./limits.ts";
import {
  MANAGED_DIRECTORY,
  type ManagedMeasurement,
  managedBarrierConfigured,
  requireManagedDirectory,
  requireManagedMeasurement,
} from "./managed.ts";
import {
  digest,
  keyFingerprint,
  type ReportKeys,
  readReportKeys,
  TARGET_KEY,
} from "./report-key.ts";
import { REPORT_PROBES } from "./report-probes.ts";
import { TARGET_BASE, TARGET_DEADLINES, TARGET_LIMITS, validBrokerUid } from "./target-profile.ts";

export { managedBarrierConfigured };

export const TARGET_REPORT = "packages/core/barrier/target.json";
export const TARGET_SUMMARY = "packages/core/barrier/target.md";
export const MAX_REPORT_BYTES = 64 * 1024;
const hex = /^[a-f0-9]{64}$/;
const safeFact = /^[a-zA-Z0-9 ._+/()=-]{1,120}$/;
const fingerprintPaths = [
  "deploy/test-server/plugin-barrier.sh",
  "packages/core/migrations/0035_plugin_context.sql",
  "packages/core/migrations/0036_plugin_runner.sql",
  "packages/core/migrations/0037_plugin_integrity.sql",
  "packages/core/src/plugin-context.ts",
  "packages/core/src/plugin-integrity",
  "packages/core/src/plugins.ts",
  "packages/core/src/plugin-runner",
  "packages/core/test/barrier",
  "packages/plugin-manifest/src",
  "packages/plugin-sdk/src",
  "pnpm-lock.yaml",
];

export async function runnerFingerprint(root: string): Promise<string> {
  const hash = createHash("sha256");
  async function add(path: string): Promise<void> {
    const absolute = join(root, path);
    const entries = await readdir(absolute, { withFileTypes: true }).catch((error) => {
      if (error.code !== "ENOTDIR") throw error;
      return undefined;
    });
    if (!entries) {
      // Historical reports cover trees that predate assistant reads. Bind
      // their SQL whenever the corresponding runner module is in the tree.
      if (path === "packages/core/src/plugin-context.ts") {
        // A custom role constrains the person whose grants the plugin receives.
        for (const migration of [
          "packages/core/migrations/0069_plugin_actions.sql",
          "packages/core/migrations/0074_team_import.sql",
          "packages/core/migrations/0075_activity_outcomes.sql",
          "packages/core/migrations/0077_private_assets.sql",
          "packages/core/migrations/0078_connectors.sql",
          "packages/core/migrations/0079_plugin_reads.sql",
          "packages/core/migrations/0080_active_customers.sql",
          "packages/core/migrations/0081_company_records.sql",
          "packages/core/migrations/0082_line_extensions.sql",
          "packages/core/migrations/0083_inbox.sql",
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
        ]) {
          const present = await lstat(join(root, migration)).then(
            () => true,
            (error) => (error.code === "ENOENT" ? false : Promise.reject(error)),
          );
          if (present) {
            await add(migration);
            if (migration.endsWith("_connectors.sql")) await add("packages/core/src/connectors");
          }
        }
      }
      if (path === "packages/core/src/plugin-integrity/upgrade.ts")
        await add("packages/core/migrations/0076_plugin_upgrade.sql");
      if (path === "packages/core/src/plugin-integrity/private.ts")
        await add("packages/core/migrations/0073_private_plugin_packages.sql");
      if (path === "packages/core/src/plugin-runner/managed.ts")
        await add("packages/core/src/version.ts");
      if (path === "packages/core/src/plugin-runner/assistant-write.ts") {
        await add("packages/mcp/src/writes.ts");
        await add("packages/core/src/core-actions.ts");
        await add("packages/core/src/confirmations.ts");
      }
      if (path === "packages/core/src/plugin-runner/assistant-read.ts")
        await add("packages/core/migrations/0065_plugin_assistant_read.sql");
      if (path === "packages/core/src/plugin-runner/mcp-tools.ts") {
        await add("packages/core/migrations/0066_plugin_mcp_tools.sql");
        await add("deploy/test-server/compose.plugins.yaml");
        await add("deploy/test-server/install-plugin-launcher.sh");
        await add("deploy/test-server/weft-plugin-launcher-run.sh");
        await add("deploy/test-server/weft-plugin-launcher.service");
        await add("deploy/test-server/install.sh");
        await add("packages/core/src/grants.ts");
        // Trees before the MCP name rule have no mcp-name.ts.
        const names = "packages/core/src/tools/mcp-name.ts";
        const present = await lstat(join(root, names)).then(
          () => true,
          (error) => (error.code === "ENOENT" ? false : Promise.reject(error)),
        );
        if (present) await add(names);
        await add("packages/mcp/src/protocol.ts");
        await add("packages/mcp/src/server.ts");
        await add("plugins/vendite/release");
      }
      hash.update(`${path}\0${digest(await readFile(absolute))}\n`);
      return;
    }
    for (const entry of entries.sort((a, b) =>
      a.name < b.name ? -1 : a.name === b.name ? 0 : 1,
    )) {
      if (!entry.isFile() && !entry.isDirectory()) throw new RunnerError("barrier_report_stale");
      await add(`${path}/${entry.name}`);
    }
  }
  for (const path of fingerprintPaths) await add(path);
  return hash.digest("hex");
}

export interface HostFacts {
  readonly os: string;
  readonly kernel: string;
  readonly arch: string;
  readonly docker: string;
  readonly compose: string;
  readonly cgroup: string;
  readonly controllers: string;
  readonly apparmor: string;
  readonly seccomp: string;
  readonly noNewPrivileges: string;
  readonly yama: string;
  readonly unprivilegedUserns: string;
  readonly node: string;
}

export const hostFactNames: readonly (keyof HostFacts)[] = [
  "os",
  "kernel",
  "arch",
  "docker",
  "compose",
  "cgroup",
  "controllers",
  "apparmor",
  "seccomp",
  "noNewPrivileges",
  "yama",
  "unprivilegedUserns",
  "node",
];

export interface BarrierReport {
  readonly schema: 1;
  readonly managed?: ManagedMeasurement;
  readonly environment: "target" | "ci";
  readonly commit: string;
  readonly fingerprint: string;
  readonly host: HostFacts;
  readonly runtimeBase: string;
  readonly image: string | null;
  readonly brokerUid: number;
  readonly limits: Limits | null;
  readonly deadlines: typeof TARGET_DEADLINES;
  readonly status: "passed" | "failed";
  readonly failed_check: string | null;
  readonly results: Record<string, string>;
}

type ReportCode =
  | "barrier_report_missing"
  | "barrier_report_time"
  | "barrier_report_failed"
  | "barrier_report_stale"
  | "barrier_report_tampered"
  | "barrier_report_mismatch";
export type BarrierCode = ReportCode | "barrier_ready";

function equalNumbers(actual: object, expected: Record<string, number>): boolean {
  const values = actual as Record<string, unknown>;
  return (
    Object.keys(values).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => values[key] === value)
  );
}

function validDeadlines(deadlines: typeof TARGET_DEADLINES): boolean {
  return (
    Object.keys(deadlines).length === Object.keys(TARGET_DEADLINES).length &&
    Object.keys(TARGET_DEADLINES).every((key) => {
      const time = deadlines[key as keyof typeof deadlines];
      return Number.isSafeInteger(time) && time > 0;
    })
  );
}

export function reportBytes(report: BarrierReport): Buffer {
  return Buffer.from(JSON.stringify(report));
}

export function encodeEnvelope(
  report: BarrierReport,
  sha256: string,
  key: string,
  signature: string,
): string {
  return `${JSON.stringify({ report, sha256, key, signature }, null, 2)}\n`;
}

export function openReport(
  bytes: Buffer,
  keys: ReportKeys,
  managed = false,
): { report: BarrierReport; retired: boolean } {
  try {
    if (bytes.length > MAX_REPORT_BYTES) throw new Error();
    const {
      report,
      sha256: checksum,
      key,
      signature,
    } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const active = keyFingerprint(keys.active) === key;
    const signer = active
      ? keys.active
      : keys.retired.find((candidate) => keyFingerprint(candidate) === key);
    const payload = reportBytes(report);
    const signatureBytes = typeof signature === "string" ? Buffer.from(signature, "base64") : null;
    const fields = [
      "schema",
      "environment",
      "commit",
      "fingerprint",
      "host",
      "runtimeBase",
      "image",
      "brokerUid",
      "limits",
      "deadlines",
      "status",
      "failed_check",
      "results",
      ...(managed ? ["managed"] : []),
    ];
    if (
      !signer ||
      signatureBytes?.length !== 64 ||
      signatureBytes.toString("base64") !== signature ||
      Object.keys(report).length !== fields.length ||
      !fields.every((field) => Object.hasOwn(report, field)) ||
      checksum !== digest(payload) ||
      !bytes.equals(Buffer.from(encodeEnvelope(report, checksum, key, signature))) ||
      !verify(null, payload, signer, signatureBytes)
    )
      throw new Error();
    if (
      report.schema !== 1 ||
      !["target", "ci"].includes(report.environment) ||
      !/^[a-f0-9]{40}$/.test(report.commit) ||
      !hex.test(report.fingerprint) ||
      !["passed", "failed"].includes(report.status) ||
      (report.status === "passed"
        ? report.failed_check !== null
        : !safeFact.test(report.failed_check)) ||
      !validBrokerUid(report.brokerUid) ||
      !validDeadlines(report.deadlines) ||
      Object.keys(report.host).length !== hostFactNames.length ||
      !hostFactNames.every(
        (key) => typeof report.host[key] === "string" && safeFact.test(report.host[key]),
      ) ||
      !Object.entries(report.results).every(
        ([key, value]) => safeFact.test(key) && typeof value === "string" && safeFact.test(value),
      )
    )
      throw new Error();
    if (report.limits !== null) {
      const limits = limitsFor(report.limits);
      if (!equalNumbers(report.limits, limits)) throw new Error();
    }
    if (
      report.status === "passed" &&
      (typeof report.image !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(report.image) ||
        report.limits === null ||
        Object.keys(report.results).length !== REPORT_PROBES.length ||
        !REPORT_PROBES.every((probe) => Object.hasOwn(report.results, probe)) ||
        report.results.wall_deadline !== "wall_timeout" ||
        report.results.aggregate_memory !== "oom_kill" ||
        report.results.aggregate_pids !== "limit_hit" ||
        report.results.aggregate_cpu !== "throttled" ||
        report.results.broker_network !== "isolated" ||
        report.results.core_death !== "lease_recovered_empty_cgroup" ||
        report.results.settings_deviations !== "verified")
    )
      throw new Error();
    return { report, retired: !active };
  } catch {
    throw new RunnerError("barrier_report_tampered");
  }
}

export async function readReportFile(path: string, keyPath: string, managed = false) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.size > MAX_REPORT_BYTES)
        throw new RunnerError("barrier_report_tampered");
      const buffer = Buffer.alloc(stats.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== stats.size) throw new RunnerError("barrier_report_tampered");
      const bytes = buffer.subarray(0, length);
      const verified = openReport(bytes, await readReportKeys(keyPath, managed), managed);
      return { ...verified, ...(managed && { managedReport: digest(bytes) }) };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw new RunnerError(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "barrier_report_missing"
        : "barrier_report_tampered",
    );
  }
}

export async function requireTargetBarrier(root: string) {
  const managed = managedBarrierConfigured();
  if (managed) await requireManagedDirectory();
  // Read the managed authority after the potentially slow tree walk, near admission.
  const fingerprint = () => runnerFingerprint(root).catch(() => undefined);
  const measured = managed ? await fingerprint() : undefined;
  const { report, retired, managedReport } = managed
    ? await readReportFile(
        join(MANAGED_DIRECTORY, "target.json"),
        join(MANAGED_DIRECTORY, "target-key.json"),
        true,
      )
    : await readReportFile(join(root, TARGET_REPORT), join(root, TARGET_KEY));
  if (retired) throw new RunnerError("barrier_report_stale");
  if (report.status !== "passed") throw new RunnerError("barrier_report_failed");
  if (report.fingerprint !== (managed ? measured : await fingerprint())) {
    throw new RunnerError("barrier_report_stale");
  }
  if (
    report.environment !== "target" ||
    report.runtimeBase !== TARGET_BASE ||
    !equalNumbers(report.deadlines, TARGET_DEADLINES) ||
    !report.limits ||
    !equalNumbers(report.limits, TARGET_LIMITS) ||
    !report.image
  )
    throw new RunnerError("barrier_report_mismatch");
  if (managed) {
    if (!managedReport) throw new RunnerError("barrier_report_tampered");
    await requireManagedMeasurement(report);
  }
  return {
    ...(managedReport && { managedReport }),
    image: report.image,
    limits: report.limits,
    brokerUid: report.brokerUid,
    host: report.host,
    deadlines: report.deadlines,
  };
}

export async function targetBarrierStatus(root: string): Promise<BarrierCode> {
  try {
    await requireTargetBarrier(root);
    return "barrier_ready";
  } catch (error) {
    return error instanceof RunnerError ? (error.code as ReportCode) : "barrier_report_tampered";
  }
}

export function reportSummary(report: BarrierReport): string {
  return [
    "# Code-plugin barrier on the target",
    "",
    `Verdict: **${report.status}** (${report.environment})`,
    `Runner commit: \`${report.commit}\``,
    `Host: ${report.host.os}, kernel ${report.host.kernel}, Docker ${report.host.docker}`,
    report.failed_check === null
      ? `${Object.keys(report.results).length} results in target.json.`
      : `Failed check: \`${report.failed_check}\``,
    `Ptrace attribution: ${report.results.ptrace_attribution ?? "unavailable"}.`,
    "",
  ].join("\n");
}
