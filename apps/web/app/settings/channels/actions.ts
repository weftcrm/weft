// SPDX-License-Identifier: AGPL-3.0-only
// The forms of Settings > Channels: the lines of Conversations and what is
// shared around them. Every action is checked again by the database.
"use server";

import {
  changeConversationEnrollment,
  configureMailbox,
  controlWebLine,
  enrollConversationSequence,
  opposeMail,
  receiveConversationMessage,
  revokeMailbox,
  runConversationSequencesNow,
  saveConversationSequence,
  saveConversationTemplate,
  saveConversationWaitRule,
  saveWebLine,
  saveWebReminderLine,
  saveWebReminderSite,
  setConversationChannelActive,
  simulateMail,
  whatsappManage,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { CHANNELS_PATH } from "../../../lib/conversations";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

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
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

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
  if (!body) redirect(`${CHANNELS_PATH}?notice=invalid`);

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
    redirect(`${CHANNELS_PATH}?notice=error`);
  }
  redirect(`${CHANNELS_PATH}?notice=received`);
}

export async function saveTemplateAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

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
    redirect(`${CHANNELS_PATH}?notice=invalid`);
  }
  redirect(`${CHANNELS_PATH}?notice=template_saved`);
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
    redirect(`${CHANNELS_PATH}?notice=manual_only`);
}

export async function saveSequenceAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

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
    redirect(`${CHANNELS_PATH}?notice=invalid`);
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
  let saved: string;
  try {
    const { id } = await saveConversationSequence(pool, companyId, person, {
      slug,
      name,
      triggerKind: "manual",
      channelKind,
      lineKey,
      steps,
      active: true,
    });
    saved = id;
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${CHANNELS_PATH}?notice=invalid`);
  }
  redirect(`${CHANNELS_PATH}?notice=sequence_saved&saved=${saved}`);
}

export async function enrollSequenceAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

  requireManualSequence(form);
  const sequenceId = field(form, "sequenceId");
  const contactId = field(form, "contactId");
  const threadId = field(form, "threadId");
  if (!sequenceId || !contactId) redirect(`${CHANNELS_PATH}?notice=invalid`);
  try {
    await enrollConversationSequence(pool, companyId, person, {
      sequenceId,
      intentId: field(form, "intentId"),
      contactId,
      ...(threadId ? { threadId } : {}),
    });
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${CHANNELS_PATH}?notice=error`);
  }
  redirect(`${CHANNELS_PATH}?notice=sequence_enrolled`);
}

export async function changeEnrollmentAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

  const enrollmentId = field(form, "enrollmentId");
  const opRaw = field(form, "op");
  const expectedRevision = field(form, "expectedRevision");
  const op = opRaw === "pause" || opRaw === "resume" || opRaw === "cancel" ? opRaw : null;
  if (!enrollmentId || !op) redirect(`${CHANNELS_PATH}?notice=invalid`);
  try {
    const result = await changeConversationEnrollment(pool, companyId, person, {
      enrollmentId,
      op,
      ...(expectedRevision ? { expectedRevision } : {}),
    });
    if (!result.changed) throw new Error("Enrollment not changed");
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${CHANNELS_PATH}?notice=error`);
  }
  const notice =
    op === "pause" ? "sequence_paused" : op === "resume" ? "sequence_resumed" : "sequence_canceled";
  redirect(`${CHANNELS_PATH}?notice=${notice}`);
}

export async function runSequencesAction(_form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

  let notice = "sequence_idle";
  try {
    const summary = await runConversationSequencesNow(pool, companyId, person);
    if (summary.channelMissing > 0) notice = "channel_missing";
    else if (summary.sent > 0) notice = "sequence_sent";
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${CHANNELS_PATH}?notice=error`);
  }
  redirect(`${CHANNELS_PATH}?notice=${notice}`);
}

export async function toggleChannelAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

  const { kind, lineKey } = parseChannelLine(field(form, "channelLine"));
  const active = field(form, "active") === "true";
  try {
    if (!(await setConversationChannelActive(pool, companyId, person, { kind, lineKey, active })))
      throw new Error("Channel not found");
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${CHANNELS_PATH}?notice=error`);
  }
  redirect(`${CHANNELS_PATH}?notice=channel_updated`);
}

export async function saveWaitRuleAction(form: FormData): Promise<void> {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!pool || !companyId) redirect(`${CHANNELS_PATH}?notice=unavailable`);

  const unansweredMinutes = Number.parseInt(field(form, "unansweredMinutes") || "10", 10);
  const enabled = field(form, "enabled") === "true";
  if (!Number.isFinite(unansweredMinutes)) redirect(`${CHANNELS_PATH}?notice=invalid`);
  try {
    await saveConversationWaitRule(pool, companyId, person, { unansweredMinutes, enabled });
  } catch (error) {
    logEvent("plugins.unavailable", error);
    redirect(`${CHANNELS_PATH}?notice=invalid`);
  }
  redirect(`${CHANNELS_PATH}?notice=wait_rule_saved`);
}

async function lineScope() {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) redirect(CHANNELS_PATH + "?notice=unavailable");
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
    redirect(CHANNELS_PATH + "?notice=error");
  }
  redirect(CHANNELS_PATH + "?notice=line_saved");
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
    redirect(CHANNELS_PATH + "?notice=error");
  }
  redirect(CHANNELS_PATH + "?notice=line_saved");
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

/** Owner only: the mailboxes, the addresses that opted out, and a synthetic delivery. */
export async function mailboxSettingsAction(form: FormData) {
  const scope = await lineScope();
  const operation = field(form, "operation");
  try {
    if (operation === "configure")
      await configureMailbox(scope, {
        address: field(form, "address"),
        operator: field(form, "operator"),
        site: field(form, "site"),
        delegated: form.has("delegated"),
        days: Number(field(form, "days")),
        consentPurpose: field(form, "purpose"),
      });
    else if (operation === "revoke") await revokeMailbox(scope, field(form, "box"));
    else if (operation === "oppose") await opposeMail(scope, field(form, "sender"));
    else if (
      operation !== "simulate" ||
      !(await simulateMail(scope, {
        kind: "message",
        authenticated: form.has("authenticated"),
        to: field(form, "address"),
        from: field(form, "sender"),
        subject: field(form, "subject"),
        messageId: field(form, "messageId"),
        inReplyTo: field(form, "parent") || undefined,
        body: field(form, "body"),
      }))
    )
      throw new Error();
  } catch {
    redirect(CHANNELS_PATH + "?notice=error");
  }
  redirect(CHANNELS_PATH + (operation === "simulate" ? "?notice=received" : "?notice=mail_saved"));
}

/** Owner only: a WhatsApp Business line, its keys and whether replies may leave from it. */
export async function whatsappSettingsAction(form: FormData) {
  const scope = await lineScope();
  const value = (key: string) => field(form, key);
  const operation = value("operation");
  const app = value("app"),
    verify = value("verify"),
    token = value("token");
  try {
    if (operation !== "save" && operation !== "revoke") throw new Error();
    await whatsappManage(
      scope,
      operation,
      {
        account: value("account"),
        days: Number(value("days") || 30),
        line: value("line"),
        site: value("site"),
        operators: form.getAll("operator"),
        delegated: form.has("delegated"),
        purpose: value("purpose"),
      },
      operation === "save" && (app || verify || token) ? { app, verify, token } : undefined,
    );
  } catch {
    redirect(CHANNELS_PATH + "?notice=error");
  }
  redirect(CHANNELS_PATH + "?notice=line_saved");
}
