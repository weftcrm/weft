// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import {
  checkStoredManifest,
  type InteractiveCard,
  isPluginId,
  MAX_INTERACTIVE_INPUT_BYTES,
  MAX_INTERACTIVE_OUTPUT_BYTES,
  readInteractiveValue,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import {
  commitPluginRecords,
  issuePluginContext,
  liveConsent,
  PluginContextContendedError,
  type PluginContextTarget,
  type PluginRecordWrite,
  pluginRecordJson,
  readPluginRecord,
  releasePluginContext,
} from "../plugin-context.ts";
import { loadPrivatePlugin, type PrivatePluginOptions } from "../plugins.ts";
import { repositoryRoot } from "../repository-root.ts";
import { type InteractiveWork, queueTicket, startTargetPluginRunner } from "./index.ts";
import { RunnerError, UUID } from "./protocol.ts";

/** What a page asks for. Everything in it is untrusted. */
export interface InteractiveRequest {
  readonly pluginId: string;
  readonly contactId: string;
  readonly operation: unknown;
  readonly input: unknown;
  /** One UUID for one intention to write. The page sends it again after a lost answer. */
  readonly key?: unknown;
  /** Ends when the person leaves the page. */
  readonly signal: AbortSignal;
}

export type InteractiveAnswer =
  | {
      readonly status: "ok";
      readonly output: Readonly<Record<string, unknown>>;
      readonly repeated: boolean;
    }
  | { readonly status: InteractiveRefusal };
export type InteractiveRefusal =
  | "invalid"
  | "permission_lost"
  | "consent_missing"
  | "plugin_disabled"
  | "plugin_invalid"
  | "plugin_updated"
  /** Nothing ran or was saved. The same call can be sent again. */
  | "busy"
  | "unavailable"
  | "failed"
  | "invalid_output"
  | "conflict"
  | "key_reused"
  /** Saved before, but the stored answer cannot be read with this version of the plugin. */
  | "result_unavailable"
  | "cancelled";

const READ_MS = 500;
const COMMIT_MS = 2_000;
const RECEIPT_LABEL = "Operation receipt";
/** Below the 16 KiB of one record value, with room for its own fields. */
const RECEIPT_PART_BYTES = 15_000;
/** The largest output needs five parts. */
const RECEIPT_PARTS = 5;

/** JSON text without the strings PostgreSQL refuses, or undefined. */
function jsonWithin(value: unknown, limit: number): string | undefined {
  try {
    const text = pluginRecordJson(value);
    return Buffer.byteLength(text) <= limit ? text : undefined;
  } catch {
    return undefined;
  }
}

function utf8Parts(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > RECEIPT_PART_BYTES) {
      parts.push(part);
      part = "";
      bytes = 0;
    }
    part += character;
    bytes += size;
  }
  return [...parts, part];
}

export function receiptWrites(
  resource: string,
  key: string,
  hash: string,
  output: string,
): PluginRecordWrite[] {
  const parts = utf8Parts(output);
  return parts.map((part, index) => ({
    op: "create",
    resource,
    recordKey: `${key}-${index}`,
    fields: {
      label: RECEIPT_LABEL,
      value: index === 0 ? { hash, parts: parts.length, output: part } : { output: part },
    },
  }));
}

type Receipt = { hash: string; output: unknown } | { damaged: true } | undefined;

async function readReceipt(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  resource: string,
  key: string,
  signal: AbortSignal,
): Promise<Receipt | "denied" | "timeout"> {
  const read = (index: number) =>
    readPluginRecord(pool, target, token, resource, `${key}-${index}`, ["value"], {
      signal,
      statementTimeoutMs: READ_MS,
    });
  const first = await read(0);
  if (first.status === "missing") return undefined;
  if (first.status === "timeout") return "timeout";
  if (first.status !== "ok") return "denied";
  const { hash, parts, output } = (first.record.value ?? {}) as Record<string, unknown>;
  if (
    typeof hash !== "string" ||
    typeof parts !== "number" ||
    typeof output !== "string" ||
    !(parts >= 1 && parts <= RECEIPT_PARTS)
  )
    return { damaged: true };
  let text = output;
  for (let index = 1; index < parts; index++) {
    const next = await read(index);
    if (next.status === "timeout") return "timeout";
    const part = next.status === "ok" && (next.record.value as { output?: unknown } | null)?.output;
    if (typeof part !== "string") return { damaged: true };
    text += part;
  }
  try {
    return { hash, output: JSON.parse(text) };
  } catch {
    return { damaged: true };
  }
}

/** Issue a short context, use it and give it back. Null when the person may not go on. */
async function withContext<T>(
  pool: pg.Pool,
  target: PluginContextTarget,
  use: (token: string) => Promise<T>,
): Promise<T | null> {
  const token = await issuePluginContext(pool, target);
  if (token === null) return null;
  try {
    return await use(token);
  } finally {
    // A context that is not given back ends by itself in thirty seconds.
    await releasePluginContext(pool, target, token).catch(() => undefined);
  }
}

/**
 * Run one declared operation for a person who waits on one contact.
 *
 * Everything that can refuse the call is checked before it queues, again when its turn comes,
 * while it runs, and in the transaction that saves it. The answer leaves only after that last
 * check. No error of this function carries the input, the output or a name.
 */
export async function runInteractiveOperation(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  actor: PersonActor,
  request: InteractiveRequest,
  options: PrivatePluginOptions = {},
): Promise<InteractiveAnswer> {
  const { signal } = request;
  try {
    return await interactive(business, jobs, companyId, actor, request, options);
  } catch (error) {
    if (signal.aborted) return { status: "cancelled" };
    if (error instanceof PluginContextContendedError) return { status: "busy" };
    if (error instanceof RunnerError)
      return { status: error.code === "runner_busy" ? "busy" : "unavailable" };
    throw error;
  }
}

async function interactive(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  actor: PersonActor,
  request: InteractiveRequest,
  options: PrivatePluginOptions,
): Promise<InteractiveAnswer> {
  const { pluginId, contactId, operation, signal } = request;
  const refused = (status: InteractiveRefusal) => ({ status }) as const;
  if (
    !isPluginId(pluginId) ||
    !UUID.test(contactId) ||
    contactId === companyId ||
    typeof operation !== "string" ||
    actor.credential.kind !== "web"
  )
    return refused("invalid");
  const store = options.store ?? process.env.WEFT_PLUGIN_ARTEFACT_STORE;
  if (!store) return refused("unavailable");
  const pkg = await loadPrivatePlugin(jobs, companyId, pluginId, null, options);
  if (!pkg) return refused("plugin_disabled");
  if (pkg.answer !== "verified" || !pkg.digest) return refused("plugin_invalid");
  const checked = checkStoredManifest(pkg.manifest);
  if (!checked.ok) return refused("plugin_invalid");
  const { manifest } = checked;
  const action = manifest.actions.find((a) => `${a.id}@${a.version}` === operation);
  const card: InteractiveCard | undefined = action?.interactive;
  if (!action || !card) return refused("invalid");
  const input = readInteractiveValue(request.input, card.inputSchema);
  const inputText = input && jsonWithin(input, MAX_INTERACTIVE_INPUT_BYTES);
  if (!input || inputText === undefined) return refused("invalid");
  const receipt = card.receipt;
  const key = typeof request.key === "string" ? request.key.toLowerCase() : undefined;
  // A read has nothing to repeat, and a write without a key could happen twice.
  if (receipt === undefined ? request.key !== undefined : !key || !UUID.test(key))
    return refused("invalid");
  const hash = createHash("sha256")
    .update(JSON.stringify([operation, contactId.toLowerCase(), actor.id.toLowerCase(), inputText]))
    .digest("hex");
  const target: PluginContextTarget = {
    companyId,
    actor,
    pluginId,
    publisher: manifest.publisher,
    operation: "core.plugin.records@1",
    targetId: contactId,
  };

  /** The answer of an earlier call with this key, or undefined when there is none. */
  const earlier = async (token: string): Promise<InteractiveAnswer | undefined> => {
    if (card.purpose !== undefined) {
      const consent = await liveConsent(business, target, token, card.purpose, {
        signal,
        statementTimeoutMs: READ_MS,
      });
      if (consent !== "yes") return refused("consent_missing");
    }
    if (receipt === undefined || !key) return undefined;
    const found = await readReceipt(business, target, token, receipt, key, signal);
    if (found === undefined) return undefined;
    if (found === "denied") return refused("permission_lost");
    if (found === "timeout") return refused("busy");
    if ("damaged" in found) return refused("result_unavailable");
    if (found.hash !== hash) return refused("key_reused");
    const output = readInteractiveValue(found.output, card.outputSchema);
    return output ? { status: "ok", output, repeated: true } : refused("result_unavailable");
  };

  // Refuse before the queue what cannot be allowed after it.
  const before = await withContext(business, target, async (token) => ({
    answer: await earlier(token),
  }));
  if (before === null) return refused("permission_lost");
  if (before.answer) return before.answer;

  /** Say why a call lost its right to go on, from what is true now. */
  const lost = async (): Promise<InteractiveAnswer> => {
    const live = await loadPrivatePlugin(jobs, companyId, pluginId, null, options);
    if (!live) return refused("plugin_disabled");
    if (live.answer !== "verified") return refused("plugin_invalid");
    if (live.revision !== pkg.revision) return refused("plugin_updated");
    return (await withContext(business, target, earlier)) ?? refused("permission_lost");
  };

  let produced: { value: unknown } | undefined;
  const staged: PluginRecordWrite[] = [];
  const work: InteractiveWork = {
    operation,
    input,
    manifest,
    stored: pkg.manifest,
    writes: receipt !== undefined,
    ...(card.purpose !== undefined && { purpose: card.purpose }),
    ...(receipt !== undefined && { receipt }),
    signal,
    result(value) {
      produced = { value };
    },
    staged,
  };
  const runner = await startTargetPluginRunner(
    {
      releaseRoot: options.checkoutRoot ?? repositoryRoot(),
      artefactStore: store,
      artefacts: {},
      privateOptions: options,
      queue: queueTicket("person", companyId, actor.id, pluginId),
      signal,
    },
    { business, jobs },
  );
  let outcome: string | null;
  try {
    // Issued only now: the wait costs the job none of its time, and rights are read again.
    outcome = await withContext(business, target, (token) =>
      runner.runPluginRecords(target, token, work),
    );
  } finally {
    await runner.close();
  }
  signal.throwIfAborted();
  if (outcome === null || outcome === "context_denied") return lost();
  if (outcome === "plugin_changed") return refused("plugin_updated");
  if (outcome === "runner_busy" || outcome === "busy") return refused("busy");
  if (outcome !== "complete") return refused("failed");
  const output = produced && readInteractiveValue(produced.value, card.outputSchema);
  const outputText = output && jsonWithin(output, MAX_INTERACTIVE_OUTPUT_BYTES);
  if (!output || outputText === undefined) return refused("invalid_output");

  const saved = await withContext(business, target, (token) =>
    commitPluginRecords(
      business,
      target,
      token,
      receipt !== undefined && key ? receiptWrites(receipt, key, hash, outputText) : [],
      staged,
      {
        digest: pkg.digest as string,
        publisher: manifest.publisher,
        version: manifest.version,
        manifest: pkg.manifest,
        ...(card.purpose !== undefined && { purpose: card.purpose }),
      },
      { signal, statementTimeoutMs: COMMIT_MS },
    ),
  );
  switch (saved) {
    case "saved":
      return { status: "ok", output, repeated: false };
    case "repeated":
      // The same call, sent twice at once: the first one saved, and its answer is the answer.
      return (await withContext(business, target, earlier)) ?? lost();
    case null:
    case "denied":
      return lost();
    case "timeout":
      return refused("busy");
    case "conflict":
    case "consent_missing":
      return refused(saved);
    case "invalid":
      return refused("invalid_output");
  }
}
