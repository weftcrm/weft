// SPDX-License-Identifier: AGPL-3.0-only
// The address field asks here while a person writes (address-field.tsx). Only the text of the
// address goes on to the provider. An answer is suggestions or nothing: the field works without.
import {
  type AddressDraft,
  completeAddress,
  isAddressId,
  type PersonActor,
  suggestAddresses,
} from "@weft/core";
import { requestLocale } from "../../../i18n/request";
import { sameOrigin } from "../../../lib/access";
import { authSettings } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../lib/visitor";
import { isJson, readBoundedText } from "../../plugins/read-body";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An address of the longest kind, each character written as an escape. */
const MAX_BYTES = 4096;

const reply = (body: object, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

function questionOf(raw: string | null) {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? "");
  } catch {
    return null;
  }
  const { session, contact = null, text, place } = (value ?? {}) as Record<string, unknown>;
  if (typeof session !== "string" || !UUID.test(session)) return null;
  if (contact !== null && (typeof contact !== "string" || !UUID.test(contact))) return null;
  const about = { session, contactId: contact };
  if (isAddressId(place) && text === undefined) return { ...about, place };
  return typeof text === "string" && place === undefined ? { ...about, text } : null;
}

export async function POST(request: Request) {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return reply({ stop: true }, 403);
    if (!isJson(request)) return reply({ stop: true }, 415);
    const actor: PersonActor = await requirePerson(request.headers);
    const business = businessPool();
    const companyId = instanceCompanyId();
    if (!business || !companyId) return reply({ stop: true }, 503);
    const question = questionOf(await readBoundedText(request, MAX_BYTES));
    if (question === null) return reply({ stop: true }, 400);
    const scope = { business, companyId, actor };
    const draft: AddressDraft = {
      contactId: question.contactId,
      session: question.session,
      language: await requestLocale(),
      signal: request.signal,
    };
    if ("place" in question) {
      const { value, stop } = await completeAddress(scope, draft, question.place);
      return reply({ address: value, stop });
    }
    const { value, stop } = await suggestAddresses(scope, draft, question.text);
    return reply({ suggestions: value ?? [], stop });
  } catch (error) {
    if (error instanceof ForbiddenError || (error as { code?: string } | null)?.code === "42501")
      return reply({ stop: true }, 403);
    logEvent("contacts.failed", error);
    return reply({ stop: true }, 503);
  }
}
