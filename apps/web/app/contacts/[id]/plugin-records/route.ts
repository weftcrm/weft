// SPDX-License-Identifier: AGPL-3.0-only
// Demonstration-only Saluti record route for S62. Scoped strictly to SALUTI
// and its saluti.greeting resource so raw storage of arbitrary plugins is
// never exposed; to be replaced by the declared plugin forms/modules of S63
// and S65.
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
const DEMO_RESOURCE = "saluti.greeting";
const DEMO_RECORD_KEY = "greeting";
const DEMO_TEXT_MAX_BYTES = 256;

function parseLimit(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : -1;
}

function validDemoTarget(pluginId: unknown, publisher: unknown, resource: unknown): boolean {
  if (pluginId !== undefined && pluginId !== null && pluginId !== SALUTI.id) return false;
  if (publisher !== undefined && publisher !== null && publisher !== SALUTI.publisher) return false;
  if (resource !== undefined && resource !== null && resource !== DEMO_RESOURCE) return false;
  return true;
}

function validDemoText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes >= 1 && bytes <= DEMO_TEXT_MAX_BYTES;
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
    if (
      !validDemoTarget(
        url.searchParams.get("plugin"),
        url.searchParams.get("publisher"),
        url.searchParams.get("resource"),
      )
    ) {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }
    const limit = parseLimit(url.searchParams.get("limit"));
    const cursor = url.searchParams.get("cursor") ?? undefined;
    if (limit !== undefined && (limit < 1 || limit > 50)) {
      return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
    }

    const verified = await loadOfficialPlugin(host, company, SALUTI.id, SALUTI.publisher);
    if (verified && verified.answer !== "verified") {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }

    const target: PluginContextTarget = {
      companyId: company,
      actor: person,
      pluginId: SALUTI.id,
      publisher: SALUTI.publisher,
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
        resource: DEMO_RESOURCE,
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

    if (!validDemoTarget(body.pluginId, body.publisher, body.resource)) {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }
    const op = body.op;
    const recordKey = body.recordKey === undefined ? DEMO_RECORD_KEY : body.recordKey;
    if ((op !== "create" && op !== "update" && op !== "undo") || recordKey !== DEMO_RECORD_KEY) {
      return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
    }

    const verified = await loadOfficialPlugin(host, company, SALUTI.id, SALUTI.publisher);
    if (verified && verified.answer !== "verified") {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }

    const target: PluginContextTarget = {
      companyId: company,
      actor: person,
      pluginId: SALUTI.id,
      publisher: SALUTI.publisher,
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
          resource: DEMO_RESOURCE,
          recordKey: DEMO_RECORD_KEY,
          factId: typeof body.factId === "string" ? body.factId : "",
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

      if (!validDemoText(body.label)) {
        return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
      }
      const value = Object.hasOwn(body, "value") ? body.value : body.label;
      if (!validDemoText(value)) {
        return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
      }
      const result = await writePluginRecord(pool, target, token, {
        op,
        resource: DEMO_RESOURCE,
        recordKey: DEMO_RECORD_KEY,
        fields: { label: body.label, value },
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
