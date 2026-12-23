// SPDX-License-Identifier: AGPL-3.0-only
import {
  configuredPrivateTrustConfig,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  listPlugins,
  MAX_PRIVATE_PACKAGE_BYTES,
} from "@weft/core";
import { formatManifestIssue } from "@weft/plugin-manifest";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { localeOf } from "../../../../lib/refusal";
import { ForbiddenError, refuseRestricted, requirePerson } from "../../../../lib/visitor";
import { readAccessReview } from "../../record-access";

export const dynamic = "force-dynamic";
const PRIVATE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const MAX_MULTIPART_BYTES = MAX_PRIVATE_PACKAGE_BYTES + 64 * 1024;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: PRIVATE });
}

async function readBoundedBody(
  request: NextRequest,
  maxBytes: number,
): Promise<Buffer | "too_large" | null> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) return "too_large";
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return "too_large";
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

async function readPackageFile(file: FormDataEntryValue | null) {
  if (file === null || typeof file === "string" || file.size === 0) return null;
  if (file.size > MAX_PRIVATE_PACKAGE_BYTES) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    return null;
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    await refuseRestricted(request.headers);
    const person = await requirePerson(request.headers);
    if (!sameOrigin(request.headers, authSettings().baseURL)) {
      return new Response(null, { status: 403, headers: PRIVATE });
    }
    const companyId = instanceCompanyId();
    const business = businessPool();
    if (companyId === undefined || business === undefined) {
      return json({ ok: false, answer: "unavailable" }, 503);
    }
    // Require plugin-management permission before buffering any upload bytes.
    const installed = await listPlugins(business, companyId, person, { comparePermissions: true });
    if (installed === null) {
      return new Response(null, { status: 403, headers: PRIVATE });
    }

    const contentType = request.headers.get("content-type");
    if (!contentType?.toLowerCase().includes("multipart/form-data")) {
      return json({ ok: false, answer: "private_package_invalid" }, 400);
    }
    const rawBody = await readBoundedBody(request, MAX_MULTIPART_BYTES);
    if (rawBody === "too_large") {
      return json({ ok: false, answer: "private_package_invalid" }, 413);
    }
    if (rawBody === null || rawBody.length === 0) {
      return json({ ok: false, answer: "private_package_invalid" }, 400);
    }

    let form: FormData;
    try {
      const boundedRequest = new Request(request.url, {
        method: "POST",
        headers: { "content-type": contentType },
        body: new Uint8Array(rawBody),
      });
      form = await boundedRequest.formData();
    } catch {
      return json({ ok: false, answer: "private_package_invalid" }, 400);
    }

    const operation = form.get("operation");
    const text = await readPackageFile(form.get("privatePackage"));
    if (text === null) {
      return json({ ok: false, answer: "private_package_invalid" }, 400);
    }
    const locale = localeOf(request.headers);

    if (operation === "inspect") {
      const trust = await configuredPrivateTrustConfig();
      const result = inspectPrivatePluginPackage(text, companyId, trust, locale, {
        previous: (id) =>
          installed.find((p) => p.plugin_id === id && p.state !== "uninstalled_retained")
            ?.privatePackage?.comparisonManifest,
      });
      if (!result.ok) {
        if (result.answer === "manifest") {
          const first = result.refusal.issues[0];
          return json({
            ok: false,
            answer: "manifest",
            message: first ? formatManifestIssue(first, locale) : undefined,
          });
        }
        return json({ ok: false, answer: result.answer });
      }
      const current = installed.find(
        (p) =>
          p.plugin_id === result.preview.pluginId &&
          p.privatePackage &&
          p.state !== "uninstalled_retained",
      );
      return json({ ok: true, preview: { ...result.preview, currentVersion: current?.version } });
    }

    if (operation === "install") {
      const consentDigest = form.get("consentDigest");
      const consent = form.get("consent");
      if (typeof consentDigest !== "string" || consent !== "yes") {
        return json({ ok: false, answer: "consent_required" });
      }
      const result = await installPrivatePlugin(business, companyId, person, text, consentDigest, {
        acceptWeakerErasure: form.get("erasure") === "yes",
        acceptRecordAccess: readAccessReview(form.get("access")),
      });
      if (result.answer === "manifest") {
        const first = result.refusal.issues[0];
        return json({
          ok: false,
          answer: "manifest",
          message: first ? formatManifestIssue(first, locale) : undefined,
        });
      }
      if (result.answer === "access_review")
        return json({ ok: false, answer: result.answer, review: result.review });
      const query = new URLSearchParams({ pluginAnswer: result.answer });
      return json({
        ok: true,
        answer: result.answer,
        redirect: `/settings?${query}#settings-plugins`,
      });
    }

    return json({ ok: false, answer: "invalid" }, 400);
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return new Response(null, { status: 403, headers: PRIVATE });
    }
    logEvent("plugins.failed", error);
    return json({ ok: false, answer: "unavailable" }, 500);
  }
}
