// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import {
  documentName,
  instalments,
  PAYMENT_MEANS,
  type PaymentView,
  paymentBalance,
  REVERSAL_REASONS,
  reversiblePayments,
  sharedNames,
} from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { formatMinor } from "../../../lib/money";
import { Submit } from "../../../ui/submit";
import { historicPaymentAction, paymentAction } from "./actions";
import {
  KeptInput,
  KeptSelect,
  PaymentDetails,
  PaymentForm,
  PaymentForms,
  PlanDate,
} from "./payment-form";

/** A calendar day (YYYY-MM-DD), the same in every time zone. */
export function calendarDay(day: string, locale: string) {
  return new Date(day).toLocaleDateString(locale, { timeZone: "UTC" });
}

export function Payments({
  view,
  item,
  order,
  t,
  locale,
  writable,
}: {
  view: PaymentView | null;
  item: string;
  order?: string;
  t: Translate;
  locale: Locale;
  writable: boolean;
}) {
  if (!view) return null;
  const { latest, accounts, events, currency } = view;
  const money = (n: bigint) => formatMinor(n, locale) + " " + (currency ?? "");
  const net = BigInt(view.net);
  const balance = view.total === null ? null : paymentBalance(BigInt(view.total), net);
  const active = accounts.filter((a) => a.active);
  const shared = sharedNames(view, locale);
  const editable = writable && view.editable && latest === (order ?? item);
  const day = (e: Pick<PaymentView["events"][number], "date" | "paidOn">) =>
    e.paidOn ? calendarDay(e.paidOn, locale) : new Date(e.date).toLocaleDateString(locale);
  const reversible = view.historical && editable ? reversiblePayments(view) : [];
  const due = editable && balance !== null && balance.due > 0n;
  const takes = !view.historical && editable && (due || net > 0n);
  const bank =
    view.owner && writable ? ["account", ...active.map((account) => `archive:${account.id}`)] : [];
  const forms = [
    ...(view.historical && due ? ["receipt"] : []),
    ...(reversible.length ? ["reversal"] : []),
    ...(takes ? ["movement"] : []),
    ...(takes && due ? ["plan"] : []),
    ...bank,
  ];
  const choice = (name: string, label: string, options: { value: string; label: string }[]) => (
    <KeptSelect label={label} required name={name}>
      <option value="">—</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </KeptSelect>
  );
  const amount = (
    <KeptInput
      label={`${t("payment.amount")} (${currency})`}
      required
      name="amount"
      inputMode="decimal"
    />
  );
  const moved = (
    <>
      <KeptInput
        label={t("payment.date")}
        required
        type="date"
        name="paidOn"
        min="2020-01-01"
        max={view.today ?? undefined}
        defaultValue={view.today ?? undefined}
      />
      {choice(
        "means",
        t("payment.means"),
        PAYMENT_MEANS.map((value) => ({ value, label: t(`payment.means.${value}`) })),
      )}
    </>
  );
  const selection = (
    <KeptSelect label={t("payment.bank")} name="account">
      <option value="">—</option>
      {active.map((a) => (
        <option key={a.id} value={a.id}>
          {a.details}
        </option>
      ))}
    </KeptSelect>
  );
  function fields(operation: "account" | "archive" | "plan" | "movement") {
    return (
      <>
        <input type="hidden" name="quote" value={item} />
        <input type="hidden" name="revision" value={latest} />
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
        {t("payment.heading")} · {documentName(view, locale)}
      </h2>
      <PaymentForms
        action={view.historical ? historicPaymentAction : paymentAction}
        forms={forms}
        saved={t("payment.saved")}
        refused={t("payment.refused")}
      >
        <p>
          {view.historical && view.total !== null
            ? `${t("payment.total")} ${money(BigInt(view.total))} · `
            : null}
          {t("payment.net")} {money(net)} ·{" "}
          {balance ? (
            balance.credit > 0n ? (
              <strong>
                {t(view.cancelled ? "payment.giveBack" : "payment.credit")} {money(balance.credit)}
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
        {shared ? (
          <p className="form__notice" data-shared-total="">
            {t("payment.shared", { orders: shared })}
          </p>
        ) : null}
        {view.currencies ? (
          <p className="form__notice" data-currencies="">
            {t("payment.currencies", { currencies: view.currencies.join(", ") })}
          </p>
        ) : null}
        {view.currencyWithoutCents ? (
          <p className="form__notice" data-without-cents="">
            {t("payment.withoutCents", { currency: view.currencyWithoutCents })}
          </p>
        ) : null}
        <ol>
          {events.map((e) => {
            const plan =
              e.kind === "plan" && e.count ? instalments(BigInt(e.amount), Number(e.count)) : null;
            const used = accounts.find((a) => a.id === e.account);
            const undone = e.movement ? events.find((other) => other.id === e.movement) : null;
            return (
              <li key={e.id} style={{ overflowWrap: "anywhere" }}>
                {day(e)} · {t(`payment.${e.kind}`)} {money(BigInt(e.amount))} {used?.details}
                {e.kind === "receipt" || e.kind === "reversal"
                  ? ` · ${t(e.means ? `payment.means.${e.means}` : "payment.means.none")}`
                  : null}
                {e.reason ? ` · ${t(`payment.reason.${e.reason}`)}` : null}
                {undone
                  ? ` · ${t("payment.undoes", { date: day(undone), amount: money(BigInt(undone.amount)) })}`
                  : null}
                {plan && e.count ? (
                  <p>
                    {e.count - 1} × {money(plan.part)} · {t("payment.last")} {money(plan.last)} ·{" "}
                    {e.firstDue
                      ? t("payment.firstOn", { date: calendarDay(e.firstDue, locale) })
                      : t("payment.noDate")}
                  </p>
                ) : null}
                <small>
                  {" "}
                  · {t("payment.revision")} {documentName(e, locale)} ·{" "}
                  {t("quotes.revision.label", { n: String(e.revisionNumber) })}{" "}
                  {e.author ? ` · ${e.author}` : null}
                </small>
              </li>
            );
          })}
        </ol>
        {view.historical && editable ? (
          <>
            {due ? (
              <PaymentForm name="receipt" request={randomUUID()} data-movement="">
                <input type="hidden" name="operation" value="receipt" />
                {amount}
                {moved}
                {fields("movement")}
                <Submit label={t("payment.collect")} />
              </PaymentForm>
            ) : null}
            {reversible.length ? (
              <PaymentDetails forms={["reversal"]} data-reverse="">
                <summary>{t("payment.reverse")}</summary>
                <PaymentForm name="reversal" request={randomUUID()}>
                  <input type="hidden" name="operation" value="reversal" />
                  {choice(
                    "movement",
                    t("payment.movement"),
                    reversible.map((e) => ({ value: e.id, label: `${day(e)} · ${money(e.left)}` })),
                  )}
                  {amount}
                  {moved}
                  {choice(
                    "reason",
                    t("payment.reason"),
                    REVERSAL_REASONS.map((value) => ({
                      value,
                      label: t(`payment.reason.${value}`),
                    })),
                  )}
                  {fields("movement")}
                  <Submit label={t("payment.reverse")} />
                </PaymentForm>
              </PaymentDetails>
            ) : null}
          </>
        ) : null}
        {takes ? (
          <>
            <PaymentForm name="movement" request={randomUUID()} data-movement="">
              <KeptSelect label={t("payment.operation")} name="operation">
                {due ? <option value="receipt">{t("payment.receipt")}</option> : null}
                {net > 0n ? <option value="reversal">{t("payment.reversal")}</option> : null}
              </KeptSelect>
              {amount}
              {moved}
              {active.length ? selection : null}
              {fields("movement")}
              <Submit label={t("payment.record")} />
            </PaymentForm>
            {due ? (
              <PaymentForm refused={t("quotes.notice.invalid")} name="plan" request={randomUUID()}>
                <KeptInput
                  label={t("payment.count")}
                  type="number"
                  name="count"
                  required
                  min={1}
                  max={999}
                />
                <PlanDate label={t("payment.firstDue")} undated={t("payment.undated")} />
                {fields("plan")}
                <Submit label={t("payment.plan")} />
              </PaymentForm>
            ) : null}
          </>
        ) : null}
        {active.length && !view.cancelled ? (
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
        {bank.length ? (
          <PaymentDetails forms={bank}>
            <summary>{t("payment.accounts")}</summary>
            <PaymentForm refused={t("quotes.notice.invalid")} name="account" request={randomUUID()}>
              <KeptInput label={t("payment.details")} name="details" required maxLength={200} />
              {fields("account")}
              <Submit label={t("payment.add")} />
            </PaymentForm>
            {active.map((a) => (
              <PaymentForm
                key={a.id}
                refused={t("quotes.notice.invalid")}
                name={`archive:${a.id}`}
                request={randomUUID()}
              >
                <span style={{ overflowWrap: "anywhere" }}>{a.details}</span>
                <input type="hidden" name="account" value={a.id} />
                {fields("archive")}
                <Submit label={t("payment.archive")} />
              </PaymentForm>
            ))}
          </PaymentDetails>
        ) : null}
      </PaymentForms>
    </section>
  );
}
