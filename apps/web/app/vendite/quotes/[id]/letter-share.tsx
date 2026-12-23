// SPDX-License-Identifier: AGPL-3.0-only
import type { QuoteLetter, QuoteShareView, ShareFreeText } from "@weft/core";
import type { Translate } from "../../../../i18n/translate";
import { Icon } from "../../../../ui/icon";
import { TextArea } from "../../../../ui/input";
import { Submit } from "../../../../ui/submit";
import {
  approveQuoteLetterAction,
  decideShareTextAction,
  prepareQuoteLetterAction,
  revokeQuoteShareAction,
  saveQuoteLetterAction,
  sendQuoteLetterAction,
} from "../letter-actions";
import { ShareIssueForm } from "./share-issue";

export function QuoteLetterShare({
  t,
  quoteId,
  letter,
  share,
  texts,
  writable,
}: {
  t: Translate;
  quoteId: string;
  letter: QuoteLetter | null;
  share: QuoteShareView | null;
  texts: readonly ShareFreeText[];
  writable: boolean;
}) {
  const locked =
    letter?.sent === true || letter?.state === "sending" || letter?.state === "uncertain";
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
        {locked ? (
          <p className="room__text" data-quote-letter-body="">
            {letter?.body}
          </p>
        ) : (
          <form action={saveQuoteLetterAction} className="form">
            <input type="hidden" name="quote" value={quoteId} />
            <TextArea
              name="body"
              label={t("quotes.letter.body")}
              hint={t("quotes.letter.body.hint")}
              maxLength={8000}
              defaultValue={letter?.body ?? ""}
              required
              disabled={!writable}
              rows={8}
            />
            {writable ? <Submit label={t("quotes.letter.save")} /> : null}
          </form>
        )}
        {writable && !locked ? (
          <form action={prepareQuoteLetterAction} className="quote-actions">
            <input type="hidden" name="quote" value={quoteId} />
            <Submit label={t("quotes.letter.prepare")} />
          </form>
        ) : null}
        {writable && letter && letter.body.length > 0 && !letter.approved && !locked ? (
          <form action={approveQuoteLetterAction} className="quote-actions">
            <input type="hidden" name="quote" value={quoteId} />
            <Submit label={t("quotes.letter.approve")} primary />
          </form>
        ) : null}
        {letter?.approved ? (
          <form method="post" action="/vendite/quotes/letter">
            <input type="hidden" name="quote" value={quoteId} />
            <button type="submit" className="button">
              <Icon name="file" size={15} />
              {t("quotes.letter.print")}
            </button>
          </form>
        ) : null}
        {writable && letter?.approved && letter.state === "approved" ? (
          <form action={sendQuoteLetterAction} className="quote-actions">
            <input type="hidden" name="quote" value={quoteId} />
            <Submit label={t("quotes.letter.send")} primary />
          </form>
        ) : null}
      </section>
      <section className="room__section" id="share" data-quote-share="">
        <h2 className="room__heading">{t("quotes.share.heading")}</h2>
        <p className="field__hint">{t("quotes.share.hint")}</p>
        {texts.map((item) => (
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
        {writable ? (
          <ShareIssueForm
            quoteId={quoteId}
            live={share?.live === true}
            label={t("quotes.share.issue")}
            once={t("quotes.share.once")}
            problem={t("quotes.share.problem")}
          />
        ) : null}
        {writable && share?.live ? (
          <form action={revokeQuoteShareAction} className="quote-actions">
            <input type="hidden" name="quote" value={quoteId} />
            <Submit label={t("quotes.share.revoke")} />
          </form>
        ) : null}
      </section>
    </>
  );
}
