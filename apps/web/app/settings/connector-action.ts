// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { changeConnector, changeDelegation, changeInbound, verifyEffect } from "@weft/core";
import { headers } from "next/headers";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { refuseRestricted, requirePerson } from "../../lib/visitor";

export async function saveConnector(form: FormData) {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool();
  const companyId = instanceCompanyId();
  if (!business || !companyId) return false;
  try {
    const scope = { business, companyId, actor };
    const effect = form.get("effect");
    if (typeof effect === "string") return await verifyEffect(scope, effect);
    const input = {
      installation: String(form.get("installation")),
      connector: String(form.get("connector")),
      reference: String(form.get("reference") ?? "") || null,
      origin: String(form.get("origin") ?? ""),
      token: form.get("operation") === "disconnect" ? null : String(form.get("token") ?? ""),
    };
    const delegation = form.get("delegation");
    if (typeof delegation === "string" && input.reference) {
      const [operation, action] = delegation.split(":");
      if (!action || (operation !== "enable" && operation !== "disable")) return false;
      return await changeDelegation(scope, input.reference, action, operation === "enable");
    }
    const action = form.get("inbound");
    return typeof action === "string"
      ? await changeInbound(scope, {
          installation: input.installation,
          connector: input.connector,
          reference: input.reference,
          action,
          disconnect: input.token === null,
        })
      : await changeConnector(scope, input);
  } catch {
    return false;
  }
}
