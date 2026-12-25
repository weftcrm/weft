// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { answerConsent, openConsent } from "@weft/core";
import { color, companyTheme, FONT_NAMES, FONT_STACKS, FONTS, workspaceTokens } from "@weft/theme";
import { capabilityDoor } from "../../lib/capability";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { edgeSecret, throughEdge } from "../../lib/edge";
import { privateHeaders, screen } from "./screen";

export const dynamic = "force-dynamic";
const enter = capabilityDoor("consent", 10);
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
  const release = enter(request);
  if (typeof release === "number") return unavailable(release);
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
