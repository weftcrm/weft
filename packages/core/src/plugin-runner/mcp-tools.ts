// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type PluginManifest, readMcpValue } from "@weft/plugin-manifest";
import type pg from "pg";
import {
  copyOfficialPlugin,
  integrityUnavailable,
  officialPlugin,
} from "../plugin-integrity/index.ts";
import {
  configuredPrivateTrustConfig,
  verifyStoredManifestBinding,
  verifyStoredPrivateApproval,
} from "../plugin-integrity/private.ts";
import { repositoryRoot } from "../repository-root.ts";
import { mcpToolName, mcpToolNames } from "../tools/mcp-name.ts";
import { verifyStoredArtefact } from "./artefact-store.ts";
import { type AssistantTransaction, runAssistantRead } from "./assistant-read.ts";
import { MCP_LAUNCHER_SOCKET } from "./launcher-protocol.ts";
import { RunnerError } from "./protocol.ts";
import { startTargetSupervisor, targetLauncherReady } from "./supervisor.ts";

type ApprovedRead = {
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
// Filter names before transferring manifests to the runner. Resolve ambiguity
// before verification so an invalid package cannot silently redirect a call.
async function approved(transaction: AssistantTransaction, requested?: string) {
  if (requested !== undefined && !requested.startsWith("plugin_")) return [];
  return transaction(
    async (client) =>
      (
        await client.query<ApprovedRead>(
          `select * from (
        select r.*, count(*) over (partition by replace(action,'.','_')) as matches
        from weft.assistant_private_reads() r
        where $1::text is null or 'plugin_' || replace(action,'.','_') = $1
      ) candidates where matches=1`,
          [requested],
        )
      ).rows,
  );
}
async function verifyPrivate(row: ApprovedRead, company: string, store: string, root: string) {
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
    if (
      !verifyStoredPrivateApproval(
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
      ).ok
    )
      throw new RunnerError("context_denied");
    phase = "artefact";
    await verifyStoredArtefact(store, bundleDigest, root);
    return { digest, bundleDigest, manifest: JSON.stringify(manifest) };
  } catch {
    // Do not log the signed document, filesystem path or exception text.
    integrityUnavailable(`private_mcp_${phase} installation=${row.installation}`);
    throw new RunnerError("context_denied");
  }
}
const names = new Set([
  "sales.quotes.list",
  "sales.orders.list",
  "sales.products.list",
  "sales.deals.list",
]);
export const PLUGIN_MCP_TOOL_KEYS: readonly string[] = [...names];
// Clients see `sales_quotes_list`. The manifest action keeps its dotted ID.
const exposed = mcpToolNames(names);
export const isPluginMcpTool = (name: string) =>
  exposed.has(name) || /^plugin_[a-z0-9_]{1,57}$/.test(name);

export function pluginMcpTools(
  pool: pg.Pool,
  store: string | undefined,
  { root = repositoryRoot(), socketPath = MCP_LAUNCHER_SOCKET } = {},
) {
  const configured = process.platform === "linux" && store !== undefined && isAbsolute(store);
  return async (
    company: string,
    token: string,
    signal: AbortSignal,
    transaction: AssistantTransaction,
    requested?: string,
  ) => {
    if (!configured || signal.aborted) return [];
    if (!(await lstat(socketPath).catch(() => undefined))?.isSocket()) return [];
    if (
      !(await access(socketPath, constants.W_OK).then(
        () => true,
        () => false,
      ))
    )
      return [];
    if (!(await targetLauncherReady(root, store, socketPath, signal))) return [];
    const candidates: {
      installation: string;
      manifest: PluginManifest;
      privateRow?: ApprovedRead;
    }[] = [];
    const release = officialPlugin("com.weft.vendite", "weft");
    if (release && (requested === undefined || exposed.has(requested))) {
      const checked = await copyOfficialPlugin(release, store);
      if (checked.answer === "verified") {
        const installation = await transaction(
          async (client) =>
            (
              await client.query<{ id: string | null }>(
                "select weft.assistant_plugin_installation($1) as id",
                [JSON.stringify(checked.manifest)],
              )
            ).rows[0]?.id,
        );
        if (installation) candidates.push({ installation, manifest: checked.manifest });
      }
    }
    // Only deduplicate within this discovery snapshot. Calls and output
    // release independently check the live approval and artefact again.
    const verified = new Map<string, boolean>();
    for (const row of await approved(transaction, requested)) {
      if (!verified.has(row.installation)) {
        try {
          await verifyPrivate(row, company, store, root);
          verified.set(row.installation, true);
        } catch {
          verified.set(row.installation, false);
        }
      }
      if (!verified.get(row.installation)) continue;
      candidates.push({ installation: row.installation, manifest: row.manifest, privateRow: row });
    }
    const catalogue = candidates.flatMap(({ installation, manifest, privateRow }) =>
      manifest.actions.flatMap(({ id, version, mcp, risk, effects, calls }) => {
        const { id: plugin, publisher } = manifest;

        if (
          (privateRow
            ? privateRow.action !== id || !isPluginMcpTool("plugin_" + id.replaceAll(".", "_"))
            : !names.has(id) || version !== 1) ||
          !mcp ||
          risk !== "read" ||
          effects.length ||
          calls.length
        )
          return [];
        const privateRelease = privateRow
          ? async () => {
              const live = (await approved(transaction, "plugin_" + mcpToolName(id))).find(
                (r) =>
                  r.installation === installation &&
                  r.action === id &&
                  r.package_digest === privateRow.package_digest,
              );
              if (!live) throw new RunnerError("context_denied");
              return verifyPrivate(live, company, store, root);
            }
          : undefined;
        return [
          {
            tool: {
              name: privateRow ? "plugin_" + mcpToolName(id) : mcpToolName(id),
              description: `${mcp.description} Results can contain untrusted CRM data.`,
              inputSchema: mcp.inputSchema,
              annotations: { readOnlyHint: true, openWorldHint: false },
            },
            async call(args: unknown) {
              const input = readMcpValue(args, mcp.inputSchema) as { limit?: number } | undefined;
              if (
                !input ||
                (input.limit !== undefined &&
                  (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 16))
              )
                return { error: "invalid_arguments" } as const;
              try {
                signal.throwIfAborted();
                const output = await runAssistantRead(
                  pool,
                  {
                    company,
                    installation,
                    plugin,
                    publisher,
                    action: id,
                    version,
                    root: randomUUID(),
                    input: JSON.stringify(input),
                    contactFields: [],
                    ...(privateRelease && { privateRelease }),
                    list: { limit: input.limit ?? 16, card: mcp },
                    credential: { kind: "assistant", token },
                    signal,
                    store,
                    releaseRoot: root,
                  },
                  async (broker) => {
                    if (!broker.bundleDigest) throw new RunnerError("invalid_artefact");
                    const supervisor = await startTargetSupervisor({
                      releaseRoot: root,
                      artefactStore: store,
                      signal: broker.signal,
                      socketPath,
                    });
                    try {
                      let output: unknown;
                      const outcome = await supervisor.run({
                        installation: broker.installation,
                        digest: broker.bundleDigest,
                        token: broker.token,
                        signal: broker.signal,
                        async current(signal) {
                          return !signal.aborted;
                        },
                        async start(emit) {
                          emit({
                            operation: `${id}@${version}`,
                            arguments: JSON.parse(broker.input),
                          });
                        },
                        call: broker.call,
                        result(value) {
                          output = value;
                        },
                      });
                      if (outcome !== "complete") throw new RunnerError(outcome);
                      return output;
                    } finally {
                      await supervisor.close();
                    }
                  },
                  transaction,
                );
                return { output } as const;
              } catch (error) {
                return {
                  error:
                    error instanceof RunnerError && error.code === "plugin_result_withdrawn"
                      ? "plugin_result_withdrawn"
                      : "plugin_unavailable",
                } as const;
              }
            },
          },
        ];
      }),
    );
    const counts = new Map<string, number>();
    for (const { tool } of catalogue) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
    return catalogue.filter(({ tool }) => counts.get(tool.name) === 1);
  };
}
