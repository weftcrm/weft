// SPDX-License-Identifier: AGPL-3.0-only
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../../lib/visitor";

/** The signed-in person with a full session: every account call is theirs alone. */
export async function personalScope() {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) notFound();
  return { actor, business, companyId };
}
