// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { instalments, type PaymentView, paymentBalance } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { formatMinor } from "../../../lib/money";
import { Submit } from "../../../ui/submit";
import { paymentAction } from "./actions";

export function Payments({
  view,
  item,
  order,
  t,
  locale,
  writable,
  saved,
}: {
  view: PaymentView | null;
  item: string;
  order?: string;
  t: Translate;
  locale: string;
  writable: boolean;
  saved?: boolean;
}) {
  if (!view) return null;
  const { latest, accounts, events, currency } = view;
  const money = (n: bigint) => formatMinor(n, locale) + " " + (currency ?? "");
  const net = BigInt(view.net);
  const balance = view.total === null ? null : paymentBalance(BigInt(view.total), net);
  const active = accounts.filter((a) => a.active);
  const editable = writable && view.editable && latest === (order ?? item);
  const selection = (
    <label className="field">
      {t("payment.bank")}
      <select className="field__input" name="account">
        <option value="">—</option>
        {active.map((a) => (
          <option key={a.id} value={a.id}>
            {a.details}
          </option>
        ))}
      </select>
    </label>
  );
  function fields(operation: "account" | "archive" | "plan" | "movement") {
    return (
      <>
        <input type="hidden" name="quote" value={item} />
        <input type="hidden" name="revision" value={latest} />
        <input type="hidden" name="request" value={randomUUID()} />
        {order ? <input type="hidden" name="order" value={order} /> : null}
        {operation !== "movement" ? (
          <input type="hidden" name="operation" value={operation} />
        ) : null}
        <label>
          <input type="checkbox" name="confirmed" required /> {t("payment.confirm")}
        </label>
      </>
    );
  }
  return (
    <section className="room__section" id="payments">
      <h2 className="room__heading">
        {t("payment.heading")} · {view.number}
      </h2>
      {saved ? (
        <p className="form__notice" role="status">
          {t("payment.saved")}
        </p>
      ) : null}
      <p>
        {t("payment.net")} {money(net)} ·{" "}
        {balance ? (
          balance.credit > 0n ? (
            <strong>
              {t("payment.credit")} {money(balance.credit)}
            </strong>
          ) : (
            <strong>
              {t("payment.due")} {money(balance.due)}
            </strong>
          )
        ) : (
          "—"
        )}
      </p>
      <ol>
        {events.map((e) => {
          const plan =
            e.kind === "plan" && e.count ? instalments(BigInt(e.amount), Number(e.count)) : null;
          const bank = accounts.find((a) => a.id === e.account);
          return (
            <li key={e.id} style={{ overflowWrap: "anywhere" }}>
              {new Date(e.date).toLocaleDateString(locale)} · {t(`payment.${e.kind}`)}{" "}
              {money(BigInt(e.amount))} {bank?.details}
              {plan && e.count ? (
                <p>
                  {e.count - 1} × {money(plan.part)} · {t("payment.last")} {money(plan.last)}
                </p>
              ) : null}
              <small>
                {" "}
                · {t("payment.revision")} {e.number} ·{" "}
                {t("quotes.revision.label", { n: String(e.revisionNumber) })}{" "}
                {e.author ? ` · ${e.author}` : null}
              </small>
            </li>
          );
        })}
      </ol>
      {editable && balance && (balance.due > 0n || net > 0n) ? (
        <>
          <form className="form" action={paymentAction} data-movement="">
            <label className="field">
              {t("payment.operation")}
              <select name="operation" className="field__input">
                {balance.due > 0n ? <option value="receipt">{t("payment.receipt")}</option> : null}
                {net > 0n ? <option value="reversal">{t("payment.reversal")}</option> : null}
              </select>
            </label>
            <label className="field">
              {t("payment.amount")} ({currency})
              <input required className="field__input" name="amount" inputMode="decimal" />
            </label>
            {active.length ? selection : null}
            {fields("movement")}
            <Submit label={t("payment.record")} />
          </form>
          {balance.due > 0n ? (
            <form action={paymentAction} className="form">
              <label className="field">
                {t("payment.count")}
                <input
                  className="field__input"
                  type="number"
                  name="count"
                  required
                  min={1}
                  max={999}
                />
              </label>
              {fields("plan")}
              <Submit label={t("payment.plan")} />
            </form>
          ) : null}
        </>
      ) : null}
      {active.length ? (
        <form method="post" action="/vendite/quotes/print" className="form" data-bank-copy="">
          <input type="hidden" name="payment" value={item} />
          <label className="field">
            {t("payment.bank")}
            <select required className="field__input" name="account">
              {active.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.details}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="button">
            {t("payment.print")}
          </button>
        </form>
      ) : null}
      {view.owner && writable ? (
        <details>
          <summary>{t("payment.accounts")}</summary>
          <form action={paymentAction} className="form">
            <label className="field">
              {t("payment.details")}
              <input name="details" className="field__input" required maxLength={200} />
            </label>
            {fields("account")}
            <Submit label={t("payment.add")} />
          </form>
          {active.map((a) => (
            <form key={a.id} action={paymentAction} className="form">
              <span style={{ overflowWrap: "anywhere" }}>{a.details}</span>
              <input type="hidden" name="account" value={a.id} />
              {fields("archive")}
              <Submit label={t("payment.archive")} />
            </form>
          ))}
        </details>
      ) : null}
    </section>
  );
}
