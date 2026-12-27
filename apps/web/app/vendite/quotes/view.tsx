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
import { documentBase, lineAmount, zeroLeft } from "../../../lib/quote-zero";
import { Submit } from "../../../ui/submit";
import { FlowDialog } from "../../plugins/flow-dialog";
import {
  discountQuoteAction,
  discountQuoteLineAction,
  priceQuoteLineAction,
  removeQuoteLineAction,
} from "./actions";
import { DiscountFields, OwnPriceFields, QuoteLineForm } from "./line-form";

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
                {t(
                  quote.orderCancelled
                    ? "quotes.status.orderCancelled"
                    : `quotes.status.${quote.status}`,
                )}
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
  askZero = false,
  wrong,
}: {
  t: Translate;
  quote: Quote;
  orderId?: string;
  flows?: Awaited<ReturnType<typeof import("@weft/core").lineFlows>>;
  categories?: NonNullable<QuoteDocument["tax"]>["categories"] | null;
  document: QuoteDocument;
  locale: Locale;
  kinds: readonly QuoteLineKind[];
  prices: readonly {
    value: string;
    label: string;
    vatIncluded?: boolean;
    surcharges?: readonly { group: string; name: string; bps: number }[];
  }[];
  linePrices?: QuoteLinePrices;
  /** A total of zero was refused: the discounts show the confirmation. */
  askZero?: boolean;
  /** The field to type again: `at` is the line of its form, or the document. */
  wrong?: { readonly field: string; readonly at?: string | undefined; readonly text: string };
}) {
  const problem = (field: string, at?: string) =>
    wrong?.field === field && wrong.at === at ? wrong.text : undefined;
  const { lines, tax, totals, discountBps } = document;
  const percent = (bps: number) => `${formatMinor(BigInt(bps), locale).replace(/[.,]00$/, "")}%`;
  const amount = (minor: bigint | string) =>
    `${formatMinor(BigInt(minor), locale)} ${tax?.currency}`;
  // The rounding is a line of its own and not part of the discount.
  const rounding = totals?.roundingMinor ?? 0n;
  const off = totals ? totals.grossMinor - totals.payableMinor - rounding : 0n;
  const said = (bps: number, minor?: bigint | string) => (minor ? amount(minor) : percent(bps));
  const modes = new Set(lines.flatMap(({ money }) => (money ? [money.vatIncluded] : [])));
  const zero = t("quotes.discount.zero");
  const backToZero = ({ id, money, quantity }: (typeof lines)[number]) => {
    const list = linePrices[id]?.list;
    if (!list || !money) return false;
    return lineAmount(BigInt(list), quantity, money) === zeroLeft(document, id);
  };
  const included = tax?.mode === "included_only";
  const rates = categories === null ? [] : (categories ?? tax?.categories ?? []);
  const options = [
    ...kinds.map((kind) => ({ value: kind.key, label: kindLabel(t, kind.key) })),
    ...((rates.length > 0 || (included && categories !== null)) &&
    kinds.some((kind) => kind.key === VENDITE_NOTE_KIND)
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
                      {!included && " · "}
                      {included
                        ? null
                        : line.money.vatIncluded
                          ? t("catalog.priceLists.vatIncluded")
                          : t("catalog.priceLists.vatExcluded")}{" "}
                      {line.money.rateBps !== undefined && percent(line.money.rateBps)}
                      {line.money.discountBps || line.money.discountMinor
                        ? ` · ${t("quotes.discount.label")} ${said(line.money.discountBps, line.money.discountMinor)}`
                        : null}
                      {!included && line.money.rule && line.money.rule !== tax?.rule
                        ? ` · ${t(`quotes.rule.${line.money.rule}`)}`
                        : null}
                      <br />
                      <strong>{amount(line.money.grossMinor)}</strong>
                    </div>
                  ) : null}
                  {!orderId &&
                  quote.status === "draft" &&
                  linePrices[line.id]?.currentBps !== linePrices[line.id]?.surchargeBps ? (
                    <p className="field__hint">
                      {t("quotes.custom.changed", {
                        saved: percent(linePrices[line.id]?.surchargeBps ?? 0),
                        today: percent(linePrices[line.id]?.currentBps ?? 0),
                      })}
                    </p>
                  ) : null}
                  {line.money && quote.canEdit && linePrices[line.id]?.checked ? (
                    <p className="field__hint">{t("quotes.price.checked")}</p>
                  ) : null}
                  {line.money && quote.canEdit && !orderId && !linePrices[line.id]?.checked ? (
                    <details open={problem("price", line.id) !== undefined}>
                      <summary>{t("quotes.price.change")}</summary>
                      <form className="form" action={priceQuoteLineAction}>
                        <input type="hidden" name="quote" value={quote.id} />
                        <input type="hidden" name="line" value={line.id} />
                        <input type="hidden" name="seen" value={line.money.unitMinor} />
                        <OwnPriceFields
                          label={t(line.priceId ? "quotes.price.own" : "quotes.price.free")}
                          zero={t("quotes.price.zero")}
                          total={{
                            label: zero,
                            left: zeroLeft(document, line.id)?.toString(),
                            quantity: line.quantity,
                            discountBps: line.money.discountBps,
                            discountMinor: line.money.discountMinor,
                          }}
                          asked={askZero}
                          required
                          error={problem("price", line.id)}
                        />
                        <Submit label={t("quotes.price.save")} />
                      </form>
                      {linePrices[line.id]?.list ? (
                        <form action={priceQuoteLineAction}>
                          <input type="hidden" name="quote" value={quote.id} />
                          <input type="hidden" name="line" value={line.id} />
                          <input type="hidden" name="seen" value={line.money.unitMinor} />
                          <input type="hidden" name="back" value="list" />
                          {backToZero(line) || askZero ? (
                            <label>
                              <input type="checkbox" name="zero" required={backToZero(line)} />{" "}
                              {zero}
                            </label>
                          ) : null}
                          <Submit label={t("quotes.price.back")} />
                        </form>
                      ) : null}
                    </details>
                  ) : null}
                  {line.money && line.priceId && quote.canEdit && !orderId ? (
                    <details open={problem("discount", line.id) !== undefined}>
                      <summary>{t("quotes.discount.change")}</summary>
                      <form className="form" action={discountQuoteLineAction}>
                        <input type="hidden" name="quote" value={quote.id} />
                        <input type="hidden" name="line" value={line.id} />
                        <input type="hidden" name="seenBps" value={line.money.discountBps} />
                        <input
                          type="hidden"
                          name="seenMinor"
                          value={line.money.discountMinor ?? ""}
                        />
                        <DiscountFields
                          key={`${line.money.discountBps}/${line.money.discountMinor}`}
                          label={t("quotes.discount.ofLine")}
                          unit={t("quotes.discount.unit")}
                          currency={tax?.currency ?? ""}
                          zero={zero}
                          bps={line.money.discountBps}
                          minor={line.money.discountMinor}
                          base={String(BigInt(line.money.unitMinor) * BigInt(line.quantity))}
                          left={zeroLeft(document, line.id)?.toString()}
                          asked={askZero}
                          error={problem("discount", line.id)}
                        />
                        <Submit label={t("quotes.discount.save")} />
                      </form>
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
          {totals.netMinor !== undefined && totals.vatMinor !== undefined && (
            <p className="room__text">
              {t("catalog.net")} {amount(totals.netMinor)} · {t("catalog.vat")}{" "}
              {amount(totals.vatMinor)}
            </p>
          )}
          {included ? (
            <p className="room__text">
              {t("catalog.tax.included")}
              {discountBps || document.discountMinor
                ? ` · ${t("quotes.discount.label")} ${said(discountBps, document.discountMinor)}`
                : null}
            </p>
          ) : (
            <p className="room__text">
              {t(`quotes.rule.${tax.rule}`)}
              {tax.rule !== "none" ? ` · ${said(discountBps, document.discountMinor)}` : null}
            </p>
          )}
          {totals.discountedRates?.map((group) => (
            <p className="room__text" key={group.rateBps}>
              <strong>{percent(group.rateBps)}</strong> · {t("catalog.net")}{" "}
              {amount(group.netMinor)} · {t("catalog.vat")} {amount(group.vatMinor)} ·{" "}
              {t("quotes.total")} {amount(group.grossMinor)}
            </p>
          ))}
          {totals.discountedRates?.length && (discountBps > 0 || off > 0n) ? (
            <p className="room__text">
              {t("quotes.gross")} {amount(totals.grossMinor)} · {t("quotes.discount.label")}{" "}
              {amount(off)}
            </p>
          ) : null}
          {rounding ? (
            <p className="room__text" data-quote-rounding="">
              {t("quotes.rounding")} {amount(-rounding)}
            </p>
          ) : null}
          {document.roundingRemoved && (quote.canEdit || orderId) ? (
            <p className="form__notice" role="status">
              {t(orderId ? "orders.rounding.removed" : "quotes.rounding.removed")}
            </p>
          ) : null}
          {document.discountRemoved && quote.canEdit && !orderId ? (
            <p className="form__notice" role="status">
              {t("quotes.discount.removed")}
              {tax.rule === "none" ? null : ` ${t("quotes.discount.removed.close")}`}
            </p>
          ) : null}
          {quote.canEdit && !orderId && tax.rule === "none" ? (
            <p className="field__hint">{t("quotes.discount.none")}</p>
          ) : null}
          {quote.canEdit && !orderId && tax.rule !== "none" && modes.size > 0 ? (
            <details
              open={(problem("discount", "document") ?? problem("pay", "document")) !== undefined}
            >
              <summary>{t("quotes.discount.document.change")}</summary>
              <form className="form" action={discountQuoteAction}>
                <input type="hidden" name="quote" value={quote.id} />
                <input type="hidden" name="seenMinor" value={String(totals.payableMinor)} />
                {!included && tax.rule === "before_tax" ? (
                  <p className="field__hint">
                    {t(
                      modes.size > 1
                        ? "quotes.discount.mixed"
                        : modes.has(true)
                          ? "quotes.discount.included"
                          : "quotes.discount.excluded",
                    )}
                  </p>
                ) : null}
                <DiscountFields
                  key={`${discountBps}/${document.discountMinor}/${rounding}`}
                  label={t("quotes.discount.ofDocument")}
                  unit={t("quotes.discount.unit")}
                  currency={tax.currency}
                  zero={zero}
                  bps={discountBps}
                  minor={document.discountMinor?.toString()}
                  base={String(documentBase(document))}
                  left={totals.payableMinor > 0n ? "0" : undefined}
                  round={{
                    label: t("quotes.rounding.to"),
                    hint: t("quotes.rounding.hint"),
                    value: rounding ? String(totals.payableMinor) : "",
                  }}
                  asked={askZero}
                  error={problem("discount", "document")}
                  payError={problem("pay", "document")}
                />
                <Submit label={t("quotes.discount.save")} />
              </form>
            </details>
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
          currency={tax?.currency ?? ""}
          options={options}
          prices={prices.map((price) => ({
            ...price,
            groups:
              price.surcharges?.map((s) => ({
                value: s.group,
                label: `${s.name} · +${percent(s.bps)}`,
              })) ?? [],
          }))}
          textKinds={kinds.filter((kind) => kind.itemRef === "text").map((kind) => kind.key)}
          errors={{
            price: problem("price"),
            discount: problem("discount"),
            line: problem("line"),
          }}
          labels={{
            kind: t("quotes.line.kind"),
            kindKey: t("quotes.line.kindKey"),
            custom: t("quotes.custom.toggle"),
            size: t("quotes.custom.size"),
            group: t("quotes.custom.group"),
            price: t("quotes.line.price"),
            category: t("quotes.category"),
            discount: t("quotes.discount.ofLine"),
            unit: t("quotes.discount.unit"),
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
