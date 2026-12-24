// SPDX-License-Identifier: AGPL-3.0-only
import { pluginFlow } from "@weft/core";
import { parseBoundedJson } from "@weft/plugin-manifest";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";
import { isJson, readBoundedText } from "../../read-body";

function json(body: object, status: number) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}
export async function POST(
  request: Request,
  { params }: { params: Promise<{ pluginId: string }> },
) {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL))
      return json({ status: "permission_lost" }, 403);
    if (!isJson(request)) return json({ status: "invalid" }, 415);
    const person = await requirePerson(request.headers);
    const pool = businessPool(),
      host = pluginHostPool(),
      company = instanceCompanyId();
    if (!pool || !host || !company) return json({ status: "unavailable" }, 503);
    const raw = await readBoundedText(request, 32768);
    const parsed = raw && parseBoundedJson(raw);
    if (!parsed || !("value" in parsed)) return json({ status: "invalid" }, 400);
    const result = await pluginFlow(
      pool,
      host,
      company,
      person,
      (await params).pluginId,
      parsed.value,
    );
    return json(
      result,
      result.status === "ok"
        ? 200
        : result.status === "invalid"
          ? 400
          : result.status === "unavailable"
            ? 503
            : 409,
    );
  } catch (error) {
    if (error instanceof ForbiddenError || (error as { code?: string })?.code === "42501")
      return json({ status: "permission_lost" }, 409);
    return json({ status: "unavailable" }, 503);
  }
}
