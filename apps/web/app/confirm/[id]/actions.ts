// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { executeConfirmation, notificationId, reviewConfirmation } from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

export async function decideAction(form: FormData) {
  const h = await headers();
  await refuseRestricted(h);
  const actor = await requirePerson(h);
  const pool = businessPool(),
    company = instanceCompanyId(),
    id = notificationId(form.get("id"));
  const decision = form.get("decision");
  if (!pool || !company || !id) redirect("/notifications");
  try {
    if (decision === "approved" || decision === "denied") {
      const review = await reviewConfirmation(pool, company, actor, id, {
        decision,
        nonce: String(form.get("nonce")),
        digest: String(form.get("digest")),
      });
      if (review.state === "approved") await executeConfirmation(pool, company, actor, id);
    } else if (decision === "retry") await executeConfirmation(pool, company, actor, id);
  } catch {
    // A duplicate tap or a lost response must show the committed state.
  }
  redirect(`/confirm/${id}`);
}
