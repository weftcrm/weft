// SPDX-License-Identifier: AGPL-3.0-only
// The page of Conversations: the list, and the open conversation beside it.
import type {
  ConversationAlertRow,
  ConversationQueue,
  ConversationState,
  ConversationThreadDetail,
  WhatsAppTemplate,
  webReviews,
} from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { CHANNELS_PATH, INBOX_PATH, type InboxNotice } from "../../../lib/conversations";
import { Icon } from "../../../ui/icon";
import { type QueueFilters, QueueList, waitText } from "./queue";
import { IdentityForm, Thread } from "./thread";
import { Write, type WriteFirst } from "./write";

export function ConversationsInbox({
  t,
  locale,
  me,
  queue,
  channels,
  filters,
  mailPending = 0,
  team = [],
  reviews = [],
  waTemplates = [],
  waFiles = [],
  selected,
  state = null,
  phone = "",
  write = null,
  alerts,
  notice,
}: {
  t: Translate;
  locale: Locale;
  /** The person who reads the page. */
  me: string;
  queue: ConversationQueue;
  /** The channels to filter by. */
  channels: readonly { kind: string; lineKey: string; label: string }[];
  filters: QueueFilters;
  /** Owner only: messages held until a mailbox is set right in Settings. */
  mailPending?: number;
  /** The people a manager may assign the open thread to. */
  team?: readonly { id: string; name: string | null }[];
  waTemplates?: WhatsAppTemplate[];
  waFiles?: { id: string; displayName: string }[];
  reviews?: Awaited<ReturnType<typeof webReviews>>;
  selected: ConversationThreadDetail | null;
  /** What this person may do in the open conversation. */
  state?: ConversationState | null;
  /** The number a person typed to look for the contact of the open conversation. */
  phone?: string;
  /** The choice of a contact and a channel, instead of an open conversation. */
  write?: WriteFirst | null;
  alerts: readonly ConversationAlertRow[];
  notice?: InboxNotice | undefined;
}) {
  const next = queue.rows.find((row) => row.since && row.opens && row.id !== selected?.id) ?? null;
  return (
    <div className="slot__blocks" data-testid="conversations-inbox">
      {notice ? (
        <p className="form__notice" role="status" data-testid="conversations-notice">
          {t(`conversations.notice.${notice}`)}
        </p>
      ) : null}

      {reviews.length ? (
        <details>
          <summary>{t("webLine.resolve")}</summary>
          {reviews.map((review) => (
            <section key={review.thread}>
              <h3>
                {review.line} · {review.phone}
              </h3>
              <IdentityForm t={t} thread={review.thread} contacts={review.contacts} />
            </section>
          ))}
        </details>
      ) : null}
      {mailPending ? (
        <p role="alert" className="form__notice">
          {t("mail.pending", { count: String(mailPending) })}{" "}
          <a href={`${CHANNELS_PATH}#channels-email`}>{t("channels.title")}</a>
        </p>
      ) : null}

      <div className="talk" data-open={selected || write ? "true" : undefined}>
        <QueueList
          t={t}
          locale={locale}
          queue={queue}
          channels={channels}
          filters={filters}
          selected={selected?.id ?? null}
          fresh={new Set(alerts.map((alert) => alert.threadId))}
        />
        {selected ? (
          <Thread
            t={t}
            locale={locale}
            timeZone={queue.timeZone}
            now={queue.now}
            me={me}
            selected={selected}
            state={state}
            next={next}
            filters={filters}
            phone={phone}
            team={team}
            waTemplates={waTemplates}
            waFiles={waFiles}
          />
        ) : write ? (
          <Write t={t} write={write} filters={filters} />
        ) : (
          <div className="talk__empty empty">
            <Icon name="message" />
            <strong>
              {next ? t("conversations.thread.start") : t("conversations.queue.none")}
            </strong>
            {next?.id && next.since ? (
              <a
                className="button"
                href={`${INBOX_PATH}?thread=${encodeURIComponent(next.id)}#conversation`}
              >
                {t("conversations.thread.next", {
                  name: next.contactName ?? t("conversations.threads.unnamed"),
                  wait: waitText(next.since, queue.now, locale, t),
                })}
              </a>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
