// SPDX-License-Identifier: MIT

/**
 * An in-process core for tests. It issues one opaque token and answers calls
 * that present it. A plugin test uses the same client it will use with the core.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { checkManifest, type PluginManifest } from "@weft/plugin-manifest";
import {
  createPluginClient,
  DEFAULT_MAX_RPC_CALLS,
  MAX_RPC_CALLS,
  type PluginClient,
} from "./client.ts";
import {
  isDisplayRead,
  PluginRpcError,
  type RpcRequest,
  type RpcResponse,
  type RpcTransport,
} from "./rpc.ts";
import { checkedRequest, checkedResponse } from "./wire.ts";

export interface TestHarness {
  readonly token: string;
  readonly transport: RpcTransport;
  readonly calls: readonly RpcRequest[];
  readonly remainingCalls: number;
  readonly manifest?: PluginManifest;
  run<T>(handler: (client: PluginClient) => T | Promise<T>): Promise<T>;
}

function sameToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function granted(manifest: PluginManifest, request: RpcRequest): boolean {
  const { params } = request;
  if (request.method === "consent.status")
    return Object.hasOwn(manifest.data.consentRequests ?? {}, String(params.purpose));
  if (request.method === "consent.declared" || request.method === "consent.history")
    return manifest.data.consentRequests?.[String(params.purpose)]?.internalDeclaration === true;
  if (request.method === "connectors.call")
    return manifest.connectors.some(
      (c) => c.id === params.connector && c.responses?.some((r) => r.action === params.action),
    );
  if (request.method === "connectors.status")
    return manifest.connectors.some((c) => c.responses?.length);
  if (request.method === "numbers.assign" || request.method === "numbers.read") {
    if (!manifest.data.adds.numberSeries?.includes(String(params.series))) return false;
    if (params.resource === undefined) return request.method === "numbers.read";
    const grants = manifest.data.grants.filter((g) => g.resource === params.resource);
    return (
      grants.some((g) => g.op === "read" && "fields" in g && g.fields.includes("record_key")) &&
      (request.method === "numbers.read" ||
        grants.some((g) => g.op === "create" || g.op === "update"))
    );
  }
  if (request.method === "records.list") {
    if (Object.keys(params).length === 0) return false;
    const resource = params.resource;
    if (
      typeof resource !== "string" ||
      (!resource.startsWith("core.") &&
        !manifest.data.adds.recordTypes.includes(resource) &&
        manifest.data.companySchemas?.[resource]?.scope !== "company")
    ) {
      return false;
    }
    const fields = Array.isArray(params.fields) ? params.fields : [];
    return manifest.data.grants.some(
      (grant) =>
        grant.resource === resource &&
        grant.op === "read" &&
        "fields" in grant &&
        fields.every((field) => grant.fields.includes(field)),
    );
  }
  if (request.method === "actions.call") {
    const ref = params.ref;
    return typeof ref === "string" && manifest.actions.some((action) => action.calls.includes(ref));
  }
  if (request.method === "records.series") {
    const resource = String(params.resource);
    return (
      manifest.data.adds.companyRecordTypes?.includes(resource) === true &&
      manifest.data.companySchemas?.[resource]?.scope !== "company" &&
      manifest.data.grants.some(
        (g) =>
          g.resource === resource &&
          g.op === "read" &&
          "fields" in g &&
          g.fields.includes("record_key"),
      )
    );
  }
  const resource = params.resource;
  const company =
    typeof resource === "string" && manifest.data.adds.companyRecordTypes?.includes(resource);
  if (
    typeof resource !== "string" ||
    (company &&
      (params.idempotencyKey !== undefined ||
        (manifest.data.companySchemas?.[resource]?.scope === "company"
          ? params.policy !== undefined
          : params.op === "create" && !params.policy))) ||
    (!company &&
      !resource.startsWith("core.") &&
      !manifest.data.adds.recordTypes.includes(resource))
  ) {
    return false;
  }
  if (
    company &&
    params.op === "create" &&
    !manifest.data.grants.some(
      (grant) =>
        grant.resource === resource &&
        grant.op === "read" &&
        "fields" in grant &&
        grant.fields.some((field) => ["record_key", "label", "value", "version"].includes(field)),
    )
  )
    return false;
  if (params.op === "link" || params.op === "unlink" || params.op === "bindAsset") {
    const evidence = manifest.data.consentEvidence;
    return (
      !!company &&
      (params.op !== "bindAsset" ||
        (evidence?.state === resource &&
          manifest.data.grants.some(
            (g) =>
              g.resource === evidence.proof &&
              g.op === "read" &&
              "fields" in g &&
              g.fields.includes("version"),
          ) &&
          evidence.purposes.includes((params.fields as { purpose: string }).purpose))) &&
      manifest.data.grants.some(
        (g) =>
          g.resource === resource &&
          g.op === (params.op === "bindAsset" ? "update" : "link") &&
          "fields" in g &&
          g.fields.includes(params.op === "bindAsset" ? "value" : "subject"),
      )
    );
  }
  const op = request.method === "records.read" ? "read" : params.op;
  const fields = Array.isArray(params.fields)
    ? params.fields
    : Object.keys(params.fields as object);
  if (
    op === "update" &&
    company &&
    manifest.data.companySchemas?.[resource]?.immutable &&
    fields.includes("value")
  )
    return false;
  return manifest.data.grants.some(
    (grant) =>
      grant.resource === resource &&
      grant.op === op &&
      "fields" in grant &&
      fields.every((field) => grant.fields.includes(field)),
  );
}

export function createTestHarness(options?: {
  readonly manifest?: unknown;
  readonly assistantAction?: string;
  readonly maxCalls?: number;
  handle?(request: RpcRequest, signal?: AbortSignal): unknown | Promise<unknown>;
}): TestHarness {
  const checked =
    options && Object.hasOwn(options, "manifest") ? checkManifest(options.manifest) : undefined;
  if (checked && !checked.ok) throw new PluginRpcError("manifest", checked.errors.join("\n"));
  const action =
    checked?.ok &&
    checked.manifest.actions.find(
      ({ id, version }) => `${id}@${version}` === options?.assistantAction,
    );
  if (options?.assistantAction !== undefined && !action?.mcp) {
    throw new PluginRpcError("manifest", "Declare a read-only assistant action in the manifest.");
  }
  const maxCalls = options?.maxCalls ?? DEFAULT_MAX_RPC_CALLS;
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_RPC_CALLS) {
    throw new PluginRpcError("budget", "Invalid RPC call budget.");
  }
  const token = randomUUID();
  const calls: RpcRequest[] = [];
  const handle = options?.handle;
  let displayOnly = false;
  const transport: RpcTransport = {
    async send(raw, signal) {
      const request = checkedRequest(raw);
      const { id } = request;
      if (calls.length >= maxCalls) {
        return {
          id,
          ok: false,
          error: { code: "budget", message: "The RPC call budget was exceeded." },
        };
      }
      calls.push(request);
      if (!sameToken(request.token, token)) {
        const denied: RpcResponse = {
          id,
          ok: false,
          error: {
            code: "unauthorized",
            message: "The context token was not issued for this call.",
          },
        };
        return denied;
      }
      const emptyList =
        request.method === "records.list" && Object.keys(request.params).length === 0;
      const permitted = action
        ? emptyList
        : !emptyList && (!checked?.ok || granted(checked.manifest, request));
      if (
        !permitted &&
        !action &&
        !displayOnly &&
        request.method === "records.series" &&
        checked?.ok &&
        checked.manifest.data.adds.recordTypes.includes(String(request.params.resource))
      ) {
        return {
          id,
          ok: false,
          error: {
            code: "unsupported_type",
            message: "Only company record types with subjects have a series.",
          },
        };
      }
      if (!permitted || (displayOnly && !isDisplayRead(request.method))) {
        return {
          id,
          ok: false,
          error: { code: "grant", message: "The manifest does not grant this call." },
        };
      }
      if (
        request.method === "consent.status" ||
        request.method === "consent.declared" ||
        request.method === "consent.history"
      )
        displayOnly = true;
      if (!handle) {
        return {
          id,
          ok: false,
          error: { code: "unhandled", message: "Set a fake core handler for this call." },
        };
      }
      let result: unknown;
      try {
        result = await handle(request, signal);
      } catch {
        return {
          id,
          ok: false,
          error: { code: "failed", message: "The test harness rejected the call." },
        };
      }
      try {
        return checkedResponse({ id, ok: true, result }, id);
      } catch (error) {
        return {
          id,
          ok: false,
          error:
            error instanceof PluginRpcError
              ? { code: error.code, message: error.message }
              : { code: "protocol", message: "The test harness produced an invalid reply." },
        };
      }
    },
  };
  return {
    token,
    transport,
    calls,
    get remainingCalls() {
      return Math.max(0, maxCalls - calls.length);
    },
    ...(checked?.ok ? { manifest: checked.manifest } : {}),
    async run(handler) {
      return handler(createPluginClient(transport, token, { maxCalls }));
    },
  };
}
