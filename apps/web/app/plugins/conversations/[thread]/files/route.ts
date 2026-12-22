// SPDX-License-Identifier: AGPL-3.0-only
import { readFile, unlink } from "node:fs/promises";
import {
  CONVERSATIONS_ID,
  fileRoot,
  readConversationThread,
  receiveContactUpload,
  sendConversationReply,
} from "@weft/core";
import { NextResponse } from "next/server";
import { sameOrigin } from "../../../../../lib/access";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool } from "../../../../../lib/database";
import { contentLengthOf, fileEdgeError, fileId, streamOf } from "../../../../../lib/files";
import { ForbiddenError, requirePerson } from "../../../../../lib/visitor";

let busy = 0;
export async function POST(request: Request, context: { params: Promise<{ thread: string }> }) {
  const refusal = fileEdgeError(request.headers);
  if (refusal) return refusal;
  const origin = authSettings().baseURL;
  if (!sameOrigin(request.headers, origin) || request.headers.has("next-action"))
    return new Response(null, { status: 403 });
  let actor: Awaited<ReturnType<typeof requirePerson>>;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    return new Response(null, {
      status: error instanceof ForbiddenError ? 403 : 503,
      headers: { "cache-control": "no-store" },
    });
  }
  const pool = businessPool(),
    company = instanceCompanyId(),
    thread = fileId((await context.params).thread),
    key = fileId(new URL(request.url).searchParams.get("key"));
  if (!pool || !company || !thread || !key || !request.body)
    return new Response(null, { status: 400 });
  const selected = await readConversationThread(pool, company, actor, thread);
  if (!selected?.queue?.mine || !selected.queue.withinWindow || selected.contactId)
    return new Response(null, { status: 403 });
  if (busy >= 2) return new Response(null, { status: 503 });
  busy++;
  let notice = "error";
  try {
    const file = await receiveContactUpload(
      streamOf(request.body),
      request.headers.get("content-type") ?? "",
      { root: fileRoot(), contentLength: contentLengthOf(request.headers) },
    );
    try {
      const sent = await sendConversationReply(pool, company, actor, {
        threadId: thread,
        clientKey: key,
        body: file.displayName,
        whatsappUpload: { bytes: await readFile(file.tempPath), name: file.displayName },
      });
      notice = sent.deliveryStatus === "sent" ? "sent" : "uncertain";
    } finally {
      await unlink(file.tempPath);
    }
  } catch {
    /* Do not log filenames or request data. */
  } finally {
    busy--;
  }
  return NextResponse.redirect(
    new URL("/plugins/" + CONVERSATIONS_ID + "?thread=" + thread + "&notice=" + notice, origin),
    303,
  );
}
