// SPDX-License-Identifier: AGPL-3.0-only
// Resolve the binding from the enabled plugin before issuing a scoped context.
import {
  issuePluginContext,
  loadOfficialPlugin,
  loadPrivatePlugin,
  type PersonActor,
  PluginContextContendedError,
  type PluginContextTarget,
  pluginDeclarations,
  pluginSlotCards,
  readPluginRecord,
  releasePluginContext,
  undoPluginRecord,
  writePluginRecord,
} from "@weft/core";
import { isPluginId } from "@weft/plugin-manifest";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { canReadContactFor, viewer } from "../../read";

export const dynamic = "force-dynamic";
const cacheHeaders = { "Cache-Control": "private, no-store" };
async function binding(
  person: PersonActor,
  company: string,
  pluginId: unknown,
  resource: unknown,
  op: unknown,
  key: unknown,
) {
  const pool = businessPool(),
    host = pluginHostPool();
  if (!pool || typeof pluginId !== "string" || !isPluginId(pluginId)) return;
  const slot = (await pluginSlotCards(pool, company, person, "contact.detail.tab")).find(
    (row) => row.plugin_id === pluginId,
  );
  if (!slot) return;
  const publisher = slot.publisher;
  const verified =
    (await loadOfficialPlugin(host, company, pluginId, publisher)) ??
    (await loadPrivatePlugin(host, company, pluginId, publisher));
  if (!verified || verified.answer !== "verified") return;
  // Buttons with field constraints must pass through the typed form endpoint.
  if (
    verified.manifest.ui.some(
      (view) =>
        view.slot === "contact.detail.tab" &&
        view.content?.blocks.some(
          (block) =>
            block.component === "button" &&
            verified.manifest.actions.some(
              (a) => a.record?.resource === resource && block.action === `${a.id}@${a.version}`,
            ),
        ),
    )
  )
    return;
  const actions = await pluginDeclarations(pool, company, person, pluginId, "actions");
  const matches = actions?.filter(
    (a) =>
      a.record &&
      a.record.op === op &&
      a.record.resource === resource &&
      (key === null || a.record.key === key),
  );
  if (!matches || matches.length !== 1) return;
  const record = matches[0]?.record;
  if (
    !record ||
    !verified.manifest.actions.some(
      (a) =>
        a.record?.resource === record.resource && a.record.op === op && a.record.key === record.key,
    )
  )
    return;
  return { pluginId, publisher, resource: record.resource, recordKey: record.key };
}

function validText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes >= 1 && bytes <= 256;
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const person = await viewer();
    const pool = businessPool();

    const company = instanceCompanyId();
    const { id } = await params;
    if (!person || !pool || !company || !(await canReadContactFor(person, id))) {
      return Response.json({ status: "denied" }, { status: 404, headers: cacheHeaders });
    }
    const url = new URL(request.url);
    const bound = await binding(
      person,
      company,
      url.searchParams.get("plugin"),
      url.searchParams.get("resource"),
      "read",
      url.searchParams.get("key"),
    );
    if (
      !bound ||
      (url.searchParams.has("publisher") && url.searchParams.get("publisher") !== bound.publisher)
    )
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    const target: PluginContextTarget = {
      companyId: company,
      actor: person,
      pluginId: bound.pluginId,
      publisher: bound.publisher,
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
      const listed = await readPluginRecord(pool, target, token, bound.resource, bound.recordKey, [
        "record_key",
        "label",
        "value",
        "version",
      ]);
      if (listed.status === "ok" || listed.status === "missing")
        return Response.json(
          { status: "ok", items: listed.status === "ok" ? [listed.record] : [], nextCursor: null },
          { headers: cacheHeaders },
        );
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

    const company = instanceCompanyId();
    if (!person || !pool || !company) {
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    }
    const { id } = await params;
    if (!(await canReadContactFor(person, id))) {
      return Response.json({ status: "denied" }, { status: 404, headers: cacheHeaders });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
      return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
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
    if (op !== "create" && op !== "update" && op !== "undo")
      return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
    const bound = await binding(person, company, body.pluginId, body.resource, op, body.recordKey);
    if (
      !bound ||
      body.recordKey !== bound.recordKey ||
      (body.publisher !== undefined && body.publisher !== bound.publisher)
    )
      return Response.json({ status: "denied" }, { status: 403, headers: cacheHeaders });
    const target: PluginContextTarget = {
      companyId: company,
      actor: person,
      pluginId: bound.pluginId,
      publisher: bound.publisher,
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
          resource: bound.resource,
          recordKey: bound.recordKey,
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

      if (!validText(body.label)) {
        return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
      }
      const value = Object.hasOwn(body, "value") ? body.value : body.label;
      if (!validText(value)) {
        return Response.json({ status: "invalid" }, { status: 400, headers: cacheHeaders });
      }
      const result = await writePluginRecord(pool, target, token, {
        op,
        resource: bound.resource,
        recordKey: bound.recordKey,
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
