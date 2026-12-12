// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isPluginId } from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer, ViewerMismatchError } from "./contacts.ts";
import { withCompany } from "./context.ts";

const CONTACT_READ = "core.contact.read@1";
const CONTACT_CREATED = "core.contact.created@1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{64}$/;

export interface PluginContextTarget {
  readonly companyId: string;
  readonly actor: PersonActor;
  readonly pluginId: string;
  readonly publisher?: string;
  readonly operation: typeof CONTACT_READ | typeof CONTACT_CREATED;
  /** Contact ID for a read, S04 fact ID for a contact-created event. */
  readonly targetId: string;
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
    (target.operation === CONTACT_READ || target.operation === CONTACT_CREATED)
  );
}

function tokenDigest(token: unknown): Buffer | undefined {
  if (typeof token !== "string" || token.length !== 64 || !TOKEN.test(token)) return undefined;
  return createHash("sha256").update(token, "ascii").digest();
}

async function asPluginViewer<T>(
  pool: pg.Pool,
  target: PluginContextTarget,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T | null> {
  try {
    return await asViewer(pool, target.companyId, target.actor, work);
  } catch (error) {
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
  const parentHash = tokenDigest(parent?.token);
  if (parent !== undefined && (!parentHash || !isPlugin(parent?.pluginId))) return null;
  const token = randomBytes(32).toString("hex");
  const hash = tokenDigest(token);
  const issue = () =>
    asPluginViewer(pool, target, async (client) => {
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
