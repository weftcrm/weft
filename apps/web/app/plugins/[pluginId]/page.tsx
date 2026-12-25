// SPDX-License-Identifier: AGPL-3.0-only

import {
  ACTIVE_CUSTOMERS,
  AFTER_SALES,
  CONVERSATIONS_ID,
  listApproved,
  listConversationAlerts,
  listConversationThreads,
  mailStatus,
  readCallsToday,
  readContactFiles,
  readConversationThread,
  readTeam,
  webReviews,
} from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { CHANNELS_PATH, inboxNotice } from "../../../lib/conversations";
import { businessPool } from "../../../lib/database";
import { readPluginMenuView } from "../../../lib/plugins-menu";
import { reminderText } from "../../contacts/[id]/activities";
import { viewer } from "../../contacts/read";
import { PluginViewBlocks } from "../action-form";
import { Queue } from "../after-sales";
import { ConversationsInbox } from "../conversations/inbox";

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
  let inbox: Omit<Parameters<typeof ConversationsInbox>[0], "t"> | null = null;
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
    const scope = { business: pool, companyId: company, actor: person };
    const [threadsPage, selected, alerts, mailPending, reviews] = await Promise.all([
      listConversationThreads(pool, company, person, {
        ...(kind ? { kind } : {}),
        ...(lineKeyRaw ? { lineKey: lineKeyRaw } : {}),
      }),
      threadParam ? readConversationThread(pool, company, person, threadParam) : null,
      listConversationAlerts(pool, company, person),
      mailStatus(scope),
      webReviews(scope),
    ]);
    const queue = selected?.queue;
    inbox = {
      threads: threadsPage.rows,
      selected,
      alerts,
      reviews,
      mailPending: mailPending ?? 0,
      team: queue?.manager && !queue.linked ? await readTeam(pool, company, person) : [],
      waTemplates:
        queue?.mine &&
        queue.account &&
        selected?.channelKind === "whatsapp_business" &&
        !queue.withinWindow
          ? await listApproved(queue.account, { business: pool, companyId: company }).catch(
              () => [],
            )
          : [],
      waFiles:
        queue?.mine && selected?.contactId
          ? (await readContactFiles(pool, company, person, selected.contactId).catch(() => [])).map(
              ({ id, displayName }) => ({ id, displayName }),
            )
          : [],
      activeChannel: kind && lineKeyRaw ? `${kind}:${lineKeyRaw}` : "all",
      notice: inboxNotice(query.notice),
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
          {conversations ? null : (
            <p className="slot__empty">
              {t("contacts.slot.attribution", {
                plugin: view.content.title[locale],
              })}
            </p>
          )}
        </div>
        {conversations ? (
          <a className="button" href={CHANNELS_PATH}>
            {t("channels.title")}
          </a>
        ) : null}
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
          ) : inbox ? (
            <ConversationsInbox t={t} {...inbox} />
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
