// SPDX-License-Identifier: AGPL-3.0-only
import { issueConsent } from "@weft/core";
import { sameOrigin } from "../../../lib/access";
import { authSettings, endSession } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { requirePerson } from "../../../lib/visitor";
import { privateHeaders } from "../screen";

export async function POST(request: Request) {
  const denied = () => new Response(null, { status: 403, headers: privateHeaders });
  try {
    const base = authSettings().baseURL;
    if (
      !sameOrigin(request.headers, base) ||
      request.headers.get("content-type") !== "application/json" ||
      !/^([1-9][0-9]{0,2}|10[01][0-9]|102[0-4])$/.test(request.headers.get("content-length") ?? "")
    )
      return denied();
    const actor = await requirePerson(request.headers);
    const pool = businessPool(),
      company = instanceCompanyId();
    const input = await request.json();
    if (
      !company ||
      !pool ||
      !["qr", "link", "tablet", "cancel"].includes(input.channel) ||
      !["self", "parent", "soleParent", "guardian"].includes(input.role) ||
      typeof input.review !== "boolean"
    )
      return denied();
    const issued = await issueConsent(pool, company, actor, input);
    if (!issued) return denied();
    if (issued.requestId) return denied();
    if (issued.cancelled) return Response.json({ cancelled: true }, { headers: privateHeaders });
    const response = Response.json(
      { url: new URL(`/consent#${issued.token}`, base).href },
      { headers: privateHeaders },
    );
    if (input.channel === "tablet") {
      for (const cookie of (await endSession(request.headers)).getSetCookie())
        response.headers.append("Set-Cookie", cookie);
      response.headers.set("Clear-Site-Data", '"cache"');
    }
    return response;
  } catch {
    return denied();
  }
}
