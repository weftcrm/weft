// SPDX-License-Identifier: AGPL-3.0-only
// Downloads the one generated supplier file. No Weft account is required.
// Every confirmed POST that starts from the beginning of the file consumes
// one open, whatever download id it carries. Every refusal is the same.
import { attachmentHeaders, openShareDownload } from "@weft/core";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { fileEdgeError, rejectFileMethod } from "../../../../lib/files";
import { logEvent } from "../../../../lib/log";

export const dynamic = "force-dynamic";

const HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow, noarchive",
};
const FORM_CAP = 8_192;

function missing(): Response {
  return new Response("Not found.", {
    status: 404,
    headers: { ...HEADERS, "content-type": "text/plain; charset=utf-8" },
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  const edgeError = fileEdgeError(request.headers);
  if (edgeError !== undefined) return edgeError;
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("quote.failed", error);
    return new Response(null, { status: 503, headers: HEADERS });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: HEADERS });
  }
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/x-www-form-urlencoded")) return missing();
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
    const opened = await openShareDownload(
      pool,
      companyId,
      form.get("file") ?? "",
      form.get("token") ?? "",
      form.get("download") ?? "",
    );
    if (opened === undefined) return missing();
    return new Response(opened.body, {
      status: 200,
      headers: {
        ...attachmentHeaders(opened.mediaType, opened.displayName),
        "content-length": String(opened.byteSize),
        ...HEADERS,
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
