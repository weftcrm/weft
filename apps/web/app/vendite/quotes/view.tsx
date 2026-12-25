// SPDX-License-Identifier: AGPL-3.0-only
import {
  type Quote,
  type QuoteDocument,
  type QuoteLineKind,
  type QuoteLinePrices,
  VENDITE_NOTE_KIND,
  VENDITE_PRODUCT_KIND,
} from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { formatMinor } from "../../../lib/money";
import { quoteLabel } from "../../../lib/quote-label";
import { Submit } from "../../../ui/submit";
import { FlowDialog } from "../../plugins/flow-dialog";
import { priceQuoteLineAction, removeQuoteLineAction } from "./actions";
import { OwnPriceFields, QuoteLineForm } from "./line-form";

export { quoteLabel };

function kindLabel(t: Translate, key: string): string {
  if (key === VENDITE_PRODUCT_KIND) return t("quotes.kind.product");
  if (key === VENDITE_NOTE_KIND) return t("quotes.kind.note");
  return key;
}

/** A list shows each quote once: a superseded revision is read from its quote. */
export function currentRevisions(quotes: readonly Quote[]): readonly Quote[] {
  return quotes.filter((quote) => quote.status !== "superseded");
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
            <th>{t("quotes.column.number")}</th>
            <th>{t("quotes.column.title")}</th>
            <th>{t("quotes.column.contact")}</th>
            <th>{t("quotes.column.when")}</th>
          </tr>
        </thead>
        <tbody>
          {currentRevisions(quotes).map((quote) => (
            <tr
              key={quote.id}
              className="list__item"
              data-row=""
              data-quote={quote.id}
              tabIndex={-1}
            >
              <td className="quote-number">{quoteLabel(t, quote)}</td>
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
                {t(`quotes.status.${quote.status}`)}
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
  orderId,
  flows = [],
  categories,
  document,
  locale,
  kinds,
  prices,
  linePrices = {},
}: {
  t: Translate;
  quote: Quote;
  orderId?: string;
  flows?: Awaited<ReturnType<typeof import("@weft/core").lineFlows>>;
  categories?: NonNullable<QuoteDocument["tax"]>["categories"];
  document: QuoteDocument;
  locale: Locale;
  kinds: readonly QuoteLineKind[];
  prices: readonly { value: string; label: string; vatIncluded?: boolean }[];
  linePrices?: QuoteLinePrices;
}) {
  const { lines, tax, totals, discountBps } = document;
  const percent = (bps: number) => `${formatMinor(BigInt(bps), locale).replace(/[.,]00$/, "")}%`;
  const amount = (minor: bigint | string) =>
    `${formatMinor(BigInt(minor), locale)} ${tax?.currency}`;
  const rates = categories ?? tax?.categories ?? [];
  const options = [
    ...kinds.map((kind) => ({ value: kind.key, label: kindLabel(t, kind.key) })),
    ...(rates.length > 0 && kinds.some((kind) => kind.key === VENDITE_NOTE_KIND)
      ? [{ value: "free", label: t("quotes.kind.free") }]
      : []),
    { value: "text", label: t("quotes.kind.text") },
  ];
  return (
    <>
      {lines.length === 0 ? <p className="room__text">{t("quotes.line.empty")}</p> : null}
      <div className="contacts-table">
        <table className="contacts-table__grid" data-rows="">
          <thead>
            <tr>
              <th className="quote-description">{t("quotes.column.text")}</th>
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
                <td>
                  <bdi>{line.text}</bdi>
                  {flows
                    .filter((f) => !f.lineKind || f.lineKind === line.kind)
                    .map((f) => (
                      <div key={f.pluginId + f.lineKind}>
                        <FlowDialog
                          pluginId={f.pluginId}
                          content={f.content}
                          locale={locale}
                          generation={f.generation}
                          target={{
                            slot: "sales.quote.line",
                            quote: quote.id,
                            revision: quote.revision,
                            line: line.id,
                            lineKind: f.lineKind,
                          }}
                        />
                      </div>
                    ))}
                  {line.money ? (
                    <div className="quote-price">
                      {linePrices[line.id]?.list
                        ? `${t("quotes.price.list", { amount: amount(linePrices[line.id]?.list ?? 0n) })} · `
                        : null}
                      {linePrices[line.id]?.own
                        ? t("quotes.price.customer", { amount: amount(line.money.unitMinor) })
                        : amount(line.money.unitMinor)}{" "}
                      ·{" "}
                      {line.money.vatIncluded
                        ? t("catalog.priceLists.vatIncluded")
                        : t("catalog.priceLists.vatExcluded")}{" "}
                      {percent(line.money.rateBps)}
                      {line.money.discountBps
                        ? ` · ${t("quotes.discount.label")} ${percent(line.money.discountBps)}`
                        : null}
                      {line.money.rule && line.money.rule !== tax?.rule
                        ? ` · ${t(`quotes.rule.${line.money.rule}`)}`
                        : null}
                      <br />
                      <strong>{amount(line.money.grossMinor)}</strong>
                    </div>
                  ) : null}
                  {line.money && quote.canEdit && linePrices[line.id]?.checked ? (
                    <p className="field__hint">{t("quotes.price.checked")}</p>
                  ) : null}
                  {line.money && quote.canEdit && !orderId && !linePrices[line.id]?.checked ? (
                    <details>
                      <summary>{t("quotes.price.change")}</summary>
                      <form className="form" action={priceQuoteLineAction}>
                        <input type="hidden" name="quote" value={quote.id} />
                        <input type="hidden" name="line" value={line.id} />
                        <input type="hidden" name="seen" value={line.money.unitMinor} />
                        <OwnPriceFields
                          label={t(line.priceId ? "quotes.price.own" : "quotes.price.free")}
                          zero={t("quotes.price.zero")}
                          required
                        />
                        <Submit label={t("quotes.price.save")} />
                      </form>
                      {linePrices[line.id]?.list ? (
                        <form action={priceQuoteLineAction}>
                          <input type="hidden" name="quote" value={quote.id} />
                          <input type="hidden" name="line" value={line.id} />
                          <input type="hidden" name="seen" value={line.money.unitMinor} />
                          <input type="hidden" name="back" value="list" />
                          <Submit label={t("quotes.price.back")} />
                        </form>
                      ) : null}
                    </details>
                  ) : null}
                </td>
                <td>
                  <span className="quote-quantity">{t("quotes.column.quantity")} </span>
                  {line.quantity}
                </td>
                <td>
                  {line.money && !line.priceId
                    ? t("quotes.kind.free")
                    : line.known
                      ? kindLabel(t, line.kind)
                      : t("quotes.line.asText")}
                  {line.known ? null : ` · ${line.kind}`}
                </td>
                <td>
                  {quote.canEdit ? (
                    <form action={removeQuoteLineAction}>
                      <input type="hidden" name="quote" value={quote.id} />
                      <input type="hidden" name="line" value={line.id} />
                      {orderId ? <input type="hidden" name="order" value={orderId} /> : null}
                      <Submit label={t(orderId ? "orders.remove" : "quotes.line.remove")} />
                    </form>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {tax && totals ? (
        <section className="room__section" data-quote-totals="">
          <h2 className="room__heading">
            {t("quotes.total")} · {amount(totals.payableMinor)}
          </h2>
          <p className="room__text">
            {t("catalog.net")} {amount(totals.netMinor)} · {t("catalog.vat")}{" "}
            {amount(totals.vatMinor)}
          </p>
          <p className="room__text">
            {t(`quotes.rule.${tax.rule}`)}
            {tax.rule !== "none" ? ` · ${percent(discountBps)}` : null}
          </p>
          {totals.discountedRates?.map((group) => (
            <p className="room__text" key={group.rateBps}>
              <strong>{percent(group.rateBps)}</strong> · {t("catalog.net")}{" "}
              {amount(group.netMinor)} · {t("catalog.vat")} {amount(group.vatMinor)} ·{" "}
              {t("quotes.total")} {amount(group.grossMinor)}
            </p>
          ))}
          {totals.discountedRates && discountBps > 0 ? (
            <p className="room__text">
              {t("quotes.gross")} {amount(totals.grossMinor)} · {t("quotes.discount.label")}{" "}
              {amount(totals.grossMinor - totals.payableMinor)}
            </p>
          ) : null}
        </section>
      ) : (
        <p className="room__text">{t("quotes.legacy")}</p>
      )}
      {quote.canEdit ? (
        <QuoteLineForm
          categories={rates.map((c) => ({
            value: c.id,
            label: `${c.label[locale]} · ${percent(c.rate_bps)}`,
          }))}
          taxIncluded={
            // As the price list of the quote has it, so that nobody has to think of it.
            // Before the first line, "included" unless every list is without tax.
            lines.findLast((line) => line.money && line.priceId)?.money?.vatIncluded ??
            (prices.length === 0 || prices.some((price) => price.vatIncluded !== false))
          }
          orderId={orderId}
          quoteId={quote.id}
          options={options}
          prices={prices}
          textKinds={kinds.filter((kind) => kind.itemRef === "text").map((kind) => kind.key)}
          labels={{
            kind: t("quotes.line.kind"),
            kindKey: t("quotes.line.kindKey"),
            price: t("quotes.line.price"),
            category: t("quotes.category"),
            discount: t("quotes.discount.line"),
            own: t("quotes.price.own"),
            ownHint: t("quotes.price.own.hint"),
            free: t("quotes.price.free"),
            tax: t("quotes.price.tax"),
            included: t("catalog.priceLists.vatIncluded"),
            excluded: t("catalog.priceLists.vatExcluded"),
            zero: t("quotes.price.zero"),
            text: t("quotes.line.text"),
            quantity: t("quotes.line.quantity"),
            add: t(orderId ? "orders.add" : "quotes.line.add"),
          }}
        />
      ) : null}
    </>
  );
}
