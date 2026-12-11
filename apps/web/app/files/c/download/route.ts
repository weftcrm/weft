// SPDX-License-Identifier: AGPL-3.0-only
// Downloads one file through a capability link (slice S23). The person must be
// signed in and able to read the contact, and the link must be live. Every
// refusal is the same answer as a file that is not there. The body is an
// attachment of a type Weft sniffed, never one the browser sent.
import { attachmentHeaders, fileRoot, openContactFileDownload } from "@weft/core";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { AuthConfigError, authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";

export const dynamic = "force-dynamic";

const NOT_STORE = { "cache-control": "no-store" };
const FORM_CAP = 8_192;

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

function contentLengthOf(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export async function POST(request: NextRequest): Promise<Response> {
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("contacts.unavailable", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: NOT_STORE });
  }
  const length = contentLengthOf(request.headers);
  if (length !== null && length > FORM_CAP) return missing();
  const contentType = request.headers.get("content-type") ?? "";
  if (
    !contentType.includes("application/x-www-form-urlencoded") &&
    !contentType.includes("multipart/form-data")
  ) {
    return missing();
  }

  let actor: Awaited<ReturnType<typeof requirePerson>>;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return new Response(null, { status: 403, headers: NOT_STORE });
    }
    if (error instanceof AuthConfigError) {
      logEvent("contacts.unavailable", error);
      return new Response(null, { status: 503, headers: NOT_STORE });
    }
    throw error;
  }

  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return missing();

  let form: FormData;
  try {
    form = await request.formData();
  } catch (error) {
    logEvent("contacts.failed", error);
    return missing();
  }
  const contactValue = form.get("contact");
  const fileValue = form.get("file");
  const tokenValue = form.get("token");
  const contact = typeof contactValue === "string" ? contactValue : "";
  const file = typeof fileValue === "string" ? fileValue : "";
  const token = typeof tokenValue === "string" ? tokenValue : "";

  try {
    const opened = await openContactFileDownload(
      pool,
      companyId,
      actor,
      contact,
      file,
      token,
      fileRoot(),
    );
    if (opened === undefined) return missing();
    const headers = attachmentHeaders(opened.mediaType, opened.displayName);
    return new Response(opened.body, {
      status: 200,
      headers: {
        ...headers,
        "content-length": String(opened.byteSize),
        "referrer-policy": "no-referrer",
      },
    });
  } catch (error) {
    logEvent("contacts.failed", error);
    return missing();
  }
}
