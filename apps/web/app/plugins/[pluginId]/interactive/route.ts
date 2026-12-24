// SPDX-License-Identifier: AGPL-3.0-only
// Runs one declared plugin operation for a signed-in person who waits for its result on one
// contact. The host decides everything after the origin and the session. Nothing here logs the
// input, the output or an identifier.
import {
  type InteractiveAnswer,
  type InteractiveRefusal,
  runInteractiveOperation,
} from "@weft/core";
import { MAX_INTERACTIVE_INPUT_BYTES, parseBoundedJson } from "@weft/plugin-manifest";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { logEvent, logSettings } from "../../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";
import { readBoundedText } from "../../read-body";

export const dynamic = "force-dynamic";

/** The input and the short fields around it. */
const MAX_BODY = MAX_INTERACTIVE_INPUT_BYTES + 1_024;
const KEYS = new Set(["contactId", "operation", "input", "key", "screen"]);

/** The screen that asks, as Weft's own page around it names it. */
function screenOf(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { id, packageDigest, otherId, ...rest } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof packageDigest !== "string" || Object.keys(rest).length)
    return null;
  if (otherId === undefined) return { id, packageDigest };
  return typeof otherId === "string" ? { id, packageDigest, otherId } : null;
}
const STATUS: Readonly<Record<InteractiveRefusal, number>> = {
  invalid: 400,
  permission_lost: 403,
  consent_missing: 409,
  plugin_disabled: 409,
  plugin_invalid: 409,
  plugin_updated: 409,
  conflict: 409,
  document_limit: 409,
  names_hidden: 403,
  key_reused: 409,
  // The person has left: nobody reads this one.
  cancelled: 499,
  failed: 502,
  invalid_output: 502,
  busy: 503,
  unavailable: 503,
};

/**
 * Whether the body says that it is JSON. A form of another page cannot send this type without a
 * question from the browser first, so it is a second guard beside the origin.
 */
function isJson(request: Request): boolean {
  const type = request.headers.get("content-type") ?? "";
  return type.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function reply(answer: InteractiveAnswer, status?: number): Response {
  return Response.json(answer, {
    status:
      status ??
      (answer.status === "ok" || answer.status === "already_saved" ? 200 : STATUS[answer.status]),
    headers: {
      "Cache-Control": "private, no-store",
      ...(answer.status === "busy" && { "Retry-After": "2" }),
    },
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ pluginId: string }> },
): Promise<Response> {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL))
      return reply({ status: "permission_lost" });
    if (!isJson(request)) return reply({ status: "invalid" }, 415);
    const person = await requirePerson(request.headers);
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!pool || !host || !company) {
      logSettings("plugins.unavailable", {
        WEFT_BUSINESS_DATABASE_URL: pool,
        WEFT_JOBS_DATABASE_URL: host,
        WEFT_COMPANY_ID: company,
      });
      return reply({ status: "unavailable" });
    }
    const raw = await readBoundedText(request, MAX_BODY);
    const parsed = raw === null ? undefined : parseBoundedJson(raw);
    const body = parsed && "value" in parsed ? parsed.value : undefined;
    if (typeof body !== "object" || body === null || Array.isArray(body))
      return reply({ status: "invalid" });
    const { contactId, operation, input, key } = body as Record<string, unknown>;
    if (Object.keys(body).some((name) => !KEYS.has(name)) || typeof contactId !== "string")
      return reply({ status: "invalid" });
    const screen = "screen" in body ? screenOf(body.screen) : undefined;
    if (screen === null) return reply({ status: "invalid" });
    return reply(
      await runInteractiveOperation(pool, host, company, person, {
        pluginId: (await params).pluginId,
        contactId,
        operation,
        input,
        ...(key !== undefined && { key }),
        ...(screen && { screen }),
        signal: request.signal,
      }),
    );
  } catch (error) {
    if (error instanceof ForbiddenError || (error as { code?: string } | null)?.code === "42501")
      return reply({ status: "permission_lost" });
    if (request.signal.aborted) return reply({ status: "cancelled" });
    logEvent("plugins.unavailable", error);
    return reply({ status: "unavailable" });
  }
}
