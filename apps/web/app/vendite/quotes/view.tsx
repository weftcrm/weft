// SPDX-License-Identifier: AGPL-3.0-only
import { type Quote, type QuoteLine, type QuoteLineKind, VENDITE_PRODUCT_KIND } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { addQuoteLineAction, removeQuoteLineAction } from "./actions";

function kindLabel(t: Translate, key: string): string {
  return key === VENDITE_PRODUCT_KIND ? t("quotes.kind.product") : key;
}

export function QuoteTable({
  t,
  locale,
  quotes,
}: {
  t: Translate;
  locale: string;
  quotes: readonly Quote[];
}) {
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  return (
    <div className="contacts-table">
      <table className="contacts-table__grid" data-rows="">
        <thead>
          <tr>
            <th>{t("quotes.column.title")}</th>
            <th>{t("quotes.column.contact")}</th>
            <th>{t("quotes.column.when")}</th>
          </tr>
        </thead>
        <tbody>
          {quotes.map((quote) => (
            <tr
              key={quote.id}
              className="list__item"
              data-row=""
              data-quote={quote.id}
              tabIndex={-1}
            >
              <td>
                <a className="list__title" href={`/vendite/quotes/${quote.id}`}>
                  {quote.title}
                </a>
              </td>
              <td>
                <a href={`/contacts/${quote.contactId}`}>{quote.contactName}</a>
              </td>
              <td>
                {when.format(new Date(quote.createdAt))}
                {" · "}
                {t("quotes.status.draft")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function QuoteLines({
  t,
  quote,
  lines,
  kinds,
  prices,
}: {
  t: Translate;
  quote: Quote;
  lines: readonly QuoteLine[];
  kinds: readonly QuoteLineKind[];
  prices: readonly { value: string; label: string }[];
}) {
  const options = [
    ...kinds.map((kind) => ({ value: kind.key, label: kindLabel(t, kind.key) })),
    { value: "text", label: t("quotes.kind.text") },
  ];
  return (
    <>
      {lines.length === 0 ? <p className="room__text">{t("quotes.line.empty")}</p> : null}
      <div className="contacts-table">
        <table className="contacts-table__grid" data-rows="">
          <thead>
            <tr>
              <th>{t("quotes.column.text")}</th>
              <th>{t("quotes.column.quantity")}</th>
              <th>{t("quotes.column.kind")}</th>
              <th>
                <span className="visually-hidden">{t("quotes.line.remove")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr
                key={line.id}
                className="list__item"
                data-row=""
                data-line={line.id}
                tabIndex={-1}
              >
                <td>{line.text}</td>
                <td>{line.quantity}</td>
                <td>
                  {line.known ? kindLabel(t, line.kind) : t("quotes.line.asText")}
                  {line.known ? null : ` · ${line.kind}`}
                </td>
                <td>
                  {quote.canEdit ? (
                    <form action={removeQuoteLineAction}>
                      <input type="hidden" name="quote" value={quote.id} />
                      <input type="hidden" name="line" value={line.id} />
                      <Submit label={t("quotes.line.remove")} />
                    </form>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {quote.canEdit ? (
        <form className="form" action={addQuoteLineAction} data-quick-submit="">
          <input type="hidden" name="quote" value={quote.id} />
          <Select name="kind" label={t("quotes.line.kind")} options={options} />
          <Input
            name="kindKey"
            label={t("quotes.line.kindKey")}
            autoComplete="off"
            maxLength={80}
            required={false}
          />
          {prices.length > 0 ? (
            <Select name="price" label={t("quotes.line.price")} options={prices} required={false} />
          ) : null}
          <Input name="body" label={t("quotes.line.text")} autoComplete="off" maxLength={500} />
          <Input
            name="quantity"
            label={t("quotes.line.quantity")}
            type="number"
            autoComplete="off"
            inputMode="numeric"
            min={1}
            max={9999}
            defaultValue="1"
          />
          <Submit label={t("quotes.line.add")} primary />
        </form>
      ) : null}
    </>
  );
}
