// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  CONVERSATIONS_ID,
  receiveConversationMessage,
  renderTemplate,
  saveConversationTemplate,
  sendConversationReply,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

const INBOX_PATH = `/plugins/${CONVERSATIONS_ID}`;

function field(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

export async function simulateInboundAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  const line = field(form, "channelLine");
  const [kindRaw, lineKeyRaw] = line.split(":");
  const kind =
    kindRaw === "email" ||
    kindRaw === "simulated" ||
    kindRaw === "whatsapp_business" ||
    kindRaw === "whatsapp_web"
      ? kindRaw
      : "simulated";
  const lineKey = lineKeyRaw || (kind === "email" ? "default" : "sales");
  const body = field(form, "body");
  if (!body) redirect(`${INBOX_PATH}?notice=invalid`);

  let threadId = "";
  try {
    const externalId = field(form, "externalId");
    const peerName = field(form, "peerName");
    const peerAddress = field(form, "peerAddress");
    const peerPhone = field(form, "peerPhone");
    const subject = field(form, "subject");
    const contactId = field(form, "contactId");
    const result = await receiveConversationMessage(pool, companyId, person, {
      kind,
      lineKey,
      ...(externalId ? { externalId } : {}),
      ...(peerName ? { peerName } : {}),
      ...(peerAddress ? { peerAddress } : {}),
      ...(peerPhone ? { peerPhone } : {}),
      ...(subject ? { subject } : {}),
      body,
      ...(contactId ? { contactId } : {}),
      label: field(form, "label") || "operational",
    });
    threadId = result.threadId;
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=error`);
  }
  redirect(`${INBOX_PATH}?thread=${encodeURIComponent(threadId)}&notice=received`);
}

export async function sendReplyAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const threadId = field(form, "threadId");
  if (!pool || !companyId || !threadId) redirect(`${INBOX_PATH}?notice=unavailable`);

  const clientKey = field(form, "clientKey");
  let body = field(form, "body");
  const templateBody = field(form, "templateBody");
  if (!body && templateBody) {
    const values: Record<string, string> = {};
    for (const [k, v] of form.entries()) {
      if (k.startsWith("var_") && typeof v === "string") {
        values[k.slice(4)] = v;
      }
    }
    body = renderTemplate(templateBody, values).text;
  }
  if (!body || !clientKey) {
    redirect(`${INBOX_PATH}?thread=${encodeURIComponent(threadId)}&notice=invalid`);
  }

  let deduplicated = false;
  try {
    const result = await sendConversationReply(pool, companyId, person, {
      threadId,
      clientKey,
      body,
    });
    deduplicated = result.deduplicated;
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?thread=${encodeURIComponent(threadId)}&notice=error`);
  }
  redirect(
    `${INBOX_PATH}?thread=${encodeURIComponent(threadId)}&notice=${deduplicated ? "deduplicated" : "sent"}`,
  );
}

export async function saveTemplateAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  const kind = field(form, "kind") === "template" ? "template" : "quick_reply";
  const slug = field(form, "slug");
  const title = field(form, "title");
  const body = field(form, "body");
  try {
    await saveConversationTemplate(pool, companyId, person, {
      kind,
      slug,
      title,
      body,
    });
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=invalid`);
  }
  redirect(`${INBOX_PATH}?notice=template_saved`);
}
