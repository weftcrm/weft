// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import {
  asksForPayment,
  balanceConfirmation,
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
  Reversal,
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
  const recorded = (e: Pick<PaymentView["events"][number], "date">) =>
    new Date(e.date).toLocaleDateString(locale);
  /** Of an imported payment the day of the record says nothing about the day of the money. */
  const day = (e: PaymentView["events"][number]) =>
    e.dateNotRecorded
      ? t("payment.date.notKnown")
      : e.paidOn && e.kind !== "confirmation"
        ? calendarDay(e.paidOn, locale)
        : recorded(e);
  const verify = view.balance === "to_verify";
  // On its own: a balance that several orders share since the confirmation is no longer editable. None
  // of them is more the last one than the others, so each of their pages can take the word back.
  const confirmation =
    writable && view.withdrawable && (shared || latest === (order ?? item))
      ? balanceConfirmation(view)
      : undefined;
  // Without a total only the confirmation itself can be reversed.
  const reversible =
    editable && view.total !== null && currency && (view.historical || view.linkedReversals)
      ? reversiblePayments(view)
      : [];
  const confirmable = editable && verify && view.total !== null;
  const due = editable && !verify && balance !== null && balance.due > 0n;
  const takes = !view.historical && due;
  const bank =
    view.owner && writable ? ["account", ...active.map((account) => `archive:${account.id}`)] : [];
  const forms = [
    ...(confirmable ? ["confirmation"] : []),
    ...(confirmation ? ["withdrawal"] : []),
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
          {view.unknown ? (
            <strong>{t("payment.unknown")}</strong>
          ) : (
            <>
              {view.historical && !view.cancelled && view.total !== null
                ? `${t("payment.total")} ${money(BigInt(view.total))} · `
                : null}
              {t("payment.net")} {money(net)} ·{" "}
              {verify ? (
                <strong>{t("payment.verify")}</strong>
              ) : balance ? (
                balance.credit > 0n ? (
                  <strong>
                    {t(view.cancelled ? "payment.giveBack" : "payment.credit")}{" "}
                    {money(balance.credit)}
                  </strong>
                ) : (
                  <strong>
                    {t("payment.due")} {money(balance.due)}
                  </strong>
                )
              ) : (
                "—"
              )}
            </>
          )}
        </p>
        {verify && !shared && !view.currencies && !view.currencyWithoutCents ? (
          <p className="form__notice" data-to-verify="">
            {t(view.total === null ? "payment.verify.noTotal" : "payment.verify.why")}
          </p>
        ) : null}
        {shared ? (
          <p className="form__notice" data-shared-total="">
            {t("payment.shared", { orders: shared })}
            {verify ? ` ${t("payment.shared.verify")}` : null}
            {confirmation ? ` ${t("payment.shared.confirmed")}` : null}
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
              e.kind === "plan" && e.count
                ? instalments(BigInt(e.amount ?? 0), Number(e.count))
                : null;
            const used = accounts.find((a) => a.id === e.account);
            const undone = e.movement ? events.find((other) => other.id === e.movement) : null;
            return (
              <li key={e.id} style={{ overflowWrap: "anywhere" }}>
                {day(e)} · {t(`payment.${e.kind}`)}{" "}
                {e.kind === "confirmation"
                  ? money(BigInt(e.paid ?? 0))
                  : e.amount !== null && e.kind !== "withdrawal"
                    ? money(BigInt(e.amount))
                    : null}{" "}
                {used?.details}
                {e.kind === "confirmation" && e.amount !== e.paid
                  ? ` · ${t("payment.confirmation.part", { amount: money(BigInt(e.amount ?? 0)) })}`
                  : null}
                {e.kind === "confirmation" && e.paidOn
                  ? ` · ${t("payment.confirmation.paidOn", { date: calendarDay(e.paidOn, locale) })}`
                  : null}
                {e.kind === "confirmation" && e.means
                  ? ` · ${t(`payment.means.${e.means}`)}`
                  : null}
                {e.imported ? ` · ${t("payment.confirmation.imported")}` : null}
                {e.kind === "receipt" || e.kind === "reversal"
                  ? ` · ${t(e.means ? `payment.means.${e.means}` : "payment.means.none")}`
                  : null}
                {e.reason ? ` · ${t(`payment.reason.${e.reason}`)}` : null}
                {undone && e.kind === "withdrawal"
                  ? ` · ${t("payment.withdrawal.undoes", { date: recorded(undone), amount: money(BigInt(undone.paid ?? 0)) })}`
                  : undone
                    ? ` · ${t(undone.dateNotRecorded ? "payment.undoes.undated" : "payment.undoes", { date: day(undone), amount: money(BigInt(undone.amount ?? 0)) })}`
                    : null}
                {e.kind === "receipt" || e.kind === "confirmation" ? (
                  <>
                    {" "}
                    · {t("payment.reference")} <code data-payment-reference="">{e.id}</code>
                  </>
                ) : e.kind === "reversal" ? (
                  undone ? (
                    <>
                      {" "}
                      · {t("payment.reference")} <code data-reversed-reference="">{undone.id}</code>
                    </>
                  ) : (
                    <> · {t("payment.unlinked")}</>
                  )
                ) : null}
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
                  {e.author
                    ? ` · ${e.author}`
                    : e.authorNotRecorded && e.kind !== "unverified"
                      ? ` · ${t("record.author.notRecorded")}`
                      : null}
                </small>
              </li>
            );
          })}
        </ol>
        {view.historical && (editable || confirmation) ? (
          <>
            {confirmable ? (
              <PaymentForm
                name="confirmation"
                refused={t("payment.verify.refused", {
                  net: money(net),
                  total: money(BigInt(view.total ?? 0)),
                })}
                request={randomUUID()}
                data-confirm-balance=""
              >
                <input type="hidden" name="operation" value="confirmation" />
                <KeptInput
                  label={`${t("payment.verify.paid")} (${currency})`}
                  required
                  name="paid"
                  inputMode="decimal"
                />
                <p className="field__hint">{t("payment.verify.hint", { net: money(net) })}</p>
                {fields("movement")}
                <Submit label={t("payment.verify.confirm")} />
              </PaymentForm>
            ) : null}
            {due ? (
              <PaymentForm name="receipt" request={randomUUID()} data-movement="">
                <input type="hidden" name="operation" value="receipt" />
                {amount}
                {moved}
                {fields("movement")}
                <Submit label={t("payment.collect")} />
              </PaymentForm>
            ) : null}
            {confirmation ? (
              <PaymentDetails forms={["withdrawal"]} data-reopen-balance="">
                <summary>{t("payment.withdraw")}</summary>
                <PaymentForm
                  name="withdrawal"
                  refused={t("payment.withdraw.refused")}
                  request={randomUUID()}
                >
                  <p>
                    {t("payment.withdraw.why", {
                      amount: money(BigInt(confirmation.amount ?? 0)),
                    })}{" "}
                    {shared
                      ? t("payment.withdraw.shared", { orders: shared })
                      : view.total !== null
                        ? t("payment.withdraw.then")
                        : null}
                  </p>
                  <input type="hidden" name="operation" value="withdrawal" />
                  <input type="hidden" name="movement" value={confirmation.id} />
                  {fields("movement")}
                  <Submit label={t("payment.withdraw")} />
                </PaymentForm>
              </PaymentDetails>
            ) : null}
          </>
        ) : null}
        {editable &&
        net > 0n &&
        view.total !== null &&
        !view.historical &&
        !view.linkedReversals ? (
          <p className="form__notice">{t("payment.upgrade")}</p>
        ) : null}
        {editable && net > 0n && view.linkedReversals && !view.historical && !reversible.length ? (
          <p className="form__notice">{t("payment.paused")}</p>
        ) : null}
        {reversible.length ? (
          <PaymentDetails forms={["reversal"]} data-reverse="">
            <summary>{t("payment.reverse")}</summary>
            <PaymentForm name="reversal" request={randomUUID()}>
              <input type="hidden" name="quote" value={item} />
              <input type="hidden" name="revision" value={latest} />
              <input type="hidden" name="operation" value="reversal" />
              <Reversal
                key={latest}
                locale={locale}
                document={documentName(view, locale)}
                currency={currency ?? ""}
                net={view.net}
                options={reversible.map((e) => ({
                  id: e.id,
                  details: [
                    e.kind === "confirmation" ? t("payment.confirmation") : t("payment.receipt"),
                    day(e),
                    t(e.means ? `payment.means.${e.means}` : "payment.means.none"),
                    money(BigInt(e.amount ?? 0)),
                    documentName(e, locale),
                    t("quotes.revision.label", { n: String(e.revisionNumber) }),
                  ].join(" · "),
                  left: e.left.toString(),
                }))}
              >
                {moved}
                {!view.historical && active.length ? selection : null}
                {choice(
                  "reason",
                  t("payment.reason"),
                  REVERSAL_REASONS.map((value) => ({ value, label: t(`payment.reason.${value}`) })),
                )}
              </Reversal>
            </PaymentForm>
          </PaymentDetails>
        ) : null}
        {takes ? (
          <>
            <PaymentForm name="movement" request={randomUUID()} data-movement="">
              <input type="hidden" name="operation" value="receipt" />
              {amount}
              {moved}
              {active.length ? selection : null}
              {fields("movement")}
              <Submit label={t("payment.collect")} />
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
        {active.length && asksForPayment(view) ? (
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
