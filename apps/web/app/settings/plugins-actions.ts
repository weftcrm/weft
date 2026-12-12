// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import { changePlugin, installPlugin, listPlugins } from "@weft/core";
import { MAX_MANIFEST_BYTES } from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../lib/company";
import { businessPool, runtimePool } from "../../lib/database";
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
  const runtime = runtimePool();
  const companyId = instanceCompanyId();
  const action = form.get("operation");
  let answer = "unavailable";
  let issue: string | undefined;
  try {
    if (business !== undefined && runtime !== undefined && companyId !== undefined) {
      if (action === "disable" || action === "uninstall") {
        const id = form.get("plugin");
        answer =
          typeof id === "string" && id.length <= 120
            ? (await changePlugin(business, companyId, person, action, id)).answer
            : "invalid";
      } else if (action === "install" || action === "saluti") {
        if ((await listPlugins(business, companyId, person)) === null) {
          answer = "denied";
        } else {
          const input =
            action === "saluti"
              ? { text: JSON.stringify(saluti) }
              : await readManifest(form.get("manifest"));
          if (input.text === undefined) {
            answer = "manifest";
            issue = input.error;
          } else {
            const result = await installPlugin(runtime, companyId, person, input.text);
            answer = result.answer;
            if (result.answer === "manifest") issue = result.refusal.issues[0]?.code;
          }
        }
      } else {
        answer = "invalid";
      }
    }
  } catch (error) {
    logEvent("plugins.failed", error);
  }
  const query = new URLSearchParams({ pluginAnswer: answer });
  if (issue !== undefined) query.set("pluginIssue", issue);
  redirect(`/settings?${query}#settings-plugins`);
}
