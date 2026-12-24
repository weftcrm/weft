// SPDX-License-Identifier: AGPL-3.0-only
import type { PluginManifest } from "@weft/plugin-manifest";
import { integrityUnavailable } from "../plugin-integrity/index.ts";
import {
  configuredPrivateTrustConfig,
  verifyStoredManifestBinding,
  verifyStoredPrivateApproval,
} from "../plugin-integrity/private.ts";
import { repositoryRoot } from "../repository-root.ts";
import { mcpToolName } from "../tools/mcp-name.ts";
import { verifyStoredArtefact, writeApproval } from "./artefact-store.ts";
import { targetBarrierStatus } from "./gate.ts";
import { RunnerError } from "./protocol.ts";
export type ApprovedRead = {
  revision?: string;
  installation: string;
  action: string;
  manifest: PluginManifest;
  manifest_text: string;
  digests: unknown;
  publisher_key: string;
  package_digest: string;
  code_digest: string;
  approval: unknown;
};
export async function verifyPrivate(
  row: ApprovedRead,
  company: string,
  store: string,
  root: string,
) {
  let phase = "trust";
  try {
    const trust = await configuredPrivateTrustConfig();
    if (!trust) throw new RunnerError("context_denied");
    phase = "manifest";
    const { manifest, code_digest: bundleDigest, package_digest: digest } = row;
    if (
      !verifyStoredManifestBinding({
        storedManifest: manifest,
        verifiedManifest: manifest,
        manifestText: row.manifest_text,
        digests: row.digests,
        packageDigest: digest,
        codeDigest: bundleDigest,
      })
    )
      throw new RunnerError("context_denied");
    phase = "approval";
    const checked = verifyStoredPrivateApproval(
      row.approval,
      {
        companyId: company,
        pluginId: manifest.id,
        publisher: manifest.publisher,
        version: manifest.version,
        publisherKey: row.publisher_key,
        packageDigest: digest,
        codeDigest: bundleDigest,
      },
      trust,
      { mode: "runtime" },
    );
    if (!checked.ok) throw new RunnerError("context_denied");
    phase = "artefact";
    await verifyStoredArtefact(store, bundleDigest, root);
    // A package installed before the launcher asked for this file may serve assistants alone. Only
    // a process with the ordinary keys comes here, so never the MCP of a published installation.
    await writeApproval(store, bundleDigest, checked.approval, root);
    return { digest, bundleDigest, manifest: JSON.stringify(manifest) };
  } catch {
    // Do not log the signed document, filesystem path or exception text.
    integrityUnavailable(`private_mcp_${phase} installation=${row.installation}`);
    throw new RunnerError("context_denied");
  }
}

export type WriteBinding = {
  installation: string;
  digest: string;
  revision: string;
  action: string;
  op: "create" | "update";
  review: boolean;
};

export function writeTool(row: ApprovedRead) {
  const a = row.manifest.actions.find((item) => item.id === row.action);
  const op = a?.record?.op;
  if (
    !row.revision ||
    !a?.record?.mcp ||
    (op !== "create" && op !== "update") ||
    a.risk === "read" ||
    a.effects.length !== 1 ||
    a.effects[0] !== "records.write" ||
    a.calls.length
  )
    return [];
  const review = a.risk !== "internal_write";
  const binding: WriteBinding = {
    installation: row.installation,
    digest: row.package_digest,
    revision: row.revision,
    action: a.id,
    op,
    review,
  };
  const properties = {
    contact: { type: "string", format: "uuid" },
    label: { type: "string", minLength: 1, maxLength: 256 },
    value: { type: "string", minLength: 1, maxLength: 256 },
    ...(op === "update" && {
      expectedVersion: { type: "integer", minimum: 1, maximum: 2147483646 },
    }),
  };
  return [
    {
      binding,
      tool: {
        name: "plugin_" + mcpToolName(a.id),
        description: `${op === "create" ? "Create" : "Replace"} ${a.record.resource} (${a.record.key}) for one contact. ${review ? "Requires confirmation in Weft." : "Runs immediately. Undo in Weft history."}`,
        inputSchema: {
          type: "object",
          properties,
          required: Object.keys(properties),
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: op === "update",
          openWorldHint: false,
        },
      },
      async call(): Promise<{ error: "plugin_unavailable"; output?: never }> {
        return { error: "plugin_unavailable" } as const;
      },
    },
  ];
}

// The receipt and signed package come from the same locked effect. Throwing
// before the registry commits rolls back the record and its history together.
export async function verifyWrite(packageRow: ApprovedRead & { company: string }) {
  const store = process.env.WEFT_PLUGIN_ARTEFACT_STORE;
  const root = repositoryRoot();
  if (!store || (await targetBarrierStatus(root)) !== "barrier_ready")
    throw new RunnerError("context_denied");
  await verifyPrivate(packageRow, packageRow.company, store, root);
}
