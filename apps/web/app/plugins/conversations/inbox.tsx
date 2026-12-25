// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import {
  type ConversationAlertRow,
  type ConversationThreadDetail,
  canSendAgain,
  DEFAULT_SIMULATED_CHANNELS,
  type WhatsAppTemplate,
  type webReviews,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import {
  CHANNELS_PATH,
  channelLabelFor,
  INBOX_PATH,
  type InboxNotice,
} from "../../../lib/conversations";
import {
  mailboxAction,
  openAttachmentAction,
  sendAgainAction,
  sendReplyAction,
  whatsappAction,
} from "./actions";
import { TemplateEditor } from "./whatsapp-template";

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

export function ConversationsInbox({
  t,
  threads,
  mailPending = 0,
  team = [],
  reviews = [],
  waTemplates = [],
  waFiles = [],
  selected,
  alerts,
  activeChannel,
  notice,
}: {
  t: Translate;
  threads: readonly ThreadRow[];
  /** Owner only: messages held until a mailbox is set right in Settings. */
  mailPending?: number;
  /** The people a manager may assign the open thread to. */
  team?: readonly { id: string; name: string | null }[];
  waTemplates?: WhatsAppTemplate[];
  waFiles?: { id: string; displayName: string }[];
  reviews?: Awaited<ReturnType<typeof webReviews>>;
  selected: ConversationThreadDetail | null;
  alerts: readonly ConversationAlertRow[];
  activeChannel: string;
  notice?: InboxNotice | undefined;
}) {
  const decision = (thread: string, contacts: { id: string; name: string }[]) => (
    <form action={whatsappAction}>
      <input type="hidden" name="thread" value={thread} />
      <label>
        {t("mail.link")}
        <select name="target" required defaultValue="">
          <option disabled value="">
            {t("webLine.resolve")}
          </option>
          <option value="unlinked">{t("webLine.unlinked")}</option>
          {contacts.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" name="operation" value="resolve">
        {t("webLine.resolve")}
      </button>
    </form>
  );
  const clientKey = `reply-${randomUUID()}`;
  const canReply =
    !selected?.queue ||
    (selected.queue.mine &&
      !(selected.channelKind === "whatsapp_web" && selected.state === "archived"));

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
              {decision(review.thread, review.contacts)}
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
                {msg.body ? (
                  <p>
                    <bdi>{msg.body}</bdi>
                  </p>
                ) : null}
                {msg.mailAttachment ? (
                  <a
                    download={msg.mailAttachment.name}
                    href={`data:application/octet-stream;base64,${msg.mailAttachment.data}`}
                  >
                    {msg.mailAttachment.name}
                  </a>
                ) : null}
                {msg.attachments.map((file) => (
                  <form key={file.id} action={openAttachmentAction}>
                    <input type="hidden" name="threadId" value={selected.id} />
                    <input type="hidden" name="asset" value={file.id} />
                    <button type="submit">
                      {t("contacts.files.download.submit")} <bdi>{file.displayName}</bdi>
                    </button>
                  </form>
                ))}
                {msg.media ? (
                  <form action={whatsappAction}>
                    <input type="hidden" name="thread" value={selected.id} />
                    <input type="hidden" name="message" value={msg.id} />
                    <button type="submit" name="operation" value="media">
                      {t("wa.media")}
                    </button>
                  </form>
                ) : null}
                {msg.webFailure ? (
                  <p role="alert">
                    {msg.webFailure === "limit"
                      ? t("webLine.limit")
                      : msg.webFailure === "handed_over"
                        ? t("conversations.message.handed_over")
                        : t("webLine.blocked")}
                  </p>
                ) : null}
                {canReply &&
                (!selected.queue || selected.queue.withinWindow) &&
                canSendAgain(msg) &&
                !selected.messages.some((other) => other.clientKey === `again:${msg.id}`) ? (
                  <form action={sendAgainAction}>
                    <input type="hidden" name="threadId" value={selected.id} />
                    <input type="hidden" name="messageId" value={msg.id} />
                    <button type="submit">{t("conversations.message.again")}</button>
                  </form>
                ) : null}
                {msg.skipped?.length ? (
                  <p role="alert">
                    {selected.queue
                      ? t("wa.failed")
                      : t("mail.skipped", { size: msg.skipped.join(", ") })}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
          {selected.lineKey.startsWith("mail_") && !selected.verified ? (
            <form action={mailboxAction}>
              <p role="alert">{t("mail.unverified")}</p>
              <input type="hidden" name="operation" value="verify" />
              <input type="hidden" name="threadId" value={selected.id} />
              <button type="submit">{t("mail.verify")}</button>
            </form>
          ) : null}

          {selected.lineKey.startsWith("mail_") && !selected.contactId ? (
            <form action={mailboxAction} className="form">
              <input type="hidden" name="operation" value="link" />
              <input type="hidden" name="threadId" value={selected.id} />
              <label>
                {t("mail.link")}
                <input name="contactId" required />
              </label>
              <button type="submit">{t("mail.save")}</button>
            </form>
          ) : null}
          {selected.queue && !(selected.queue.cover && selected.state === "archived") ? (
            <section>
              <form action={whatsappAction}>
                <input type="hidden" name="thread" value={selected.id} />
                {selected.queue.available ? (
                  <button type="submit" name="operation" value="claim">
                    {t("wa.claim")}
                  </button>
                ) : null}
                {selected.queue.mine && !selected.queue.linked ? (
                  <button type="submit" name="operation" value="release">
                    {t("wa.release")}
                  </button>
                ) : null}
                {selected.queue.mine ? (
                  <button type="submit" name="operation" value="oppose">
                    {t("wa.oppose")}
                  </button>
                ) : null}
              </form>
              {selected.queue.conflict ? <p role="alert">{t("webLine.conflict")}</p> : null}
              {selected.queue.manager &&
              selected.state === "open" &&
              (selected.queue.conflict ? !selected.queue.linked : selected.queue.reviewed)
                ? decision(selected.id, selected.queue.contacts)
                : null}
              {selected.queue.manager && !selected.queue.linked ? (
                <form action={whatsappAction}>
                  <input type="hidden" name="thread" value={selected.id} />
                  <label>
                    {t("mail.operator")}
                    <select name="target">
                      {selected.queue.operators?.map((id) => (
                        <option key={id} value={id}>
                          {team.find((person) => person.id === id)?.name ?? id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="submit" name="operation" value="assign">
                    {t("wa.assign")}
                  </button>
                </form>
              ) : null}
              {selected.queue.mine &&
              !selected.queue.cover &&
              !selected.queue.reviewed &&
              !selected.queue.conflict &&
              !(selected.channelKind === "whatsapp_web" && selected.queue.unverified) ? (
                <form action={whatsappAction} className="form">
                  <input type="hidden" name="thread" value={selected.id} />
                  {selected.queue.linked ? (
                    <label>
                      {t("wa.other")}
                      <input name="target" required />
                    </label>
                  ) : (
                    <>
                      <label>
                        {t("mail.link")}
                        <input name="target" list="wa-contacts" required />
                      </label>
                      <datalist id="wa-contacts">
                        {selected.queue.contacts.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </datalist>
                      <label>
                        {t("wa.phone")}
                        <input name="phone" />
                      </label>
                    </>
                  )}
                  <button
                    type="submit"
                    name="operation"
                    value={selected.queue.linked ? "join" : "link"}
                  >
                    {selected.queue.linked ? t("wa.join") : t("mail.link")}
                  </button>
                </form>
              ) : null}
            </section>
          ) : null}
          {selected.channelKind === "whatsapp_web" && selected.queue?.unverified ? (
            <p role="status">{t("webLine.unverified")}</p>
          ) : null}
          {selected.channelKind === "whatsapp_business" &&
          selected.queue?.mine &&
          selected.queue.withinWindow &&
          !selected.contactId ? (
            <form
              action={"/plugins/conversations/" + selected.id + "/files?key=" + randomUUID()}
              method="post"
              encType="multipart/form-data"
              data-testid="wa-upload"
              className="form"
            >
              <label>
                {t("mail.attachment")}
                <input
                  type="file"
                  name="file"
                  required
                  accept="application/pdf,image/jpeg,image/png"
                />
              </label>
              <button type="submit">{t("conversations.reply.submit")}</button>
            </form>
          ) : null}
          {canReply ? (
            <form className="form" action={sendReplyAction} data-testid="conversations-reply-form">
              <input type="hidden" name="threadId" value={selected.id} />
              {selected.lineKey.startsWith("mail_") ? (
                <label>
                  {t("mail.attachment")}
                  <input name="mailAttachment" type="file" />
                </label>
              ) : null}
              <input type="hidden" name="clientKey" value={clientKey} />
              {selected.channelKind === "whatsapp_business" &&
              selected.queue &&
              selected.contactId ? (
                <fieldset>
                  <legend>{t("mail.attachment")}</legend>
                  {waFiles.map((f) => (
                    <label key={f.id}>
                      <input type="checkbox" name="waFile" value={f.id} />
                      {f.displayName}
                    </label>
                  ))}
                  <a href={"/contacts/" + selected.contactId + "#files"}>{t("wa.files")}</a>
                </fieldset>
              ) : null}
              {selected.queue && !selected.queue.withinWindow ? (
                selected.channelKind === "whatsapp_web" ? (
                  <p>{t("webLine.closed")}</p>
                ) : (
                  <TemplateEditor
                    templates={waTemplates}
                    name={selected.contactName ?? ""}
                    phone={selected.queue.phone ?? ""}
                    label={t("wa.template")}
                    preview={t("wa.preview")}
                    empty={t("wa.empty")}
                  />
                )
              ) : (
                <label>
                  {t("conversations.reply.label")}
                  <textarea className="field__input" name="body" rows={3} required />
                </label>
              )}
              <button
                type="submit"
                className="button"
                disabled={!!selected.queue && !selected.queue.withinWindow && !waTemplates.length}
              >
                {t("conversations.reply.submit")}
              </button>
            </form>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
