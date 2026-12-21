// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import {
  CONVERSATIONS_ID,
  type ConversationAlertRow,
  type ConversationThreadDetail,
  DEFAULT_QUICK_REPLIES,
  DEFAULT_SIMULATED_CHANNELS,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { saveTemplateAction, sendReplyAction, simulateInboundAction } from "./actions";

interface ThreadRow {
  readonly id: string;
  readonly channelKind: string;
  readonly lineKey: string;
  readonly channelLabel: string;
  readonly contactId: string | null;
  readonly contactName: string | null;
  readonly subject: string | null;
  readonly state: string;
  readonly awaitingReply: boolean;
  readonly lastMessageAt: string;
  readonly hasRestrictedMessages: boolean;
}

interface TemplateRow {
  readonly id?: string;
  readonly kind: "template" | "quick_reply";
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly variables: readonly string[];
  readonly channels: readonly string[];
}

const INBOX_PATH = `/plugins/${CONVERSATIONS_ID}`;

function channelLabelFor(t: Translate, kind: string, lineKey: string, fallback: string): string {
  if (kind === "email") return t("conversations.channel.email");
  if (kind === "simulated" && lineKey === "sales") return t("conversations.channel.sales");
  if (kind === "simulated" && lineKey === "support") return t("conversations.channel.support");
  return fallback;
}

export type ConversationsNotice =
  "received" | "sent" | "deduplicated" | "template_saved" | "invalid" | "error" | "unavailable";

export function ConversationsInbox({
  t,
  threads,
  selected,
  alerts,
  templates,
  activeChannel,
  notice,
}: {
  t: Translate;
  threads: readonly ThreadRow[];
  selected: ConversationThreadDetail | null;
  alerts: readonly ConversationAlertRow[];
  templates: readonly TemplateRow[];
  activeChannel: string;
  notice?: ConversationsNotice | undefined;
}) {
  const clientKey = `reply-${randomUUID()}`;
  const allTemplates = templates.length > 0 ? templates : DEFAULT_QUICK_REPLIES;

  return (
    <div className="slot__blocks" data-testid="conversations-inbox">
      {notice ? (
        <p className="form__notice" role="status" data-testid="conversations-notice">
          {t(`conversations.notice.${notice}`)}
        </p>
      ) : null}

      {alerts.length > 0 ? (
        <section aria-label={t("conversations.alerts.heading")} data-testid="conversations-alerts">
          <h2>{t("conversations.alerts.heading")}</h2>
          <ul className="room__list">
            {alerts.map((alert) => (
              <li key={alert.id}>
                <a href={alert.href}>
                  {t("conversations.alerts.item", { count: String(alert.unreadCount) })}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <nav aria-label={t("conversations.filter.heading")} className="form form--inline">
        <a
          className="button"
          href={INBOX_PATH}
          aria-current={activeChannel === "all" ? "page" : undefined}
        >
          {t("conversations.channel.all")}
        </a>
        {DEFAULT_SIMULATED_CHANNELS.map((ch) => {
          const key = `${ch.kind}:${ch.lineKey}`;
          return (
            <a
              key={key}
              className="button"
              href={`${INBOX_PATH}?channel=${encodeURIComponent(key)}`}
              aria-current={activeChannel === key ? "page" : undefined}
            >
              {channelLabelFor(t, ch.kind, ch.lineKey, ch.label)}
            </a>
          );
        })}
      </nav>

      <section aria-label={t("conversations.threads.heading")}>
        <h2>{t("conversations.threads.heading")}</h2>
        {threads.length === 0 ? (
          <p>{t("conversations.threads.empty")}</p>
        ) : (
          <ol className="room__list" data-testid="conversations-thread-list">
            {threads.map((thread) => (
              <li key={thread.id}>
                <a href={`${INBOX_PATH}?thread=${encodeURIComponent(thread.id)}`}>
                  <strong>
                    <bdi>{thread.contactName ?? t("conversations.threads.unnamed")}</bdi>
                  </strong>{" "}
                  <span>
                    ({channelLabelFor(t, thread.channelKind, thread.lineKey, thread.channelLabel)})
                  </span>
                  {thread.subject ? (
                    <span>
                      {" "}
                      · <bdi>{thread.subject}</bdi>
                    </span>
                  ) : null}
                  {thread.awaitingReply ? (
                    <span> · {t("conversations.threads.awaiting")}</span>
                  ) : null}
                </a>
              </li>
            ))}
          </ol>
        )}
      </section>

      {selected ? (
        <section
          aria-label={t("conversations.thread.heading")}
          data-testid="conversations-thread-detail"
        >
          <h2>
            <bdi>{selected.contactName ?? t("conversations.threads.unnamed")}</bdi> ·{" "}
            {channelLabelFor(t, selected.channelKind, selected.lineKey, selected.channelLabel)}
          </h2>
          {selected.contactId ? (
            <p>
              <a href={`/contacts/${selected.contactId}`}>
                {t("conversations.thread.openContact")}
              </a>
            </p>
          ) : null}
          {selected.crossSiteDuplicate ? (
            <p className="form__notice" role="status" data-testid="conversations-cross-site-dup">
              {t("conversations.thread.crossSiteDuplicate", {
                site: selected.crossSiteDuplicate.siteName ?? "—",
                assignee: selected.crossSiteDuplicate.assigneeName ?? "—",
              })}
            </p>
          ) : null}
          {selected.hiddenRestrictedCount > 0 ? (
            <p className="form__notice" role="status">
              {t("conversations.thread.restrictedHidden", {
                count: String(selected.hiddenRestrictedCount),
              })}
            </p>
          ) : null}

          <ol className="room__list" data-testid="conversations-messages">
            {selected.messages.map((msg) => (
              <li key={msg.id}>
                <p>
                  <strong>
                    {msg.direction === "inbound"
                      ? t("conversations.message.inbound")
                      : t("conversations.message.outbound")}
                  </strong>{" "}
                  · <span>{msg.deliveryStatus}</span>
                  {msg.restricted ? <span> · {t("conversations.message.restricted")}</span> : null}
                </p>
                <p>
                  <bdi>{msg.body}</bdi>
                </p>
              </li>
            ))}
          </ol>

          <form className="form" action={sendReplyAction} data-testid="conversations-reply-form">
            <input type="hidden" name="threadId" value={selected.id} />
            <input type="hidden" name="clientKey" value={clientKey} />
            <label>
              {t("conversations.reply.label")}
              <textarea className="field__input" name="body" rows={3} required />
            </label>
            <button type="submit" className="button">
              {t("conversations.reply.submit")}
            </button>
          </form>
        </section>
      ) : null}

      <section aria-label={t("conversations.simulate.heading")}>
        <h2>{t("conversations.simulate.heading")}</h2>
        <form
          className="form"
          action={simulateInboundAction}
          data-testid="conversations-simulate-form"
        >
          <label>
            {t("conversations.simulate.channel")}
            <select className="field__input" name="channelLine" defaultValue="email:default">
              <option value="email:default">{t("conversations.channel.email")}</option>
              <option value="simulated:sales">{t("conversations.channel.sales")}</option>
              <option value="simulated:support">{t("conversations.channel.support")}</option>
            </select>
          </label>
          <label>
            {t("conversations.simulate.contactId")}
            <input className="field__input" type="text" name="contactId" />
          </label>
          <label>
            {t("conversations.simulate.peerName")}
            <input className="field__input" type="text" name="peerName" />
          </label>
          <label>
            {t("conversations.simulate.peerAddress")}
            <input className="field__input" type="email" name="peerAddress" />
          </label>
          <label>
            {t("conversations.simulate.subject")}
            <input className="field__input" type="text" name="subject" />
          </label>
          <label>
            {t("conversations.simulate.body")}
            <textarea className="field__input" name="body" rows={2} required />
          </label>
          <button type="submit" className="button">
            {t("conversations.simulate.submit")}
          </button>
        </form>
      </section>

      <section aria-label={t("conversations.templates.heading")}>
        <h2>{t("conversations.templates.heading")}</h2>
        <ul className="room__list" data-testid="conversations-templates-list">
          {allTemplates.map((tpl) => (
            <li key={`${tpl.kind}:${tpl.slug}`}>
              <strong>
                <bdi>{tpl.title}</bdi>
              </strong>{" "}
              (<code>{tpl.slug}</code>)
              <p>
                <bdi>{tpl.body}</bdi>
              </p>
            </li>
          ))}
        </ul>
        <form
          className="form"
          action={saveTemplateAction}
          data-testid="conversations-template-form"
        >
          <label>
            {t("conversations.templates.kind")}
            <select className="field__input" name="kind" defaultValue="quick_reply">
              <option value="quick_reply">{t("conversations.templates.quickReply")}</option>
              <option value="template">{t("conversations.templates.template")}</option>
            </select>
          </label>
          <label>
            {t("conversations.templates.slug")}
            <input className="field__input" type="text" name="slug" required />
          </label>
          <label>
            {t("conversations.templates.title")}
            <input className="field__input" type="text" name="title" required />
          </label>
          <label>
            {t("conversations.templates.body")}
            <textarea className="field__input" name="body" rows={2} required />
          </label>
          <button type="submit" className="button">
            {t("conversations.templates.submit")}
          </button>
        </form>
      </section>
    </div>
  );
}
