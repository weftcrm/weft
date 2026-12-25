// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import {
  CONVERSATIONS_ID,
  type ConversationAlertRow,
  type ConversationChannelRow,
  type ConversationEnrollmentRow,
  type ConversationSequenceRow,
  type ConversationThreadDetail,
  type ConversationWaitRule,
  canSendAgain,
  DEFAULT_QUICK_REPLIES,
  DEFAULT_SIMULATED_CHANNELS,
  type MailSettingsView,
  type ReminderSite,
  type WebLine,
  type WhatsAppSettings,
  type WhatsAppTemplate,
  type webReviews,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { Input } from "../../../ui/input";
import {
  changeEnrollmentAction,
  enrollSequenceAction,
  mailboxAction,
  openAttachmentAction,
  runSequencesAction,
  saveSequenceAction,
  saveTemplateAction,
  saveWaitRuleAction,
  saveWebLineAction,
  saveWebReminderAction,
  sendAgainAction,
  sendReplyAction,
  simulateInboundAction,
  toggleChannelAction,
  whatsappAction,
} from "./actions";
import { LineControl } from "./line-control";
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
  | "received"
  | "uncertain"
  | "mail_saved"
  | "sent"
  | "deduplicated"
  | "template_saved"
  | "sequence_saved"
  | "sequence_enrolled"
  | "sequence_paused"
  | "sequence_resumed"
  | "sequence_canceled"
  | "sequence_sent"
  | "sequence_idle"
  | "manual_only"
  | "channel_missing"
  | "channel_updated"
  | "wait_rule_saved"
  | "invalid"
  | "error"
  | "unavailable";

export function ConversationsInbox({
  t,
  threads,
  mailbox,
  web,
  reviews = [],
  whatsapp,
  waTemplates = [],
  waFiles = [],
  selected,
  alerts,
  templates,
  channels = [],
  sequences = [],
  enrollments = [],
  waitRule = { unansweredMinutes: 10, enabled: true },
  activeChannel,
  notice,
}: {
  t: Translate;
  threads: readonly ThreadRow[];
  waTemplates?: WhatsAppTemplate[];
  waFiles?: { id: string; displayName: string }[];
  reviews?: Awaited<ReturnType<typeof webReviews>>;
  web?: {
    lines: WebLine[];
    team: { id: string; name: string | null }[];
    sites: { id: string; name: string | null }[];
    reminders?: { lines: Record<string, boolean>; sites: ReminderSite[] } | null;
  } | null;
  whatsapp?:
    | (WhatsAppSettings & {
        team: { id: string; name: string | null }[];
        sites: { id: string; name: string | null }[];
      })
    | null;
  mailbox:
    | (MailSettingsView & {
        team: { name: string | null; id: string }[];
        sites: { name: string | null; id: string }[];
      })
    | null;
  selected: ConversationThreadDetail | null;
  alerts: readonly ConversationAlertRow[];
  templates: readonly TemplateRow[];
  channels?: readonly ConversationChannelRow[];
  sequences?: readonly ConversationSequenceRow[];
  enrollments?: readonly ConversationEnrollmentRow[];
  waitRule?: ConversationWaitRule;
  activeChannel: string;
  notice?: ConversationsNotice | undefined;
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
  const allTemplates = templates.length > 0 ? templates : DEFAULT_QUICK_REPLIES;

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
      {web ? (
        <>
          <details data-testid="web-lines">
            <summary>WhatsApp Web</summary>
            {[...web.lines, null].map((line) => (
              <details key={line?.session ?? "new-line"}>
                <summary>{line?.label ?? t("webLine.add")}</summary>
                {line?.ignored ? (
                  <p role="alert">
                    {t("webLine.clock")} {line.ignored}
                  </p>
                ) : null}
                {line?.conflict ? <p role="alert">{t("webLine.conflict")}</p> : null}
                {line ? (
                  <LineControl
                    session={line.session}
                    labels={{
                      status: t("webLine.status"),
                      start: t("webLine.start"),
                      qr: t("webLine.qr"),
                      logout: t("webLine.logout"),
                      expired: t("webLine.expired"),
                    }}
                  />
                ) : null}
                <form className="form" action={saveWebLineAction}>
                  <label>
                    {t("webLine.label")}
                    <input name="label" required readOnly={!!line} defaultValue={line?.label} />
                  </label>
                  <label>
                    {t("webLine.session")}
                    <input name="session" required readOnly={!!line} defaultValue={line?.session} />
                  </label>
                  <label>
                    {t("wa.phone")}
                    <input name="phone" required readOnly={!!line} defaultValue={line?.phone} />
                  </label>
                  <label>
                    {t("mail.site")}
                    <select name="site" defaultValue={line?.site}>
                      {web.sites
                        .filter((s) => !line || s.id === line.site)
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <fieldset>
                    <legend>{t("mail.operator")}</legend>
                    {web.team.map((p) => (
                      <label key={p.id}>
                        <input
                          type="checkbox"
                          name="operator"
                          value={p.id}
                          defaultChecked={line?.operators.includes(p.id)}
                        />
                        {p.name}
                      </label>
                    ))}
                  </fieldset>
                  <label>
                    <input type="checkbox" name="delegated" defaultChecked={line?.delegated} />
                    {t("wa.delegate")}
                  </label>
                  <label>
                    {t("mail.purpose")}
                    <input name="purpose" defaultValue={line?.purpose ?? ""} />
                  </label>

                  <label>
                    {t("webLine.minute")}
                    <input
                      type="number"
                      min="1"
                      name="minute"
                      required
                      defaultValue={line?.minute ?? 5}
                    />
                  </label>
                  <label>
                    {t("webLine.daily")}
                    <input type="number" min="1" name="daily" defaultValue={line?.daily ?? ""} />
                  </label>
                  <label>
                    <input type="checkbox" name="risk" />
                    {t("webLine.risk")}
                  </label>
                  <label>
                    {t("webLine.apiKey")}
                    <input
                      name="apiKey"
                      type="password"
                      autoComplete="new-password"
                      required={!line}
                    />
                  </label>
                  <label>
                    {t("webLine.secret")}
                    <input
                      name="secret"
                      type="password"
                      autoComplete="new-password"
                      required={!line}
                    />
                  </label>
                  {!line ? (
                    <label>
                      <input type="checkbox" name="ack" required />
                      {t("webLine.warning")}
                    </label>
                  ) : null}
                  {line && web.reminders ? (
                    <label>
                      <input type="hidden" name="remindersShown" value="1" />
                      <input
                        type="checkbox"
                        name="reminders"
                        defaultChecked={web.reminders.lines[line.session] === true}
                      />
                      {t("webLine.reminders")}
                    </label>
                  ) : null}
                  <button type="submit">{t("webLine.save")}</button>
                </form>
              </details>
            ))}
          </details>
          {web.reminders
            ? web.sites.map((site) => {
                const saved = web.reminders?.sites.find((s) => s.site === site.id);
                const own = web.lines.filter((l) => l.site === site.id);
                return (
                  <details key={`reminder-${site.id}`} data-testid="web-reminder-site">
                    <summary>
                      {t("reminder.settings")} · {site.name}
                    </summary>
                    <form className="form" action={saveWebReminderAction}>
                      <input type="hidden" name="site" value={site.id} />
                      <label>
                        {t("reminder.line")}
                        <select name="line" defaultValue={saved?.line ?? ""}>
                          <option value="">{t("reminder.anyLine")}</option>
                          {own.map((l) => (
                            <option key={l.session} value={l.session}>
                              {l.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        {t("reminder.hours")}
                        <input
                          type="number"
                          name="hours"
                          min="2"
                          max="168"
                          required
                          defaultValue={(saved?.offset ?? 1440) / 60}
                        />
                      </label>
                      <label>
                        {t("reminder.from")}
                        <input
                          type="time"
                          name="from"
                          required
                          defaultValue={saved?.from ?? "09:00"}
                        />
                      </label>
                      <label>
                        {t("reminder.until")}
                        <input
                          type="time"
                          name="until"
                          required
                          defaultValue={saved?.until ?? "19:00"}
                        />
                      </label>
                      <label>
                        {t("reminder.locale")}
                        <select name="locale" defaultValue={saved?.locale ?? "it"}>
                          <option value="it">Italiano</option>
                          <option value="en">English</option>
                        </select>
                      </label>
                      <Input
                        name="purpose"
                        label={t("reminder.purpose")}
                        hint={t("reminder.purposeHelp")}
                        autoComplete="off"
                        required={false}
                        defaultValue={saved?.purpose ?? ""}
                      />
                      <button type="submit">{t("reminder.save")}</button>
                    </form>
                  </details>
                );
              })
            : null}
        </>
      ) : null}
      {whatsapp ? (
        <details>
          <summary>WhatsApp Business ({whatsapp.pending})</summary>
          <p>HTTP 413 ({whatsapp.oversize})</p>
          <p>{t("wa.ignored", { count: String(whatsapp.ignored) })}</p>
          {whatsapp.unprocessed ? (
            <a href="/plugins/conversations/unprocessed" download>
              {t("wa.export", { count: String(whatsapp.unprocessed) })}
            </a>
          ) : null}
          {[...whatsapp.lines, null].map((line) => (
            <form key={line?.line ?? "new"} className="form" action={whatsappAction}>
              <label>
                WhatsApp Business Account ID
                <input name="account" required readOnly={!!line} defaultValue={line?.account} />
              </label>
              <label>
                Phone Number ID
                <input name="line" required readOnly={!!line} defaultValue={line?.line} />
              </label>
              <label>
                {t("mail.site")}
                <select name="site" defaultValue={line?.site}>
                  {whatsapp.sites
                    .filter((s) => !line || s.id === line.site)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              </label>
              <fieldset>
                <legend>{t("mail.operator")}</legend>
                {whatsapp.team.map((p) => (
                  <label key={p.id}>
                    <input
                      type="checkbox"
                      name="operator"
                      value={p.id}
                      defaultChecked={line?.operators.includes(p.id)}
                    />
                    {p.name}
                  </label>
                ))}
              </fieldset>
              <label>
                <input type="checkbox" name="delegated" defaultChecked={line?.delegated} />
                {t("wa.delegate")}
              </label>
              <label>
                {t("mail.purpose")}
                <input name="purpose" defaultValue={line?.purpose ?? ""} />
              </label>
              <label>
                {t("mail.days")}
                <input
                  type="number"
                  min={1}
                  max={3650}
                  name="days"
                  defaultValue={line?.days ?? 30}
                />
              </label>
              <label>
                App secret
                <input type="password" autoComplete="new-password" name="app" />
              </label>
              <label>
                Verify token
                <input type="password" autoComplete="new-password" name="verify" />
              </label>
              <label>
                Access token
                <input type="password" autoComplete="new-password" name="token" />
              </label>
              <button type="submit" name="operation" value="save">
                {t("mail.save")}
              </button>
              {line?.delegated ? (
                <button type="submit" name="operation" value="revoke">
                  {t("wa.revoke")}
                </button>
              ) : null}
            </form>
          ))}
        </details>
      ) : null}
      {mailbox?.pending ? (
        <p role="alert">{t("mail.pending", { count: String(mailbox.pending) })}</p>
      ) : null}
      {mailbox ? (
        <details>
          <summary>{t("mail.configure")}</summary>
          {mailbox.failed ? (
            <p role="alert">{t("mail.failed", { count: String(mailbox.failed) })}</p>
          ) : null}
          {[...mailbox.boxes, null].map((box) => (
            <section key={box?.id ?? "new"}>
              <form
                action={mailboxAction}
                className="form"
                data-testid={box ? "mail-existing" : "mail-config"}
              >
                <input type="hidden" name="operation" value="configure" />
                <label>
                  {t("mail.address")}
                  <input
                    type="email"
                    name="address"
                    defaultValue={box?.address}
                    readOnly={!!box}
                    required
                  />
                </label>
                <label>
                  {t("mail.operator")}
                  <select name="operator" defaultValue={box?.operator} required>
                    {box && !mailbox.team.some((m) => m.id === box.operator) ? (
                      <option disabled value={box.operator}>
                        {t("mail.inactive")}
                      </option>
                    ) : null}
                    {mailbox.team.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t("mail.site")}
                  <select name="site" defaultValue={box?.site} required>
                    {mailbox.sites
                      .filter((m) => !box || m.id === box.site)
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  <input type="checkbox" name="delegated" defaultChecked={box?.delegated} />
                  {t("mail.delegate")}
                </label>
                <label>
                  {t("mail.purpose")}
                  <input
                    name="purpose"
                    defaultValue={box?.consentPurpose ?? ""}
                    pattern="[a-z][a-z0-9_.\-]{0,63}"
                  />
                </label>
                <label>
                  {t("mail.days")}
                  <input
                    type="number"
                    name="days"
                    required
                    min={1}
                    max={3650}
                    defaultValue={box?.days ?? 30}
                  />
                </label>
                <button className="button" type="submit">
                  {t("mail.save")}
                </button>
              </form>
              {box?.delegated ? (
                <form action={mailboxAction}>
                  <input type="hidden" name="operation" value="revoke" />
                  <input type="hidden" name="box" value={box.id} />
                  <button type="submit">
                    {t("mail.revoke")} <bdi>{box.address}</bdi>
                  </button>
                </form>
              ) : null}
            </section>
          ))}
          <form action={mailboxAction} className="form">
            <input type="hidden" name="operation" value="oppose" />
            <label>
              {t("mail.opposition")}
              <input name="sender" type="email" required />
            </label>
            <button type="submit">{t("mail.oppose")}</button>
          </form>
        </details>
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
                          {(selected.channelKind === "whatsapp_web" ? web : whatsapp)?.team.find(
                            (p) => p.id === id,
                          )?.name ?? id}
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

      {mailbox || channels.some((c) => c.lineKey.startsWith("mail_")) ? (
        <details>
          <summary>{t("mail.simulate")}</summary>
          <form className="form" data-testid="mail-simulate" action={mailboxAction}>
            <input type="hidden" name="operation" value="simulate" />
            <label>
              <input name="authenticated" type="checkbox" />
              {t("mail.authenticated")}
            </label>
            <label>
              {t("mail.address")}
              <input name="address" type="email" required />
            </label>
            <label>
              {t("conversations.simulate.peerAddress")}
              <input name="sender" type="email" required />
            </label>
            <label>
              Message-ID
              <input name="messageId" required />
            </label>
            <label>
              In-Reply-To
              <input name="parent" />
            </label>
            <label>
              {t("conversations.simulate.subject")}
              <input name="subject" />
            </label>
            <label>
              {t("conversations.reply.label")}
              <textarea name="body" required />
            </label>
            <button className="button" type="submit">
              {t("mail.simulate")}
            </button>
          </form>
        </details>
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

      <section
        aria-label={t("conversations.sequences.heading")}
        data-testid="conversations-sequences"
      >
        <h2>{t("conversations.sequences.heading")}</h2>

        {sequences.length === 0 ? (
          <p>{t("conversations.sequences.empty")}</p>
        ) : (
          <ul className="room__list" data-testid="conversations-sequences-list">
            {sequences.map((seq) => (
              <li key={seq.id}>
                <strong>
                  <bdi>{seq.name}</bdi>
                </strong>{" "}
                (<code>{seq.slug}</code> ·{" "}
                {channelLabelFor(
                  t,
                  seq.channelKind,
                  seq.lineKey,
                  `${seq.channelKind}:${seq.lineKey}`,
                )}{" "}
                · {t("conversations.sequences.stepsCount", { count: String(seq.stepCount) })})
              </li>
            ))}
          </ul>
        )}

        <form
          className="form"
          action={saveSequenceAction}
          data-testid="conversations-sequence-form"
        >
          <label>
            {t("conversations.sequences.slug")}
            <input className="field__input" type="text" name="slug" required />
          </label>
          <label>
            {t("conversations.sequences.name")}
            <input className="field__input" type="text" name="name" required />
          </label>
          <label>
            {t("conversations.simulate.channel")}
            <select className="field__input" name="channelLine" defaultValue="simulated:sales">
              <option value="simulated:sales">{t("conversations.channel.sales")}</option>
              <option value="simulated:support">{t("conversations.channel.support")}</option>
              <option value="email:default">{t("conversations.channel.email")}</option>
              <option value="whatsapp_web:sales">whatsapp_web:sales</option>
            </select>
          </label>
          <label>
            {t("conversations.sequences.step1Body")}
            <textarea className="field__input" name="step1Body" rows={2} required />
          </label>
          <label>
            {t("conversations.sequences.step1Delay")}
            <input
              className="field__input"
              type="number"
              name="step1Delay"
              min={0}
              defaultValue={0}
            />
          </label>
          <label>
            {t("conversations.sequences.step2Body")}
            <textarea className="field__input" name="step2Body" rows={2} />
          </label>
          <label>
            {t("conversations.sequences.step2Delay")}
            <input
              className="field__input"
              type="number"
              name="step2Delay"
              min={0}
              defaultValue={30}
            />
          </label>
          <button type="submit" className="button">
            {t("conversations.sequences.submit")}
          </button>
        </form>

        <h3>{t("conversations.enrollments.heading")}</h3>
        {enrollments.length === 0 ? (
          <p>{t("conversations.enrollments.empty")}</p>
        ) : (
          <ul className="room__list" data-testid="conversations-enrollments-list">
            {enrollments.map((enr) => (
              <li key={enr.id} data-testid={`enrollment-${enr.id}`}>
                <p>
                  <strong>
                    <bdi>{enr.sequenceName}</bdi>
                  </strong>{" "}
                  · <bdi>{enr.contactName}</bdi> ·{" "}
                  <span>{t(`conversations.enrollments.state.${enr.state}`)}</span> ·{" "}
                  <span>
                    {t("conversations.enrollments.step", {
                      current: String(enr.currentStep),
                      total: String(enr.totalSteps),
                    })}
                  </span>
                </p>
                {enr.lastError === "channel_missing" ? (
                  <p
                    className="form__notice"
                    role="status"
                    data-testid="enrollment-channel-missing"
                  >
                    {t("conversations.notice.channel_missing")}
                  </p>
                ) : null}
                <div className="form form--inline">
                  {enr.state === "active" ? (
                    <form action={changeEnrollmentAction}>
                      <input type="hidden" name="enrollmentId" value={enr.id} />
                      <input type="hidden" name="expectedRevision" value={enr.revision} />
                      <input type="hidden" name="op" value="pause" />
                      <button type="submit" className="button">
                        {t("conversations.enrollments.pause")}
                      </button>
                    </form>
                  ) : null}
                  {enr.state === "paused" || enr.state === "stopped_channel" ? (
                    <form action={changeEnrollmentAction}>
                      <input type="hidden" name="enrollmentId" value={enr.id} />
                      <input type="hidden" name="expectedRevision" value={enr.revision} />
                      <input type="hidden" name="op" value="resume" />
                      <button type="submit" className="button">
                        {t("conversations.enrollments.resume")}
                      </button>
                    </form>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}

        {sequences.length > 0 ? (
          <form
            className="form"
            action={enrollSequenceAction}
            data-testid="conversations-enroll-form"
          >
            <input type="hidden" name="intentId" value={randomUUID()} />
            <label>
              {t("conversations.enrollments.sequence")}
              <select className="field__input" name="sequenceId" required>
                {sequences.map((seq) => (
                  <option key={seq.id} value={seq.id}>
                    {seq.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("conversations.simulate.contactId")}
              <input className="field__input" type="text" name="contactId" required />
            </label>
            <button type="submit" className="button">
              {t("conversations.enrollments.submit")}
            </button>
          </form>
        ) : null}

        <form
          className="form"
          action={runSequencesAction}
          data-testid="conversations-run-sequences"
        >
          <button type="submit" className="button">
            {t("conversations.sequences.runDue")}
          </button>
        </form>

        {channels.length > 0 ? (
          <div data-testid="conversations-channels-list">
            <h3>{t("conversations.channels.heading")}</h3>
            <ul className="room__list">
              {channels.map((ch) => (
                <li key={ch.id}>
                  <span>
                    {channelLabelFor(t, ch.kind, ch.lineKey, ch.label)} (
                    {ch.active
                      ? t("conversations.channels.active")
                      : t("conversations.channels.inactive")}
                    )
                  </span>
                  <form action={toggleChannelAction} className="form form--inline">
                    <input type="hidden" name="channelLine" value={`${ch.kind}:${ch.lineKey}`} />
                    <input type="hidden" name="active" value={ch.active ? "false" : "true"} />
                    <button type="submit" className="button">
                      {ch.active
                        ? t("conversations.channels.disable")
                        : t("conversations.channels.enable")}
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <h3>{t("conversations.waitRule.heading")}</h3>
        <form
          className="form"
          action={saveWaitRuleAction}
          data-testid="conversations-wait-rule-form"
        >
          <label>
            {t("conversations.waitRule.minutes")}
            <input
              className="field__input"
              type="number"
              name="unansweredMinutes"
              min={1}
              max={10080}
              defaultValue={waitRule.unansweredMinutes}
            />
          </label>
          <label>
            {t("conversations.waitRule.status")}
            <select
              className="field__input"
              name="enabled"
              defaultValue={waitRule.enabled ? "true" : "false"}
            >
              <option value="true">{t("conversations.channels.active")}</option>
              <option value="false">{t("conversations.channels.inactive")}</option>
            </select>
          </label>
          <button type="submit" className="button">
            {t("conversations.waitRule.submit")}
          </button>
        </form>
      </section>
    </div>
  );
}
