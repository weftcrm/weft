// SPDX-License-Identifier: AGPL-3.0-only
import {
  issuePluginContext,
  listPluginRecords,
  loadOfficialPlugin,
  PluginContextContendedError,
  type PluginContextTarget,
  releasePluginContext,
  undoPluginRecord,
  writePluginRecord,
} from "@weft/core";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { SALUTI } from "../../../../lib/saluti";
import { canReadContactFor, viewer } from "../../read";

export const dynamic = "force-dynamic";
const cacheHeaders = { "Cache-Control": "private, no-store" };

function parseLimit(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : -1;
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const person = await viewer();
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    const { id } = await params;
    if (!person || !pool || !company || !(await canReadContactFor(person, id))) {
      return Response.json({ status: "denied" }, { status: 404, headers: cacheHeaders });
    }
    const url = new URL(request.url);
    const pluginId = url.searchParams.get("plugin") ?? SALUTI.id;
    const publisher = url.searchParams.get("publisher") ?? SALUTI.publisher;
    const resource = url.searchParams.get("resource") ?? "saluti.greeting";
    const limit = parseLimit(url.searchParams.get("limit"));
    const cursor = url.searchParams.get("cursor") ?? undefined;
    if (limit !== undefined && (limit < 1 || limit > 50)) {
      return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
    }

    const verified = await loadOfficialPlugin(host, company, pluginId, publisher);
    if (verified && verified.answer !== "verified") {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }

    const target: PluginContextTarget = {
      companyId: company,
      actor: person,
      pluginId,
      publisher,
      operation: "core.plugin.records@1",
      targetId: id,
    };
    const token = await issuePluginContext(pool, target).catch((error: unknown) => {
      if (error instanceof PluginContextContendedError) return error;
      throw error;
    });
    if (token instanceof PluginContextContendedError) {
      return Response.json({ status: token.code }, { status: 503, headers: cacheHeaders });
    }
    if (token === null) {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }
    try {
      const listed = await listPluginRecords(pool, target, token, {
        resource,
        fields: ["record_key", "label", "value", "version"],
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (listed.status === "ok") {
        return Response.json(listed, { headers: cacheHeaders });
      }
      const status =
        listed.status === "invalid" ? 400 : listed.status === "budget_exceeded" ? 429 : 403;
      return Response.json(listed, { status, headers: cacheHeaders });
    } finally {
      try {
        await releasePluginContext(pool, target, token);
      } catch (error) {
        logEvent("plugin_records.context-release-failed", error);
      }
    }
  } catch (error) {
    logEvent("plugin_records.unavailable", error);
    return Response.json({ status: "unavailable" }, { status: 503, headers: cacheHeaders });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const person = await viewer();
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!person || !pool || !company) {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }
    const { id } = await params;
    if (!(await canReadContactFor(person, id))) {
      return Response.json({ status: "denied" }, { status: 404, headers: cacheHeaders });
    }
    let body: Record<string, unknown>;
    try {
      const parsed = (await request.json()) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
    }

    const op = body.op;
    const pluginId = typeof body.pluginId === "string" ? body.pluginId : SALUTI.id;
    const publisher = typeof body.publisher === "string" ? body.publisher : SALUTI.publisher;
    const resource = typeof body.resource === "string" ? body.resource : "saluti.greeting";
    const recordKey = typeof body.recordKey === "string" ? body.recordKey : "";
    if (op !== "create" && op !== "update" && op !== "undo") {
      return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
    }

    const verified = await loadOfficialPlugin(host, company, pluginId, publisher);
    if (verified && verified.answer !== "verified") {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }

    const target: PluginContextTarget = {
      companyId: company,
      actor: person,
      pluginId,
      publisher,
      operation: "core.plugin.records@1",
      targetId: id,
    };
    const token = await issuePluginContext(pool, target).catch((error: unknown) => {
      if (error instanceof PluginContextContendedError) return error;
      throw error;
    });
    if (token instanceof PluginContextContendedError) {
      return Response.json({ status: token.code }, { status: 503, headers: cacheHeaders });
    }
    if (token === null) {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }
    try {
      if (op === "undo") {
        const result = await undoPluginRecord(pool, target, token, {
          resource,
          recordKey,
          expectedVersion: typeof body.expectedVersion === "number" ? body.expectedVersion : -1,
          previousLabel: typeof body.previousLabel === "string" ? body.previousLabel : "",
          previousValue: body.previousValue,
        });
        const status =
          result.status === "reverted"
            ? 200
            : result.status === "version_conflict"
              ? 409
              : result.status === "missing"
                ? 404
                : result.status === "budget_exceeded"
                  ? 429
                  : result.status === "invalid"
                    ? 400
                    : 403;
        return Response.json(result, { status, headers: cacheHeaders });
      }

      const fields: Record<string, unknown> = {};
      if (typeof body.label === "string") fields.label = body.label;
      if (Object.hasOwn(body, "value")) fields.value = body.value;
      const result = await writePluginRecord(pool, target, token, {
        op,
        resource,
        recordKey,
        fields,
        ...(typeof body.expectedVersion === "number"
          ? { expectedVersion: body.expectedVersion }
          : {}),
        ...(typeof body.idempotencyKey === "string" ? { idempotencyKey: body.idempotencyKey } : {}),
      });
      const status =
        result.status === "saved" || result.status === "replayed"
          ? 200
          : result.status === "version_conflict" ||
              result.status === "record_exists" ||
              result.status === "idempotency_conflict"
            ? 409
            : result.status === "missing"
              ? 404
              : result.status === "budget_exceeded"
                ? 429
                : result.status === "invalid"
                  ? 400
                  : 403;
      return Response.json(result, { status, headers: cacheHeaders });
    } finally {
      try {
        await releasePluginContext(pool, target, token);
      } catch (error) {
        logEvent("plugin_records.context-release-failed", error);
      }
    }
  } catch (error) {
    logEvent("plugin_records.unavailable", error);
    return Response.json({ status: "unavailable" }, { status: 503, headers: cacheHeaders });
  }
}
