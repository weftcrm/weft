// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { changeConnector } from "@weft/core";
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
    return await changeConnector(
      { business, companyId, actor },
      {
        installation: String(form.get("installation")),
        connector: String(form.get("connector")),
        reference: String(form.get("reference") ?? "") || null,
        origin: String(form.get("origin") ?? ""),
        token: form.get("operation") === "disconnect" ? null : String(form.get("token") ?? ""),
      },
    );
  } catch {
    return false;
  }
}
