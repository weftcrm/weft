// SPDX-License-Identifier: AGPL-3.0-only
import { personalProviders, personalReasons, personalSettingsQuestion } from "@weft/core";
import { sameOrigin } from "../../../../../lib/access";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool } from "../../../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../../../lib/visitor";

export async function POST(request: Request) {
  const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
  try {
    if (
      !sameOrigin(request.headers, authSettings().baseURL) ||
      request.headers.get("content-type") !== "application/json" ||
      Number(request.headers.get("content-length") ?? Infinity) > 131072
    )
      throw Error();
    await refuseRestricted(request.headers);
    const actor = await requirePerson(request.headers);
    const business = businessPool();
    const companyId = instanceCompanyId();
    // Only the person's own typed question. No record identifiers or client
    // assertions of access, context, identity, generation or destination URL.
    const body = await request.json();
    if (Object.keys(body).some((key) => key !== "provider" && key !== "question")) throw Error();
    const { provider, question } = body;
    if (
      !business ||
      !companyId ||
      !personalProviders.includes(provider) ||
      typeof question !== "string"
    )
      throw Error();
    // The Settings prompt has no context field and says that no CRM data is here.
    const answer = await personalSettingsQuestion(
      { actor, business, companyId },
      provider,
    )({
      question,
      context: [],
      maxOutputBytes: 65536,
      signal: request.signal,
      authorize: async () => (await requirePerson(request.headers)).id === actor.id,
    });
    return new Response(answer, { headers });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    // A proxy can also answer 502 or 504 when the app is unreachable. Only this
    // explicit marker means the question was sent and no usable answer came back.
    if (reason === "ai_unanswered") {
      const why = personalReasons.find((value) => value === (error as Error).cause);
      return new Response(null, {
        status: 502,
        headers: {
          ...headers,
          "x-weft-outcome": "unanswered",
          ...(why && { "x-weft-reason": why }),
        },
      });
    }
    return new Response(null, { status: reason === "ai_uncertain" ? 504 : 403, headers });
  }
}
