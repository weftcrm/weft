// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  bindSalesProvider,
  changePlugin,
  installOfficialPlugin,
  installPlugin,
  restorePlugin,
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
import { refuseRestricted, requirePerson } from "../../lib/visitor";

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
          // The number in the warning that the person confirmed. Weft compares it as it removes.
          const accepted = /^[1-9]\d{0,8}$/.exec(String(form.get("documents")))?.[0];
          const documents = accepted === undefined ? 0 : Number(accepted);
          answer = (await changePlugin(business, companyId, person, action, id, { documents }))
            .answer;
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
      } else if (action === "official") {
        // Installs a plugin of this release, or restores it with its data after a removal.
        answer = (
          await installOfficialPlugin(business, companyId, person, String(form.get("plugin")))
        ).answer;
      } else if (action === "install") {
        const input = await readManifest(form.get("manifest"));
        if (input.text === undefined) {
          answer = "manifest";
          issue = input.error;
        } else {
          const result = await installPlugin(business, companyId, person, input.text, {
            acceptWeakerErasure: form.get("erasure") === "yes",
          });
          answer = result.answer;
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
  // These buttons are in the details of a plugin, which stay open for the next one.
  const opened = form.get("plugin");
  if (
    typeof opened === "string" &&
    (/^(?:read|write)-|^bind$/.test(String(action)) || answer === "documents")
  )
    query.set("pluginOpen", opened);
  redirect(`/settings?${query}#settings-plugins`);
}
