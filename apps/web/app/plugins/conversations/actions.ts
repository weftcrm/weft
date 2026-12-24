// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  CONVERSATIONS_ID,
  changeConversationEnrollment,
  configureMailbox,
  controlWebLine,
  enrollConversationSequence,
  issueAssetLink,
  linkMail,
  opposeMail,
  readConversationThread,
  receiveConversationMessage,
  renderTemplate,
  revokeMailbox,
  runConversationSequencesNow,
  saveConversationSequence,
  saveConversationTemplate,
  saveConversationWaitRule,
  saveWebLine,
  saveWebReminderLine,
  saveWebReminderSite,
  sendConversationReply,
  sendConversationReplyAgain,
  setConversationChannelActive,
  simulateMail,
  verifyMail,
  whatsappManage,
  whatsappMedia,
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

  try {
    const externalId = field(form, "externalId");
    const peerName = field(form, "peerName");
    const peerAddress = field(form, "peerAddress");
    const peerPhone = field(form, "peerPhone");
    const subject = field(form, "subject");
    const contactId = field(form, "contactId");
    await receiveConversationMessage(pool, companyId, person, {
      kind,
      lineKey,
      ...(externalId ? { externalId } : {}),
      ...(peerName ? { peerName } : {}),
      ...(peerAddress ? { peerAddress } : {}),
      ...(peerPhone ? { peerPhone } : {}),
      ...(subject ? { subject } : {}),
      body,
      ...(contactId ? { contactId } : {}),
      label: "uncertain",
    });
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=error`);
  }
  // Opening the thread marks its alert read. Leave it unread until the operator opens it.
  redirect(`${INBOX_PATH}?notice=received`);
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

function parseChannelLine(raw: string): {
  kind: "email" | "simulated" | "whatsapp_business" | "whatsapp_web";
  lineKey: string;
} {
  const [kindRaw, lineKeyRaw] = raw.split(":");
  const kind =
    kindRaw === "email" ||
    kindRaw === "simulated" ||
    kindRaw === "whatsapp_business" ||
    kindRaw === "whatsapp_web"
      ? kindRaw
      : "simulated";
  const lineKey = lineKeyRaw || (kind === "email" ? "default" : "sales");
  return { kind, lineKey };
}

function requireManualSequence(form: FormData): void {
  const trigger = field(form, "triggerKind");
  if ((trigger && trigger !== "manual") || field(form, "activityId"))
    redirect(`${INBOX_PATH}?notice=manual_only`);
}

export async function saveSequenceAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  const slug = field(form, "slug");
  const name = field(form, "name");
  requireManualSequence(form);
  const { kind: channelKind, lineKey } = parseChannelLine(field(form, "channelLine"));
  const step1Body = field(form, "step1Body");
  const step1Delay = Number.parseInt(field(form, "step1Delay") || "0", 10);
  const step1Hour = field(form, "step1HourUtc") || null;
  const step2Body = field(form, "step2Body");
  const step2Delay = Number.parseInt(field(form, "step2Delay") || "30", 10);
  if (!slug || !name || !step1Body || !Number.isFinite(step1Delay)) {
    redirect(`${INBOX_PATH}?notice=invalid`);
  }
  const steps: {
    stepOrder: number;
    delayMinutes: number;
    body: string;
    sendHourUtc: string | null;
  }[] = [{ stepOrder: 1, delayMinutes: step1Delay, body: step1Body, sendHourUtc: step1Hour }];
  if (step2Body) {
    steps.push({
      stepOrder: 2,
      delayMinutes: Number.isFinite(step2Delay) ? step2Delay : 30,
      body: step2Body,
      sendHourUtc: null,
    });
  }
  try {
    await saveConversationSequence(pool, companyId, person, {
      slug,
      name,
      triggerKind: "manual",
      channelKind,
      lineKey,
      steps,
      active: true,
    });
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=invalid`);
  }
  redirect(`${INBOX_PATH}?notice=sequence_saved`);
}

export async function enrollSequenceAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  requireManualSequence(form);
  const sequenceId = field(form, "sequenceId");
  const contactId = field(form, "contactId");
  const threadId = field(form, "threadId");
  if (!sequenceId || !contactId) redirect(`${INBOX_PATH}?notice=invalid`);
  try {
    await enrollConversationSequence(pool, companyId, person, {
      sequenceId,
      intentId: field(form, "intentId"),
      contactId,
      ...(threadId ? { threadId } : {}),
    });
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=error`);
  }
  redirect(`${INBOX_PATH}?notice=sequence_enrolled`);
}

export async function changeEnrollmentAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  const enrollmentId = field(form, "enrollmentId");
  const opRaw = field(form, "op");
  const expectedRevision = field(form, "expectedRevision");
  const op = opRaw === "pause" || opRaw === "resume" || opRaw === "cancel" ? opRaw : null;
  if (!enrollmentId || !op) redirect(`${INBOX_PATH}?notice=invalid`);
  try {
    const result = await changeConversationEnrollment(pool, companyId, person, {
      enrollmentId,
      op,
      ...(expectedRevision ? { expectedRevision } : {}),
    });
    if (!result.changed) throw new Error("Enrollment not changed");
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=error`);
  }
  const notice =
    op === "pause" ? "sequence_paused" : op === "resume" ? "sequence_resumed" : "sequence_canceled";
  redirect(`${INBOX_PATH}?notice=${notice}`);
}

export async function runSequencesAction(_form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  let notice = "sequence_idle";
  try {
    const summary = await runConversationSequencesNow(pool, companyId, person);
    if (summary.channelMissing > 0) notice = "channel_missing";
    else if (summary.sent > 0) notice = "sequence_sent";
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=error`);
  }
  redirect(`${INBOX_PATH}?notice=${notice}`);
}

export async function toggleChannelAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  const { kind, lineKey } = parseChannelLine(field(form, "channelLine"));
  const active = field(form, "active") === "true";
  try {
    if (!(await setConversationChannelActive(pool, companyId, person, { kind, lineKey, active })))
      throw new Error("Channel not found");
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=error`);
  }
  redirect(`${INBOX_PATH}?notice=channel_updated`);
}

export async function saveWaitRuleAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${INBOX_PATH}?notice=unavailable`);

  const unansweredMinutes = Number.parseInt(field(form, "unansweredMinutes") || "10", 10);
  const enabled = field(form, "enabled") === "true";
  if (!Number.isFinite(unansweredMinutes)) redirect(`${INBOX_PATH}?notice=invalid`);
  try {
    await saveConversationWaitRule(pool, companyId, person, { unansweredMinutes, enabled });
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${INBOX_PATH}?notice=invalid`);
  }
  redirect(`${INBOX_PATH}?notice=wait_rule_saved`);
}

export async function mailboxAction(form: FormData) {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) redirect(INBOX_PATH);
  const scope = { business, companyId, actor };
  const address = field(form, "address");
  const operation = field(form, "operation");
  try {
    if (operation === "configure")
      await configureMailbox(scope, {
        address,
        operator: field(form, "operator"),
        site: field(form, "site"),
        delegated: form.has("delegated"),
        days: Number(field(form, "days")),
        consentPurpose: field(form, "purpose"),
      });
    else if (operation === "verify") await verifyMail(scope, field(form, "threadId"));
    else if (operation === "revoke") await revokeMailbox(scope, field(form, "box"));
    else if (operation === "oppose") await opposeMail(scope, field(form, "sender"));
    else if (operation === "link")
      await linkMail(scope, field(form, "threadId"), field(form, "contactId"));
    else if (
      operation !== "simulate" ||
      !(await simulateMail(scope, {
        kind: "message",
        authenticated: form.has("authenticated"),
        to: address,
        from: field(form, "sender"),
        subject: field(form, "subject"),
        messageId: field(form, "messageId"),
        inReplyTo: field(form, "parent") || undefined,
        body: field(form, "body"),
      }))
    )
      throw new Error();
  } catch {
    redirect(INBOX_PATH + "?notice=error");
  }
  redirect(INBOX_PATH + (operation === "simulate" ? "?notice=received" : "?notice=mail_saved"));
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
  const app = value("app"),
    verify = value("verify"),
    token = value("token");
  try {
    if (op === "media") await whatsappMedia({ business, companyId, actor }, value("message"));
    else {
      const result = await whatsappManage(
        { business, companyId, actor },
        op,
        {
          thread,
          account: value("account"),
          days: Number(value("days") || 30),
          line: value("line"),
          site: value("site"),
          operators: form.getAll("operator"),
          delegated: form.has("delegated"),
          purpose: value("purpose"),
          target:
            op === "resolve" && value("target") === "unlinked" ? null : value("target") || null,
          phone: value("phone"),
        },
        op === "save" && (app || verify || token) ? { app, verify, token } : undefined,
      );
      if (op === "resolve" && typeof result === "string") thread = result;
    }
  } catch {
    redirect(INBOX_PATH + "?notice=error");
  }
  redirect(thread ? INBOX_PATH + "?thread=" + encodeURIComponent(thread) : INBOX_PATH);
}

async function lineScope() {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) redirect(INBOX_PATH);
  return { business, companyId, actor };
}
export async function saveWebLineAction(form: FormData) {
  const scope = await lineScope();
  const value = (key: string) => field(form, key);
  const apiKey = value("apiKey"),
    secret = value("secret");
  try {
    if (
      !(await saveWebLine(
        scope,
        {
          session: value("session"),
          phone: value("phone"),
          site: value("site"),
          label: value("label"),
          operators: form.getAll("operator").map(String),
          delegated: form.has("delegated"),
          purpose: value("purpose"),
          minute: Number(value("minute")),
          daily: value("daily") ? Number(value("daily")) : null,
          ack: form.has("ack"),
          risk: form.has("risk"),
        },
        apiKey || secret ? { apiKey, secret } : undefined,
      ))
    )
      throw Error();
    if (
      form.has("remindersShown") &&
      !(await saveWebReminderLine(scope, value("session"), form.has("reminders")))
    )
      throw Error();
  } catch {
    redirect(INBOX_PATH + "?notice=error");
  }
  redirect(INBOX_PATH);
}
/** Owner only: how one site plans its WhatsApp appointment reminders. */
export async function saveWebReminderAction(form: FormData) {
  const scope = await lineScope();
  const value = (key: string) => field(form, key);
  const hours = Number(value("hours"));
  const locale = value("locale");
  try {
    if (!Number.isInteger(hours) || (locale !== "it" && locale !== "en")) throw Error();
    if (
      !(await saveWebReminderSite(scope, {
        site: value("site"),
        line: value("line") || null,
        offset: hours * 60,
        from: value("from"),
        until: value("until"),
        locale,
        purpose: value("purpose") || null,
      }))
    )
      throw Error();
  } catch {
    redirect(INBOX_PATH + "?notice=error");
  }
  redirect(INBOX_PATH);
}
export async function controlWebLineAction(
  session: string,
  action: "status" | "start" | "logout" | "qr",
) {
  const scope = await lineScope();
  try {
    return await controlWebLine(scope, session, action);
  } catch {
    return { status: "failed" };
  }
}
