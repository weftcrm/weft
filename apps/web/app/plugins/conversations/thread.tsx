// SPDX-License-Identifier: AGPL-3.0-only
// One open conversation: the messages with their state in words, the reply or the reason why
// there is none, and what a person chooses from a list instead of typing an id.
import { randomUUID } from "node:crypto";
import {
  type ConversationMessageRow,
  type ConversationQueueRow,
  type ConversationState,
  type ConversationThreadDetail,
  canSendAgain,
  type WhatsAppTemplate,
} from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { channelLabelFor, INBOX_PATH } from "../../../lib/conversations";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import {
  clearQueueAction,
  mailboxAction,
  openAttachmentAction,
  sendAgainAction,
  sendReplyAction,
  whatsappAction,
} from "./actions";
import { momentText, type QueueFilters, queuePath, waitText } from "./queue";
import { TemplateEditor } from "./whatsapp-template";

/** The contacts of a number that a manager must decide between. */
export function IdentityForm({
  t,
  thread,
  contacts,
}: {
  t: Translate;
  thread: string;
  contacts: readonly { id: string; name: string }[];
}) {
  return (
    <form action={whatsappAction} className="form">
      <input type="hidden" name="thread" value={thread} />
      <input type="hidden" name="operation" value="resolve" />
      <Select
        name="target"
        label={t("conversations.who.choose")}
        options={[
          { value: "", label: t("webLine.resolve") },
          { value: "unlinked", label: t("webLine.unlinked") },
          ...contacts.map((c) => ({ value: c.id, label: c.name })),
        ]}
      />
      <Submit label={t("webLine.resolve")} />
    </form>
  );
}

function stateText(message: ConversationMessageRow, t: Translate): string | null {
  if (message.direction === "inbound") return null;
  switch (message.deliveryStatus) {
    case "queued":
      return t("conversations.state.queued");
    case "delivered":
      return t("conversations.state.delivered");
    case "read":
      return t("conversations.state.read");
    case "failed":
      return t("conversations.state.failed");
    case "uncertain":
      return t("conversations.state.uncertain");
    default:
      return t("conversations.state.sent");
  }
}

/** Why the message did not leave, or what nobody knows of it, and what to do now. */
function adviceText(message: ConversationMessageRow, t: Translate): string | null {
  if (message.deliveryStatus === "uncertain") return t("conversations.advice.uncertain");
  if (message.webFailure === "limit") return t("conversations.advice.limit");
  if (message.webFailure === "handed_over") return t("conversations.message.handed_over");
  if (message.webFailure === "order_cancelled") return t("conversations.message.order_cancelled");
  if (message.webFailure) return t("conversations.advice.blocked");
  return message.deliveryStatus === "failed" ? t("conversations.advice.failed") : null;
}

function Message({
  message,
  thread,
  again,
  me,
  moment,
  t,
}: {
  message: ConversationMessageRow;
  thread: ConversationThreadDetail;
  again: boolean;
  me: string;
  moment: string;
  t: Translate;
}) {
  const inbound = message.direction === "inbound";
  const state = stateText(message, t);
  const advice = adviceText(message, t);
  return (
    <li className="talk__message" data-direction={message.direction} data-row="">
      {message.body ? (
        <p className="talk__body">
          <bdi>{message.body === "[Media]" ? t("conversations.text.media") : message.body}</bdi>
        </p>
      ) : null}
      {message.mailAttachment ? (
        <a
          className="talk__file"
          download={message.mailAttachment.name}
          href={`data:application/octet-stream;base64,${message.mailAttachment.data}`}
        >
          {message.mailAttachment.name}
        </a>
      ) : null}
      {message.attachments.map((file) => (
        <form key={file.id} action={openAttachmentAction}>
          <input type="hidden" name="threadId" value={thread.id} />
          <input type="hidden" name="asset" value={file.id} />
          <button type="submit" className="button talk__file">
            {t("contacts.files.download.submit")} <bdi>{file.displayName}</bdi>
          </button>
        </form>
      ))}
      {message.media ? (
        <form action={whatsappAction}>
          <input type="hidden" name="thread" value={thread.id} />
          <input type="hidden" name="message" value={message.id} />
          <input type="hidden" name="operation" value="media" />
          <Submit label={t("wa.media")} />
        </form>
      ) : null}
      {message.skipped?.length ? (
        <p className="talk__advice">
          {thread.queue ? t("wa.failed") : t("mail.skipped", { size: message.skipped.join(", ") })}
        </p>
      ) : null}
      <p className="talk__meta">
        {inbound ? (
          <bdi>{thread.contactName ?? t("conversations.threads.unnamed")}</bdi>
        ) : message.authorId === me ? (
          t("conversations.message.you")
        ) : (
          t("conversations.message.team")
        )}
        {" · "}
        <time dateTime={message.sentAt}>{moment}</time>
        {state ? (
          <>
            {" · "}
            <span
              className={message.deliveryStatus === "failed" ? "talk__failed" : undefined}
              data-state={message.deliveryStatus}
            >
              {state}
            </span>
          </>
        ) : null}
        {message.restricted ? ` · ${t("conversations.message.restricted")}` : null}
      </p>
      {advice ? (
        <p className="talk__advice">
          <Icon name="alert" size={14} /> {advice}
        </p>
      ) : null}
      {again ? (
        <form action={sendAgainAction}>
          <input type="hidden" name="threadId" value={thread.id} />
          <input type="hidden" name="messageId" value={message.id} />
          <Submit label={t("conversations.message.again")} />
        </form>
      ) : null}
    </li>
  );
}

/** Links an unknown sender to a contact: a choice between the contacts that match. */
function Who({
  thread,
  state,
  phone,
  t,
}: {
  thread: ConversationThreadDetail;
  state: ConversationState | null;
  phone: string;
  t: Translate;
}) {
  const mail = thread.lineKey.startsWith("mail_");
  // Only WhatsApp Business may give no number: the person types the one the customer told them.
  const asks = !mail && thread.channelKind === "whatsapp_business" && thread.queue?.unverified;
  const contacts = state?.contacts ?? [];
  return (
    <section className="talk__part" aria-label={t("conversations.who.title")}>
      <h3>{t("conversations.who.title")}</h3>
      {asks ? (
        <form action={INBOX_PATH} className="talk__line">
          <input type="hidden" name="thread" value={thread.id} />
          <Input
            name="phone"
            type="tel"
            label={t("conversations.who.phone")}
            hint={t("conversations.who.phoneHint")}
            autoComplete="off"
            maxLength={40}
            defaultValue={phone}
          />
          <Submit label={t("conversations.queue.apply")} />
        </form>
      ) : null}
      {contacts.length ? (
        <form action={mail ? mailboxAction : whatsappAction} className="talk__line">
          <input type="hidden" name={mail ? "threadId" : "thread"} value={thread.id} />
          <input type="hidden" name="operation" value="link" />
          {asks ? <input type="hidden" name="phone" value={phone.replace(/\D/g, "")} /> : null}
          <Select
            name={mail ? "contactId" : "target"}
            label={t("conversations.who.choose")}
            options={contacts.map((c) => ({ value: c.id, label: c.name }))}
          />
          <Submit label={t("conversations.who.link")} />
        </form>
      ) : asks && !phone ? null : (
        <p>
          {t(mail ? "conversations.who.noneMail" : "conversations.who.nonePhone")}{" "}
          <a href="/contacts">{t("conversations.who.contacts")}</a>
        </p>
      )}
    </section>
  );
}

export function Thread({
  t,
  locale,
  timeZone,
  now,
  me,
  selected,
  state,
  next,
  filters,
  phone,
  team,
  waTemplates,
  waFiles,
}: {
  t: Translate;
  locale: Locale;
  timeZone: string;
  now: string;
  /** The person who reads the page. */
  me: string;
  selected: ConversationThreadDetail;
  /** What this person may do here; null on a database without the queue. */
  state: ConversationState | null;
  /** Who waits longest among the others. */
  next: ConversationQueueRow | null;
  filters: QueueFilters;
  /** The number a person typed to look for the contact. */
  phone: string;
  team: readonly { id: string; name: string | null }[];
  waTemplates: WhatsAppTemplate[];
  waFiles: readonly { id: string; displayName: string }[];
}) {
  const { queue } = selected;
  const mail = selected.lineKey.startsWith("mail_");
  const web = selected.channelKind === "whatsapp_web";
  const closed = web && selected.state === "archived";
  const mayAnswer = state?.mayAnswer ?? true;
  const reads = !mayAnswer || !!state?.left;
  const canReply = (!queue || (queue.mine && !closed)) && !state?.opposed && !reads;
  const windowOver = !!queue && !queue.withinWindow;
  const canWrite = canReply && !(windowOver && web);
  const acts = queue && !(queue.cover && selected.state === "archived");
  const mayLink =
    selected.state === "open" &&
    !selected.contactId &&
    (mail ||
      (!!queue?.mine &&
        !queue.cover &&
        !queue.reviewed &&
        !queue.conflict &&
        !(web && queue.unverified)));
  const decides =
    acts &&
    queue.manager &&
    selected.state === "open" &&
    (queue.conflict ? !queue.linked : !!queue.reviewed);
  const assigns = acts && queue.manager && !queue.linked;
  const others = queue?.mine ? (state?.others ?? []) : [];
  const moment = (at: string) => momentText(at, now, locale, timeZone);
  // Why nobody can write here now, in one line.
  const reason = state?.opposed
    ? t("conversations.reply.opposed")
    : closed
      ? t("conversations.reply.archived")
      : queue?.available
        ? t("conversations.reply.nobody")
        : queue && !queue.mine
          ? t("conversations.reply.other")
          : reads
            ? t("conversations.reply.reads")
            : windowOver && web
              ? t("webLine.closed")
              : null;
  return (
    <section
      id="conversation"
      tabIndex={-1}
      className="talk__thread"
      aria-label={t("conversations.thread.heading")}
      data-testid="conversations-thread-detail"
    >
      <header className="talk__head">
        <a className="talk__back" href={queuePath(filters)}>
          <Icon name="arrow-left" /> {t("conversations.thread.back")}
        </a>
        <h2>
          <bdi>{selected.contactName ?? t("conversations.threads.unnamed")}</bdi>
        </h2>
        <p className="talk__meta">
          {channelLabelFor(t, selected.channelKind, selected.lineKey, selected.channelLabel)}
          {selected.subject && selected.hiddenRestrictedCount === 0 ? (
            <>
              {" · "}
              <bdi>{selected.subject}</bdi>
            </>
          ) : null}
        </p>
        <p className="talk__links">
          {selected.contactId ? (
            <a href={`/contacts/${selected.contactId}`}>{t("conversations.thread.openContact")}</a>
          ) : null}
          {next?.id && next.since ? (
            <a
              href={`${INBOX_PATH}?thread=${encodeURIComponent(next.id)}#conversation`}
              data-testid="conversations-next"
            >
              {t("conversations.thread.next", {
                name: next.contactName ?? t("conversations.threads.unnamed"),
                wait: waitText(next.since, now, locale, t),
              })}
            </a>
          ) : null}
        </p>
      </header>

      {selected.crossSiteDuplicate ? (
        <p className="form__notice" role="status" data-testid="conversations-cross-site-dup">
          {t("conversations.thread.crossSiteDuplicate", {
            site: selected.crossSiteDuplicate.siteName ?? "—",
            assignee: selected.crossSiteDuplicate.assigneeName ?? "—",
          })}
        </p>
      ) : null}
      {selected.duplicateCheckLimited ? (
        <p className="form__notice" role="status" data-testid="conversations-duplicate-limited">
          {t("contacts.duplicates.limited")}
        </p>
      ) : null}
      {selected.hiddenRestrictedCount > 0 ? (
        <p className="form__notice" role="status">
          {t("conversations.thread.restrictedHidden", {
            count: String(selected.hiddenRestrictedCount),
          })}
        </p>
      ) : null}

      {/* Starts from the newest message, and the keyboard scrolls it. */}
      <section
        className="talk__scroll"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling area needs the keyboard.
        tabIndex={0}
        aria-label={t("conversations.thread.messages")}
      >
        <ol className="talk__messages" data-rows="" data-testid="conversations-messages">
          {selected.messages.map((message) => (
            <Message
              key={message.id}
              message={message}
              thread={selected}
              me={me}
              moment={moment(message.sentAt)}
              t={t}
              again={
                canReply &&
                (!queue || queue.withinWindow) &&
                canSendAgain(message) &&
                !selected.messages.some((other) => other.clientKey === `again:${message.id}`)
              }
            />
          ))}
        </ol>
      </section>

      {mail && !selected.verified ? (
        <form action={mailboxAction} className="talk__part">
          <p>{t("mail.unverified")}</p>
          <input type="hidden" name="operation" value="verify" />
          <input type="hidden" name="threadId" value={selected.id} />
          <Submit label={t("mail.verify")} />
        </form>
      ) : null}
      {queue?.conflict ? <p className="form__notice">{t("webLine.conflict")}</p> : null}
      {web && queue?.unverified ? (
        <p className="form__notice" role="status">
          {t("webLine.unverified")}
        </p>
      ) : null}
      {mayLink ? <Who thread={selected} state={state} phone={phone} t={t} /> : null}
      {decides ? (
        <section className="talk__part" aria-label={t("conversations.who.title")}>
          <h3>{t("conversations.who.title")}</h3>
          <IdentityForm t={t} thread={selected.id} contacts={queue.contacts} />
        </section>
      ) : null}

      <div className="talk__reply">
        {reason ? (
          <p className="talk__reason" data-testid="conversations-reason">
            {reason}
          </p>
        ) : null}
        {acts && queue.available ? (
          <form action={whatsappAction}>
            <input type="hidden" name="thread" value={selected.id} />
            <input type="hidden" name="operation" value="claim" />
            <Submit primary label={t("wa.claim")} />
          </form>
        ) : null}
        {canWrite ? (
          <form className="form" action={sendReplyAction} data-testid="conversations-reply-form">
            <input type="hidden" name="threadId" value={selected.id} />
            <input type="hidden" name="clientKey" value={`reply-${randomUUID()}`} />
            {windowOver ? (
              <TemplateEditor
                templates={waTemplates}
                name={selected.contactName ?? ""}
                phone={queue?.phone ?? ""}
                label={t("wa.template")}
                preview={t("wa.preview")}
                empty={t("wa.empty")}
              />
            ) : (
              <label className="field talk__write">
                <span className="field__label">{t("conversations.reply.label")}</span>
                <textarea className="field__input" name="body" rows={3} required />
              </label>
            )}
            {mail ? (
              <label className="field">
                <span className="field__label">{t("mail.attachment")}</span>
                <input name="mailAttachment" type="file" />
              </label>
            ) : null}
            {selected.channelKind === "whatsapp_business" && queue && selected.contactId ? (
              <fieldset className="talk__files">
                <legend>{t("conversations.reply.files")}</legend>
                {waFiles.map((file) => (
                  <label key={file.id}>
                    <input type="checkbox" name="waFile" value={file.id} />
                    <bdi>{file.displayName}</bdi>
                  </label>
                ))}
                <a href={`/contacts/${selected.contactId}#files`}>{t("wa.files")}</a>
              </fieldset>
            ) : null}
            <Submit
              primary
              label={t("conversations.reply.submit")}
              disabled={windowOver && !waTemplates.length}
            />
          </form>
        ) : null}
        {selected.channelKind === "whatsapp_business" &&
        canReply &&
        queue?.mine &&
        queue.withinWindow &&
        !selected.contactId ? (
          <form
            action={`/plugins/conversations/${selected.id}/files?key=${randomUUID()}`}
            method="post"
            encType="multipart/form-data"
            data-testid="wa-upload"
            className="form"
          >
            <label className="field">
              <span className="field__label">{t("conversations.reply.file")}</span>
              <input
                type="file"
                name="file"
                required
                accept="application/pdf,image/jpeg,image/png"
              />
            </label>
            <button type="submit" className="button">
              {t("conversations.reply.sendFile")}
            </button>
          </form>
        ) : null}
        {selected.state === "open" && state?.mayAnswer && (state.waits || state.cleared) ? (
          <form action={clearQueueAction} className="talk__line" data-testid="conversations-clear">
            <input type="hidden" name="threadId" value={selected.id} />
            {state.cleared ? (
              <>
                <input type="hidden" name="undo" value="1" />
                <span>
                  {state.cleared.by
                    ? t("conversations.queue.cleared", {
                        name: state.cleared.by,
                        date: moment(state.cleared.at),
                      })
                    : t("conversations.queue.clearedHidden", { date: moment(state.cleared.at) })}
                </span>
                <Submit undo label={t("conversations.clear.undo")} />
              </>
            ) : (
              <>
                <Submit label={t("conversations.clear.do")} />
                <span className="field__hint">{t("conversations.clear.hint")}</span>
              </>
            )}
          </form>
        ) : null}
      </div>

      {acts && (queue.mine || assigns || others.length) ? (
        <details className="talk__more">
          <summary>{t("conversations.thread.more")}</summary>
          <div className="talk__actions">
            {queue.mine && !queue.linked ? (
              <form action={whatsappAction}>
                <input type="hidden" name="thread" value={selected.id} />
                <input type="hidden" name="operation" value="release" />
                <Submit label={t("wa.release")} />
              </form>
            ) : null}
            {assigns ? (
              <form action={whatsappAction} className="talk__line">
                <input type="hidden" name="thread" value={selected.id} />
                <input type="hidden" name="operation" value="assign" />
                <Select
                  name="target"
                  label={t("conversations.thread.assign")}
                  options={(queue.operators ?? []).map((id) => ({
                    value: id,
                    label:
                      team.find((person) => person.id === id)?.name ??
                      t("conversations.queue.followerHidden"),
                  }))}
                />
                <Submit label={t("wa.assign")} />
              </form>
            ) : null}
            {others.length ? (
              <form action={whatsappAction} className="talk__line">
                <input type="hidden" name="thread" value={selected.id} />
                <input type="hidden" name="operation" value="join" />
                <Select
                  name="target"
                  label={t("conversations.thread.other")}
                  hint={t("conversations.thread.otherHint")}
                  options={others.map((other) => ({
                    value: other.id,
                    label: t("conversations.queue.lastAt", { date: moment(other.lastMessageAt) }),
                  }))}
                />
                <Submit label={t("wa.join")} />
              </form>
            ) : null}
            {queue.mine && !state?.opposed ? (
              <form action={whatsappAction} className="talk__line">
                <input type="hidden" name="thread" value={selected.id} />
                <input type="hidden" name="operation" value="oppose" />
                <Submit label={t("wa.oppose")} />
                <span className="field__hint">{t("conversations.thread.opposeHint")}</span>
              </form>
            ) : null}
          </div>
        </details>
      ) : null}
    </section>
  );
}
