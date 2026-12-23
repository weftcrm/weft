// SPDX-License-Identifier: AGPL-3.0-only
// Prints the approved cover letter of a quote. The person must be signed in
// and able to read the quote. Every refusal is the same answer as a letter
// that is not there. The body is an attachment named document.pdf.

import { attachmentHeaders, printQuoteLetter } from "@weft/core";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { AuthConfigError, authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { rejectFileMethod } from "../../../../lib/files";
import { logEvent } from "../../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";

export const dynamic = "force-dynamic";

const NOT_STORE = { "cache-control": "no-store" };
const FORM_CAP = 1_024;

function missing(): Response {
  return new Response("Not found.", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

export async function POST(request: NextRequest): Promise<Response> {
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
  const length = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isSafeInteger(length) || length > FORM_CAP) return missing();
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/x-www-form-urlencoded")) return missing();

  let actor: Awaited<ReturnType<typeof requirePerson>>;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    if (error instanceof ForbiddenError) return missing();
    if (error instanceof AuthConfigError) {
      logEvent("quote.failed", error);
      return new Response(null, { status: 503, headers: NOT_STORE });
    }
    logEvent("proxy.session-unchecked", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }

  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return missing();

  let form: URLSearchParams;
  try {
    const body = await request.text();
    if (body.length > FORM_CAP) return missing();
    form = new URLSearchParams(body);
  } catch {
    return missing();
  }

  try {
    const opened = await printQuoteLetter(pool, companyId, actor, form.get("quote") ?? "");
    return new Response(new Uint8Array(opened.bytes), {
      status: 200,
      headers: {
        ...attachmentHeaders("application/pdf", opened.fileName),
        "content-length": String(opened.bytes.byteLength),
        "referrer-policy": "no-referrer",
      },
    });
  } catch (error) {
    logEvent("quote.failed", error);
    return missing();
  }
}

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as GET,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
