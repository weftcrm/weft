// SPDX-License-Identifier: AGPL-3.0-only
import type { HistoryKind, RecordHistory } from "@weft/core";
import type { Translate } from "../../i18n/translate";
import { actorLabel } from "../../lib/actor-label";
import { errorKey } from "../../lib/forms";
import { Icon } from "../../ui/icon";
import { Submit } from "../../ui/submit";
import { undoHistoryAction } from "./actions";
import { historyActionLabel } from "./labels";
import { historyPath } from "./path";

export function HistorySection({
  t,
  locale,
  kind,
  id,
  history,
  answer,
}: {
  t: Translate;
  locale: string;
  kind: HistoryKind;
  id: string;
  history: RecordHistory;
  answer: unknown;
}) {
  const result = errorKey(["denied", "undone", "sales_off", "left"], answer);
  const refused = result !== undefined && result !== "undone";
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
      {result ? (
        <p className={refused ? "form__error" : "form__notice"} role={refused ? "alert" : "status"}>
          {t(`history.${result}`)}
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
                  · <bdi>{actorLabel(t, fact, "contacts.hidden")}</bdi> ·{" "}
                  <time dateTime={fact.occurredAt}>{time.format(new Date(fact.occurredAt))}</time>
                  {fact.imported && (fact.originalAuthorName || fact.originalOccurredAt) ? (
                    <div>
                      <bdi>
                        {fact.originalAuthorName && fact.originalOccurredAt
                          ? t("history.importOriginBoth", {
                              author: fact.originalAuthorName,
                              date: time.format(new Date(fact.originalOccurredAt)),
                            })
                          : fact.originalAuthorName
                            ? t("history.importOriginAuthor", {
                                author: fact.originalAuthorName,
                              })
                            : t("history.importOriginDate", {
                                date: time.format(new Date(fact.originalOccurredAt as string)),
                              })}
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
                  {fact.custom === undefined ? null : (
                    <>
                      {" "}
                      · {fact.custom.label} ·{" "}
                      {fact.custom.value === null ? (
                        t("contacts.value.none")
                      ) : (
                        <code>{fact.custom.value}</code>
                      )}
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
