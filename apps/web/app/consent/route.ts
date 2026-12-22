// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { answerConsent, openConsent } from "@weft/core";
import { admission, sourceNetwork } from "@weft/core/mcp";
import { color, companyTheme, FONT_NAMES, FONT_STACKS, FONTS, workspaceTokens } from "@weft/theme";
import { sameOrigin } from "../../lib/access";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { edgeSecret, readBaseURL, throughEdge } from "../../lib/edge";
import { privateHeaders, screen } from "./screen";

export const dynamic = "force-dynamic";
const enter = admission(
  new Map([["consent", { rate: 48, active: 16, networkRate: 10, networkActive: 4 }]]),
);
function unavailable(status = 404) {
  return new Response(null, { status, headers: privateHeaders });
}

export async function GET(request: Request) {
  if (!throughEdge(request.headers, edgeSecret()) || request.headers.has("next-action"))
    return unavailable();
  const font = new URL(request.url).searchParams.get("font");
  if (font !== null) {
    const key = FONTS.find((item) => item === font);
    if (!key) return unavailable();
    const data = await readFile(
      join(process.cwd(), "app", "fonts", `${key}-latin-wght-normal.woff2`),
    );
    return new Response(new Uint8Array(data), {
      headers: { ...privateHeaders, "Content-Type": "font/woff2" },
    });
  }
  return screen();
}
export async function POST(request: Request) {
  const secret = edgeSecret();
  const base = readBaseURL(process.env.WEFT_BASE_URL);
  if (
    !throughEdge(request.headers, secret) ||
    !("origin" in base) ||
    !sameOrigin(request.headers, base.origin) ||
    request.headers.has("next-action") ||
    request.headers.get("content-type") !== "application/json" ||
    !/^[1-9][0-9]{0,2}$/.test(request.headers.get("content-length") ?? "")
  )
    return unavailable();
  const ip = request.headers.get(secret ? "x-weft-client-ip" : "x-weft-peer");
  if (!ip || !isIP(ip) || ip.includes("%")) return unavailable();
  const release = enter("consent", createHash("sha256").update(sourceNetwork(ip)).digest("hex"));
  if (!release) return unavailable(429);
  try {
    const { token, choice } = await request.json();
    const pool = businessPool(),
      company = instanceCompanyId();
    if (
      !pool ||
      !company ||
      typeof token !== "string" ||
      (choice !== undefined && choice !== "yes" && choice !== "no")
    )
      return unavailable();
    const data =
      choice === undefined
        ? await openConsent(pool, company, token)
        : await answerConsent(pool, company, token, { choice });
    if (data && "theme" in data) {
      const { theme: settings, ...view } = data;
      const [accent, label, font, size, radius] = settings;
      const theme = companyTheme({ accent, label, font, size, radius: Number(radius) });
      const appearance = {
        font: theme.font,
        stack: FONT_STACKS[theme.font],
        family: FONT_NAMES[theme.font],
        highlight: color("text/primary", "dark", workspaceTokens(theme)),
        stroke: color("accent/text", "dark", workspaceTokens(theme)),
      };
      return Response.json({ ...view, appearance }, { headers: privateHeaders });
    }
    return data ? Response.json(data, { headers: privateHeaders }) : unavailable();
  } catch {
    return unavailable();
  } finally {
    release();
  }
}
export {
  unavailableMethod as DELETE,
  unavailableMethod as PUT,
  unavailableMethod as OPTIONS,
  unavailableMethod as PATCH,
};

function unavailableMethod() {
  return unavailable(405);
}
