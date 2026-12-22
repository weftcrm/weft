// SPDX-License-Identifier: AGPL-3.0-only
import { calendarComplete } from "@weft/core";
import { type NextRequest, NextResponse } from "next/server";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { requirePerson } from "../../../../lib/visitor";

export async function GET(request: NextRequest) {
  const query = request.nextUrl.searchParams;
  const business = businessPool(),
    companyId = instanceCompanyId();
  let ok = false;
  try {
    const actor = await requirePerson(request.headers);
    const ticket = request.cookies.get("calendar-consent")?.value;
    if (business && companyId && ticket && query.has("code"))
      ok = await calendarComplete(
        { business, companyId, actor },
        ticket,
        query.get("state") ?? "",
        query.get("code") ?? "",
      );
  } catch {
    ok = false;
  }
  const response = NextResponse.redirect(
    new URL(
      ok ? "/settings#calendar" : "/settings?calendar=error#calendar",
      process.env.WEFT_BASE_URL,
    ),
    303,
  );
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.cookies.set("calendar-consent", "", { path: "/api/calendar/callback", maxAge: 0 });
  return response;
}
