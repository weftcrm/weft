// SPDX-License-Identifier: AGPL-3.0-only
// One frozen personal document of a contact. GET gives a page without the document. POST gives the
// document, says whether it may stay open, or records that it goes to print. Every refusal is the
// same 404. Nothing here logs an identifier or the content.
import { openPersonalDocument, personalDocumentLive } from "@weft/core";
import { sameOrigin } from "../../../../../lib/access";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool } from "../../../../../lib/database";
import { logEvent } from "../../../../../lib/log";
import {
  DOCUMENT_HEADERS,
  documentPage,
  documentRefusal,
} from "../../../../../lib/personal-document/page";
import { localeOf, refusalPage } from "../../../../../lib/refusal";
import { ForbiddenError, requirePerson } from "../../../../../lib/visitor";
import { readBoundedText } from "../../../../plugins/read-body";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string; document: string }> };

const denied = (error: unknown) =>
  error instanceof ForbiddenError || (error as { code?: string } | null)?.code === "42501";
const answer = (status: number) => new Response(null, { status, headers: DOCUMENT_HEADERS });

export async function GET(request: Request, { params }: Context): Promise<Response> {
  try {
    const person = await requirePerson(request.headers);
    const pool = businessPool();
    const company = instanceCompanyId();
    if (!pool || !company) return refusalPage(request.headers, 503);
    const { id, document } = await params;
    const open = await personalDocumentLive(pool, company, person, id, document);
    return (open ? documentPage : documentRefusal)(localeOf(request.headers), id);
  } catch (error) {
    if (denied(error)) return refusalPage(request.headers, 403);
    logEvent("personal_document.unavailable", error);
    return refusalPage(request.headers, 503);
  }
}

export async function POST(request: Request, { params }: Context): Promise<Response> {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return answer(403);
    const person = await requirePerson(request.headers);
    const pool = businessPool();
    const company = instanceCompanyId();
    if (!pool || !company) return answer(503);
    const [, op] =
      /^\{"op":"(open|check|print)"\}$/.exec((await readBoundedText(request, 32)) ?? "") ?? [];
    if (request.headers.get("content-type") !== "application/json" || !op) return answer(400);
    const { id, document } = await params;
    if (op === "open") {
      const drawn = await openPersonalDocument(pool, company, person, id, document);
      return drawn ? Response.json(drawn, { headers: DOCUMENT_HEADERS }) : answer(404);
    }
    return answer(
      (await personalDocumentLive(pool, company, person, id, document, op === "print")) ? 204 : 404,
    );
  } catch (error) {
    if (denied(error)) return answer(403);
    logEvent("personal_document.unavailable", error);
    return answer(503);
  }
}
