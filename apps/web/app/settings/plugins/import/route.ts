// SPDX-License-Identifier: AGPL-3.0-only
import { type ImportAnswer, importPluginSettings, mayImportSettings } from "@weft/core";
import { MAX_IMPORT_BYTES } from "@weft/plugin-manifest";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { readBoundedBody } from "../../../../lib/bounded-body";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { ForbiddenError, refuseRestricted, requirePerson } from "../../../../lib/visitor";

export const dynamic = "force-dynamic";
const PRIVATE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
/** The file, and room for the names, the digest and the frame of the form. */
const MAX_BODY_BYTES = MAX_IMPORT_BYTES + 8 * 1024;

const reply = (answer: ImportAnswer, status = 200) =>
  Response.json(answer, { status, headers: PRIVATE });
const forbidden = () => new Response(null, { status: 403, headers: PRIVATE });

/**
 * Examine a settings file, or import it with the digest of its exam. The address says nothing:
 * the plugin, the kind and the file travel in the body, and no answer repeats the file.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    await refuseRestricted(request.headers);
    const person = await requirePerson(request.headers);
    if (!sameOrigin(request.headers, authSettings().baseURL)) return forbidden();
    const companyId = instanceCompanyId();
    const business = businessPool();
    const jobs = pluginHostPool();
    if (companyId === undefined || business === undefined || jobs === undefined)
      return reply({ status: "unavailable" }, 503);
    // Before a byte of the body: everybody else gets one answer in every state.
    if (!(await mayImportSettings(business, companyId, person))) return forbidden();

    const type = request.headers.get("content-type") ?? "";
    if (!type.toLowerCase().startsWith("multipart/form-data"))
      return reply({ status: "file_invalid" }, 400);
    const body = await readBoundedBody(request, MAX_BODY_BYTES);
    if (body === "too_large") return reply({ status: "file_too_large" }, 413);
    const form = await new Response(new Uint8Array(body ?? []), {
      headers: { "content-type": type },
    })
      .formData()
      .catch(() => undefined);
    const text = (name: string) => {
      const value = form?.get(name);
      return typeof value === "string" ? value : undefined;
    };
    const file = form?.get("file");
    const pluginId = text("plugin");
    const kind = text("kind");
    const digest = text("digest");
    if (!(file instanceof File) || pluginId === undefined || kind === undefined)
      return reply({ status: "file_invalid" }, 400);
    const answer = await importPluginSettings(business, jobs, companyId, person, {
      pluginId,
      kind,
      file: new Uint8Array(await file.arrayBuffer()),
      ...(digest !== undefined && { digest }),
    });
    return answer ? reply(answer) : forbidden();
  } catch (error) {
    if (error instanceof ForbiddenError) return forbidden();
    logEvent("plugins.failed", error);
    return reply({ status: "unavailable" }, 500);
  }
}
