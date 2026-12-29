// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from "node:crypto";
import {
  checkPersonalDocument,
  checkStoredManifest,
  type DocumentProblem,
  type InteractiveCard,
  isPluginId,
  MAX_INTERACTIVE_INPUT_BYTES,
  MAX_INTERACTIVE_OUTPUT_BYTES,
  type PluginTheme,
  readInteractiveValue,
} from "@weft/plugin-manifest";
import type { FontKey } from "@weft/theme";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { readAppearance } from "../appearance.ts";
import { hasContact } from "../contacts.ts";
import {
  checkInteractive,
  type FrozenDocument,
  interactiveStart,
  issuePluginContext,
  mayIssuePluginContext,
  PluginContextContendedError,
  type PluginContextTarget,
  type PluginRecordWrite,
  pluginRecordJson,
  releasePluginContext,
} from "../plugin-context.ts";
import type { DocumentTemplate } from "../plugin-integrity/document.ts";
import { integrityUnavailable } from "../plugin-integrity/index.ts";
import { pluginSettings, pluginTrustConfig } from "../plugin-integrity/private.ts";
import { isOtherContact } from "../plugin-screen.ts";
import { pluginTheme } from "../plugin-theme.ts";
import { loadPrivatePlugin, type PrivatePluginOptions } from "../plugins.ts";
import { repositoryRoot } from "../repository-root.ts";
import { type InteractiveWork, queueTicket, startTargetPluginRunner } from "./index.ts";
import { MCP_LAUNCHER_SOCKET } from "./launcher-protocol.ts";
import { RunnerError, UUID } from "./protocol.ts";

/** What a page asks for. Everything in it is untrusted. */
export interface InteractiveRequest {
  readonly pluginId: string;
  readonly contactId: string;
  readonly operation: unknown;
  readonly input: unknown;
  /** One UUID for one intention to write. The page sends it again after a lost answer. */
  readonly key?: unknown;
  /** The screen that asks, and the package it was drawn from. */
  readonly screen?: {
    readonly id: string;
    readonly packageDigest: string;
    /**
     * The contact in the other place of a screen for two. The operation never sees it: the call
     * only stops when this person may no longer work on it.
     */
    readonly otherId?: string;
  };
  /** Ends when the person leaves the page. */
  readonly signal: AbortSignal;
}

export interface InteractiveOptions extends PrivatePluginOptions {
  /** One of the fonts that Weft carries, for a document whose style asks for it. */
  readonly font?: (key: FontKey) => Promise<Uint8Array>;
}

export type InteractiveAnswer =
  | { readonly status: "ok"; readonly output: Readonly<Record<string, unknown>> }
  /** This key was saved before. Weft keeps no answer: ask a read operation for the present state. */
  | { readonly status: "already_saved" }
  /** The document broke a rule: where and which one, for the author. Never what it said. */
  | { readonly status: "invalid_output"; readonly problem: DocumentProblem }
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
  /** The document needs a name that this person may not read. Nothing ran. */
  | "names_hidden"
  /** This contact has as many personal documents as Weft keeps. */
  | "document_limit"
  | "key_reused"
  | "cancelled";

const READ_MS = 500;
const COMMIT_MS = 2_000;

/** Why no runner opens, from this process or from the launcher. The log prints no other code. */
const OPEN_CODES: ReadonlySet<string> = new Set([
  "barrier_report_failed",
  "barrier_report_mismatch",
  "barrier_report_missing",
  "barrier_report_time",
  "barrier_report_stale",
  "barrier_report_tampered",
  "barrier_unavailable",
  "cleanup_failed",
  "invalid_artefact",
  "invalid_launch_request",
  "invalid_limits",
  "invalid_runtime_image",
  "launcher_timeout",
  "protocol",
  "runner_unavailable",
  "runtime_failed",
  "size",
  "stopped",
  "unsupported_platform",
]);

/** The code can be any text that came from the socket of the launcher. */
export const openReason = ({ code }: { readonly code: string }) =>
  OPEN_CODES.has(code) ? code : "other";

function unavailable(error: { readonly code: string }): InteractiveAnswer {
  console.error("weft plugin runner: interactive operation unavailable", openReason(error));
  return { status: "unavailable" };
}

/** JSON text without the strings PostgreSQL refuses, or undefined. */
function jsonWithin(value: unknown, limit: number): string | undefined {
  try {
    const text = pluginRecordJson(value);
    return Buffer.byteLength(text) <= limit ? text : undefined;
  } catch {
    return undefined;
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
  options: InteractiveOptions = {},
): Promise<InteractiveAnswer> {
  const { signal } = request;
  let started = false;
  // `busy` promises that the plugin did not start, whatever was too slow after it did.
  const busy = (): InteractiveAnswer => ({ status: started ? "failed" : "busy" });
  try {
    const answer = await interactive(business, jobs, companyId, actor, request, options, (sent) => {
      started = sent;
    });
    return answer.status === "busy" ? busy() : answer;
  } catch (error) {
    if (signal.aborted) return { status: "cancelled" };
    if (error instanceof PluginContextContendedError) return busy();
    if (!(error instanceof RunnerError)) throw error;
    if (error.code === "runner_busy" || error.code === "not_started") return busy();
    return unavailable(error);
  }
}

/**
 * The template of a document with the look of the company at this moment, read once: the plugin
 * draws with the same values that the copy keeps. Paper is white, so they are the light ones.
 */
async function dressed(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  template: DocumentTemplate,
  font: InteractiveOptions["font"],
): Promise<DocumentTemplate & { readonly theme: PluginTheme }> {
  const theme = pluginTheme((await readAppearance(business, companyId, actor)).theme, "light");
  if (!template.style.includes("--weft-font")) return { ...template, theme };
  if (!font) throw new Error("The font of the company cannot be read here");
  const themeFont = Buffer.from(await font(theme.font)).toString("base64");
  return { ...template, theme, themeFont };
}

async function interactive(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  actor: PersonActor,
  request: InteractiveRequest,
  options: InteractiveOptions,
  started: (sent: boolean) => void,
): Promise<InteractiveAnswer> {
  const { pluginId, contactId, operation, signal } = request;
  const refused = (status: InteractiveRefusal) => ({ status }) as const;
  if (!UUID.test(contactId) || contactId === companyId || actor.credential.kind !== "web")
    return refused("invalid");
  // Before anything about the plugin: without this right there is one answer for every request.
  if (!(await hasContact(business, companyId, actor, contactId))) return refused("permission_lost");
  if (!isPluginId(pluginId) || typeof operation !== "string") return refused("invalid");
  const settings = pluginSettings();
  const store = options.store ?? settings.store;
  if (!store) {
    integrityUnavailable("private_artefact_store", undefined, "WEFT_INTERACTIVE_PLUGIN_STORE");
    return refused("unavailable");
  }
  const trusted: PrivatePluginOptions = {
    ...options,
    store,
    trust: options.trust !== undefined ? options.trust : await pluginTrustConfig(),
  };
  const pkg = await loadPrivatePlugin(jobs, companyId, pluginId, null, { ...trusted, operation });
  if (!pkg) return refused("plugin_disabled");
  if (pkg.answer === "restore_review") return refused("permission_lost");
  if (pkg.answer !== "verified" || !pkg.digest) return refused("plugin_invalid");
  const { screen } = request;
  // A page drawn from another package may not speak for this one.
  if (screen && screen.packageDigest !== pkg.packageDigest) return refused("plugin_updated");
  const checked = checkStoredManifest(pkg.manifest);
  if (!checked.ok) return refused("plugin_invalid");
  const { manifest } = checked;
  const otherId = screen?.otherId;
  if (
    screen &&
    !manifest.screens?.some(
      ({ id, operations, people }) =>
        id === screen.id &&
        operations.includes(operation) &&
        (otherId === undefined || (people === 2 && isOtherContact(otherId, contactId))),
    )
  )
    return refused("invalid");
  const action = manifest.actions.find((a) => `${a.id}@${a.version}` === operation);
  const card: InteractiveCard | undefined = action?.interactive;
  if (!action || !card) return refused("invalid");
  const { template } = pkg;
  if ((card.document !== undefined) !== (template !== undefined)) return refused("plugin_invalid");
  const input = readInteractiveValue(request.input, card.inputSchema);
  const inputText = input && jsonWithin(input, MAX_INTERACTIVE_INPUT_BYTES);
  if (!input || inputText === undefined) return refused("invalid");
  const writes = action.risk === "internal_write";
  const key = typeof request.key === "string" ? request.key.toLowerCase() : undefined;
  // A read has nothing to repeat, and a write without a key could happen twice.
  if (writes ? !key || !UUID.test(key) : request.key !== undefined) return refused("invalid");
  const target: PluginContextTarget = {
    companyId,
    actor,
    pluginId,
    publisher: manifest.publisher,
    operation: "core.plugin.records@1",
    targetId: contactId,
    interactive: operation,
  };
  const check = {
    digest: pkg.digest,
    publisher: manifest.publisher,
    version: manifest.version,
    manifest: pkg.manifest,
    ...(key !== undefined && {
      once: { key, input: createHash("sha256").update(inputText).digest("hex") },
    }),
  };

  /** Two people sit in front of this screen: the right on one is not the right on the other. */
  const mayUseOther = async () =>
    otherId === undefined ||
    ((await hasContact(business, companyId, actor, otherId)) &&
      (await mayIssuePluginContext(business, { ...target, targetId: otherId })));

  /** Why the call cannot go on, or that it was saved before. Undefined when it may run. */
  const settled = async (token: string): Promise<InteractiveAnswer | undefined> => {
    const status = await checkInteractive(business, target, token, check, undefined, {
      signal,
      statementTimeoutMs: READ_MS,
    });
    if (status === "ready") return undefined;
    if (status === "denied") return refused("permission_lost");
    return status === "timeout" ? refused("busy") : { status };
  };

  /** Say why a call lost its right to go on, from what is true now. */
  const lost = async (): Promise<InteractiveAnswer> => {
    if (!(await hasContact(business, companyId, actor, contactId)))
      return refused("permission_lost");
    const live = await loadPrivatePlugin(jobs, companyId, pluginId, null, trusted);
    if (!live) return refused("plugin_disabled");
    if (live.answer === "restore_review") return refused("permission_lost");
    if (live.answer !== "verified") return refused("plugin_invalid");
    if (live.revision !== pkg.revision) return refused("plugin_updated");
    return (await withContext(business, target, settled)) ?? refused("permission_lost");
  };

  // Refuse before the queue what cannot be allowed after it.
  const before = await withContext(business, target, async (token) => ({
    answer: await settled(token),
  }));
  if (before === null || before.answer?.status === "permission_lost") return lost();
  if (before.answer) return before.answer;
  if (!(await mayUseOther())) return refused("permission_lost");
  // Asked again at the start, because a right can go while the call waits.
  if (
    card.names &&
    (
      await withContext(business, target, (token) =>
        interactiveStart(business, target, token, { signal, statementTimeoutMs: READ_MS }),
      )
    )?.names === null
  )
    return refused("names_hidden");

  let frozen: (DocumentTemplate & { readonly theme: PluginTheme }) | undefined;
  try {
    frozen = template && (await dressed(business, companyId, actor, template, options.font));
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "42501") return lost();
    console.error("weft plugin runner: the theme of a document cannot be read");
    return refused("unavailable");
  }

  let produced: { value: unknown } | undefined;
  const staged: PluginRecordWrite[] = [];
  const read = new Set<string>();
  const work: InteractiveWork = {
    operation,
    input,
    manifest,
    stored: pkg.manifest,
    // A document needs a key like a write, but only the declared effect opens the records.
    writes: action.effects.includes("records.write"),
    reads: card.reads ?? [],
    linked: card.linked ?? [],
    ...(card.purpose !== undefined && { purpose: card.purpose }),
    signal,
    document: template !== undefined,
    ...(frozen && { theme: frozen.theme }),
    started: () => started(true),
    result(value) {
      produced = { value };
    },
    staged,
    read,
  };
  const runner = await startTargetPluginRunner(
    {
      releaseRoot: options.checkoutRoot ?? repositoryRoot(),
      artefactStore: store,
      artefacts: {},
      privateOptions: trusted,
      queue: queueTicket("person", companyId, actor.id, pluginId),
      signal,
      // The published store belongs to the persistent launcher, which has its own socket.
      ...(options.store === undefined && settings.published && { socketPath: MCP_LAUNCHER_SOCKET }),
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
  // Certain, also when the start was on its way: the launcher kept it from the plugin.
  if (outcome === "not_started") started(false);
  if (work.hidden) return refused("names_hidden");
  if (outcome === null || outcome === "context_denied") return lost();
  if (outcome === "plugin_changed") return refused("plugin_updated");
  // The server was full or too slow, and nothing of the plugin ran.
  if (outcome === "runner_busy" || outcome === "busy" || outcome === "not_started")
    return refused("busy");
  // The runner could not start the plugin, or could not prove that it cleaned up after it.
  if (["runner_unavailable", "cleanup_failed", "barrier_unavailable"].includes(outcome))
    return unavailable({ code: outcome });
  // The runner stops an answer larger than its frame before anybody can read it.
  if (template && outcome === "size")
    return { status: "invalid_output", problem: { code: "too_large", path: "document" } };
  if (outcome !== "complete") return refused("failed");
  let document: FrozenDocument | undefined;
  let output: Readonly<Record<string, unknown>>;
  if (template && frozen) {
    const made = checkPersonalDocument(produced?.value, template.drawings);
    if (!made.ok) return { status: "invalid_output", problem: made.problem };
    const id = randomUUID();
    const { lang } = made.value;
    document = { id, template: JSON.stringify(frozen), lang, content: made.text };
    // The page learns which document it is, and asks for it like anybody else.
    output = { document: id };
  } else {
    const values =
      produced && card.outputSchema && readInteractiveValue(produced.value, card.outputSchema);
    if (!values || jsonWithin(values, MAX_INTERACTIVE_OUTPUT_BYTES) === undefined)
      return refused("invalid_output");
    output = values;
  }

  // The call can have waited for its turn, and worked for seconds.
  if (!(await mayUseOther())) return refused("permission_lost");
  const saved = await withContext(business, target, (token) =>
    checkInteractive(
      business,
      target,
      token,
      check,
      {
        read,
        start: work.start,
        ...(writes && { writes: staged }),
        ...(document && { document }),
      },
      { signal, statementTimeoutMs: COMMIT_MS },
    ),
  );
  if (saved === "ready") return { status: "ok", output };
  if (saved === null || saved === "denied") return lost();
  if (saved === "timeout") return refused("busy");
  if (saved === "invalid") return refused("invalid_output");
  // `already_saved` too: the same call was sent twice at once, and the other one saved.
  return { status: saved };
}
