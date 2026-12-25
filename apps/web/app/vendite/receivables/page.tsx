// SPDX-License-Identifier: AGPL-3.0-only
// Who still has to pay: one row for each balance, and one tap to its payment form.
import { mayReadQuotes, type Receivable, type Receivables, readReceivables } from "@weft/core";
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
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("receivables.title")} · Weft` };
}

function paymentsHref(row: Receivable) {
  return row.imported
    ? `/vendite/quotes?${new URLSearchParams({ number: row.number, history: row.latest })}#payments`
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
  const day = asked("day", DAY);
  const after = root && day ? { root, day, due: asked("due", DAY) } : null;
  let found: Receivables | null = null;
  let denied = false;
  if (person && pool && company !== undefined) {
    try {
      denied = !(await mayReadQuotes(pool, company, person));
      if (!denied) found = await readReceivables(pool, company, person, { shop, after });
    } catch (error) {
      logEvent("receivables.failed", error);
    }
  }
  const money = (amount: bigint, currency: string | null) =>
    `${formatMinor(amount, locale)} ${currency ?? ""}`;
  const href = (more: Record<string, string>) => {
    const params = new URLSearchParams({ ...(shop ? { shop } : {}), ...more });
    return `/vendite/receivables${params.size ? `?${params}` : ""}`;
  };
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
          {found.shops.length > 1 || shop ? (
            <form method="get" className="receivables__filter">
              <Select
                name="shop"
                label={t("receivables.shop")}
                required={false}
                defaultValue={shop ?? ""}
                options={[
                  { value: "", label: t("receivables.shops") },
                  ...found.shops.map(({ id, name }) => ({ value: id, label: name })),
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
                          {row.shared?.join(", ") ?? row.number}
                        </a>
                        {row.shared ? <small>{t("receivables.shared")}</small> : null}
                      </td>
                      <td data-label={t("receivables.sum")}>
                        {money(BigInt(row.total), row.currency)}
                      </td>
                      <td data-label={t("receivables.received")}>
                        {money(BigInt(row.net), row.currency)}
                      </td>
                      <td data-label={t("receivables.left")}>
                        <strong>{money(BigInt(row.total) - BigInt(row.net), row.currency)}</strong>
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
          <nav className="receivables__pages" aria-label={t("receivables.title")}>
            {after ? <a href={href({})}>{t("receivables.first")}</a> : null}
            {found.next ? (
              <a
                href={href({
                  after: found.next.root,
                  day: found.next.day,
                  ...(found.next.due ? { due: found.next.due } : {}),
                })}
              >
                {t("receivables.next")}
              </a>
            ) : null}
          </nav>
        </>
      )}
    </Room>
  );
}
