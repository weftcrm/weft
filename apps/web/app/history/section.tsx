// SPDX-License-Identifier: AGPL-3.0-only
import {
  type ContactDetailField,
  type HistoryKind,
  isContactKind,
  isContactSource,
  type RecordHistory,
} from "@weft/core";
import type { Locale } from "../../i18n/locale";
import type { Translate } from "../../i18n/translate";
import { actorLabel } from "../../lib/actor-label";
import { errorKey } from "../../lib/forms";
import { formatMinor } from "../../lib/money";
import { Icon } from "../../ui/icon";
import { Submit } from "../../ui/submit";
import { FieldValue } from "../records/field-shown";
import { undoHistoryAction } from "./actions";
import { historyActionLabel } from "./labels";
import { historyPath } from "./path";

/** An old or new value of a corrected field, in the words of the page. */
function detailValue(t: Translate, field: ContactDetailField, value: string | null): string {
  if (value === null) return t("contacts.value.none");
  if (field === "kind" && isContactKind(value)) return t(`contacts.kind.${value}`);
  if (field === "source" && isContactSource(value)) return t(`contacts.source.${value}`);
  return value;
}

type LinePrice = NonNullable<RecordHistory["rows"][number]["price"]>;

/** The price a person set, with the one before it. */
function priceText(t: Translate, locale: string, price: LinePrice): string {
  const said = (minor: string | null, list: boolean) => {
    if (minor === null) return t("history.price.hidden");
    const amount = `${formatMinor(BigInt(minor), locale)} ${price.currency}`;
    return list ? t("history.price.list", { amount }) : amount;
  };
  const to = said(price.to, price.toList);
  if (price.from === null && !price.fromList)
    return t("history.price.new", { line: price.text, to });
  return t("history.price", { line: price.text, from: said(price.from, price.fromList), to });
}

type Discount = NonNullable<RecordHistory["rows"][number]["discount"]>;

/** The discount a person set, with the one before it, and the total of a document. */
function discountText(t: Translate, locale: string, { text, currency, from, to }: Discount) {
  const amount = (minor: string) => `${formatMinor(BigInt(minor), locale)} ${currency}`;
  const said = ({ bps, minor }: Discount["from"]) =>
    minor
      ? amount(minor)
      : bps
        ? `${formatMinor(BigInt(bps), locale).replace(/[.,]00$/, "")}%`
        : t("history.discount.none");
  const values = { from: said(from), to: said(to) };
  if (text !== null) return t("history.discount.line", { line: text, ...values });
  const rounding = (value: Discount["from"]) =>
    value.rounding ? amount(`-${value.rounding}`) : t("history.discount.none");
  return [
    t("history.discount", values),
    ...(from.rounding || to.rounding
      ? [t("history.discount.rounding", { from: rounding(from), to: rounding(to) })]
      : []),
    t("history.discount.total", { from: amount(from.total ?? "0"), to: amount(to.total ?? "0") }),
  ].join(" · ");
}

export function HistorySection({
  t,
  locale,
  kind,
  id,
  history,
  answer,
}: {
  t: Translate;
  locale: Locale;
  kind: HistoryKind;
  id: string;
  history: RecordHistory;
  answer: unknown;
}) {
  const result = errorKey(["denied", "undone", "sales_off", "left"], answer);
  // The undo of a correction is refused for the reasons of a new one.
  const reason = errorKey(["changed", "held", "kind_closed"], answer);
  const refused = result !== "undone";
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: history.timeZone,
  });
  const clock = new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: history.timeZone });
  const base = historyPath(kind, id);
  return (
    <section
      className="room__section"
      id="record-history"
      tabIndex={-1}
      aria-labelledby="history-heading"
    >
      <h2 className="room__heading" id="history-heading">
        <Icon name="history" size={19} />
        {t("history.heading")}
      </h2>
      {result || reason ? (
        <p className={refused ? "form__error" : "form__notice"} role={refused ? "alert" : "status"}>
          {reason ? t(`contacts.error.${reason}`) : t(`history.${result ?? "denied"}`)}
        </p>
      ) : null}
      {history.rows.length === 0 ? (
        <p>{t("history.empty")}</p>
      ) : (
        <ul className="history" data-testid="history-entries">
          {history.rows.map((fact) => {
            const action = historyActionLabel(t, fact.action) ?? fact.action;
            return (
              <li
                key={fact.id}
                data-imported={fact.imported ? "true" : undefined}
                data-import-conflict={fact.importConflict ? "true" : undefined}
              >
                <div>
                  <strong>{action}</strong>
                  {fact.imported ? (
                    <>
                      {" "}
                      <span
                        className={fact.importConflict ? "badge badge--amber" : "badge badge--gray"}
                      >
                        {t(
                          fact.importConflict
                            ? "history.importConflictBadge"
                            : "history.importedBadge",
                        )}
                      </span>
                    </>
                  ) : null}{" "}
                  ·{" "}
                  <bdi>
                    {fact.service ? (
                      <>
                        {t("automation.ran", { code: fact.service.id.slice(0, 8) })} ·{" "}
                        {t("automation.version", { version: fact.service.version })}
                        {fact.service.by && (
                          <> · {t("automation.sponsor", { name: fact.service.by })}</>
                        )}
                      </>
                    ) : (
                      actorLabel(t, fact, "contacts.hidden")
                    )}
                  </bdi>{" "}
                  · <time dateTime={fact.occurredAt}>{time.format(new Date(fact.occurredAt))}</time>
                  {fact.imported &&
                  (fact.originalAuthorName ||
                    fact.originalAuthorNotRecorded ||
                    fact.originalOccurredAt) ? (
                    <div>
                      <bdi>
                        {fact.originalAuthorNotRecorded
                          ? `${t("record.author.notRecorded")}${fact.originalOccurredAt ? " · " : ""}`
                          : null}
                        {fact.originalAuthorName && fact.originalOccurredAt
                          ? t("history.importOriginBoth", {
                              author: fact.originalAuthorName,
                              date: time.format(new Date(fact.originalOccurredAt)),
                            })
                          : fact.originalAuthorName
                            ? t("history.importOriginAuthor", {
                                author: fact.originalAuthorName,
                              })
                            : fact.originalOccurredAt
                              ? t("history.importOriginDate", {
                                  date: time.format(new Date(fact.originalOccurredAt)),
                                })
                              : null}
                      </bdi>
                    </div>
                  ) : null}
                  {fact.handover === undefined ? null : (
                    <div>
                      {t("history.handover", {
                        from: fact.handover.from ?? t("contacts.hidden"),
                        to: fact.handover.to ?? t("contacts.hidden"),
                      })}
                    </div>
                  )}
                  {fact.handover?.left ? <div>{t("history.left")}</div> : null}
                  {fact.details?.map((item) => (
                    <div key={`${item.field}:${item.from}:${item.to}`}>
                      <bdi>
                        {t("history.detail", {
                          field: t(`contacts.field.${item.field}`),
                          from: detailValue(t, item.field, item.from),
                          to: detailValue(t, item.field, item.to),
                        })}
                      </bdi>
                    </div>
                  ))}
                  {fact.discount ? (
                    <div>
                      <bdi>{discountText(t, locale, fact.discount)}</bdi>
                    </div>
                  ) : null}
                  {fact.reason ? (
                    <div>
                      <bdi>{t("history.reason", { reason: fact.reason })}</bdi>
                    </div>
                  ) : null}
                  {fact.price ? (
                    <div>
                      <bdi>{priceText(t, locale, fact.price)}</bdi>
                    </div>
                  ) : null}
                  {fact.custom === undefined ? null : (
                    <>
                      {" "}
                      · {fact.custom.label} ·{" "}
                      <FieldValue t={t} locale={locale} json={fact.custom.value} />
                    </>
                  )}
                  {!fact.canUndo &&
                    fact.outcome === "succeeded" &&
                    [
                      "core.plugin.record.applied",
                      "core.plugin.record.reviewed",
                      "core.plugin.record.reversed",
                    ].includes(fact.action) && <div>{t("history.pluginConflict")}</div>}
                  {fact.outcome === "failed" ? ` · ${t("history.failed")}` : null}
                  {fact.actorName && fact.assistantLabel && fact.confirmedAt && (
                    <div>
                      <bdi>
                        {t("history.confirmed", {
                          person: fact.actorName,
                          time: clock.format(new Date(fact.confirmedAt)),
                        })}
                      </bdi>
                    </div>
                  )}
                </div>
                {fact.canUndo ? (
                  <form action={undoHistoryAction}>
                    <input type="hidden" name="kind" value={kind} />
                    <input type="hidden" name="record" value={id} />
                    <input type="hidden" name="fact" value={fact.id} />
                    <Submit label={t("history.undo")} undo />
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {history.next ? (
        <a href={`${base}historyAfter=${history.next}#record-history`}>{t("history.more")}</a>
      ) : null}
    </section>
  );
}
