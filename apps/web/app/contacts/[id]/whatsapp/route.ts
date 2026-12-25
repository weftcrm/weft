// SPDX-License-Identifier: AGPL-3.0-only
// The card says here that a person opened WhatsApp (record-controls.tsx). WhatsApp is already open
// by then, so the page does not wait for the answer. The number is not in the request.
import { ActionDeniedError, recordWhatsappOpened } from "@weft/core";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "private, no-store" } });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return reply(403);
    const person = await requirePerson(request.headers);
    const { id } = await params;
    if (!UUID.test(id)) return reply(404);
    const business = businessPool();
    const companyId = instanceCompanyId();
    if (!business || !companyId) return reply(503);
    await recordWhatsappOpened(business, companyId, person, id);
    return reply(204);
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof ActionDeniedError) return reply(403);
    logEvent("contacts.failed", error);
    return reply(503);
  }
}
