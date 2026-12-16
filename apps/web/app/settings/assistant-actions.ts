// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { type AssistantChange, changeAssistants } from "@weft/core/assistants";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { refuseRestricted, requirePerson } from "../../lib/visitor";

export async function assistantAction(form: FormData) {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const pool = businessPool(),
    company = instanceCompanyId();
  const target = form.get("target"),
    operation = form.get("operation");
  let saved = false;
  if (
    pool &&
    company &&
    typeof target === "string" &&
    target &&
    (operation === "disconnect" || operation === "enable" || operation === "disable")
  ) {
    const change: AssistantChange =
      operation === "disconnect"
        ? { disconnect: target }
        : { role: target === "company" ? null : target, enabled: operation === "enable" };
    try {
      await changeAssistants(pool, company, actor, change);
      saved = true;
    } catch {
      /* Never echo submitted values or database errors. */
    }
  }
  revalidatePath("/settings");
  if (!saved)
    redirect(
      operation === "disconnect"
        ? "/settings?assistants=failed#settings-assistants"
        : "/settings?assistants=policy#settings-assistant-policy",
    );
}
