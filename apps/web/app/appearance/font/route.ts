// SPDX-License-Identifier: AGPL-3.0-only
// The font of the company for Weft's page around a plugin screen or a personal document. That page
// gives the bytes to the frame, which has no network of its own. The list of fonts is closed.
import { FONTS } from "@weft/theme";
import { companyFont } from "../../../lib/company-font";
import { logEvent } from "../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../lib/visitor";

export const dynamic = "force-dynamic";

const none = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request): Promise<Response> {
  try {
    await requirePerson(request.headers);
    const asked = new URL(request.url).searchParams.get("key");
    const key = FONTS.find((font) => font === asked);
    if (!key) return none(404);
    return new Response(new Uint8Array(await companyFont(key)), {
      headers: {
        "Cache-Control": "private, max-age=86400",
        "Content-Type": "font/woff2",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof ForbiddenError) return none(403);
    logEvent("appearance.unavailable", error);
    return none(503);
  }
}
