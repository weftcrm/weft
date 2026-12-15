// SPDX-License-Identifier: AGPL-3.0-only
import type { Deal, Quote } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { createQuoteAction } from "./actions";

const CODES = ["created", "added", "removed", "invalid", "denied", "unavailable"] as const;

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Quotes of one contact. No data-rows: hidden panels must not take J and K. */
export function ContactQuotes({
  t,
  contactId,
  quotes,
  deals,
  canCreate,
  notice,
}: {
  t: Translate;
  contactId: string;
  quotes: readonly Quote[];
  deals: readonly Deal[];
  canCreate: boolean;
  notice: string | string[] | undefined;
}) {
  const code = CODES.find((item) => item === one(notice));
  const bad = code === "invalid" || code === "denied" || code === "unavailable";
  return (
    <section className="room__section" id="quotes" tabIndex={-1}>
      <h2 className="room__heading">{t("contacts.quotes")}</h2>
      {code ? (
        <p className={bad ? "form__error" : "form__notice"} role="status">
          {t(`quotes.notice.${code}`)}
        </p>
      ) : null}
      {quotes.length === 0 ? <p className="room__text">{t("quotes.empty")}</p> : null}
      <ul className="deal-list">
        {quotes.map((quote) => (
          <li key={quote.id}>
            <a href={`/vendite/quotes/${quote.id}`}>{quote.title}</a>
          </li>
        ))}
      </ul>
      <p className="room__text">
        <a href={`/vendite/quotes?view=contact&contact=${contactId}`}>{t("quotes.open")}</a>
      </p>
      {canCreate ? (
        <form className="form" action={createQuoteAction} data-quick-submit="">
          <input type="hidden" name="from" value="contact" />
          <input type="hidden" name="contact" value={contactId} />
          <Input name="title" label={t("quotes.titleField")} autoComplete="off" maxLength={80} />
          {deals.length > 0 ? (
            <Select
              name="deal"
              label={t("quotes.deal.field")}
              options={[
                { value: "", label: t("quotes.deal.none") },
                ...deals.map((deal) => ({ value: deal.id, label: deal.title })),
              ]}
              required={false}
            />
          ) : null}
          <Submit label={t("quotes.create")} primary />
        </form>
      ) : null}
    </section>
  );
}
