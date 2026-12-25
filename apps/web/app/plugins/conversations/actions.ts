// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  issueAssetLink,
  linkMail,
  readConversationThread,
  renderTemplate,
  sendConversationReply,
  sendConversationReplyAgain,
  verifyMail,
  whatsappManage,
  whatsappMedia,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { INBOX_PATH } from "../../../lib/conversations";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

function field(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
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
  const name = field(form, "waTemplate"),
    language = field(form, "waLanguage");
  let body = name ? name + " (" + language + ")" : field(form, "body");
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

  let uncertain = false;
  let deduplicated = false;
  try {
    const file = form.get("mailAttachment");
    if (file instanceof File && file.size > 45000) throw new RangeError();
    const files = [...new Set(form.getAll("waFile").map(String))];
    if (files.length > 10 || (files.length && file instanceof File && file.size))
      throw RangeError();
    const values = Object.fromEntries(
      Array.from(form.entries())
        .filter(([k]) => k.startsWith("waValue."))
        .map(([k, v]) => [k.slice(8), String(v).trim()]),
    );
    for (const attachmentFileId of files.length ? files : [null]) {
      const result = await sendConversationReply(pool, companyId, person, {
        threadId,
        clientKey: attachmentFileId ? clientKey + "." + attachmentFileId : clientKey,
        ...(attachmentFileId ? { attachmentFileId } : {}),
        ...(name
          ? { approvedTemplate: { name, language, revision: field(form, "waRevision"), values } }
          : {}),
        ...(file instanceof File && file.size
          ? {
              mailAttachment: {
                name: file.name,
                data: Buffer.from(await file.arrayBuffer()).toString("base64"),
              },
            }
          : {}),
        body,
      });
      uncertain = result.deliveryStatus !== "sent";
      deduplicated ||= result.deduplicated;
      if (uncertain) break;
    }
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?thread=${encodeURIComponent(threadId)}&notice=error`);
  }
  redirect(
    `${INBOX_PATH}?thread=${encodeURIComponent(threadId)}&notice=${uncertain ? "uncertain" : deduplicated ? "deduplicated" : "sent"}`,
  );
}

/** Sends, as the person's own message, a reply the hand-over of its contact stopped. */
export async function sendAgainAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const threadId = field(form, "threadId");
  if (!pool || !companyId || !threadId) redirect(`${INBOX_PATH}?notice=unavailable`);
  let notice: "sent" | "uncertain" | "deduplicated" | "error";
  try {
    const result = await sendConversationReplyAgain(pool, companyId, person, {
      threadId,
      messageId: field(form, "messageId"),
    });
    notice =
      result.deliveryStatus !== "sent"
        ? "uncertain"
        : result.deduplicated
          ? "deduplicated"
          : "sent";
  } catch (error) {
    logEvent("plugins.unavailable", error);
    notice = "error";
  }
  redirect(`${INBOX_PATH}?thread=${encodeURIComponent(threadId)}&notice=${notice}`);
}

export async function mailboxAction(form: FormData) {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) redirect(INBOX_PATH);
  const scope = { business, companyId, actor };
  const operation = field(form, "operation");
  try {
    if (operation === "verify") await verifyMail(scope, field(form, "threadId"));
    else if (operation === "link")
      await linkMail(scope, field(form, "threadId"), field(form, "contactId"));
    else throw new Error();
  } catch {
    redirect(INBOX_PATH + "?notice=error");
  }
  redirect(INBOX_PATH + "?notice=mail_saved");
}

export async function openAttachmentAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const company = instanceCompanyId();
  if (!pool || !company) redirect(`${INBOX_PATH}?notice=unavailable`);
  const asset = field(form, "asset");
  const thread = await readConversationThread(pool, company, person, field(form, "threadId"));
  if (!thread?.messages.some((message) => message.attachments.some((file) => file.id === asset)))
    redirect(`${INBOX_PATH}?notice=unavailable`);
  const href = await issueAssetLink(pool, company, person, asset, 300);
  redirect(href ?? `${INBOX_PATH}?notice=unavailable`);
}

export async function whatsappAction(form: FormData) {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) redirect(INBOX_PATH);
  const value = (key: string) => field(form, key);
  const op = value("operation");
  let thread = value("thread");
  try {
    if (op === "media") await whatsappMedia({ business, companyId, actor }, value("message"));
    else {
      const result = await whatsappManage({ business, companyId, actor }, op, {
        thread,
        target: op === "resolve" && value("target") === "unlinked" ? null : value("target") || null,
        phone: value("phone"),
      });
      if (op === "resolve" && typeof result === "string") thread = result;
    }
  } catch {
    redirect(INBOX_PATH + "?notice=error");
  }
  redirect(thread ? INBOX_PATH + "?thread=" + encodeURIComponent(thread) : INBOX_PATH);
}
