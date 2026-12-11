// SPDX-License-Identifier: AGPL-3.0-only
// Attaches one file to a contact (slice S23). A server action would buffer the
// whole body, so this is a plain form POST. The session is proved and the disk
// cap is asked before any byte is written. The size that counts is the number
// of file bytes received, not the Content-Length header.
import {
  assertUploadRoom,
  attachContactFile,
  FileInputError,
  fileRoot,
  type PersonActor,
  receiveContactUpload,
} from "@weft/core";
import { type NextRequest, NextResponse } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { AuthConfigError, authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { contactPath } from "../../../../lib/contacts";
import { businessPool, runtimePool } from "../../../../lib/database";
import {
  contactFileError,
  fileEdgeError,
  fileId,
  rejectFileMethod,
  streamOf,
} from "../../../../lib/files";
import { logEvent } from "../../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";

export const dynamic = "force-dynamic";

const NOT_STORE = { "cache-control": "no-store" };

function redirectTo(origin: string, path: string): Response {
  const response = NextResponse.redirect(new URL(path, origin), 303);
  response.headers.set("cache-control", "no-store");
  return response;
}

function contentLengthOf(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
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
    logEvent("contacts.unavailable", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: NOT_STORE });
  }
  const { id } = await context.params;
  const contact = fileId(id);
  if (contact === undefined) return redirectTo(origin, "/contacts");

  let actor: PersonActor;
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
    logEvent("proxy.session-unchecked", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }

  const runtime = runtimePool();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const refused = (error: string) =>
    redirectTo(origin, `${contactPath(contact)}?fileError=${error}#files`);
  if (runtime === undefined || pool === undefined || companyId === undefined) {
    logEvent("contacts.unavailable");
    return refused("unavailable");
  }

  try {
    await assertUploadRoom(pool, companyId, actor, contact);
    const body = request.body;
    if (body === null) throw new FileInputError("malformed");
    const stored = await receiveContactUpload(
      streamOf(body),
      request.headers.get("content-type") ?? "",
      {
        root: fileRoot(),
        contentLength: contentLengthOf(request.headers),
      },
    );
    await attachContactFile(runtime, pool, companyId, actor, contact, stored);
  } catch (caught) {
    return refused(contactFileError(caught));
  }
  return redirectTo(origin, `${contactPath(contact)}?done=attached#files`);
}

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as GET,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
