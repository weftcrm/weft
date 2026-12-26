// SPDX-License-Identifier: AGPL-3.0-only
// Who still has to pay: one row for each balance, and one tap to its payment form.
import {
  type BalanceToVerify,
  documentName,
  mayReadQuotes,
  type Receivable,
  type Receivables,
  type Refunds,
  readReceivables,
  readRefunds,
  sharedNames,
} from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { formatMinor } from "../../../lib/money";
import { Icon } from "../../../ui/icon";
import { Select } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { calendarDay } from "../quotes/payments";
import "./receivables.css";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME =
  /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/;
const YEAR_ONE = Date.parse("0001-01-01T00:00:00Z");

/** Whether the calendar has the day that this text starts with. */
function realDay(value: string) {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return day.getTime() >= YEAR_ONE && day.toISOString().slice(0, 10) === value.slice(0, 10);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("receivables.title")} · Weft` };
}

function paymentsHref(row: Receivable | BalanceToVerify) {
  return row.imported
    ? `/vendite/quotes?${new URLSearchParams({ number: row.number ?? row.label ?? "", history: row.latest })}#payments`
    : `/vendite/quotes/${row.item}?order=${row.latest}#payments`;
}

export default async function ReceivablesPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [locale, t, person, query] = await Promise.all([
    requestLocale(),
    requestTranslator(),
    viewer(),
    searchParams,
  ]);
  const pool = businessPool();
  const company = instanceCompanyId();
  const asked = (name: string, shape: RegExp) => {
    const value = query?.[name];
    return typeof value === "string" && shape.test(value) ? value : null;
  };
  const shop = asked("shop", UUID);
  const root = asked("after", UUID);
  // A place that is not one opens the first page. The database would refuse it, and hide both lists.
  const on = (name: string, shape: RegExp) => {
    const value = asked(name, shape);
    return value && realDay(value) ? value : null;
  };
  const day = on("day", DAY);
  const owing = on("due", DAY);
  const after = root && day && (owing || !query?.due) ? { root, day, due: owing } : null;
  const refund = asked("refund", UUID);
  const at = on("at", TIME);
  const back = refund && at ? { root: refund, at } : null;
  const doubt = asked("verify", UUID);
  const since = on("since", DAY);
  const verify = doubt && since ? { root: doubt, day: since } : null;
  let found: Receivables | null = null;
  let refunds: Refunds | null = null;
  let denied = false;
  if (person && pool && company !== undefined) {
    try {
      denied = !(await mayReadQuotes(pool, company, person));
      if (!denied) {
        refunds = await readRefunds(pool, company, person, { shop, after: back });
        found = await readReceivables(pool, company, person, { shop, after, verify });
      }
    } catch (error) {
      logEvent("receivables.failed", error);
    }
  }
  const money = (amount: bigint, currency: string | null) =>
    `${formatMinor(amount, locale)} ${currency ?? ""}`;
  /** Nobody can add or subtract the amounts of an order that has two currencies, or no total. */
  const sums = (row: Receivable) => {
    if (row.currencies || row.total === null) return { total: "—", net: "—", left: "—" };
    const [total, net] = [BigInt(row.total), BigInt(row.net)];
    const [all, received, left] = [total, net, total - net].map((n) => money(n, row.currency));
    return { total: all, net: received, left };
  };
  // The lists turn their pages apart: a link of one keeps the page of the others.
  const due = (cursor: Receivables["next"]) =>
    cursor && {
      after: cursor.root,
      day: cursor.day,
      ...(cursor.due ? { due: cursor.due } : {}),
    };
  const owed = (cursor: Refunds["next"]) => cursor && { refund: cursor.root, at: cursor.at };
  const doubts = (cursor: Receivables["toVerify"]["next"]) =>
    cursor && { verify: cursor.root, since: cursor.day };
  const href = (more: Record<string, string>) => {
    const params = new URLSearchParams({ ...(shop ? { shop } : {}), ...more });
    return `/vendite/receivables${params.size ? `?${params}` : ""}`;
  };
  // A shop with nothing to collect can still have money to give back.
  const shops = [
    ...new Map(
      [...(found?.shops ?? []), ...(refunds?.shops ?? [])].map(({ id, name }) => [id, name]),
    ),
  ].sort(([, a], [, b]) => a.localeCompare(b, locale));
  return (
    <Room
      variant="editor"
      title={t("receivables.title")}
      intro={t("receivables.intro")}
      before={
        <a className="back" href="/vendite">
          <Icon name="arrow-left" size={15} />
          {t("catalog.back")}
        </a>
      }
    >
      {found === null ? (
        <p className="form__error" role="status">
          {t(denied ? "quotes.unread" : "receivables.unavailable")}
        </p>
      ) : (
        <>
          {found.totals.map((total) => (
            <p key={total.currency} className="room__text" data-receivable-total="">
              <strong>
                {t("receivables.total", {
                  amount: money(BigInt(total.due), total.currency),
                  orders: String(total.orders),
                })}
              </strong>
            </p>
          ))}
          {found.partial ? (
            <p className="form__notice" data-receivable-partial="">
              {t("receivables.partial")}
            </p>
          ) : null}
          {shops.length > 1 || shop ? (
            <form method="get" className="receivables__filter">
              <Select
                name="shop"
                label={t("receivables.shop")}
                required={false}
                defaultValue={shop ?? ""}
                options={[
                  { value: "", label: t("receivables.shops") },
                  ...shops.map(([id, name]) => ({ value: id, label: name })),
                ]}
              />
              <button type="submit" className="button">
                {t("receivables.filter")}
              </button>
            </form>
          ) : null}
          {found.rows.length === 0 ? (
            <p className="room__text">{t("receivables.empty")}</p>
          ) : (
            <div className="contacts-table">
              <table className="contacts-table__grid receivables" data-rows="">
                <thead>
                  <tr>
                    <th>{t("receivables.due")}</th>
                    <th>{t("receivables.person")}</th>
                    <th>{t("receivables.order")}</th>
                    <th>{t("receivables.sum")}</th>
                    <th>{t("receivables.received")}</th>
                    <th>{t("receivables.left")}</th>
                    <th>{t("receivables.plan")}</th>
                  </tr>
                </thead>
                <tbody>
                  {found.rows.map((row) => (
                    <tr
                      key={row.root}
                      className="list__item"
                      data-row=""
                      data-receivable={row.latest}
                      tabIndex={-1}
                    >
                      <td data-label={t("receivables.due")}>
                        {row.due ? calendarDay(row.due, locale) : t("payment.noDate")}
                        {row.late ? (
                          <>
                            {" "}
                            <strong className="receivables__late">{t("receivables.late")}</strong>
                          </>
                        ) : null}
                      </td>
                      <td data-label={t("receivables.person")}>
                        {row.contact ? <a href={`/contacts/${row.contact}`}>{row.name}</a> : "—"}
                      </td>
                      <td data-label={t("receivables.order")}>
                        <a className="list__title" href={paymentsHref(row)}>
                          {sharedNames(row, locale) ?? documentName(row, locale)}
                        </a>
                        {row.quote ? <small>{t("receivables.quote")}</small> : null}
                        {row.shared ? <small>{t("receivables.shared")}</small> : null}
                        {row.currencies ? (
                          <small>
                            {t("receivables.currencies", { currencies: row.currencies.join(", ") })}
                          </small>
                        ) : null}
                      </td>
                      <td data-label={t("receivables.sum")}>
                        {sums(row).total}
                        {row.taxesNotRecorded ? (
                          <small>{t("record.taxes.notRecorded")}</small>
                        ) : null}
                      </td>
                      <td data-label={t("receivables.received")}>{sums(row).net}</td>
                      <td data-label={t("receivables.left")}>
                        <strong>{sums(row).left}</strong>
                      </td>
                      <td data-label={t("receivables.plan")}>
                        {row.plan
                          ? t("receivables.instalments", { n: String(row.plan) })
                          : t("receivables.noPlan")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <nav className="contacts__pages" aria-label={t("receivables.title")}>
            {after ? (
              <a href={href({ ...owed(back), ...doubts(verify) })}>{t("receivables.first")}</a>
            ) : null}
            {found.next ? (
              <a href={href({ ...due(found.next), ...owed(back), ...doubts(verify) })}>
                {t("receivables.next")}
              </a>
            ) : null}
          </nav>
          {found.toVerify.rows.length || verify ? (
            <section className="room__section" id="to-verify" data-to-verify="">
              <h2 className="room__heading">{t("receivables.verify")}</h2>
              <p className="room__text">{t("receivables.verify.intro")}</p>
              <p className="room__text" data-to-verify-count="">
                <strong>
                  {t("receivables.verify.count", { n: String(found.toVerify.count) })}
                </strong>
              </p>
              <div className="contacts-table">
                <table className="contacts-table__grid receivables" data-rows="">
                  <thead>
                    <tr>
                      <th>{t("receivables.verify.day")}</th>
                      <th>{t("receivables.person")}</th>
                      <th>{t("receivables.verify.document")}</th>
                      <th>{t("receivables.sum")}</th>
                      <th>{t("receivables.verify.recorded")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {found.toVerify.rows.map((row) => (
                      <tr
                        key={row.root}
                        className="list__item"
                        data-row=""
                        data-balance={row.latest}
                        tabIndex={-1}
                      >
                        <td data-label={t("receivables.verify.day")}>
                          {calendarDay(row.day, locale)}
                        </td>
                        <td data-label={t("receivables.person")}>
                          {row.contact ? <a href={`/contacts/${row.contact}`}>{row.name}</a> : "—"}
                        </td>
                        <td data-label={t("receivables.verify.document")}>
                          <a className="list__title" href={paymentsHref(row)}>
                            {sharedNames(row, locale) ?? documentName(row, locale)}
                          </a>
                          {row.quote ? <small>{t("receivables.quote")}</small> : null}
                          {row.shared ? <small>{t("receivables.shared")}</small> : null}
                          {row.currencies ? (
                            <small>
                              {t("receivables.currencies", {
                                currencies: row.currencies.join(", "),
                              })}
                            </small>
                          ) : null}
                        </td>
                        <td data-label={t("receivables.sum")}>
                          {row.currencies || row.total === null
                            ? "—"
                            : money(BigInt(row.total), row.currency)}
                          {row.total === null && !row.currencies ? (
                            <small>{t("receivables.verify.noTotal")}</small>
                          ) : null}
                          {row.taxesNotRecorded ? (
                            <small>{t("record.taxes.notRecorded")}</small>
                          ) : null}
                        </td>
                        <td data-label={t("receivables.verify.recorded")}>
                          {row.currencies ? "—" : money(BigInt(row.net), row.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <nav className="contacts__pages" aria-label={t("receivables.verify")}>
                {verify ? (
                  <a href={`${href({ ...due(after), ...owed(back) })}#to-verify`}>
                    {t("receivables.first")}
                  </a>
                ) : null}
                {found.toVerify.next ? (
                  <a
                    href={`${href({ ...due(after), ...owed(back), ...doubts(found.toVerify.next) })}#to-verify`}
                  >
                    {t("receivables.verify.next")}
                  </a>
                ) : null}
              </nav>
            </section>
          ) : null}
          {refunds && (refunds.rows.length || back) ? (
            <section className="room__section" id="to-give-back" data-refunds="">
              <h2 className="room__heading">{t("receivables.refunds")}</h2>
              <p className="room__text">{t("receivables.refunds.intro")}</p>
              {refunds.totals.map((total) => (
                <p key={total.currency} className="room__text" data-refund-total="">
                  <strong>
                    {t("receivables.refunds.total", {
                      amount: money(BigInt(total.net), total.currency),
                      orders: String(total.orders),
                    })}
                  </strong>
                </p>
              ))}
              <div className="contacts-table">
                <table className="contacts-table__grid receivables" data-rows="">
                  <thead>
                    <tr>
                      <th>{t("receivables.refunds.when")}</th>
                      <th>{t("receivables.person")}</th>
                      <th>{t("receivables.order")}</th>
                      <th>{t("receivables.refunds.left")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {refunds.rows.map((row) => (
                      <tr
                        key={row.root}
                        className="list__item"
                        data-row=""
                        data-refund={row.latest}
                        tabIndex={-1}
                      >
                        <td data-label={t("receivables.refunds.when")}>
                          {new Date(row.at).toLocaleDateString(locale)}
                        </td>
                        <td data-label={t("receivables.person")}>
                          <a href={`/contacts/${row.contact}`}>{row.name}</a>
                        </td>
                        <td data-label={t("receivables.order")}>
                          <a
                            className="list__title"
                            href={
                              row.imported
                                ? `/vendite/quotes?${new URLSearchParams({ number: row.number, history: row.latest })}#payments`
                                : `/vendite/quotes/${row.item}?order=${row.latest}#payments`
                            }
                          >
                            {row.number}
                          </a>
                        </td>
                        <td data-label={t("receivables.refunds.left")}>
                          <strong>{money(BigInt(row.net), row.currency)}</strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <nav className="contacts__pages" aria-label={t("receivables.refunds")}>
                {back ? (
                  <a href={`${href({ ...due(after), ...doubts(verify) })}#to-give-back`}>
                    {t("receivables.first")}
                  </a>
                ) : null}
                {refunds.next ? (
                  <a
                    href={`${href({ ...due(after), ...doubts(verify), ...owed(refunds.next) })}#to-give-back`}
                  >
                    {t("receivables.next")}
                  </a>
                ) : null}
              </nav>
            </section>
          ) : null}
        </>
      )}
    </Room>
  );
}
