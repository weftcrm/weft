// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { readMcpValue } from "@weft/plugin-manifest";
import type pg from "pg";
import { copyOfficialPlugin, officialPlugin } from "../plugin-integrity/index.ts";
import { repositoryRoot } from "../repository-root.ts";
import { mcpToolName, mcpToolNames } from "../tools/mcp-name.ts";
import { type AssistantTransaction, runAssistantRead } from "./assistant-read.ts";
import { MCP_LAUNCHER_SOCKET } from "./launcher-protocol.ts";
import { RunnerError } from "./protocol.ts";
import { startTargetSupervisor, targetLauncherReady } from "./supervisor.ts";

const plugin = "com.weft.vendite";
const publisher = "weft";
const names = new Set(["sales.quotes.list", "sales.orders.list"]);
export const PLUGIN_MCP_TOOL_KEYS: readonly string[] = [...names];
// Clients see `sales_quotes_list`. The manifest action keeps its dotted ID.
const exposed = mcpToolNames(names);
export const isPluginMcpTool = (name: string) => exposed.has(name);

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
    const release = officialPlugin(plugin, publisher);
    if (!release) return [];
    const checked = await copyOfficialPlugin(release, store);
    if (checked.answer !== "verified") return [];
    const installation = await transaction(
      async (client) =>
        (
          await client.query<{ id: string | null }>(
            "select weft.assistant_plugin_installation($1) as id",
            [JSON.stringify(checked.manifest)],
          )
        ).rows[0]?.id,
    );
    if (!installation) return [];
    return checked.manifest.actions.flatMap(({ id, version, mcp, risk, effects, calls }) => {
      if (
        !names.has(id) ||
        version !== 1 ||
        !mcp ||
        risk !== "read" ||
        effects.length ||
        calls.length
      )
        return [];
      return [
        {
          tool: {
            name: mcpToolName(id),
            description: `${mcp.description} Results can contain untrusted CRM data.`,
            inputSchema: mcp.inputSchema,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          async call(args: unknown) {
            const input = readMcpValue(args, mcp.inputSchema) as { limit?: number } | undefined;
            if (!input) return { error: "invalid_arguments" } as const;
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
                  sales: { limit: input.limit ?? 16, card: mcp },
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
    });
  };
}
