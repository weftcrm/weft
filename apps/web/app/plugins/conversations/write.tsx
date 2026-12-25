// SPDX-License-Identifier: AGPL-3.0-only
// Writing first: a person chooses a contact, then a channel. A closed channel says why in one
// line and has no button.
import type { ContactRow, ConversationStart } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { channelLabelFor, INBOX_PATH } from "../../../lib/conversations";
import { Icon } from "../../../ui/icon";
import { Input } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { startAction } from "./actions";
import { type QueueFilters, queuePath } from "./queue";

export interface WriteFirst {
  /** What the person typed to find the contact. */
  readonly search: string;
  readonly contacts: readonly Pick<ContactRow, "id" | "name" | "siteName" | "assigneeName">[];
  /** The chosen contact with its channels; null before the choice. */
  readonly start: ConversationStart | null;
}

export function Write({
  t,
  write,
  filters,
}: {
  t: Translate;
  write: WriteFirst;
  filters: QueueFilters;
}) {
  const { start } = write;
  return (
    <section
      id="conversation"
      tabIndex={-1}
      className="talk__thread"
      aria-label={t("conversations.write.title")}
      data-testid="conversations-write"
    >
      <header className="talk__head">
        <a className="talk__back" href={queuePath(filters)}>
          <Icon name="arrow-left" /> {t("conversations.thread.back")}
        </a>
        <h2>
          {start ? (
            <bdi>{start.contactName ?? t("conversations.threads.unnamed")}</bdi>
          ) : (
            t("conversations.write.title")
          )}
        </h2>
        {start ? (
          <p className="talk__links">
            <a href={`/contacts/${start.contactId}`}>{t("conversations.thread.openContact")}</a>
            <a href={`${INBOX_PATH}?write=1#conversation`}>{t("conversations.write.another")}</a>
          </p>
        ) : null}
      </header>
      {start ? (
        start.channels.length ? (
          <ul className="talk__channels" data-rows="">
            {start.channels.map((channel) => (
              <li key={channel.channelId} data-row="">
                <div>
                  <strong>
                    {channelLabelFor(t, channel.channelKind, channel.lineKey, channel.channelLabel)}
                  </strong>
                  <p className="talk__meta">
                    {channel.reason
                      ? t(`conversations.write.reason.${channel.reason}`)
                      : t("conversations.write.ready", { phone: `+${channel.phone}` })}
                  </p>
                </div>
                {channel.thread ? (
                  <a
                    className="button"
                    href={`${INBOX_PATH}?thread=${encodeURIComponent(channel.thread)}#conversation`}
                  >
                    {t("conversations.write.open")}
                  </a>
                ) : channel.reason ? null : (
                  <form action={startAction}>
                    <input type="hidden" name="contact" value={start.contactId} />
                    <input type="hidden" name="channel" value={channel.channelId} />
                    <Submit primary label={t("conversations.write.start")} />
                  </form>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p>{t("conversations.write.noChannels")}</p>
        )
      ) : (
        <>
          <form action={INBOX_PATH} className="talk__line">
            <input type="hidden" name="write" value="1" />
            <Input
              name="who"
              type="search"
              label={t("conversations.queue.search")}
              placeholder={t("conversations.queue.searchHint")}
              autoComplete="off"
              maxLength={200}
              defaultValue={write.search}
            />
            <Submit label={t("conversations.queue.apply")} />
          </form>
          {write.contacts.length ? (
            <ul className="talk__channels" data-rows="">
              {write.contacts.map((contact) => (
                <li key={contact.id} data-row="">
                  <a href={`${INBOX_PATH}?write=${contact.id}#conversation`}>
                    <bdi>{contact.name ?? t("conversations.threads.unnamed")}</bdi>
                  </a>
                  <span className="talk__meta">
                    <bdi>
                      {[contact.siteName, contact.assigneeName].filter(Boolean).join(" · ")}
                    </bdi>
                  </span>
                </li>
              ))}
            </ul>
          ) : write.search ? (
            <p role="status">{t("conversations.write.nobody")}</p>
          ) : null}
        </>
      )}
    </section>
  );
}
