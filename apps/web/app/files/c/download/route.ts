// SPDX-License-Identifier: AGPL-3.0-only
// Downloads one file through a capability link (slice S23). The person must be
// signed in and able to read the contact, and the link must be live. Every
// refusal is the same answer as a file that is not there. The body is an
// attachment of a type Weft sniffed, never one the browser sent.
import {
  attachmentHeaders,
  consentOptions,
  fileRoot,
  issueAssetLink,
  openAssetDownload,
  openContactFileDownload,
  readSalesRevision,
} from "@weft/core";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { AuthConfigError, authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { fileEdgeError, rejectFileMethod } from "../../../../lib/files";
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

async function readUrlForm(request: NextRequest): Promise<URLSearchParams | undefined> {
  const body = request.body;
  if (body === null) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      if (value === undefined || value.byteLength === 0) continue;
      if (!Number.isSafeInteger(value.byteLength) || value.byteLength > FORM_CAP - total) {
        return undefined;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  if (total > FORM_CAP) return undefined;
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function contentLengthOf(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export async function POST(request: NextRequest): Promise<Response> {
  const edgeError = fileEdgeError(request.headers);
  if (edgeError !== undefined) return edgeError;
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
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/x-www-form-urlencoded")) return missing();

  let actor: Awaited<ReturnType<typeof requirePerson>>;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    if (error instanceof ForbiddenError) return missing();
    if (error instanceof AuthConfigError) {
      logEvent("contacts.unavailable", error);
      return new Response(null, { status: 503, headers: NOT_STORE });
    }
    logEvent("proxy.session-unchecked", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }

  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return missing();

  const form = await readUrlForm(request);
  if (form === undefined) return missing();
  const contact = form.get("contact") ?? "";
  const file = form.get("file") ?? "";
  let token = form.get("token") ?? "";

  try {
    if (contact === "sale") {
      const sale = await readSalesRevision(pool, companyId, actor, form.get("revision") ?? "", {
        originals: true,
      });
      if (!sale?.originals?.some((original) => original.id === file)) return missing();
    }
    if (contact === "history") {
      const options = await consentOptions(pool, companyId, actor, form.get("subject") ?? "");
      if (!options.some((option) => option.originals?.some((original) => original.id === file)))
        return missing();
    }
    if (contact === "history" || contact === "sale") {
      const link = await issueAssetLink(pool, companyId, actor, file, 300);
      if (!link) return missing();
      token = link.split("#")[1] ?? "";
    }
    const opened =
      contact === "private" || contact === "sale" || contact === "history"
        ? await openAssetDownload(pool, companyId, actor, file, token)
        : await openContactFileDownload(pool, companyId, actor, contact, file, token, fileRoot());
    if (opened === undefined) return missing();
    const headers =
      opened.mediaType === "application/octet-stream"
        ? {
            "content-type": opened.mediaType,
            "content-disposition": 'attachment; filename="original.bin"',
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          }
        : attachmentHeaders(opened.mediaType, opened.displayName);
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

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as GET,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
