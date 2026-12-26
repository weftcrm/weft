// SPDX-License-Identifier: AGPL-3.0-only
import type { Deal, Quote, QuoteRule } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { createQuoteAction } from "./actions";
import { currentRevisions, quoteLabel } from "./view";

const CODES = [
  "created",
  "added",
  "removed",
  "invalid",
  "invisible_title",
  "invisible_discount",
  "denied",
  "sales_off",
  "tax_required",
  "number_taken",
  "unavailable",
] as const;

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
  rule,
  includedOnly = false,
  writable,
  notice,
}: {
  t: Translate;
  contactId: string;
  quotes: readonly Quote[];
  deals: readonly Deal[];
  canCreate: boolean;
  rule: QuoteRule | null;
  includedOnly?: boolean;
  /** False while Sales is off: the quotes stay listed and nothing changes them. */
  writable: boolean;
  notice: string | string[] | undefined;
}) {
  const code = CODES.find((item) => item === one(notice));
  const bad =
    code === "tax_required" ||
    code === "number_taken" ||
    code === "invalid" ||
    code?.startsWith("invisible_") ||
    code === "denied" ||
    code === "sales_off" ||
    code === "unavailable";
  return (
    <section className="room__section" id="quotes" tabIndex={-1}>
      <h2 className="room__heading">{t("contacts.quotes")}</h2>
      {code ? (
        <p className={bad ? "form__error" : "form__notice"} role="status">
          {t(`quotes.notice.${code}`)}
        </p>
      ) : null}
      {writable ? null : (
        <p className="form__notice" data-quotes="read-only">
          {t("quotes.readOnly")}
        </p>
      )}
      {quotes.length === 0 ? <p className="room__text">{t("quotes.empty")}</p> : null}
      <ul className="deal-list">
        {currentRevisions(quotes).map((quote) => (
          <li key={quote.id}>
            <a href={`/vendite/quotes/${quote.id}`}>
              {quote.number ? <span className="quote-number">{quoteLabel(t, quote)} </span> : null}
              {quote.title}
            </a>
            {quote.status === "cancelled" || quote.status === "accepted"
              ? ` · ${t(quote.orderCancelled ? "quotes.status.orderCancelled" : `quotes.status.${quote.status}`)}`
              : null}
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
          <Input
            name="title"
            label={t("quotes.titleField")}
            error={code === "invisible_title" ? t("field.unseen") : undefined}
            autoComplete="off"
            maxLength={80}
          />
          <DocumentDiscount
            t={t}
            rule={rule}
            includedOnly={includedOnly}
            error={code === "invisible_discount" ? t("field.unseen") : undefined}
          />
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

export function DocumentDiscount({
  t,
  rule,
  includedOnly = false,
  error,
}: {
  t: Translate;
  rule: QuoteRule | null;
  includedOnly?: boolean;
  error?: string | undefined;
}) {
  if (!rule || rule === "none") return null;
  return (
    <Input
      name="discount"
      label={t("quotes.discount.document")}
      hint={t(
        includedOnly
          ? rule === "before_tax"
            ? "catalog.tax.includedRule"
            : "catalog.tax.totalRule"
          : `quotes.rule.${rule}`,
      )}
      error={error}
      autoComplete="off"
      inputMode="decimal"
      maxLength={6}
      required={false}
      placeholder="0"
    />
  );
}
