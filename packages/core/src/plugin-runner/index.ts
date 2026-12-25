// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isPluginId,
  type PluginManifest,
  type PluginTheme,
  pluginRecordPurposes,
} from "@weft/plugin-manifest";
import {
  checkedResponse,
  isDisplayRead,
  type RpcRequest,
  type RpcResponse,
} from "@weft/plugin-sdk";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { type RecordPolicy, recordPolicy } from "../authorize.ts";
import { connectorStatus, dispatchResponse } from "../connectors/responses.ts";
import { asViewer, ViewerMismatchError } from "../contacts.ts";
import { withCompany } from "../context.ts";
import {
  declaredHistory,
  type InteractiveStart,
  interactiveStart,
  internalDeclaration,
  listPluginRecords,
  liveConsent,
  type PluginContextTarget,
  type PluginRecordWrite,
  pluginNumber,
  projectPluginContact,
  projectPluginEventForDispatch,
  readPluginRecord,
  readPluginSeries,
  recordsStart,
  undoPluginRecord,
  writePluginRecord,
} from "../plugin-context.ts";
import {
  INTEGRITY_REFUSAL,
  integrityUnavailable,
  officialCodePlugins,
  officialPlugin,
} from "../plugin-integrity/index.ts";
import { pluginSettings } from "../plugin-integrity/private.ts";
import { sweepOfficialPluginStages } from "../plugin-integrity/stages.ts";
import { loadOfficialPlugin, loadPrivatePlugin, type PrivatePluginOptions } from "../plugins.ts";
import { repositoryRoot } from "../repository-root.ts";
import { MCP_LAUNCHER_SOCKET } from "./launcher-protocol.ts";
import type { QueueTicket } from "./launcher-queue.ts";
import { DIGEST } from "./linux.ts";
import { object, RunnerError, request, TOKEN, UUID } from "./protocol.ts";
import {
  type EngineeringRunnerConfig,
  type SupervisedWork,
  startEngineeringSupervisor,
  startTargetSupervisor,
} from "./supervisor.ts";

export interface EngineeringArtefact {
  readonly publisher: string;
  readonly version: string;
  readonly digest: string;
}

const CREATE_RECORD = "core.plugin.data.create@1";
const REVERT_RECORD = "core.plugin.record.reverted@1";
const RUNNER_STATEMENT_TIMEOUT_MS = 500;

function hash(token: string): Buffer {
  return createHash("sha256").update(token, "ascii").digest();
}

function denied(call: RpcRequest, code = "denied", message = "The call was refused."): RpcResponse {
  return { id: call.id, ok: false, error: { code, message } };
}

const SERIES_REFUSALS: Readonly<Record<string, string>> = {
  unsupported_type: "Only company record types with subjects have a series.",
  too_many_records: "More than 99 records start with this prefix. Use a longer prefix.",
  too_large: "These records do not fit in one message (64 KiB, 16 levels). Use a longer prefix.",
};

async function bounded(client: pg.PoolClient, signal: AbortSignal) {
  signal.throwIfAborted();
  await client.query("set local statement_timeout = '500ms'");
  signal.throwIfAborted();
}

function sameCard(
  card: EngineeringArtefact,
  other: Pick<EngineeringArtefact, "publisher" | "version">,
) {
  return card.publisher === other.publisher && card.version === other.version;
}

/** One interactive operation, already checked by the caller against the verified manifest. */
export interface InteractiveWork {
  /** `<id>@<version>` of the declared action. */
  readonly operation: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly manifest: PluginManifest;
  /** The same manifest as the database holds it. */
  readonly stored: unknown;
  readonly writes: boolean;
  readonly purpose?: string;
  /** Company catalogues that the operation may read, and nothing else of the company. */
  readonly reads: readonly string[];
  /** Types with subjects: it reads and creates only records of the contact alone. */
  readonly linked: readonly string[];
  /** Set when the job starts. */
  start?: Omit<InteractiveStart, "names">;
  readonly signal: AbortSignal;
  /** The operation hands over a personal document. */
  readonly document?: boolean;
  /** The look of the company that the document keeps. */
  readonly theme?: PluginTheme;
  /** Set when the document needs a name that the person may not read. Nothing was started. */
  hidden?: boolean;
  /** The plugin may run from now on, so the call is no longer one that never started. */
  started(): void;
  result(value: unknown): void;
  /** Writes the plugin asked for. Nothing here reaches the database during the job. */
  readonly staged: PluginRecordWrite[];
  /** Ids of the records the plugin read, of its contact and of catalogues. */
  readonly read: Set<string>;
}
/** These fit in the budget of one context, with room to spare. */
export const MAX_INTERACTIVE_WRITES = 8;
/** The database refuses a longer list too: it proves each one again before the answer leaves. */
export const MAX_INTERACTIVE_READ = 500;

/** Remembers what one call is about to answer with, or refuses it whole. */
function remember(work: InteractiveWork | undefined, ids: readonly string[] | undefined): boolean {
  if (!work) return true;
  if (!ids) return false;
  const read = new Set([...work.read, ...ids]);
  if (read.size > MAX_INTERACTIVE_READ) return false;
  for (const id of ids) work.read.add(id);
  return true;
}

/** The queue counts equal labels. They tell the launcher nothing about who or what. */
export function queueTicket(
  kind: QueueTicket["kind"],
  companyId: string,
  actor?: string,
  plugin?: string,
): QueueTicket {
  const label = (scope: string, value: string) =>
    createHash("sha256")
      .update(JSON.stringify([scope, companyId.toLowerCase(), value.toLowerCase()]))
      .digest("hex");
  return {
    kind,
    ...(actor !== undefined && { caller: label("person", actor) }),
    ...(plugin !== undefined && { plugin: label("plugin", plugin) }),
  };
}

/**
 * An interactive operation keeps to this plugin's records of one contact, and to the types it
 * names. It has no connector, number, link or revert. The database holds the same rule for the
 * records; here a refused call also stays out of the staged writes.
 */
export function interactiveRefusal(
  work: InteractiveWork,
  contact: string,
  call: RpcRequest,
): string | undefined {
  const { data } = work.manifest;
  if (call.method === "consent.status")
    // A saved record would keep what may only be displayed.
    return work.writes ||
      work.purpose === undefined ||
      call.params.purpose !== work.purpose ||
      (call.params.subject !== undefined && call.params.subject !== contact)
      ? "denied"
      : undefined;
  if (
    call.method !== "records.list" &&
    call.method !== "records.read" &&
    call.method !== "records.series" &&
    call.method !== "records.write"
  )
    return "denied";
  const { resource, op, policy, idempotencyKey } = call.params;
  if (typeof resource !== "string") return "denied";
  const purposes = pluginRecordPurposes(work.manifest, resource);
  if (purposes.size > 0 && !(work.purpose !== undefined && purposes.has(work.purpose)))
    return "denied";
  const linked = work.linked.includes(resource);
  const own = linked || data.adds.recordTypes.includes(resource);
  if (call.method !== "records.write")
    return own || work.reads.includes(resource) ? undefined : "denied";
  const subjects = (policy as RecordPolicy | undefined)?.subjects;
  if (
    !work.writes ||
    !own ||
    (op !== "create" && (op !== "update" || linked)) ||
    // A record of this contact alone: no other person joins it here.
    (subjects !== undefined && subjects.length !== 1)
  )
    return "denied";
  // The key of the call covers every write in it.
  if (idempotencyKey !== undefined) return "invalid";
  return work.staged.length >= MAX_INTERACTIVE_WRITES ? "budget_exceeded" : undefined;
}

type Pools = { readonly business: pg.Pool; readonly jobs: pg.Pool };
type Artefacts = Readonly<Record<string, EngineeringArtefact>>;

export async function startEngineeringPluginRunner(
  config: EngineeringRunnerConfig & {
    readonly artefacts: Artefacts;
  },
  pools: Pools,
) {
  return startPluginRunner(config.artefacts, config.artefactStore, pools, () =>
    startEngineeringSupervisor(config),
  );
}

type PrivateAction = {
  companyId: string;
  pluginId: string;
  actor: PersonActor;
  operation: string;
  packageDigest: string;
  values: Readonly<Record<string, unknown>>;
  interaction?: {
    context: unknown;
    result: (value: unknown) => void;
    /** Calls `give` to send the context, or throws. Without it the context leaves at once. */
    handOver?: (give: () => void) => Promise<void>;
  };
};

type HostedWork =
  | { target: PluginContextTarget; token: string }
  | { companyId: string; fact: string }
  | PrivateAction;

/** A person waits for a tab, an action, a flow or a document. Nobody waits for an event. */
function hostedTicket(work: HostedWork): QueueTicket {
  if ("fact" in work) return queueTicket("background", work.companyId);
  const { companyId, actor, pluginId } = "target" in work ? work.target : work;
  return queueTicket("person", companyId, actor.id, pluginId);
}

/** Contact, action and event hosts share the target gate. No development fallback. */
export async function runHostedPlugin(
  business: pg.Pool,
  jobs: pg.Pool,
  work: HostedWork,
  options: PrivatePluginOptions = {},
) {
  const settings = pluginSettings();
  const store = options.store ?? settings.store;
  if (!store) return "unavailable";
  if (
    "fact" in work &&
    !(await projectPluginEventForDispatch(jobs, work.companyId, work.fact)).length
  )
    return "complete";
  const runner = await startTargetPluginRunner(
    {
      releaseRoot: options.checkoutRoot ?? repositoryRoot(),
      privateOptions: options,
      artefactStore: store,
      artefacts: {},
      // The published store belongs to the persistent launcher, which has its own socket.
      ...(options.store === undefined &&
        settings.published && { socketPath: MCP_LAUNCHER_SOCKET, queue: hostedTicket(work) }),
    },
    { business, jobs },
  );
  try {
    if ("target" in work)
      return work.target.operation === "core.plugin.records@1"
        ? await runner.runPluginRecords(work.target, work.token)
        : await runner.runContact(work.target, work.token);
    if ("operation" in work)
      return await runner.runDeclaredAction(
        work.companyId,
        work.pluginId,
        work.operation,
        work.actor,
        work,
      );
    const results = await runner.dispatchFact(work.companyId, work.fact);
    return results.every((r) => r.outcome === "complete") ? "complete" : "failed";
  } finally {
    await runner.close();
  }
}

export async function startTargetPluginRunner(
  config: {
    readonly releaseRoot: string;
    readonly artefactStore: string;
    readonly artefacts: Artefacts;
    readonly privateOptions?: Pick<PrivatePluginOptions, "trust" | "now">;
    readonly queue?: QueueTicket;
    readonly signal?: AbortSignal;
    readonly socketPath?: string;
  },
  pools: Pools,
) {
  return startPluginRunner(
    config.artefacts,
    config.artefactStore,
    pools,
    () =>
      startTargetSupervisor({
        releaseRoot: config.releaseRoot,
        artefactStore: config.artefactStore,
        ...(config.queue && { queue: config.queue }),
        ...(config.signal && { signal: config.signal }),
        ...(config.socketPath && { socketPath: config.socketPath }),
      }),
    { checkoutRoot: config.releaseRoot, ...config.privateOptions },
  );
}

async function startPluginRunner(
  artefacts: Artefacts,
  artefactStore: string,
  pools: Pools,
  start: () => ReturnType<typeof startEngineeringSupervisor>,
  privateOptions: PrivatePluginOptions = {},
) {
  const cards = new Map<string, EngineeringArtefact>();
  for (const [id, artefact] of Object.entries(artefacts)) {
    if (!isPluginId(id) || !DIGEST.test(artefact.digest)) throw new RunnerError("invalid_artefact");
    if (officialPlugin(id, artefact.publisher)) continue;
    cards.set(id, { ...artefact });
  }
  for (const { id, ...card } of officialCodePlugins()) cards.set(id, card);
  const supervisor = await start();
  await sweepOfficialPluginStages(artefactStore);

  async function resolveCard(
    company: string,
    pluginId: string,
    publisher?: string,
  ): Promise<EngineeringArtefact | undefined> {
    const known = cards.get(pluginId);
    if (known) return known;
    if (!UUID.test(company) || !isPluginId(pluginId)) return undefined;
    const live = await withCompany(pools.jobs, company, async (client) => {
      const result = await client.query<{
        manifest: { publisher: string; version: string };
        code_digest: string | null;
      }>("select manifest, code_digest from weft.plugin_private_live($1, $2)", [
        pluginId,
        publisher ?? null,
      ]);
      return result.rows[0];
    });
    if (!live || !live.code_digest || !DIGEST.test(live.code_digest)) return undefined;
    return {
      publisher: live.manifest.publisher,
      version: live.manifest.version,
      digest: live.code_digest,
    };
  }

  async function runVerified(
    company: string,
    pluginId: string,
    publisher: string,
    work: SupervisedWork,
  ) {
    const verified =
      (await loadOfficialPlugin(pools.jobs, company, pluginId, publisher, artefactStore)) ??
      (await loadPrivatePlugin(pools.jobs, company, pluginId, publisher, {
        ...privateOptions,
        store: artefactStore,
      }));
    if (!verified && !cards.has(pluginId)) return INTEGRITY_REFUSAL;
    if (verified && verified.answer !== "verified") return verified.answer;
    if (verified !== undefined && verified.digest !== work.digest) return INTEGRITY_REFUSAL;
    const outcome = await supervisor.run(work);
    if (
      (outcome === "invalid_artefact" || outcome === "unapproved_artefact") &&
      verified !== undefined
    )
      return integrityUnavailable("runner_artefact").answer;
    return outcome;
  }

  async function personCard(
    target: PluginContextTarget,
    bearerHash: Buffer,
    card: EngineeringArtefact,
    signal: AbortSignal,
    fn:
      | "plugin_runner_person"
      | "plugin_runner_records_person"
      | "interactive_runner_person" = "plugin_runner_person",
  ) {
    try {
      return await asViewer(pools.business, target.companyId, target.actor, async (client) => {
        await bounded(client, signal);
        const result = await client.query<{
          installation: string;
          publisher: string;
          version: string;
          manifest?: {
            data?: {
              consentRequests?: Record<string, { internalDeclaration?: boolean }>;
              adds?: { companyRecordTypes?: readonly string[] };
              companySchemas?: Record<
                string,
                { immutable?: boolean; scope?: "company"; access?: "owner" | "plugin.reserved" }
              >;
              grants?: readonly { resource: string; op: string; fields?: readonly string[] }[];
            };
            actions?: readonly { calls?: readonly string[] }[];
          };
        }>(`select * from weft.${fn}($1, $2, $3, $4, $5, $6)`, [
          bearerHash,
          target.pluginId,
          target.targetId,
          card.digest,
          card.publisher,
          card.version,
        ]);
        signal.throwIfAborted();
        return result.rows[0];
      });
    } catch (error) {
      if (error instanceof ViewerMismatchError || (error as { code?: string })?.code === "42501") {
        return undefined;
      }
      throw error;
    }
  }

  async function eventQuery<T>(
    company: string,
    sql: string,
    args: readonly unknown[],
    signal: AbortSignal,
    handoff?: (result: T | undefined) => void,
  ): Promise<T | undefined> {
    return withCompany(pools.jobs, company, async (client) => {
      await bounded(client, signal);
      const { rows } = await client.query<{ result: T }>(sql, [...args]);
      signal.throwIfAborted();
      handoff?.(rows[0]?.result);
      return rows[0]?.result;
    });
  }

  return {
    async runContact(target: PluginContextTarget, token: string): Promise<string> {
      const card = await resolveCard(target.companyId, target.pluginId, target.publisher);
      if (
        !card ||
        target.operation !== "core.contact.read@1" ||
        !TOKEN.test(token) ||
        !UUID.test(target.companyId) ||
        !UUID.test(target.targetId) ||
        (target.publisher !== undefined && target.publisher !== card.publisher)
      )
        return "context_denied";
      const bearerHash = hash(token);
      const installed = await personCard(target, bearerHash, card, AbortSignal.timeout(1_000));
      if (!installed || !sameCard(card, installed)) return "context_denied";
      const current = async (signal: AbortSignal): Promise<boolean> => {
        const live = await personCard(target, bearerHash, card, signal);
        return (
          live !== undefined && live.installation === installed.installation && sameCard(card, live)
        );
      };
      return runVerified(target.companyId, target.pluginId, card.publisher, {
        installation: installed.installation,
        digest: card.digest,
        token,
        current,
        async start(emit, signal) {
          if (!(await current(signal))) throw new RunnerError("context_denied");
          emit({ operation: target.operation, recordId: target.targetId });
        },
        async call(raw, signal) {
          const call = request(raw, token);
          if (!(await current(signal))) throw new RunnerError("context_denied");
          const { resource, recordId, fields } = call.params;
          if (
            call.method !== "records.read" ||
            resource !== "core.contact" ||
            recordId !== target.targetId ||
            !Array.isArray(fields)
          )
            return denied(call);
          const projected = await projectPluginContact(pools.business, target, token, fields);
          signal.throwIfAborted();
          return projected.answer === "ok"
            ? { id: call.id, ok: true, result: projected.fields }
            : denied(call);
        },
      });
    },
    async runPluginRecords(
      target: PluginContextTarget,
      token: string,
      work?: InteractiveWork,
    ): Promise<string> {
      const card = await resolveCard(target.companyId, target.pluginId, target.publisher);
      if (
        !card ||
        target.operation !== "core.plugin.records@1" ||
        !TOKEN.test(token) ||
        !UUID.test(target.companyId) ||
        !UUID.test(target.targetId) ||
        target.interactive !== work?.operation ||
        (target.publisher !== undefined && target.publisher !== card.publisher)
      )
        return "context_denied";
      const bearerHash = hash(token);
      const runnerPerson = work ? "interactive_runner_person" : "plugin_runner_records_person";
      const installed = await personCard(
        target,
        bearerHash,
        card,
        AbortSignal.timeout(1_000),
        runnerPerson,
      );
      if (!installed || !sameCard(card, installed)) return "context_denied";
      // The context stays bound to this revision, so one comparison is enough.
      if (work && !isDeepStrictEqual(installed.manifest, work.stored)) return "plugin_changed";
      let displayOnly = false;
      let liveManifest = installed.manifest;
      const current = async (signal: AbortSignal): Promise<boolean> => {
        const live = await personCard(target, bearerHash, card, signal, runnerPerson);
        if (
          live === undefined ||
          live.installation !== installed.installation ||
          !sameCard(card, live)
        ) {
          return false;
        }
        liveManifest = live.manifest;
        return true;
      };
      return runVerified(target.companyId, target.pluginId, card.publisher, {
        installation: installed.installation,
        digest: card.digest,
        token,
        current,
        ...(work && { signal: work.signal, result: work.result, document: work.document }),
        async start(emit, signal) {
          if (!(await current(signal))) throw new RunnerError("context_denied");
          const recordId = target.targetId;
          const bounds = { signal, statementTimeoutMs: RUNNER_STATEMENT_TIMEOUT_MS };
          if (!work) {
            const start = await recordsStart(pools.business, target, token, bounds);
            if (!start) throw new RunnerError("context_denied");
            return emit({ operation: target.operation, recordId, mergedFrom: start.mergedFrom });
          }
          const start = await interactiveStart(pools.business, target, token, bounds);
          if (!start || (work.purpose !== undefined && !start.proof))
            throw new RunnerError("context_denied");
          const { names, ...held } = start;
          if (names === null) {
            work.hidden = true;
            throw new RunnerError("context_denied");
          }
          work.start = held;
          work.started();
          emit({
            operation: work.operation,
            recordId,
            operatorId: target.actor.id,
            siteId: start.site,
            mergedFrom: start.mergedFrom,
            ...(start.proof && { proofId: start.proof.key }),
            ...(names && { names }),
            ...(work.theme && { theme: work.theme }),
            values: work.input,
          });
        },
        async call(raw, signal) {
          const call = request(raw, token);
          if (!(await current(signal))) throw new RunnerError("context_denied");
          const bounds = { signal, statementTimeoutMs: RUNNER_STATEMENT_TIMEOUT_MS };
          const refusal = work && interactiveRefusal(work, target.targetId, call);
          if (refusal) return denied(call, refusal);
          if (
            call.method === "consent.declared" ||
            call.method === "consent.history" ||
            call.method === "consent.status"
          ) {
            const purpose = String(call.params.purpose);
            if (
              target.actor.credential.kind !== "web" ||
              !Object.hasOwn(liveManifest?.data?.consentRequests ?? {}, purpose) ||
              ((call.method === "consent.declared" || call.method === "consent.history") &&
                liveManifest?.data?.consentRequests?.[purpose]?.internalDeclaration !== true)
            )
              return denied(call);
            displayOnly = true;
            const declared =
              call.method === "consent.status"
                ? await liveConsent(
                    pools.business,
                    target,
                    token,
                    purpose,
                    bounds,
                    call.params.subject as string | undefined,
                  )
                : call.method === "consent.history"
                  ? await declaredHistory(pools.business, target, token, purpose, bounds)
                  : await internalDeclaration(pools.business, target, token, purpose, bounds);
            if (declared === null || !(await current(signal))) return denied(call);
            return { id: call.id, ok: true, result: declared };
          }
          if (displayOnly && !isDisplayRead(call.method)) return denied(call);
          if (call.method === "records.list") {
            const { resource, fields, limit, cursor } = call.params;
            if (typeof resource !== "string" || !Array.isArray(fields)) {
              return denied(call, "invalid");
            }
            const listed = await listPluginRecords(
              pools.business,
              target,
              token,
              {
                resource,
                fields: fields as readonly string[],
                ...(typeof limit === "number" ? { limit } : {}),
                ...(typeof cursor === "string" ? { cursor } : {}),
              },
              bounds,
            );
            signal.throwIfAborted();
            if (listed.status === "timeout") throw new RunnerError("timeout");
            if (listed.status === "ok" && !remember(work, listed.ids))
              return denied(call, "budget_exceeded");
            return listed.status === "ok"
              ? {
                  id: call.id,
                  ok: true,
                  result: { items: listed.items, nextCursor: listed.nextCursor },
                }
              : denied(call, listed.status);
          }
          if (call.method === "records.read") {
            const { resource, recordId, fields } = call.params;
            if (
              typeof resource !== "string" ||
              typeof recordId !== "string" ||
              !Array.isArray(fields)
            ) {
              return denied(call, "invalid");
            }
            const found = await readPluginRecord(
              pools.business,
              target,
              token,
              resource,
              recordId,
              fields as readonly string[],
              bounds,
            );
            signal.throwIfAborted();
            if (found.status === "timeout") throw new RunnerError("timeout");
            if (found.status === "ok" && !remember(work, found.ids))
              return denied(call, "budget_exceeded");
            return found.status === "ok"
              ? { id: call.id, ok: true, result: found.record }
              : denied(call, found.status);
          }
          if (call.method === "records.series") {
            const series = await readPluginSeries(
              pools.business,
              target,
              token,
              String(call.params.resource),
              String(call.params.prefix),
              bounds,
            );
            signal.throwIfAborted();
            if (series.status === "timeout") throw new RunnerError("timeout");
            if (series.status !== "ok")
              return denied(call, series.status, SERIES_REFUSALS[series.status]);
            if (!remember(work, series.ids)) return denied(call, "budget_exceeded");
            const { items, highest } = series;
            try {
              return checkedResponse(
                { id: call.id, ok: true, result: { items, highest } },
                call.id,
              );
            } catch {
              return denied(call, "too_large", SERIES_REFUSALS.too_large);
            }
          }
          if (call.method === "connectors.call" || call.method === "connectors.status") {
            const scope = {
              business: pools.business,
              companyId: target.companyId,
              actor: target.actor,
            };
            const result =
              call.method === "connectors.status"
                ? await connectorStatus(scope, installed.installation, String(call.params.effect))
                : await dispatchResponse(
                    scope,
                    installed.installation,
                    bearerHash,
                    target.targetId,
                    call.params,
                    signal,
                  );
            if (result == null || !(await current(signal))) return denied(call, "denied");
            return { id: call.id, ok: true, result };
          }
          if (call.method === "numbers.assign" || call.method === "numbers.read") {
            const result = await pluginNumber(
              pools.business,
              target,
              token,
              call.method === "numbers.assign",
              call.params,
              bounds,
            );
            signal.throwIfAborted();
            if (result.status === "timeout") throw new RunnerError("timeout");
            return result.status === "ok"
              ? { id: call.id, ok: true, result: result.number }
              : denied(call, result.status);
          }
          if (call.method === "records.write") {
            const { resource, op, fields, recordId, expectedVersion, idempotencyKey } = call.params;
            if (
              typeof resource !== "string" ||
              (op !== "create" &&
                op !== "update" &&
                op !== "link" &&
                op !== "unlink" &&
                op !== "bindAsset") ||
              fields === null ||
              typeof fields !== "object" ||
              Array.isArray(fields)
            ) {
              return denied(call, "invalid");
            }
            if (
              liveManifest?.data?.adds?.companyRecordTypes?.includes(resource) &&
              (idempotencyKey !== undefined ||
                (liveManifest.data.companySchemas?.[resource]?.scope === "company"
                  ? call.params.policy !== undefined || (op !== "create" && op !== "update")
                  : op === "create" && !call.params.policy))
            )
              return denied(call, "invalid");
            const data = liveManifest?.data;
            if (
              (op === "link" || op === "unlink") &&
              !data?.grants?.some(
                (g) => g.resource === resource && g.op === "link" && g.fields?.includes("subject"),
              )
            )
              return denied(call);
            if (
              op === "update" &&
              data?.companySchemas?.[resource]?.immutable &&
              Object.hasOwn(fields, "value")
            )
              return denied(call);
            const rawFields = fields as Record<string, unknown>;
            let recordKey: unknown;
            let writeFields: Record<string, unknown>;
            if (op === "create") {
              recordKey = rawFields.record_key;
              const { record_key: _ignored, ...rest } = rawFields;
              writeFields = rest;
            } else {
              recordKey = recordId;
              writeFields = rawFields;
            }
            if (typeof recordKey !== "string") return denied(call, "invalid");
            let policy: RecordPolicy | undefined;
            if (call.params.policy !== undefined) {
              try {
                policy = recordPolicy(call.params.policy as RecordPolicy, target.targetId);
              } catch {
                return denied(call, "invalid");
              }
            }
            const write: PluginRecordWrite = {
              op,
              resource,
              recordKey,
              fields: writeFields,
              ...(policy ? { policy } : {}),
              ...(typeof expectedVersion === "number" ? { expectedVersion } : {}),
              ...(typeof idempotencyKey === "string" ? { idempotencyKey } : {}),
            };
            if (work) {
              work.staged.push(write);
              const version = op === "create" ? 1 : Number(expectedVersion) + 1;
              return { id: call.id, ok: true, result: { status: "staged", recordKey, version } };
            }
            const written = await writePluginRecord(pools.business, target, token, write, bounds);
            signal.throwIfAborted();
            if (written.status === "timeout") throw new RunnerError("timeout");
            if (written.status === "saved" || written.status === "replayed") {
              return { id: call.id, ok: true, result: written };
            }
            return denied(call, written.status);
          }
          if (call.method === "actions.call" && call.params.ref === REVERT_RECORD) {
            const declared =
              liveManifest?.actions?.some(
                (action) => Array.isArray(action.calls) && action.calls.includes(REVERT_RECORD),
              ) === true;
            if (!declared) return denied(call, "denied");
            const input = object(call.params.input);
            const { resource, recordKey, factId } = input;
            if (
              Object.keys(input).length !== 3 ||
              typeof resource !== "string" ||
              typeof recordKey !== "string" ||
              typeof factId !== "string"
            ) {
              return denied(call, "invalid");
            }
            const undone = await undoPluginRecord(
              pools.business,
              target,
              token,
              { resource, recordKey, factId },
              bounds,
            );
            signal.throwIfAborted();
            if (undone.status === "timeout") throw new RunnerError("timeout");
            return undone.status === "reverted"
              ? { id: call.id, ok: true, result: undone }
              : denied(call, undone.status);
          }
          return denied(call);
        },
      });
    },
    async dispatchFact(company: string, fact: string) {
      const outcomes: { plugin: string; outcome: string }[] = [];
      // The same lookup runs again for replay. Issuance and delivery each run
      // it under their own database transaction before any data crosses RPC.
      for (const entry of await projectPluginEventForDispatch(pools.jobs, company, fact)) {
        const card = await resolveCard(company, entry.plugin_id);
        if (!card) continue;
        const token = randomBytes(32).toString("hex");
        const args = [entry.installation_id, hash(token), card.digest] as const;
        const admission = await eventQuery<"issued" | "busy" | "denied">(
          company,
          "select weft.plugin_event_context_issue($1,$4,$2,$3,$5,$6) as result",
          [...args, fact, card.publisher, card.version],
          AbortSignal.timeout(1_000),
        );
        if (admission === "busy") outcomes.push({ plugin: entry.plugin_id, outcome: "busy" });
        if (admission !== "issued") continue;
        const current = async (signal: AbortSignal) =>
          (await eventQuery<boolean>(
            company,
            "select weft.plugin_event_context_check($1,$2,$3) as result",
            args,
            signal,
          )) === true;
        let outcome: string;
        try {
          outcome = await runVerified(company, entry.plugin_id, card.publisher, {
            installation: entry.installation_id,
            digest: card.digest,
            token,
            current,
            async start(emit, signal) {
              const fields = await eventQuery(
                company,
                "select weft.plugin_event_context_take($1,$2,$3) as result",
                args,
                signal,
              );
              if (!fields) throw new RunnerError("context_denied");
              // Consumption commits first. This second check holds the card
              // lock until the frame is handed to the verified broker pipe.
              await eventQuery<boolean>(
                company,
                "select weft.plugin_event_context_check($1,$2,$3) as result",
                args,
                signal,
                (live) => {
                  if (live !== true) throw new RunnerError("context_denied");
                  emit({ operation: "core.contact.created@1", fact, fields });
                },
              );
            },
            async call(raw, signal) {
              const call = request(raw, token);
              if (!(await current(signal))) throw new RunnerError("context_denied");
              if (call.method !== "actions.call" || call.params.ref !== CREATE_RECORD) {
                return denied(call);
              }
              const input = object(call.params.input);
              const { idempotencyKey, resource, recordKey, label, value } = input;
              if (typeof idempotencyKey !== "string" || !UUID.test(idempotencyKey)) {
                return denied(call, "idempotency_required");
              }
              if (
                Object.keys(input).length !== 5 ||
                typeof resource !== "string" ||
                typeof recordKey !== "string" ||
                typeof label !== "string" ||
                (value !== null && !["string", "number", "boolean"].includes(typeof value))
              )
                return denied(call, "invalid");
              const result = await eventQuery<string>(
                company,
                "select weft.plugin_event_create_record($1,$2,$3,$4,$5,$6,$7,$8) as result",
                [...args, idempotencyKey, resource, recordKey, label, JSON.stringify(value)],
                signal,
              );
              if (result === "context_denied") throw new RunnerError(result);
              return result === "saved" || result === "replayed"
                ? { id: call.id, ok: true, result }
                : denied(call, result);
            },
          });
        } finally {
          await eventQuery(
            company,
            "select weft.plugin_event_context_release($1,$2) as result",
            args.slice(0, 2),
            AbortSignal.timeout(1_000),
          ).catch(() => {
            console.error("weft plugin runner: event context release failed");
          });
        }
        outcomes.push({ plugin: entry.plugin_id, outcome });
      }
      return outcomes;
    },
    async runDeclaredAction(
      company: string,
      pluginId: string,
      operation: unknown,
      actor?: PersonActor,
      submission?: Pick<PrivateAction, "packageDigest" | "values" | "interaction">,
    ): Promise<string> {
      const card = await resolveCard(company, pluginId);
      if (!card || !UUID.test(company)) return "invalid";
      const token = randomBytes(32).toString("hex");
      const official = officialPlugin(pluginId, card.publisher);
      if (submission && (official || !actor || typeof operation !== "string")) return "invalid";
      let denial = submission ? "complete" : "invalid";
      const known = new Set([
        "sales.products.list@1",
        "sales.deals.list@1",
        "sales.quotes.list@1",
        "sales.orders.list@1",
      ]);
      const liveSql = official
        ? "select (count(*) > 0) as result from weft.plugin_integrity_live($1, $2)"
        : submission
          ? `select exists (
               select from weft.plugin_private_live($1, $2) p,
                 lateral jsonb_array_elements(p.manifest->'actions') a
               where p.package_digest = $3 and p.code_digest = $4
                 and (a->>'id') || '@' || (a->>'version') = $5
                 and not (a ? 'record') and not (a ? 'interactive')
             ) as result`
          : "select (count(*) > 0) as result from weft.plugin_private_live($1, $2)";
      const current = async (signal: AbortSignal) => {
        const live = await eventQuery<boolean>(
          company,
          liveSql,
          submission
            ? [pluginId, card.publisher, submission.packageDigest, card.digest, operation]
            : [pluginId, card.publisher],
          signal,
        );
        return live === true;
      };
      const outcome = await runVerified(company, pluginId, card.publisher, {
        installation: randomUUID(),
        digest: card.digest,
        token,
        current,
        async start(emit, signal) {
          if (!(await current(signal))) throw new RunnerError("context_denied");
          const give = () =>
            emit(
              submission
                ? {
                    operation,
                    values: submission.values,
                    ...(submission.interaction && { context: submission.interaction.context }),
                  }
                : { operation },
            );
          const handOver = submission?.interaction?.handOver;
          await (handOver ? handOver(give) : give());
        },
        ...(submission?.interaction && { result: submission.interaction.result }),
        async call(raw, signal) {
          const call = request(raw, token);
          if (!(await current(signal))) throw new RunnerError("context_denied");
          if (submission) {
            // No host calls are granted by the form submission itself.
            denial = "denied";
            return denied(call);
          }
          const ref = call.method === "actions.call" ? call.params.ref : undefined;
          const knownRef =
            officialPlugin(pluginId, card.publisher) !== undefined &&
            typeof ref === "string" &&
            Buffer.byteLength(ref) <= 120 &&
            known.has(ref);
          if (
            knownRef &&
            (ref === "sales.quotes.list@1" || ref === "sales.orders.list@1") &&
            actor
          ) {
            try {
              const rows = await asViewer(pools.business, company, actor, async (client) => {
                await bounded(client, signal);
                const listed = await client.query(
                  ref === "sales.orders.list@1"
                    ? "select id, quote_id, contact_id, title, number, revision from weft.orders_for()"
                    : "select id, contact_id, title, status from weft.quotes_for(null)",
                );
                return listed.rows;
              });
              denial = "listed";
              return { id: call.id, ok: true, result: rows };
            } catch (error) {
              if (
                error instanceof ViewerMismatchError ||
                (error as { code?: string }).code === "42501"
              ) {
                denial = "denied";
                return denied(call, denial);
              }
              throw error;
            }
          }
          denial = knownRef ? "vendite_not_ready" : "invalid";
          return denied(call, denial);
        },
      });
      return outcome === "complete" ? denial : outcome;
    },
    close: supervisor.close,
  };
}
