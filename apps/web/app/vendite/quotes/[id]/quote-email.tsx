// SPDX-License-Identifier: AGPL-3.0-only
import type { QuoteEmailView } from "@weft/core";
import type { Locale } from "../../../../i18n/locale";
import type { Translate } from "../../../../i18n/translate";
import { QUOTE_EMAIL_FAILURE_CODES } from "../quote-email-codes";
import { QuoteEmailForm } from "./quote-email-form";

export function QuoteEmailSection({
  t,
  locale,
  quoteId,
  view,
}: {
  t: Translate;
  locale: Locale;
  quoteId: string;
  view: QuoteEmailView | null;
}) {
  if (!view) return null;
  if (
    !view.canSend &&
    view.sends.length === 0 &&
    (view.reason === "denied" || view.reason === "sales_off")
  ) {
    return null;
  }

  const when = new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const size = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const label = view.quote.number
    ? `${view.quote.number} (r${view.quote.revision})`
    : view.quote.title;
  const defaultSubject = t("quotes.email.defaultSubject", { quote: label });
  const defaultBody = t(
    view.print?.mode === "link" ? "quotes.email.defaultBodyLink" : "quotes.email.defaultBody",
    {
      contact: view.quote.contactName,
      quote: label,
      company: view.quote.companyName,
    },
  );

  return (
    <section className="room__section" id="quote-email" data-quote-email="">
      <h2 className="room__heading">{t("quotes.email.heading")}</h2>
      <p className="field__hint">{t("quotes.email.hint")}</p>

      {view.canSend && view.print && view.mailbox ? (
        <QuoteEmailForm
          quoteId={quoteId}
          printId={view.print.id}
          revision={view.quote.revision}
          seenSendId={view.latestSendId}
          seenSendStatus={view.latestSendStatus}
          mailboxAddress={view.mailbox.address}
          recipients={view.recipients}
          mode={view.print.mode}
          defaultSubject={defaultSubject}
          defaultBody={defaultBody}
          labels={{
            from: t("quotes.email.from"),
            to: t("quotes.email.to"),
            subject: t("quotes.email.subject"),
            body: t("quotes.email.body"),
            attachment: t("quotes.email.attachmentInfo", {
              file: view.print.fileName,
              size: `${size.format(Math.max(1, Math.round(view.print.byteSize / 1024)))} KB`,
            }),
            linkWarning: t("quotes.email.tooLargeLink", {
              file: view.print.fileName,
              size: `${size.format(Math.max(1, Math.round(view.print.byteSize / 1024)))} KB`,
            }),
            send: t("quotes.email.send"),
          }}
        />
      ) : view.reason === "no_mailbox" ? (
        <p className="form__notice" role="status" data-quote-email-no-mailbox="">
          {view.canConfigureMailbox ? (
            <>
              {t("quotes.email.noMailbox")}{" "}
              <a href="/settings/channels">{t("quotes.email.settingsLink")}</a>
            </>
          ) : (
            t("quotes.email.noMailboxAskOwner")
          )}
        </p>
      ) : view.reason && view.reason !== "denied" && view.reason !== "sales_off" ? (
        <p className="field__hint" data-quote-email-reason={view.reason}>
          {t(`quotes.email.reason.${view.reason}`)}
        </p>
      ) : null}

      {view.sends.length > 0 ? (
        <ul className="quote-prints" data-quote-email-sends="">
          {view.sends.map((send) => {
            const isBounced = send.deliveryStatus === "failed" && send.failureReason === "bounced";
            const failureCode =
              send.deliveryStatus === "failed" && send.failureReason
                ? QUOTE_EMAIL_FAILURE_CODES[
                    send.failureReason as keyof typeof QUOTE_EMAIL_FAILURE_CODES
                  ]
                : undefined;
            const reasonKey = failureCode
              ? (`quotes.notice.${failureCode}` as Parameters<Translate>[0])
              : undefined;
            return (
              <li
                key={send.id}
                data-quote-email-send={send.id}
                data-quote-email-status={isBounced ? "bounced" : send.deliveryStatus}
              >
                <span>
                  {when.format(new Date(send.createdAt))}
                  {send.recipient ? ` · ${send.recipient}` : ""}
                  {send.deliveryMode
                    ? ` · ${t(
                        send.deliveryMode === "link"
                          ? "quotes.email.mode.link"
                          : "quotes.email.mode.attachment",
                      )}`
                    : ""}
                  {" · "}
                  <strong
                    className={send.deliveryStatus === "uncertain" ? "form__error" : undefined}
                  >
                    {t(
                      send.deliveryStatus === "sent" ||
                        send.deliveryStatus === "delivered" ||
                        send.deliveryStatus === "read"
                        ? "quotes.email.status.sent"
                        : send.deliveryStatus === "uncertain"
                          ? "quotes.email.status.uncertain"
                          : isBounced
                            ? "quotes.email.status.bounced"
                            : send.deliveryStatus === "failed"
                              ? "quotes.email.status.failed"
                              : "quotes.email.status.queued",
                    )}
                  </strong>
                  {reasonKey ? (
                    <span className="field__hint" data-quote-email-failure={send.failureReason}>
                      {" — "}
                      {t(reasonKey)}
                    </span>
                  ) : null}
                </span>
                {send.canOpenThread && send.threadId ? (
                  <a
                    className="button"
                    href={`/plugins/com.weft.conversations?thread=${send.threadId}`}
                  >
                    {t("quotes.email.openConversation")}
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
