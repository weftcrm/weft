// SPDX-License-Identifier: AGPL-3.0-only
import type { LetterMailTarget, QuoteLetter, QuoteShareView, ShareFreeText } from "@weft/core";
import type { Locale } from "../../../../i18n/locale";
import type { Translate } from "../../../../i18n/translate";
import { TextArea } from "../../../../ui/input";
import { Submit } from "../../../../ui/submit";
import {
  closeQuoteLetterSendAction,
  decideShareTextAction,
  revokeQuoteShareAction,
} from "../letter-actions";
import { LetterAssistant } from "./letter-assistant";
import { LetterForm } from "./letter-form";
import { ShareIssueForm } from "./share-issue";

export function QuoteLetterShare({
  t,
  locale,
  quoteId,
  letter,
  share,
  bound,
  waiting = false,
  texts,
  mail,
  writable,
  closable = writable,
}: {
  t: Translate;
  locale: Locale;
  quoteId: string;
  letter: QuoteLetter | null;
  bound?: boolean;
  /** A part is open for production, so there is no document to make yet. */
  waiting?: boolean;
  share: QuoteShareView | null;
  texts: readonly ShareFreeText[];
  mail: readonly LetterMailTarget[];
  writable: boolean;
  /** Whether a send whose outcome nobody knows can be closed here. */
  closable?: boolean;
}) {
  const locked =
    letter?.sent === true || letter?.state === "sending" || letter?.state === "uncertain";
  const fieldName = {
    reference: t("shareSettings.field.reference"),
    product: t("shareSettings.field.product"),
    description: t("shareSettings.field.description"),
    variant: t("shareSettings.field.variant"),
    quantity: t("shareSettings.field.quantity"),
    customer_name: t("shareSettings.field.customer_name"),
    delivery_address: t("shareSettings.field.delivery_address"),
    delivery_phone: t("shareSettings.field.delivery_phone"),
  };
  return (
    <>
      <section className="room__section" id="letter" data-quote-letter="">
        <h2 className="room__heading">{t("quotes.letter.heading")}</h2>
        <p className="field__hint">{t("quotes.letter.hint")}</p>
        {letter?.state === "uncertain" ? (
          <p className="form__error" role="status">
            {t("quotes.notice.letter_uncertain")}
          </p>
        ) : null}
        <LetterForm
          quoteId={quoteId}
          letter={letter}
          mail={mail}
          writable={writable}
          locked={locked}
          labels={{
            print: t("quotes.letter.print"),
            body: t("quotes.letter.body"),
            bodyHint: t("quotes.letter.body.hint"),
            save: t("quotes.letter.save"),
            approved: t("quotes.letter.approved"),
            dirty: t("quotes.letter.dirty"),
            approve: t("quotes.letter.approve"),
            noMail: t("quotes.letter.noMail"),
            sendHint: t("quotes.letter.sendHint"),
            channel: t("quotes.letter.channel"),
            recipient: t("quotes.letter.recipient"),
            send: t("quotes.letter.send"),
          }}
        />
        {writable && !locked ? <LetterAssistant quote={quoteId} locale={locale} /> : null}
        {closable && letter?.state === "uncertain" && letter.canClose ? (
          <div className="quote-actions">
            <form action={closeQuoteLetterSendAction}>
              <input type="hidden" name="quote" value={quoteId} />
              <input type="hidden" name="attempt" value={letter.attempt ?? ""} />
              <input type="hidden" name="outcome" value="sent" />
              <Submit label={t("quotes.letter.closeSent")} />
            </form>
            <form action={closeQuoteLetterSendAction}>
              <input type="hidden" name="quote" value={quoteId} />
              <input type="hidden" name="attempt" value={letter.attempt ?? ""} />
              <input type="hidden" name="outcome" value="approved" />
              <Submit label={t("quotes.letter.closeNotSent")} />
            </form>
          </div>
        ) : null}
      </section>
      {bound ? null : (
        <section className="room__section" id="share" data-quote-share="">
          <h2 className="room__heading">{t("quotes.share.heading")}</h2>
          <p className="field__hint">{t("quotes.share.hint")}</p>
          {/* The completion changes these texts, so the decisions wait for the last part. */}
          {(waiting ? [] : texts).map((item) => (
            <form
              key={item.hash}
              action={decideShareTextAction}
              className="form"
              data-share-text={item.hash}
            >
              <input type="hidden" name="quote" value={quoteId} />
              <input type="hidden" name="hash" value={item.hash} />
              <p className="room__text">{item.original}</p>
              {item.choice ? (
                <p className="field__hint">
                  {t(
                    item.choice === "include"
                      ? "quotes.share.choice.include"
                      : item.choice === "correct"
                        ? "quotes.share.choice.correct"
                        : "quotes.share.choice.exclude",
                  )}
                  {item.corrected ? `: ${item.corrected}` : ""}
                </p>
              ) : null}
              {writable ? (
                <>
                  <label className="field__hint">
                    <input type="radio" name="choice" value="include" required />{" "}
                    {t("quotes.share.include")}
                  </label>
                  <label className="field__hint">
                    <input type="radio" name="choice" value="correct" /> {t("quotes.share.correct")}
                  </label>
                  <label className="field__hint">
                    <input type="radio" name="choice" value="exclude" /> {t("quotes.share.exclude")}
                  </label>
                  <TextArea
                    name="corrected"
                    label={t("quotes.share.corrected")}
                    maxLength={8000}
                    required={false}
                    rows={2}
                  />
                  <Submit label={t("quotes.share.decide")} />
                </>
              ) : null}
            </form>
          ))}
          {share?.live ? (
            <p className="room__text" data-quote-share-live="">
              {t("quotes.share.live", {
                opens: String(share.opensUsed),
                max: String(share.maxOpens),
              })}
            </p>
          ) : (
            <p className="room__text">{t("quotes.share.empty")}</p>
          )}
          {waiting ? (
            <p className="form__notice" data-quote-share-waits="">
              {t("quotes.share.waits")}
            </p>
          ) : null}
          {writable && !waiting ? (
            <ShareIssueForm
              quoteId={quoteId}
              live={share?.live === true}
              stamp={texts
                .map((item) => `${item.hash}:${item.choice ?? ""}:${item.corrected ?? ""}`)
                .join("|")}
              previewLabel={t("quotes.share.preview")}
              confirmLabel={t("quotes.share.issue")}
              once={t("quotes.share.once")}
              problem={t("quotes.share.problem")}
              problems={{
                share_field: t("quotes.notice.share_field"),
                share_line: t("quotes.notice.share_line"),
                share_production: t("quotes.share.waits"),
                share_undecided: t("quotes.notice.share_undecided"),
                share_changed: t("quotes.notice.share_changed"),
                share_unprintable: t("quotes.notice.share_unprintable"),
                sales_off: t("quotes.notice.share_sales_off"),
                denied: t("quotes.notice.share_denied"),
              }}
              catalogueLabel={t("quotes.share.catalogue")}
              fieldsLabel={t("quotes.share.fields")}
              fieldName={fieldName}
            />
          ) : null}
          {writable && share?.live ? (
            <form action={revokeQuoteShareAction} className="quote-actions">
              <input type="hidden" name="quote" value={quoteId} />
              <Submit label={t("quotes.share.revoke")} />
            </form>
          ) : null}
        </section>
      )}
    </>
  );
}
