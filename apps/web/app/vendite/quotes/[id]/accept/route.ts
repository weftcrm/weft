// SPDX-License-Identifier: AGPL-3.0-only
// The signed sheet streams directly through S23, without buffering a server action.
import {
  acceptQuote,
  FileInputError,
  type PersonActor,
  QuoteDeniedError,
  QuoteIncompleteError,
  QuoteInputError,
  QuotePrintChoiceError,
  QuoteReprintRequiredError,
  QuoteSalesOffError,
} from "@weft/core";
import { type NextRequest, NextResponse } from "next/server";
import { sameOrigin } from "../../../../../lib/access";
import { AuthConfigError, authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";

import { businessPool, runtimePool } from "../../../../../lib/database";
import {
  contentLengthOf,
  fileEdgeError,
  fileId,
  rejectFileMethod,
  streamOf,
} from "../../../../../lib/files";
import { logEvent } from "../../../../../lib/log";
import { lineNotice } from "../../../../../lib/quote-line";
import { ForbiddenError, requirePerson } from "../../../../../lib/visitor";

export const dynamic = "force-dynamic";

const NOT_STORE = { "cache-control": "no-store" };

function redirectTo(origin: string, path: string): Response {
  const response = NextResponse.redirect(new URL(path, origin), 303);
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const edgeError = fileEdgeError(request.headers);
  if (edgeError !== undefined) return edgeError;
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("quote.failed", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: NOT_STORE });
  }
  const { id } = await context.params;
  const quote = fileId(id);
  if (quote === undefined) return redirectTo(origin, "/vendite/quotes");

  let actor: PersonActor;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return new Response(null, { status: 403, headers: NOT_STORE });
    }
    if (error instanceof AuthConfigError) {
      logEvent("quote.failed", error);
      return new Response(null, { status: 503, headers: NOT_STORE });
    }
    logEvent("proxy.session-unchecked", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }

  const runtime = runtimePool();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const result = (code: string) => redirectTo(origin, `/vendite/quotes/${quote}?code=${code}`);
  if (!runtime || !pool || !companyId) return result("unavailable");
  if (!request.body) return result("sheet");
  try {
    await acceptQuote(
      runtime,
      pool,
      companyId,
      actor,
      quote,
      streamOf(request.body),
      request.headers.get("content-type") ?? "",
      undefined,
      contentLengthOf(request.headers),
    );
  } catch (error) {
    if (error instanceof FileInputError) return result("sheet");
    if (error instanceof QuoteSalesOffError) return result("sales_off");
    if (error instanceof QuoteDeniedError) return result("denied");
    const line = lineNotice(error);
    if (line) return result(line);
    if (error instanceof QuoteIncompleteError) return result(error.problem);
    if (error instanceof QuoteReprintRequiredError) return result("reprint_required");
    if (error instanceof QuotePrintChoiceError) return result("choose_print");
    if (error instanceof QuoteInputError) return result("invalid");
    logEvent("quote.failed", error);
    return result("unavailable");
  }
  return result("accepted");
}

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as GET,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
