// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isDottedName, isPluginId } from "@weft/plugin-manifest";
import { isSeriesPrefix } from "@weft/plugin-sdk";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { type RecordPolicy, recordPolicy } from "./authorize.ts";
import { asViewer, ViewerMismatchError } from "./contacts.ts";
import { withCompany } from "./context.ts";

const CONTACT_READ = "core.contact.read@1";
const CONTACT_CREATED = "core.contact.created@1";
const PLUGIN_RECORDS = "core.plugin.records@1";
/** The two sets of database functions take the same arguments. */
const recordFunction = (target: PluginContextTarget, name: "list" | "read" | "series" | "write") =>
  `weft.${target.interactive === undefined ? "plugin" : "interactive"}_record_${name}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{64}$/;
const RECORD_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const RECORD_READ_FIELDS = ["record_key", "label", "value", "version"] as const;
const MAX_RECORD_PAGE_LIMIT = 50;
const MAX_RECORD_VERSION = 2_147_483_647;

export type PluginRecordField = (typeof RECORD_READ_FIELDS)[number];

export interface PluginContextTarget {
  readonly companyId: string;
  readonly actor: PersonActor;
  readonly pluginId: string;
  readonly publisher?: string;
  readonly operation: typeof CONTACT_READ | typeof CONTACT_CREATED | typeof PLUGIN_RECORDS;
  /** Contact ID for contact/record scopes, S04 fact ID for a contact-created event. */
  readonly targetId: string;
  /**
   * `<id>@<version>` of the interactive operation this context serves. The database then keeps it
   * to the plugin's records of this contact, and every other plugin function refuses it.
   */
  readonly interactive?: string;
}

export interface PluginContextParent {
  readonly pluginId: string;
  readonly token: string;
}

export class PluginContextContendedError extends Error {
  readonly code = "plugin_context_contended";

  constructor() {
    super("plugin context issuance contended");
    this.name = "PluginContextContendedError";
  }
}

type ContactField = "name" | "phone";
type ContactProjection = { readonly name?: string; readonly phone?: readonly string[] };
type EventProjection = { readonly contact_id: string };
type Projection<T> = { readonly answer: "ok"; readonly fields: T } | { readonly answer: "denied" };
const DENIED = { answer: "denied" } as const;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}

function isPlugin(value: unknown): value is string {
  return typeof value === "string" && isPluginId(value);
}

function validTarget(target: PluginContextTarget): boolean {
  return (
    isUuid(target.companyId) &&
    target.actor?.kind === "user" &&
    isUuid(target.actor?.id) &&
    isUuid(target.targetId) &&
    isPlugin(target.pluginId) &&
    (target.publisher === undefined ||
      (typeof target.publisher === "string" &&
        target.publisher.length <= 63 &&
        /^[a-z][a-z0-9-]*$/.test(target.publisher))) &&
    (target.operation === CONTACT_READ ||
      target.operation === CONTACT_CREATED ||
      target.operation === PLUGIN_RECORDS)
  );
}

function tokenDigest(token: unknown): Buffer | undefined {
  if (typeof token !== "string" || token.length !== 64 || !TOKEN.test(token)) return undefined;
  return createHash("sha256").update(token, "ascii").digest();
}

export interface PluginCallBounds {
  readonly signal?: AbortSignal;
  readonly statementTimeoutMs?: number;
}

class PluginStatementTimeoutError extends Error {
  constructor() {
    super("plugin statement timed out");
    this.name = "PluginStatementTimeoutError";
  }
}

async function asPluginViewer<T>(
  pool: pg.Pool,
  target: PluginContextTarget,
  work: (client: pg.PoolClient) => Promise<T>,
  bounds?: PluginCallBounds,
): Promise<T | null> {
  const timeoutMs = bounds?.statementTimeoutMs;
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000)
  ) {
    throw new Error("Invalid plugin statement timeout");
  }
  try {
    bounds?.signal?.throwIfAborted();
    return await asViewer(pool, target.companyId, target.actor, async (client) => {
      bounds?.signal?.throwIfAborted();
      if (timeoutMs !== undefined) {
        await client.query(`set local statement_timeout = '${timeoutMs}ms'`);
        bounds?.signal?.throwIfAborted();
      }
      const value = await work(client);
      bounds?.signal?.throwIfAborted();
      return value;
    });
  } catch (error) {
    if (timeoutMs !== undefined && (error as { code?: string } | null)?.code === "57014") {
      throw new PluginStatementTimeoutError();
    }
    if (
      error instanceof ViewerMismatchError ||
      (error as { code?: string } | null)?.code === "42501"
    ) {
      return null;
    }
    throw error;
  }
}

/** Host-only issuance. The broker supplies a parent when routing a delegated call. */
export async function issuePluginContext(
  pool: pg.Pool,
  target: PluginContextTarget,
  parent?: PluginContextParent,
): Promise<string | null> {
  if (!validTarget(target)) return null;
  if (target.interactive !== undefined && (parent || target.operation !== PLUGIN_RECORDS))
    return null;
  const parentHash = tokenDigest(parent?.token);
  if (parent !== undefined && (!parentHash || !isPlugin(parent?.pluginId))) return null;
  const token = randomBytes(32).toString("hex");
  const hash = tokenDigest(token);
  const issue = () =>
    asPluginViewer(pool, target, async (client) => {
      if (target.interactive !== undefined) {
        const result = await client.query<{ issued: boolean }>(
          "select weft.interactive_issue($1, $2, $3, $4, $5) as issued",
          [hash, target.pluginId, target.targetId, target.publisher ?? null, target.interactive],
        );
        return result.rows[0]?.issued === true;
      }
      const result = await client.query<{ issued: boolean }>(
        "select weft.plugin_context_issue($1, $2, $3, $4, $5, $6, $7) as issued",
        [
          hash,
          target.pluginId,
          target.operation,
          target.targetId,
          parentHash ?? null,
          parent?.pluginId ?? null,
          target.publisher ?? null,
        ],
      );
      return result.rows[0]?.issued === true;
    });
  for (let attempt = 0; ; attempt++) {
    try {
      return (await issue()) ? token : null;
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== "55P03") throw error;
      if (attempt === 1) throw new PluginContextContendedError();
      await delay(20);
    }
  }
}

/** Release a host-owned token after the last projection, including a refused one. */
export async function releasePluginContext(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
): Promise<void> {
  const hash = tokenDigest(token);
  if (!hash || !validTarget(target)) return;
  await asViewer(pool, target.companyId, target.actor, (client) =>
    client.query("select weft.plugin_context_release($1)", [hash]),
  );
}

/**
 * Whether this person may start this now. The context is given back at once, and one that is not
 * given back ends by itself in thirty seconds.
 */
export async function mayIssuePluginContext(
  pool: pg.Pool,
  target: PluginContextTarget,
): Promise<boolean> {
  const token = await issuePluginContext(pool, target);
  if (token === null) return false;
  await releasePluginContext(pool, target, token).catch(() => undefined);
  return true;
}

async function project<T>(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  fields: readonly ContactField[] | null,
): Promise<Projection<T>> {
  const hash = tokenDigest(token);
  if (!hash || !validTarget(target)) return DENIED;
  const value = await asPluginViewer(pool, target, async (client) => {
    const result = await client.query<{ fields: T | null }>(
      "select weft.plugin_context_project($1, $2, $3, $4, $5) as fields",
      [hash, target.pluginId, target.operation, target.targetId, fields],
    );
    return result.rows[0]?.fields ?? null;
  });
  return value === null ? DENIED : { answer: "ok", fields: value };
}

/** A display-only flag, scoped to this web viewer and this one contact. */
export async function internalDeclaration(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  purpose: string,
  bounds?: PluginCallBounds,
) {
  const hash = tokenDigest(token);
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    target.actor.credential.kind !== "web"
  )
    return null;
  return asPluginViewer(
    pool,
    target,
    async (client) =>
      (
        await client.query<{ declared: boolean | null }>(
          "select weft.consent_internal($1,$2,$3,$4) declared",
          [hash, target.pluginId, target.targetId, purpose],
        )
      ).rows[0]?.declared ?? null,
    bounds,
  );
}

export interface DeclaredHistory {
  /** Moment of the yes on the declared card, or null. */
  readonly declaredYesAt: string | null;
  /** True only while the declaration is still open. */
  readonly declarationOpen: boolean;
}

function declaredHistoryValue(value: unknown): DeclaredHistory | null {
  if (!value || typeof value !== "object") return null;
  const row = value as { declaredYesAt?: unknown; declarationOpen?: unknown };
  if (typeof row.declarationOpen !== "boolean") return null;
  if (row.declaredYesAt !== null && typeof row.declaredYesAt !== "string") return null;
  return { declaredYesAt: row.declaredYesAt, declarationOpen: row.declarationOpen };
}

/** Display value for declared history. Never proof of consent. */
export async function declaredHistory(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  purpose: string,
  bounds?: PluginCallBounds,
): Promise<DeclaredHistory | null> {
  const hash = tokenDigest(token);
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    target.actor.credential.kind !== "web"
  )
    return null;
  return asPluginViewer(
    pool,
    target,
    async (client) =>
      declaredHistoryValue(
        (
          await client.query<{ declared: unknown }>(
            "select weft.consent_history($1,$2,$3,$4) declared",
            [hash, target.pluginId, target.targetId, purpose],
          )
        ).rows[0]?.declared,
      ),
    bounds,
  );
}

export async function liveConsent(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  purpose: string,
  bounds?: PluginCallBounds,
  subject = target.targetId,
) {
  const hash = tokenDigest(token);
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    target.actor.credential.kind !== "web"
  )
    return null;
  return asPluginViewer(
    pool,
    target,
    async (client) =>
      (
        await client.query<{ declared: string | null }>(
          `select weft.${target.interactive === undefined ? "consent_live" : "interactive_consent"}($1,$2,$3,$4,$5) declared`,
          [hash, target.pluginId, target.targetId, subject, purpose],
        )
      ).rows[0]?.declared ?? null,
    bounds,
  );
}

const START = "select weft.interactive_start($1,$2,$3) as start";
/** What Weft tells an interactive operation when it starts. Neither the page nor the plugin gives it. */
export interface InteractiveStart {
  /** The branch of the contact. A contact always has exactly one. */
  readonly site: string;
  /** The contacts merged into this one, at every level, that own a record this job can read. */
  readonly mergedFrom: readonly string[];
  /** The record that proves the live consent, or null. The plugin sees only its key. */
  readonly proof: {
    readonly key: string;
    /** The ids and versions of the proof and of its state. Another record can have the same key. */
    readonly evidence: unknown;
  } | null;
  /** Only for an operation that makes a document and asks for them. Null when the person who asks
   * may not read one of the three. */
  readonly names?: {
    readonly contact: string;
    readonly site: string;
    readonly operator: string;
  } | null;
}
/** The start of an interactive operation, or null when the person has no right on the contact. */
export async function interactiveStart(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  bounds?: PluginCallBounds,
): Promise<InteractiveStart | null> {
  return asPluginViewer(
    pool,
    target,
    async (client) => {
      const values = [tokenDigest(token), target.pluginId, target.targetId];
      return (
        (await client.query<{ start: InteractiveStart | null }>(START, values)).rows[0]?.start ??
        null
      );
    },
    bounds,
  );
}

/** What Weft tells an ordinary records job when it starts, or null without a live context. */
export async function recordsStart(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  bounds?: PluginCallBounds,
): Promise<Pick<InteractiveStart, "mergedFrom"> | null> {
  return asPluginViewer(
    pool,
    target,
    async (client) => {
      const answer = await client.query<{ start: Pick<InteractiveStart, "mergedFrom"> | null }>(
        "select weft.plugin_records_start($1,$2,$3) as start",
        [tokenDigest(token), target.pluginId, target.targetId],
      );
      return answer.rows[0]?.start ?? null;
    },
    bounds,
  );
}

/** An explicit projection. An unauthorized field refuses the whole request. */
export async function projectPluginContact(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  fields: readonly string[],
): Promise<Projection<ContactProjection>> {
  if (
    target.operation !== CONTACT_READ ||
    !Array.isArray(fields) ||
    fields.length < 1 ||
    fields.length > 2
  ) {
    return DENIED;
  }
  const requested: ContactField[] = [];
  for (const field of fields) {
    if ((field !== "name" && field !== "phone") || requested.includes(field)) return DENIED;
    requested.push(field);
  }
  return project(pool, target, token, requested);
}

/** A person's projection, still subject to their current contact visibility. */
export async function projectPluginEvent(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
): Promise<Projection<EventProjection>> {
  if (target.operation !== CONTACT_CREATED) return DENIED;
  return project(pool, target, token, null);
}

export interface PluginEventProjection {
  readonly installation_id: string;
  readonly plugin_id: string;
  readonly fields: EventProjection;
}

/** Dispatcher projection for one committed fact, as the recipient installation. */
export async function projectPluginEventForDispatch(
  jobs: pg.Pool,
  companyId: string,
  factId: string,
): Promise<readonly PluginEventProjection[]> {
  if (!isUuid(companyId) || !isUuid(factId)) return [];
  return withCompany(jobs, companyId, async (client) => {
    const result = await client.query<PluginEventProjection>(
      "select * from weft.plugin_event_for($1)",
      [factId],
    );
    return result.rows;
  });
}

export interface PluginRecordRow {
  readonly record_key?: string;
  readonly label?: string;
  readonly value?: unknown;
  readonly version?: number;
}

export type PluginRecordListResult =
  | {
      readonly status: "ok";
      readonly items: readonly PluginRecordRow[];
      readonly nextCursor: string | null;
      /** Only in an interactive call, and never for the plugin. */
      readonly ids?: readonly string[];
    }
  | { readonly status: "denied" | "invalid" | "budget_exceeded" | "timeout" };

export type PluginRecordReadResult =
  | { readonly status: "ok"; readonly record: PluginRecordRow; readonly ids?: readonly string[] }
  | { readonly status: "missing" | "denied" | "invalid" | "budget_exceeded" | "timeout" };

export type PluginRecordSeriesResult =
  | {
      readonly status: "ok";
      readonly items: readonly PluginRecordRow[];
      readonly highest: string | null;
      readonly ids?: readonly string[];
    }
  | {
      readonly status:
        | "denied"
        | "invalid"
        | "unsupported_type"
        | "budget_exceeded"
        | "too_many_records"
        | "timeout";
    };

export type PluginRecordWriteResult =
  | {
      readonly status: "saved";
      readonly recordKey: string;
      readonly version: number;
      readonly factId: string;
    }
  | { readonly status: "replayed"; readonly recordKey: string; readonly version: number | null }
  | { readonly status: "version_conflict"; readonly currentVersion: number }
  | {
      readonly status:
        | "denied"
        | "invalid"
        | "missing"
        | "record_exists"
        | "budget_exceeded"
        | "idempotency_conflict"
        | "receipt_limit"
        | "timeout";
    };

export type PluginRecordUndoResult =
  | {
      readonly status: "reverted";
      readonly recordKey: string;
      readonly label: string;
      readonly value: unknown;
      readonly version: number;
      readonly factId: string;
    }
  | { readonly status: "version_conflict"; readonly currentVersion: number }
  | { readonly status: "denied" | "invalid" | "missing" | "budget_exceeded" | "timeout" };

function parseRecordFields(fields: readonly string[]): PluginRecordField[] | null {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > RECORD_READ_FIELDS.length) {
    return null;
  }
  const seen: PluginRecordField[] = [];
  for (const field of fields) {
    if (
      !RECORD_READ_FIELDS.includes(field as PluginRecordField) ||
      seen.includes(field as PluginRecordField)
    ) {
      return null;
    }
    seen.push(field as PluginRecordField);
  }
  return seen;
}

function isRecordKey(value: unknown): value is string {
  return typeof value === "string" && RECORD_KEY.test(value);
}

function isPositiveVersion(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_RECORD_VERSION
  );
}

/** What a read answers, and in an interactive call the ids of its records, for the host alone. */
interface RawRecordRead {
  readonly status: string;
  readonly ids?: readonly string[];
}

/** Paged read of plugin records scoped to the context target contact. */
export async function listPluginRecords(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  options: {
    readonly resource: string;
    readonly fields: readonly string[];
    readonly limit?: number;
    readonly cursor?: string;
  },
  bounds?: PluginCallBounds,
): Promise<PluginRecordListResult> {
  const hash = tokenDigest(token);
  const fields = parseRecordFields(options.fields);
  const limit = options.limit ?? 20;
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    !isDottedName(options.resource) ||
    !fields ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_RECORD_PAGE_LIMIT ||
    (options.cursor !== undefined && !isRecordKey(options.cursor))
  ) {
    return { status: "invalid" };
  }
  let raw:
    | (RawRecordRead & { items?: readonly PluginRecordRow[]; next_cursor?: string | null })
    | null;
  try {
    raw = await asPluginViewer(
      pool,
      target,
      async (client) => {
        const result = await client.query<{ answer: NonNullable<typeof raw> }>(
          `select ${recordFunction(target, "list")}($1, $2, $3, $4, $5, $6, $7) as answer`,
          [
            hash,
            target.pluginId,
            target.targetId,
            options.resource,
            fields,
            limit,
            options.cursor ?? null,
          ],
        );
        return result.rows[0]?.answer ?? null;
      },
      bounds,
    );
  } catch (error) {
    if (error instanceof PluginStatementTimeoutError) return { status: "timeout" };
    throw error;
  }
  if (!raw) return { status: "denied" };
  if (raw.status === "ok" && Array.isArray(raw.items)) {
    return {
      status: "ok",
      items: raw.items,
      nextCursor: raw.next_cursor ?? null,
      ...(raw.ids && { ids: raw.ids }),
    };
  }
  if (raw.status === "budget_exceeded" || raw.status === "invalid") {
    return { status: raw.status };
  }
  return { status: "denied" };
}

/** Read one key under the installed resource scope and current viewer grants. */
export async function readPluginRecord(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  resource: string,
  recordKey: string,
  fields: readonly string[],
  bounds?: PluginCallBounds,
): Promise<PluginRecordReadResult> {
  const hash = tokenDigest(token);
  const parsedFields = parseRecordFields(fields);
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    !isDottedName(resource) ||
    !isRecordKey(recordKey) ||
    !parsedFields
  ) {
    return { status: "invalid" };
  }
  let raw: (RawRecordRead & { record?: PluginRecordRow }) | null;
  try {
    raw = await asPluginViewer(
      pool,
      target,
      async (client) => {
        const result = await client.query<{ answer: NonNullable<typeof raw> }>(
          `select ${recordFunction(target, "read")}($1, $2, $3, $4, $5, $6) as answer`,
          [hash, target.pluginId, target.targetId, resource, recordKey, parsedFields],
        );
        return result.rows[0]?.answer ?? null;
      },
      bounds,
    );
  } catch (error) {
    if (error instanceof PluginStatementTimeoutError) return { status: "timeout" };
    throw error;
  }
  if (!raw) return { status: "denied" };
  if (raw.status === "ok" && raw.record)
    return { status: "ok", record: raw.record, ...(raw.ids && { ids: raw.ids }) };
  if (raw.status === "missing" || raw.status === "budget_exceeded" || raw.status === "invalid") {
    return { status: raw.status };
  }
  return { status: "denied" };
}

/** Every record of the context's contact under one prefix, in one snapshot, or a refusal. */
export async function readPluginSeries(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  resource: string,
  prefix: string,
  bounds?: PluginCallBounds,
): Promise<PluginRecordSeriesResult> {
  const hash = tokenDigest(token);
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    !isDottedName(resource) ||
    !isSeriesPrefix(prefix)
  )
    return { status: "invalid" };
  try {
    const answer = await asPluginViewer(
      pool,
      target,
      async (client) =>
        (
          await client.query<{ answer: PluginRecordSeriesResult }>(
            `select ${recordFunction(target, "series")}($1, $2, $3, $4, $5) as answer`,
            [hash, target.pluginId, target.targetId, resource, prefix],
          )
        ).rows[0]?.answer,
      bounds,
    );
    return answer ?? { status: "denied" };
  } catch (error) {
    if (error instanceof PluginStatementTimeoutError) return { status: "timeout" };
    throw error;
  }
}

/** Reject strings PostgreSQL cannot represent before its JSON parser can echo input. */
export function pluginRecordJson(input: unknown): string {
  try {
    return JSON.stringify(input, (key, value) => {
      for (const text of [key, value]) {
        if (typeof text === "string" && (text.includes("\0") || /\p{Cs}/u.test(text)))
          throw new TypeError();
      }
      return value;
    });
  } catch {
    throw new TypeError("Invalid plugin record");
  }
}

export interface PluginRecordWrite {
  readonly op: "create" | "update" | "link" | "unlink" | "bindAsset";
  readonly resource: string;
  readonly recordKey: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly policy?: RecordPolicy;
  readonly expectedVersion?: number;
  readonly idempotencyKey?: string;
}

/** The shape alone. Grants, visibility and versions are decided in the database. */
function validPluginRecordWrite(options: PluginRecordWrite): boolean {
  if (
    (options.op !== "create" &&
      options.op !== "update" &&
      options.op !== "link" &&
      options.op !== "unlink" &&
      options.op !== "bindAsset") ||
    !isDottedName(options.resource) ||
    !isRecordKey(options.recordKey) ||
    options.fields === null ||
    typeof options.fields !== "object" ||
    Array.isArray(options.fields) ||
    (options.op === "create" && options.expectedVersion !== undefined) ||
    (options.op !== "create" && !isPositiveVersion(options.expectedVersion)) ||
    (options.idempotencyKey !== undefined && !isUuid(options.idempotencyKey))
  ) {
    return false;
  }
  const keys = Object.keys(options.fields);
  if (options.op === "link" || options.op === "unlink" || options.op === "bindAsset") {
    const f = options.fields;
    return !(
      options.policy ||
      options.idempotencyKey ||
      typeof f.subject !== "string" ||
      !isUuid(f.subject) ||
      (options.op === "bindAsset"
        ? keys.length !== 5 ||
          typeof f.asset !== "string" ||
          !isUuid(f.asset) ||
          typeof f.proof !== "string" ||
          !isRecordKey(f.proof) ||
          !isPositiveVersion(f.proofVersion) ||
          typeof f.purpose !== "string" ||
          !/^[a-z][a-z0-9_.-]{0,63}$/.test(f.purpose)
        : keys.length !== 1)
    );
  }
  return keys.length >= 1 && keys.every((key) => key === "label" || key === "value");
}

interface RawRecordWrite {
  readonly status: string;
  readonly record_key?: string;
  readonly version?: number | null;
  readonly current_version?: number;
  readonly fact_id?: string;
}

async function queryRecordWrite(
  client: pg.PoolClient,
  hash: Buffer,
  target: PluginContextTarget,
  options: PluginRecordWrite,
): Promise<RawRecordWrite | null> {
  const result = await client.query<{ answer: RawRecordWrite }>(
    `select ${recordFunction(target, "write")}($1, $2, $3, $4, $5, $6, $7, $8, $9) as answer`,
    [
      hash,
      target.pluginId,
      target.targetId,
      options.op,
      options.resource,
      options.recordKey,
      pluginRecordJson(
        options.policy === undefined
          ? options.fields
          : { ...options.fields, policy: recordPolicy(options.policy, target.targetId) },
      ),
      options.expectedVersion ?? null,
      options.idempotencyKey ?? null,
    ],
  );
  return result.rows[0]?.answer ?? null;
}

/** Create or update a versioned contact or company record. */
export async function writePluginRecord(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  options: PluginRecordWrite,
  bounds?: PluginCallBounds,
): Promise<PluginRecordWriteResult> {
  const hash = tokenDigest(token);
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    !validPluginRecordWrite(options)
  ) {
    return { status: "invalid" };
  }
  let raw: RawRecordWrite | null;
  try {
    raw = await asPluginViewer(
      pool,
      target,
      (client) => queryRecordWrite(client, hash, target, options),
      bounds,
    );
  } catch (error) {
    if (error instanceof PluginStatementTimeoutError) return { status: "timeout" };
    throw error;
  }
  if (!raw) return { status: "denied" };
  if (raw.status === "saved" && raw.record_key && typeof raw.version === "number" && raw.fact_id) {
    return {
      status: "saved",
      recordKey: raw.record_key,
      version: raw.version,
      factId: raw.fact_id,
    };
  }
  if (raw.status === "replayed" && raw.record_key) {
    return { status: "replayed", recordKey: raw.record_key, version: raw.version ?? null };
  }
  if (raw.status === "version_conflict" && typeof raw.current_version === "number") {
    return { status: "version_conflict", currentVersion: raw.current_version };
  }
  switch (raw.status) {
    case "invalid":
    case "missing":
    case "record_exists":
    case "budget_exceeded":
    case "idempotency_conflict":
    case "receipt_limit":
      return { status: raw.status };
    default:
      return { status: "denied" };
  }
}

/** What must still hold for the answer of an interactive call to leave. */
export interface InteractiveCheck {
  readonly digest: string;
  readonly publisher: string;
  readonly version: string;
  readonly manifest: unknown;
  /** The key of an operation that writes, with the SHA-256 of its input in hex. */
  readonly once?: { readonly key: string; readonly input: string };
}
/** What the job did: the ids of the records it read, and the records an operation may save. */
export interface InteractiveJob {
  readonly read: Iterable<string>;
  readonly writes?: readonly PluginRecordWrite[];
  /** The checked document of an operation that makes one. */
  readonly document?: FrozenDocument;
  /** What the job was given when it started. A record may name it. */
  readonly start?: Omit<InteractiveStart, "names"> | undefined;
}
export interface FrozenDocument {
  readonly id: string;
  readonly template: string;
  readonly lang: "en" | "it";
  readonly content: string;
}
export type InteractiveCheckStatus =
  | "ready"
  /** This call was saved before. */
  | "already_saved"
  | "key_reused"
  | "conflict"
  | "document_limit"
  | "invalid"
  | "denied"
  | "consent_missing"
  | "timeout";

class CommitRefusedError extends Error {
  readonly status: InteractiveCheckStatus;
  constructor(status: InteractiveCheckStatus) {
    super("plugin commit refused");
    this.status = status;
  }
}

/**
 * Check one interactive call and, with `writes`, save its key and all its records or nothing.
 * Every record that the job read must still be readable, or the answer could show a lost right.
 *
 * The check holds the lock on the person's session until the transaction ends. A call that saves
 * also holds the locks on the company and the plugin, so whatever ends before it is seen here, and
 * whatever ends later comes after it.
 */
export async function checkInteractive(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  check: InteractiveCheck,
  { read, writes, document, start }: InteractiveJob = { read: [] },
  bounds?: PluginCallBounds,
): Promise<InteractiveCheckStatus> {
  const hash = tokenDigest(token);
  if (!hash || !validTarget(target) || target.interactive === undefined) return "denied";
  if (writes && !writes.every(validPluginRecordWrite)) return "invalid";
  try {
    const answer = await asPluginViewer(
      pool,
      target,
      async (client) => {
        const found = await client.query<{ status: InteractiveCheckStatus; manifest: unknown }>(
          "select status, manifest from weft.interactive_check($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [
            hash,
            target.pluginId,
            target.targetId,
            check.digest,
            check.publisher,
            check.version,
            check.once?.key ?? null,
            check.once?.input ?? null,
            writes !== undefined,
            [...read],
          ],
        );
        const live = found.rows[0];
        if (!live || !isDeepStrictEqual(live.manifest, check.manifest))
          throw new CommitRefusedError("denied");
        if (live.status !== "ready") return live.status;
        if (start !== undefined) {
          const values = [hash, target.pluginId, target.targetId];
          const now = (await client.query<{ start: InteractiveStart | null }>(START, values))
            .rows[0]?.start;
          const { names, ...held } = now ?? {};
          // The person lost the right to read one of the names that the document now holds.
          if (names === null) throw new CommitRefusedError("denied");
          // The contact moved to another branch, or the consent holds with another proof or ended and
          // came back, or a contact was merged or separated. The same call can start again with what
          // holds now. A name may change: the document keeps the one it was made with.
          if (!isDeepStrictEqual(held, start)) throw new CommitRefusedError("timeout");
        }
        for (const write of writes ?? []) {
          bounds?.signal?.throwIfAborted();
          const status = (await queryRecordWrite(client, hash, target, write))?.status;
          if (status === "saved") continue;
          throw new CommitRefusedError(
            status === "invalid"
              ? "invalid"
              : status === "record_exists" || status === "version_conflict" || status === "missing"
                ? "conflict"
                : "denied",
          );
        }
        if (!document) return live.status;
        const saved = await client.query<{ status: string }>(
          "select weft.personal_document_save($1,$2,$3,$4,$5,$6,$7) as status",
          [
            hash,
            target.pluginId,
            target.targetId,
            document.id,
            document.template,
            document.lang,
            document.content,
          ],
        );
        const status = saved.rows[0]?.status;
        if (status !== "saved")
          throw new CommitRefusedError(status === "limit" ? "document_limit" : "denied");
        return live.status;
      },
      bounds,
    );
    return answer ?? "denied";
  } catch (error) {
    if (error instanceof CommitRefusedError) return error.status;
    if (error instanceof PluginStatementTimeoutError) return "timeout";
    throw error;
  }
}

/** Revert a versioned plugin record using its server-stored audit fact. */
export async function undoPluginRecord(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  options: {
    readonly resource: string;
    readonly recordKey: string;
    readonly factId: string;
  },
  bounds?: PluginCallBounds,
): Promise<PluginRecordUndoResult> {
  const hash = tokenDigest(token);
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    !isDottedName(options.resource) ||
    !isRecordKey(options.recordKey) ||
    !isUuid(options.factId)
  ) {
    return { status: "invalid" };
  }
  let raw: {
    status: string;
    record_key?: string;
    label?: string;
    value?: unknown;
    version?: number;
    current_version?: number;
    fact_id?: string;
  } | null;
  try {
    raw = await asPluginViewer(
      pool,
      target,
      async (client) => {
        const result = await client.query<{
          answer: {
            status: string;
            record_key?: string;
            label?: string;
            value?: unknown;
            version?: number;
            current_version?: number;
            fact_id?: string;
          };
        }>("select weft.plugin_record_undo($1, $2, $3, $4, $5, $6) as answer", [
          hash,
          target.pluginId,
          target.targetId,
          options.resource,
          options.recordKey,
          options.factId,
        ]);
        return result.rows[0]?.answer ?? null;
      },
      bounds,
    );
  } catch (error) {
    if (error instanceof PluginStatementTimeoutError) return { status: "timeout" };
    throw error;
  }
  if (!raw) return { status: "denied" };
  if (
    raw.status === "reverted" &&
    raw.record_key &&
    typeof raw.label === "string" &&
    typeof raw.version === "number" &&
    raw.fact_id
  ) {
    return {
      status: "reverted",
      recordKey: raw.record_key,
      label: raw.label,
      value: raw.value,
      version: raw.version,
      factId: raw.fact_id,
    };
  }
  if (raw.status === "version_conflict" && typeof raw.current_version === "number") {
    return { status: "version_conflict", currentVersion: raw.current_version };
  }
  if (raw.status === "invalid" || raw.status === "missing" || raw.status === "budget_exceeded") {
    return { status: raw.status };
  }
  return { status: "denied" };
}

export async function pluginNumber(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  assign: boolean,
  params: Readonly<Record<string, unknown>>,
  bounds?: PluginCallBounds,
): Promise<
  | { status: "ok"; number: number }
  | { status: "invalid" | "denied" | "timeout" | "budget_exceeded" }
> {
  const hash = tokenDigest(token);
  const { series, resource, recordId, idempotencyKey } = params;
  if (
    !hash ||
    !validTarget(target) ||
    target.operation !== PLUGIN_RECORDS ||
    !isRecordKey(series) ||
    ((assign || idempotencyKey !== undefined) && !isUuid(idempotencyKey)) ||
    (assign || idempotencyKey === undefined
      ? !isDottedName(resource) || !isRecordKey(recordId)
      : resource !== undefined || recordId !== undefined)
  )
    return { status: "invalid" };
  try {
    return await asPluginViewer(
      pool,
      target,
      async (client) => {
        const result = await client.query(
          "select weft.plugin_number($1,$2,$3,$4,$5,$6,$7,$8) as answer",
          [
            hash,
            target.pluginId,
            target.targetId,
            series,
            resource,
            recordId,
            idempotencyKey,
            assign,
          ],
        );
        return result.rows[0].answer;
      },
      bounds,
    );
  } catch (error) {
    if (error instanceof PluginStatementTimeoutError) return { status: "timeout" };
    throw error;
  }
}

/** Replace classification on a live anchor in the caller's contact context. */
export async function setPluginAnchor(
  pool: pg.Pool,
  target: PluginContextTarget,
  token: string,
  anchor: {
    readonly source: "activity" | "after_sales";
    readonly id: string;
    readonly type?: string;
    readonly line?: string;
  },
): Promise<boolean> {
  const hash = tokenDigest(token);
  if (!hash || !validTarget(target) || target.operation !== PLUGIN_RECORDS || !isUuid(anchor.id))
    return false;
  return (
    (await asPluginViewer(pool, target, async (client) => {
      const result = await client.query<{ saved: boolean }>(
        "select weft.plugin_anchor($1,$2,$3,$4,$5,$6,$7) as saved",
        [
          hash,
          target.pluginId,
          target.targetId,
          anchor.source,
          anchor.id,
          anchor.type ?? null,
          anchor.line ?? null,
        ],
      );
      return result.rows[0]?.saved === true;
    })) ?? false
  );
}
