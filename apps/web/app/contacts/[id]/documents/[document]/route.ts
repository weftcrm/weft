// SPDX-License-Identifier: AGPL-3.0-only
// One frozen personal document of a contact. GET gives a page without the document. POST gives the
// document, says whether it may stay open, records that it goes to print, or works on the link with
// which the person of the document opens it. Every refusal is the same 404. Nothing here logs an identifier or the content.
import { openPersonalDocument, personalDocumentLink, personalDocumentLive } from "@weft/core";
import { sameOrigin } from "../../../../../lib/access";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool } from "../../../../../lib/database";
import { logEvent } from "../../../../../lib/log";
import { shownLink } from "../../../../../lib/personal-document/link";
import {
  DOCUMENT_HEADERS,
  documentPage,
  documentRefusal,
} from "../../../../../lib/personal-document/page";
import { readThemes } from "../../../../../lib/plugin-screen/dress";
import { localeOf, refusalPage } from "../../../../../lib/refusal";
import { ForbiddenError, requirePerson } from "../../../../../lib/visitor";
import { readBoundedText } from "../../../../plugins/read-body";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string; document: string }> };

const denied = (error: unknown) =>
  error instanceof ForbiddenError || (error as { code?: string } | null)?.code === "42501";
const answer = (status: number) => new Response(null, { status, headers: DOCUMENT_HEADERS });
/** During an update the database may not have the links yet. The documents open without them. */
const withoutLinks = (error: unknown) => {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "42883" &&
    error.message.includes("weft.personal_document_link(")
  )
    return undefined;
  throw error;
};

export async function GET(request: Request, { params }: Context): Promise<Response> {
  try {
    const person = await requirePerson(request.headers);
    const pool = businessPool();
    const company = instanceCompanyId();
    if (!pool || !company) return refusalPage(request.headers, 503);
    const { id, document } = await params;
    const open = await personalDocumentLive(pool, company, person, id, document);
    const locale = localeOf(request.headers);
    const themes = await readThemes(pool, company, person);
    if (!open) return documentRefusal(locale, id, themes);
    // Who only reads sees and prints. The controls of the link are for who works on the contact.
    const share = await personalDocumentLink(pool, company, person, id, document).catch(
      withoutLinks,
    );
    return documentPage(locale, id, { themes, share: share !== undefined });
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
      /^\{"op":"(open|check|print|link|make|renew|close)"\}$/.exec(
        (await readBoundedText(request, 32)) ?? "",
      ) ?? [];
    if (request.headers.get("content-type") !== "application/json" || !op) return answer(400);
    const { id, document } = await params;
    if (op === "open") {
      const drawn = await openPersonalDocument(pool, company, person, id, document);
      return drawn ? Response.json(drawn, { headers: DOCUMENT_HEADERS }) : answer(404);
    }
    if (op !== "check" && op !== "print") {
      const act = op === "link" ? undefined : (op as "make" | "renew" | "close");
      const link = await personalDocumentLink(pool, company, person, id, document, act);
      if (!link) return answer(404);
      return Response.json(shownLink(link, authSettings().baseURL), {
        headers: DOCUMENT_HEADERS,
      });
    }
    if (!(await personalDocumentLive(pool, company, person, id, document, op === "print")))
      return answer(404);
    if (op === "print") return answer(204);
    // An open page follows the theme from here. The document itself never changes.
    const themes = await readThemes(pool, company, person);
    return Response.json({ themes }, { headers: DOCUMENT_HEADERS });
  } catch (error) {
    if (denied(error)) return answer(403);
    logEvent("personal_document.unavailable", error);
    return answer(503);
  }
}
