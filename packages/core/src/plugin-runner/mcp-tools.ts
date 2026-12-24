// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type PluginManifest, readMcpValue } from "@weft/plugin-manifest";
import type pg from "pg";
import { copyOfficialPlugin, officialPlugin } from "../plugin-integrity/index.ts";
import { repositoryRoot } from "../repository-root.ts";
import { mcpToolName, mcpToolNames } from "../tools/mcp-name.ts";
import { type ApprovedRead, verifyPrivate, writeTool } from "./assistant-write.ts";

export type { WriteBinding } from "./assistant-write.ts";

import { type AssistantTransaction, runAssistantRead } from "./assistant-read.ts";
import { queueTicket } from "./index.ts";
import { MCP_LAUNCHER_SOCKET } from "./launcher-protocol.ts";
import { RunnerError } from "./protocol.ts";
import { startTargetSupervisor, targetLauncherReady } from "./supervisor.ts";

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
        from (select *,null::uuid as revision from weft.assistant_private_reads() union all select * from weft.assistant_private_writes()) r
        where $1::text is null or 'plugin_' || replace(action,'.','_') = $1
      ) candidates where matches=1`,
          [requested],
        )
      ).rows,
  );
}
/** What a job and the checks of its answer may still need after the wait. */
const JOB_RESERVE_MS = 4_000;
/** The part of the caller's own time that it may spend in the queue. */
export const queueWait = (expires: number, now = performance.now()): number =>
  Math.max(1, Math.floor(expires - now - JOB_RESERVE_MS));

/** A busy server can be asked again soon. An unavailable plugin cannot. */
export function toolError(
  error: unknown,
): "plugin_result_withdrawn" | "plugin_busy" | "plugin_unavailable" {
  const code = error instanceof RunnerError ? error.code : undefined;
  if (code === "plugin_result_withdrawn") return code;
  return code === "runner_busy" || code === "busy" || code === "not_started"
    ? "plugin_busy"
    : "plugin_unavailable";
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
    const reads = candidates.flatMap(({ installation, manifest, privateRow }) =>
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
                      queue: {
                        ...queueTicket("background", company, undefined, plugin),
                        waitMs: queueWait(broker.expires),
                      },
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
                return { error: toolError(error) } as const;
              }
            },
          },
        ];
      }),
    );
    const writes = candidates.flatMap(({ privateRow }) =>
      privateRow?.revision ? writeTool(privateRow) : [],
    );
    const catalogue = [...reads, ...writes];
    const counts = new Map<string, number>();
    for (const { tool } of catalogue) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
    return catalogue.filter(({ tool }) => counts.get(tool.name) === 1);
  };
}
