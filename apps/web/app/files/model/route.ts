// SPDX-License-Identifier: AGPL-3.0-only
// Serves parsed 3D geometry for a private asset to the core declarative model
// viewer (slice S109). Never returns raw bytes, never caches, and refuses any
// revoked, out-of-site, unconsented or disabled-plugin request identically.
import { isDeepStrictEqual } from "node:util";
import {
  canReadContact,
  isModelFormat,
  listContactPrivateAssets,
  loadOfficialPlugin,
  loadPrivatePlugin,
  ModelInputError,
  openPrivateModelAsset,
  pluginSlotCards,
} from "@weft/core";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../lib/access";
import { AuthConfigError, authSettings } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool, pluginHostPool } from "../../../lib/database";
import { fileEdgeError, rejectFileMethod } from "../../../lib/files";
import { logEvent } from "../../../lib/log";
import { modelChoices } from "../../../lib/model-assets";
import { ForbiddenError, requirePerson } from "../../../lib/visitor";

export const dynamic = "force-dynamic";

const HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;
const BODY_CAP = 4_096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLUGIN_ID = /^[a-z][a-z0-9._-]{1,119}$/;

function unavailable(): Response {
  return Response.json({ status: "unavailable" }, { status: 404, headers: HEADERS });
}

async function readJsonBody(request: NextRequest): Promise<Record<string, unknown> | undefined> {
  const body = request.body;
  if (body === null) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      if (value === undefined || value.byteLength === 0) continue;
      if (!Number.isSafeInteger(value.byteLength) || value.byteLength > BODY_CAP - total) {
        return undefined;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  if (total === 0 || total > BODY_CAP) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  const edgeError = fileEdgeError(request.headers);
  if (edgeError !== undefined) return edgeError;
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("contacts.unavailable", error);
    return new Response(null, { status: 503, headers: HEADERS });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: HEADERS });
  }
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) return unavailable();

  let actor: Awaited<ReturnType<typeof requirePerson>>;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    if (error instanceof ForbiddenError) return unavailable();
    if (error instanceof AuthConfigError) {
      logEvent("contacts.unavailable", error);
      return new Response(null, { status: 503, headers: HEADERS });
    }
    logEvent("proxy.session-unchecked", error);
    return new Response(null, { status: 503, headers: HEADERS });
  }

  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return unavailable();

  const payload = await readJsonBody(request);
  if (payload === undefined) return unavailable();
  const assetId = typeof payload.assetId === "string" ? payload.assetId : "";
  const format = payload.format;
  const { pluginId, contactId } = payload;
  if (!UUID.test(assetId) || !isModelFormat(format)) return unavailable();
  if (
    typeof pluginId !== "string" ||
    !PLUGIN_ID.test(pluginId) ||
    typeof contactId !== "string" ||
    !UUID.test(contactId)
  )
    return unavailable();

  try {
    if (!(await canReadContact(pool, companyId, actor, contactId))) return unavailable();
    const cards = await pluginSlotCards(pool, companyId, actor, "contact.detail.tab");
    const card = cards.find((row) => row.plugin_id === pluginId);
    const host = pluginHostPool();
    if (!card || !host) return unavailable();
    const verified =
      (await loadOfficialPlugin(host, companyId, pluginId, card.publisher)) ??
      (await loadPrivatePlugin(host, companyId, pluginId, card.publisher));
    if (
      verified &&
      (verified.answer !== "verified" ||
        !isDeepStrictEqual(
          verified.manifest.ui.find((v) => v.slot === "contact.detail.tab")?.content,
          card.declaration.content,
        ))
    )
      return unavailable();
    const blocks = card.declaration.content?.blocks;
    if (!blocks) return unavailable();
    const assets = await listContactPrivateAssets(pool, companyId, actor, contactId);
    if (
      !blocks.some(
        (block) =>
          block.component === "model" &&
          block.format === format &&
          modelChoices(assets, block).some((item) => item.id === assetId),
      )
    )
      return unavailable();

    const opened = await openPrivateModelAsset(pool, companyId, actor, contactId, assetId, format);
    if (opened === undefined) return unavailable();
    return Response.json(
      {
        status: "ok",
        displayName: opened.displayName,
        byteSize: opened.byteSize,
        model: opened.model,
      },
      { status: 200, headers: HEADERS },
    );
  } catch (error) {
    if (error instanceof ModelInputError) {
      return Response.json(
        { status: "invalid", problem: error.problem },
        { status: 422, headers: HEADERS },
      );
    }
    logEvent("contacts.failed", error);
    return unavailable();
  }
}

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as GET,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
