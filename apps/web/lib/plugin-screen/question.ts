// SPDX-License-Identifier: AGPL-3.0-only
// The questions of Weft's own page around a plugin screen. Each is a POST, so a session that ended
// is refused in place of being sent to the sign-in page.
import type { PersonActor } from "@weft/core";
import type pg from "pg";
import { readBoundedText } from "../../app/plugins/read-body";
import { sameOrigin } from "../access";
import { authSettings } from "../auth";
import { instanceCompanyId } from "../company";
import { businessPool, pluginHostPool } from "../database";
import { logEvent } from "../log";
import { ForbiddenError, requirePerson } from "../visitor";

export interface Question {
  readonly person: PersonActor;
  readonly pool: pg.Pool;
  readonly host: pg.Pool;
  readonly company: string;
  readonly body: string;
}

/** The decision is the body. The page asks often, and a refusal is not an error of the server. */
export const reply = (status: string, code = 200, more: object = {}) =>
  Response.json(
    { status, ...more },
    { status: code, headers: { "Cache-Control": "private, no-store" } },
  );

export async function answerQuestion(
  request: Request,
  maxBytes: number,
  answer: (question: Question) => Promise<Response>,
): Promise<Response> {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return reply("session", 403);
    const person = await requirePerson(request.headers);
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!pool || !host || !company) return reply("unavailable", 503);
    const body = (await readBoundedText(request, maxBytes)) ?? "";
    return await answer({ person, pool, host, company, body });
  } catch (error) {
    if (error instanceof ForbiddenError) return reply("session", 403);
    if ((error as { code?: string } | null)?.code === "42501") return reply("permission_lost");
    logEvent("plugins.unavailable", error);
    return reply("unavailable", 503);
  }
}
