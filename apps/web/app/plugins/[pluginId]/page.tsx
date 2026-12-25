// SPDX-License-Identifier: AGPL-3.0-only

import {
  ACTIVE_CUSTOMERS,
  AFTER_SALES,
  CONVERSATIONS_ID,
  listApproved,
  listConversationAlerts,
  listConversationChannels,
  listConversationEnrollments,
  listConversationSequences,
  listConversationTemplates,
  listConversationThreads,
  type MailSettingsView,
  mailboxSettings,
  readCallsToday,
  readContactFiles,
  readConversationThread,
  readConversationWaitRule,
  readSites,
  readTeam,
  type WhatsAppSettings,
  webLines,
  webReminders,
  webReviews,
  whatsappManage,
} from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { readPluginMenuView } from "../../../lib/plugins-menu";
import { reminderText } from "../../contacts/[id]/activities";
import { viewer } from "../../contacts/read";
import { PluginViewBlocks } from "../action-form";
import { Queue } from "../after-sales";
import { ConversationsInbox, type ConversationsNotice } from "../conversations/inbox";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ pluginId: string }>;
}): Promise<Metadata> {
  const locale = await requestLocale();
  const person = await viewer();
  if (!person) return { title: "Weft" };
  const { pluginId } = await params;
  const view = await readPluginMenuView(person, pluginId).catch(() => null);
  return { title: view ? `${view.content.title[locale]} · Weft` : "Weft" };
}

export default async function PluginMenuPage({
  params,
  searchParams,
}: {
  searchParams: Promise<{
    failed?: string;
    closed?: string;
    q?: string;
    pick?: string;
    focus?: string;
    page?: string | string[];
    channel?: string | string[];
    thread?: string | string[];
    notice?: string | string[];
  }>;
  params: Promise<{ pluginId: string }>;
}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const person = await viewer();
  if (!person) notFound();
  const { pluginId } = await params;
  const view = await readPluginMenuView(person, pluginId);
  if (!view) notFound();
  const active = pluginId === ACTIVE_CUSTOMERS && view.publisher === "weft";
  const conversations = pluginId === CONVERSATIONS_ID && view.publisher === "weft";
  const pool = businessPool();
  const company = instanceCompanyId();
  if ((active || conversations) && (!pool || !company)) notFound();
  const query = await searchParams;
  const rawPage = active || pluginId === AFTER_SALES ? query.page : undefined;
  if (rawPage !== undefined && (typeof rawPage !== "string" || !/^[1-9]\d{0,6}$/.test(rawPage)))
    notFound();
  const page = Number(rawPage ?? 1);
  const calls =
    active && pool && company ? await readCallsToday(pool, company, person, page) : null;
  let convData: {
    reviews: Awaited<ReturnType<typeof webReviews>>;
    web: {
      lines: NonNullable<Awaited<ReturnType<typeof webLines>>>;
      team: Awaited<ReturnType<typeof readTeam>>;
      sites: Awaited<ReturnType<typeof readSites>>;
      reminders: Awaited<ReturnType<typeof webReminders>>;
    } | null;
    waTemplates: Awaited<ReturnType<typeof listApproved>>;
    waFiles: { id: string; displayName: string }[];
    whatsapp:
      | (WhatsAppSettings & {
          team: Awaited<ReturnType<typeof readTeam>>;
          sites: Awaited<ReturnType<typeof readSites>>;
        })
      | null;
    mailbox:
      | (MailSettingsView & {
          sites: Awaited<ReturnType<typeof readSites>>;
          team: Awaited<ReturnType<typeof readTeam>>;
        })
      | null;
    threads: Awaited<ReturnType<typeof listConversationThreads>>["rows"];
    selected: Awaited<ReturnType<typeof readConversationThread>>;
    alerts: Awaited<ReturnType<typeof listConversationAlerts>>;
    templates: Awaited<ReturnType<typeof listConversationTemplates>>;
    channels: Awaited<ReturnType<typeof listConversationChannels>>;
    sequences: Awaited<ReturnType<typeof listConversationSequences>>;
    enrollments: Awaited<ReturnType<typeof listConversationEnrollments>>;
    waitRule: Awaited<ReturnType<typeof readConversationWaitRule>>;
    activeChannel: string;
    notice: ConversationsNotice | undefined;
  } | null = null;
  if (conversations && pool && company) {
    const channelParam = typeof query.channel === "string" ? query.channel : "all";
    const [kindRaw, lineKeyRaw] = channelParam.includes(":") ? channelParam.split(":") : [];
    const kind =
      kindRaw === "email" ||
      kindRaw === "simulated" ||
      kindRaw === "whatsapp_business" ||
      kindRaw === "whatsapp_web"
        ? kindRaw
        : undefined;
    const threadParam = typeof query.thread === "string" ? query.thread : undefined;
    const noticeParam = typeof query.notice === "string" ? query.notice : undefined;
    const validNotices: readonly ConversationsNotice[] = [
      "received",
      "mail_saved",
      "uncertain",
      "sent",
      "deduplicated",
      "template_saved",
      "sequence_saved",
      "sequence_enrolled",
      "sequence_paused",
      "sequence_resumed",
      "sequence_canceled",
      "sequence_sent",
      "sequence_idle",
      "manual_only",
      "channel_missing",
      "channel_updated",
      "wait_rule_saved",
      "invalid",
      "error",
      "unavailable",
    ];
    const validNotice = validNotices.find((item) => item === noticeParam);
    const [threadsPage, selected, alerts, templates, channels, sequences, enrollments, waitRule] =
      await Promise.all([
        listConversationThreads(pool, company, person, {
          ...(kind ? { kind } : {}),
          ...(lineKeyRaw ? { lineKey: lineKeyRaw } : {}),
        }),
        threadParam
          ? readConversationThread(pool, company, person, threadParam)
          : Promise.resolve(null),
        listConversationAlerts(pool, company, person),
        listConversationTemplates(pool, company, person),
        listConversationChannels(pool, company, person),
        listConversationSequences(pool, company, person),
        listConversationEnrollments(pool, company, person),
        readConversationWaitRule(pool, company, person),
      ]);
    const settings = await mailboxSettings({ business: pool, companyId: company, actor: person });
    const wa = await whatsappManage(
      { business: pool, companyId: company, actor: person },
      "settings",
    );
    const lines = await webLines({ business: pool, companyId: company, actor: person });
    convData = {
      reviews: await webReviews({ business: pool, companyId: company, actor: person }),
      web: lines
        ? {
            lines,
            team: await readTeam(pool, company, person),
            sites: await readSites(pool, company, person),
            reminders: await webReminders({ business: pool, companyId: company, actor: person }),
          }
        : null,
      waTemplates:
        selected?.queue?.mine &&
        selected.queue.account &&
        selected.channelKind === "whatsapp_business" &&
        !selected.queue.withinWindow
          ? await listApproved(selected.queue.account, {
              business: pool,
              companyId: company,
            }).catch(() => [])
          : [],
      waFiles:
        selected?.queue?.mine && selected.contactId
          ? (await readContactFiles(pool, company, person, selected.contactId).catch(() => [])).map(
              ({ id, displayName }) => ({ id, displayName }),
            )
          : [],
      whatsapp:
        wa && typeof wa !== "string"
          ? {
              ...wa,
              sites: await readSites(pool, company, person),
              team: await readTeam(pool, company, person),
            }
          : null,
      mailbox:
        settings === null
          ? null
          : {
              ...settings,
              sites: await readSites(pool, company, person),
              team: await readTeam(pool, company, person),
            },
      threads: threadsPage.rows,
      selected,
      alerts,
      templates,
      channels,
      sequences,
      enrollments,
      waitRule,
      activeChannel: kind && lineKeyRaw ? `${kind}:${lineKeyRaw}` : "all",
      notice: validNotice,
    };
  }
  const messages = view.content.messages[locale];

  return (
    <main className="page">
      <header className="page__header">
        <div className="page__heading">
          <h1>
            <bdi>{view.content.title[locale]}</bdi>
          </h1>
          <p className="slot__empty">
            {t("contacts.slot.attribution", {
              plugin: view.content.title[locale],
            })}
          </p>
        </div>
      </header>
      <section className="card">
        <div className="slot__blocks">
          {pluginId === AFTER_SALES && view.publisher === "weft" ? (
            <Queue
              messages={messages}
              locale={locale}
              page={page}
              query={query}
              reminder={(state) => reminderText(state, t)}
            />
          ) : convData ? (
            <ConversationsInbox
              t={t}
              mailbox={convData.mailbox}
              waTemplates={convData.waTemplates}
              waFiles={convData.waFiles}
              web={convData.web}
              reviews={convData.reviews}
              whatsapp={convData.whatsapp}
              threads={convData.threads}
              selected={convData.selected}
              alerts={convData.alerts}
              templates={convData.templates}
              channels={convData.channels}
              sequences={convData.sequences}
              enrollments={convData.enrollments}
              waitRule={convData.waitRule}
              activeChannel={convData.activeChannel}
              notice={convData.notice}
            />
          ) : calls ? (
            calls.rows.length ? (
              <ol className="room__list">
                {calls.rows.map((call) => (
                  <li key={call.id}>
                    <strong>
                      <bdi>{call.name}</bdi>
                    </strong>
                    <p>{messages[call.reason]}</p>
                    <a className="button" href={`/contacts/${call.id}?callback=1#register-call`}>
                      {messages.action} <bdi>{call.name}</bdi>
                    </a>
                  </li>
                ))}
              </ol>
            ) : (
              <p>{messages.empty}</p>
            )
          ) : (
            <PluginViewBlocks
              pluginId={view.pluginId}
              slot="app.menu"
              content={view.content}
              generation={view.generation}
              locale={locale}
            />
          )}
          {calls && page > 1 ? <a href={`?page=${page - 1}`}>{messages.previous}</a> : null}
          {calls?.hasNext ? <a href={`?page=${page + 1}`}>{messages.next}</a> : null}
        </div>
      </section>
    </main>
  );
}
