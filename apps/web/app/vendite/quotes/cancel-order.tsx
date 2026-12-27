// SPDX-License-Identifier: AGPL-3.0-only
import { AFTER_SALES, type CancelledOrder, type OrderCancellation } from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { formatMinor } from "../../../lib/money";
import { KeptDetails, KeptForm, KeptInput } from "../../../ui/kept-forms";
import { Submit } from "../../../ui/submit";
import { cancelOrderAction } from "./actions";

const amount = (locale: Locale, minor: string, currency: string | null) =>
  `${formatMinor(BigInt(minor), locale)} ${currency ?? ""}`.trim();

/** On a cancelled order: who, when and why, and what a person has still to do. */
export function OrderCancelled({
  t,
  locale,
  cancelled,
  net,
  currency,
}: {
  t: Translate;
  locale: Locale;
  cancelled: CancelledOrder;
  /** What was received and not given back, or null for a person who cannot read the payments. */
  net: string | null;
  currency: string | null;
}) {
  const date = new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-GB", {
    dateStyle: "long",
    timeStyle: "short",
  }).format(new Date(cancelled.at));
  return (
    <section className="room__section" data-order-cancelled="">
      <h2 className="room__heading">{t("quotes.status.orderCancelled")}</h2>
      <p className="room__text">
        {t("orders.cancelled.by", { name: cancelled.by ?? t("contacts.hidden"), date })}
      </p>
      <p className="room__text">
        {t("orders.cancel.reason")}: <bdi>{cancelled.reason}</bdi>
      </p>
      {net !== null && BigInt(net) > 0n ? (
        <p className="form__notice" data-order-refund="">
          <strong>{t("orders.refund", { amount: amount(locale, net, currency) })}</strong>{" "}
          <a href="#payments">{t("orders.refund.record")}</a>
        </p>
      ) : null}
      {cancelled.suppliers.length > 0 ? (
        <p className="form__notice" data-order-suppliers="">
          {t("orders.cancel.suppliers", { names: cancelled.suppliers.join(", ") })}
        </p>
      ) : null}
    </section>
  );
}

/** What the cancellation does, and the one confirmation with its reason. */
export function CancelOrder({
  t,
  locale,
  quote,
  asked,
  number,
}: {
  t: Translate;
  locale: Locale;
  quote: string;
  asked: OrderCancellation;
  number?: string;
}) {
  if (asked.delivered)
    return (
      <section className="room__section" id="cancel-order" data-order-delivered="">
        <h2 className="room__heading">{t("orders.cancel")}</h2>
        <p className="room__text">
          {t("orders.cancel.delivered")}{" "}
          {asked.case ? (
            <a href={`/plugins/${AFTER_SALES}?focus=${asked.case}&closed=1#case-${asked.case}`}>
              {t("orders.cancel.case")}
            </a>
          ) : null}
        </p>
      </section>
    );
  return (
    <section className="room__section" id="cancel-order">
      <KeptDetails action={cancelOrderAction}>
        <summary>{t("orders.cancel")}</summary>
        <ul data-order-cancel="">
          <li>{t("orders.cancel.keeps")}</li>
          <li>{t("orders.cancel.stops")}</li>
          {asked.deliveries > 0 ? (
            <li>{t("orders.cancel.deliveries", { n: String(asked.deliveries) })}</li>
          ) : null}
          {asked.visits > 0 ? (
            <li>{t("orders.cancel.visits", { n: String(asked.visits) })}</li>
          ) : null}
          {asked.unknown ? <li>{t("payment.unknown")}</li> : null}
          {BigInt(asked.net) > 0n ? (
            <li>
              <strong>
                {t("orders.refund", { amount: amount(locale, asked.net, asked.currency) })}
              </strong>{" "}
              {t("orders.cancel.money")}
            </li>
          ) : null}
          {asked.suppliers.length > 0 ? (
            <li>
              <strong>{t("orders.cancel.suppliers", { names: asked.suppliers.join(", ") })}</strong>
            </li>
          ) : null}
          <li>{t("orders.cancel.silent")}</li>
          <li>{t("orders.cancel.final")}</li>
        </ul>
        <KeptForm
          className="form"
          texts={{
            changed: t("quotes.notice.order_cancel_changed"),
            reason: t("quotes.notice.order_cancel_reason"),
            unseen: `${t("orders.cancel.reason")}: ${t("field.unseen")}`,
            confirm: t("quotes.notice.order_cancel_confirm"),
            denied: t("quotes.notice.order_denied"),
            sales_off: t("quotes.notice.order_sales_off"),
            failed: t("quotes.notice.order_unavailable"),
          }}
        >
          <input type="hidden" name="quote" value={quote} />
          <input type="hidden" name="order" value={asked.order} />
          {asked.historical ? <input type="hidden" name="history" value={number} /> : null}
          <input type="hidden" name="seen" value={asked.seen} />
          <KeptInput
            name="reason"
            label={t("orders.cancel.reason")}
            hint={t("orders.cancel.reason.hint")}
            autoComplete="off"
            maxLength={500}
          />
          <label>
            <input type="checkbox" name="confirmed" required /> {t("orders.cancel.confirm")}
          </label>
          <Submit label={t("orders.cancel")} />
        </KeptForm>
      </KeptDetails>
    </section>
  );
}
