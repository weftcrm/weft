// SPDX-License-Identifier: MIT

/**
 * Each call carries the explicitly supplied context token. Only the core
 * decides whether the token and the actor's current grants allow the call.
 */
import { randomUUID } from "node:crypto";
import { PluginRpcError, type RpcMethod, type RpcResponse, type RpcTransport } from "./rpc.ts";
import { checkedRequest, checkedResponse, requireToken } from "./wire.ts";

export const DEFAULT_RPC_TIMEOUT_MS = 5_000;
export const MAX_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RPC_CALLS = 16;
export const MAX_RPC_CALLS = 16;

export interface ListRecordsOptions {
  readonly resource: string;
  readonly fields: readonly string[];
  readonly limit?: number;
  readonly cursor?: string;
}

/** One record of a series, with the fields that the manifest may read. */
export interface SeriesRecord {
  readonly record_key: string;
  readonly label?: string;
  readonly value?: unknown;
  readonly version?: number;
}

export interface RecordSeries {
  /** Every record of the contact under the prefix that the person may read, by key. */
  readonly items: readonly SeriesRecord[];
  /**
   * The key with the highest number ever created as the prefix followed by digits. It also
   * counts lost records and those that this person or this contact may not see. Null unless
   * `items` holds a record of that same numbering.
   */
  readonly highest: string | null;
}

export interface WriteRecordOptions {
  /** Creation only. The host verifies the current contact and all additional subjects. */
  readonly policy?: {
    readonly subjects: readonly string[];
    readonly origin?: string;
    readonly label?: string;
  };
  readonly expectedVersion?: number;
  readonly idempotencyKey?: string;
}

export interface PluginClientOptions {
  readonly timeoutMs?: number;
  readonly maxCalls?: number;
}

export interface PluginClient {
  readonly remainingCalls: number;
  listRecords(options?: ListRecordsOptions): Promise<unknown>;
  readRecord(resource: string, recordId: string, fields: readonly string[]): Promise<unknown>;
  /**
   * One call, one moment: 0 to 99 records of the current contact, or a refusal. Never a cut list.
   * Only for company record types with subjects.
   */
  readSeries(input: { readonly resource: string; readonly prefix: string }): Promise<RecordSeries>;
  writeRecord(
    resource: string,
    op: "create" | "update" | "link" | "unlink" | "bindAsset",
    fields: Readonly<Record<string, unknown>>,
    recordId?: string,
    options?: WriteRecordOptions,
  ): Promise<unknown>;
  assignNumber(
    series: string,
    resource: string,
    recordId: string,
    idempotencyKey: string,
  ): Promise<number>;
  readNumber(
    series: string,
    by: { resource: string; recordId: string } | { idempotencyKey: string },
  ): Promise<number>;
  callConnector(input: {
    connector: string;
    action: string;
    effect: string;
    subjects: readonly {
      subject: string;
      proof: string;
      proofVersion: number;
      state: string;
      version: number;
    }[];
    body?: unknown;
  }): Promise<unknown>;
  /** Only the current contact in an internal web display. Never evidence. */
  hasInternalDeclaration(purpose: string): Promise<boolean>;
  /**
   * Display value for the current contact. declaredYesAt is the moment of the
   * yes on the declared card, or null. declarationOpen is true only while that
   * declaration is still open. Never proof of consent.
   */
  hasDeclaredHistory(purpose: string): Promise<{
    declaredYesAt: string | null;
    declarationOpen: boolean;
  }>;
  /** A refusal after proof is revoked. A first refusal or one after declaration alone is no. */
  consentStatus(
    purpose: string,
    subject?: string,
  ): Promise<"yes" | "declared" | "no" | "revoked" | "renew" | "none">;
  connectorStatus(effect: string): Promise<unknown>;
  callAction(ref: string, input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

function checkedNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new PluginRpcError("protocol", "Invalid number.");
  return value;
}

export function createPluginClient(
  transport: RpcTransport,
  token: string,
  options?: PluginClientOptions,
): PluginClient {
  requireToken(token);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_RPC_TIMEOUT_MS) {
    throw new PluginRpcError("timeout", "Invalid RPC timeout.");
  }
  const maxCalls = options?.maxCalls ?? DEFAULT_MAX_RPC_CALLS;
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_RPC_CALLS) {
    throw new PluginRpcError("budget", "Invalid RPC call budget.");
  }
  let remaining = maxCalls;

  async function send(
    method: RpcMethod,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const id = randomUUID();
    const request = checkedRequest({ id, token, method, params });
    if (remaining <= 0) {
      throw new PluginRpcError("budget", "The RPC call budget was exceeded.");
    }
    remaining -= 1;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => {
          reject(new PluginRpcError("timeout", "The RPC call timed out."));
          abort.abort();
        },
        method === "connectors.call" && options?.timeoutMs === undefined ? 6500 : timeoutMs,
      );
    });
    let raw: RpcResponse;
    try {
      raw = await Promise.race([
        timeout,
        Promise.resolve()
          .then(() => transport.send(request, abort.signal))
          .catch(() => {
            throw new PluginRpcError("transport", "The RPC transport failed.");
          }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const response = checkedResponse(raw, id);
    if (!response.ok) throw new PluginRpcError(response.error.code, response.error.message);
    return response.result;
  }

  return {
    get remainingCalls() {
      return remaining;
    },
    listRecords(listOptions) {
      if (listOptions === undefined) return send("records.list", {});
      return send("records.list", {
        resource: listOptions.resource,
        fields: listOptions.fields,
        ...(listOptions.limit === undefined ? {} : { limit: listOptions.limit }),
        ...(listOptions.cursor === undefined ? {} : { cursor: listOptions.cursor }),
      });
    },
    readRecord(resource, recordId, fields) {
      return send("records.read", { resource, recordId, fields });
    },
    async readSeries({ resource, prefix }) {
      const result = (await send("records.series", { resource, prefix })) as RecordSeries | null;
      if (
        !Array.isArray(result?.items) ||
        (result.highest !== null && typeof result.highest !== "string")
      )
        throw new PluginRpcError("protocol", "Invalid record series.");
      return result;
    },
    writeRecord(resource, op, fields, recordId, writeOptions) {
      return send("records.write", {
        resource,
        op,
        fields,
        ...(recordId === undefined ? {} : { recordId }),
        ...(writeOptions?.policy === undefined ? {} : { policy: writeOptions.policy }),
        ...(writeOptions?.expectedVersion === undefined
          ? {}
          : { expectedVersion: writeOptions.expectedVersion }),
        ...(writeOptions?.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: writeOptions.idempotencyKey }),
      });
    },
    async assignNumber(series, resource, recordId, idempotencyKey) {
      return checkedNumber(
        await send("numbers.assign", { series, resource, recordId, idempotencyKey }),
      );
    },
    async readNumber(series, by) {
      return checkedNumber(await send("numbers.read", { series, ...by }));
    },
    callConnector(input) {
      return send("connectors.call", { ...input });
    },
    async consentStatus(purpose, subject) {
      const result = await send(
        "consent.status",
        subject === undefined ? { purpose } : { purpose, subject },
      );
      if (
        result === "yes" ||
        result === "declared" ||
        result === "no" ||
        result === "revoked" ||
        result === "renew" ||
        result === "none"
      )
        return result;
      throw new PluginRpcError("protocol", "Invalid consent status.");
    },
    async hasInternalDeclaration(purpose) {
      return (await send("consent.declared", { purpose })) === true;
    },
    async hasDeclaredHistory(purpose) {
      const result = await send("consent.history", { purpose });
      if (
        result &&
        typeof result === "object" &&
        typeof (result as { declarationOpen?: unknown }).declarationOpen === "boolean" &&
        ((result as { declaredYesAt?: unknown }).declaredYesAt === null ||
          typeof (result as { declaredYesAt?: unknown }).declaredYesAt === "string")
      )
        return result as { declaredYesAt: string | null; declarationOpen: boolean };
      throw new PluginRpcError("protocol", "Invalid declared history.");
    },
    connectorStatus(effect) {
      return send("connectors.status", { effect });
    },
    callAction(ref, input) {
      return send("actions.call", { ref, input });
    },
  };
}

/** Host-side adapter. Never hand database credentials or the journal to plugin code. */
export type RightsSubject =
  { kind: "contact"; id: string } | { kind: "person"; id: string; plugin: string };

export type RightsRequest =
  | { operation: "export" | "erase"; subject: RightsSubject }
  | { operation: "withdraw"; subject: RightsSubject; stateId: string; eraseHealthData: boolean }
  | { operation: "detach"; subject: RightsSubject; sharedRecordId: string };

export interface RightsHandler {
  readonly module: string;
  /** Idempotent. Include originals and derived data. Hold inseparable shared content for review. */
  handle(request: RightsRequest): Promise<{ review: boolean; data?: unknown }>;
}
