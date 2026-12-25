// SPDX-License-Identifier: AGPL-3.0-only
// The page of a link to a personal document. The secret is after the `#` of the address, so it is
// not in the request for the page. Weft's script sends it in the body. GET is the same page for
// everybody. A link that is wrong, expired, closed, replaced or erased has one answer, and it
// takes the same time. Nothing here is written in a history or a log.
import { linkedDocumentLive, openLinkedDocument } from "@weft/core";
import { capabilityDoor } from "../../lib/capability";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { edgeSecret, throughEdge } from "../../lib/edge";
import { logEvent } from "../../lib/log";
import { DOCUMENT_HEADERS, linkPage } from "../../lib/personal-document/page";
import { localeOf } from "../../lib/refusal";
import { readBoundedText } from "../plugins/read-body";

export const dynamic = "force-dynamic";
const enter = capabilityDoor("document", 10);
/** A "no" takes a whole number of these, in milliseconds: its time does not say what was found. */
const BEAT = 200;

const answer = (status: number) => new Response(null, { status, headers: DOCUMENT_HEADERS });

export async function GET(request: Request): Promise<Response> {
  if (
    !throughEdge(request.headers, edgeSecret()) ||
    request.headers.has("next-action") ||
    new URL(request.url).search !== ""
  )
    return answer(404);
  return linkPage(localeOf(request.headers));
}

export async function POST(request: Request): Promise<Response> {
  const release = enter(request);
  if (typeof release === "number") return answer(release);
  const started = performance.now();
  try {
    // Read by its form. A JSON error would repeat a part of the body, and the secret is in it.
    const [, op, token] =
      /^\{"op":"(open|check)","token":"([\w-]{43})"\}$/.exec(
        (await readBoundedText(request, 128)) ?? "",
      ) ?? [];
    const pool = businessPool();
    const company = instanceCompanyId();
    if (!pool || !company) return answer(503);
    if (token && op === "check") {
      if (await linkedDocumentLive(pool, company, token)) return answer(204);
    } else if (token) {
      const drawn = await openLinkedDocument(pool, company, token);
      if (drawn) return Response.json(drawn, { headers: DOCUMENT_HEADERS });
    }
  } catch (error) {
    logEvent("personal_document.unavailable", error);
    return answer(503);
  } finally {
    release();
  }
  const spent = performance.now() - started;
  await new Promise((resolve) => setTimeout(resolve, BEAT - (spent % BEAT)));
  return answer(404);
}
