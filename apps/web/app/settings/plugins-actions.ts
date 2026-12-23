// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ACTIVE_CUSTOMERS,
  AFTER_SALES,
  bindSalesProvider,
  CONVERSATIONS_ID,
  changePlugin,
  installOfficialPlugin,
  installPlugin,
  ORBIO,
  restorePlugin,
  SMS_ID,
  SURPLUS,
  setPluginRead,
  setPluginWrite,
  VENDITE_ID,
  venditeUserDisable,
} from "@weft/core";
import { MAX_MANIFEST_BYTES } from "@weft/plugin-manifest";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { SALUTI } from "../../lib/saluti";
import { refuseRestricted, requirePerson } from "../../lib/visitor";
import { readAccessReview } from "./record-access";

async function readManifest(file: FormDataEntryValue | null) {
  if (file === null || typeof file === "string" || file.size === 0) return { error: "file" };
  if (file.size > MAX_MANIFEST_BYTES) return { error: "size" };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()) };
  } catch {
    return { error: "json" };
  }
}

export async function submitPluginAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const business = businessPool();
  const companyId = instanceCompanyId();
  const action = form.get("operation");
  let answer = "unavailable";
  let issue: string | undefined;
  let review: string | undefined;
  try {
    if (business !== undefined && companyId !== undefined) {
      if (
        action === "read-on" ||
        action === "read-off" ||
        action === "write-on" ||
        action === "write-off"
      ) {
        await (action.startsWith("write-") ? setPluginWrite : setPluginRead)(
          business,
          companyId,
          person,
          String(form.get("installation")),
          String(form.get("digest")),
          String(form.get("action")),
          action.endsWith("-on"),
        );
        answer = action.endsWith("-on") ? "enabled" : "disabled";
      } else if (action === "enable" || action === "disable" || action === "uninstall") {
        const id = form.get("plugin");
        if (typeof id !== "string" || id.length > 120) {
          answer = "invalid";
        } else if (id === VENDITE_ID && action === "disable") {
          answer = (await venditeUserDisable(business, companyId, person)).answer;
        } else {
          answer = (await changePlugin(business, companyId, person, action, id)).answer;
        }
      } else if (action === "restoreVersion") {
        answer = (
          await restorePlugin(
            business,
            companyId,
            person,
            String(form.get("plugin")),
            String(form.get("digest")),
            { acceptWeakerErasure: form.get("erasure") === "yes" },
          )
        ).answer;
      } else if (action === "bind") {
        answer = await bindSalesProvider(
          business,
          companyId,
          person,
          String(form.get("plugin")),
          String(form.get("capability")),
        );
      } else if (action === "after-sales") {
        answer = (await installOfficialPlugin(business, companyId, person, AFTER_SALES)).answer;
      } else if (action === "orbio") {
        answer = (await installOfficialPlugin(business, companyId, person, ORBIO)).answer;
      } else if (action === "surplus") {
        answer = (await installOfficialPlugin(business, companyId, person, SURPLUS)).answer;
      } else if (action === "active-customers") {
        answer = (await installOfficialPlugin(business, companyId, person, ACTIVE_CUSTOMERS))
          .answer;
      } else if (action === "conversations") {
        answer = (await installOfficialPlugin(business, companyId, person, CONVERSATIONS_ID))
          .answer;
      } else if (action === "google-calendar") {
        answer = (
          await installOfficialPlugin(business, companyId, person, "com.weft.google-calendar")
        ).answer;
      } else if (action === "meta") {
        answer = (await installOfficialPlugin(business, companyId, person, "com.weft.meta")).answer;
      } else if (action === "whatsapp-business" || action === "whatsapp-web") {
        answer = (
          await installOfficialPlugin(
            business,
            companyId,
            person,
            action === "whatsapp-web" ? "com.weft.whatsapp-web" : "com.weft.whatsapp-business",
          )
        ).answer;
      } else if (action === "sms") {
        answer = (await installOfficialPlugin(business, companyId, person, SMS_ID)).answer;
      } else if (action === "email") {
        answer = (await installOfficialPlugin(business, companyId, person, "com.weft.email"))
          .answer;
      } else if (action === "saluti") {
        answer = (await installOfficialPlugin(business, companyId, person, SALUTI.id)).answer;
      } else if (action === "vendite") {
        // Restores Sales from this release, with its settings and data, after a removal.
        answer = (await installOfficialPlugin(business, companyId, person, VENDITE_ID)).answer;
      } else if (action === "install") {
        const input = await readManifest(form.get("manifest"));
        if (input.text === undefined) {
          answer = "manifest";
          issue = input.error;
        } else {
          const result = await installPlugin(business, companyId, person, input.text, {
            acceptWeakerErasure: form.get("erasure") === "yes",
            acceptRecordAccess: readAccessReview(form.get("access")),
          });
          answer = result.answer;
          if (result.answer === "access_review") review = JSON.stringify(result.review);
          if (result.answer === "manifest") issue = result.refusal.issues[0]?.code;
        }
      } else {
        answer = "invalid";
      }
    }
  } catch (error) {
    if (
      (action === "read-on" ||
        action === "read-off" ||
        action === "write-on" ||
        action === "write-off") &&
      error instanceof Error &&
      error.message === "plugin_read_owner_required"
    )
      answer = "read_owner_required";
    else logEvent("plugins.failed", error);
  }
  const query = new URLSearchParams({ pluginAnswer: answer });
  if (issue !== undefined) query.set("pluginIssue", issue);
  if (review !== undefined) query.set("pluginReview", review);
  redirect(`/settings?${query}#settings-plugins`);
}
