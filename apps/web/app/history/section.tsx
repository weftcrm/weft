// SPDX-License-Identifier: AGPL-3.0-only
import type { HistoryKind, RecordHistory } from "@weft/core";
import type { Translate } from "../../i18n/translate";
import { errorKey } from "../../lib/forms";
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
  const result = errorKey(["denied", "undone"], answer);
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: history.timeZone,
  });
  const base = historyPath(kind, id);
  return (
    <section className="room__section" id="record-history" aria-labelledby="history-heading">
      <h2 className="room__heading" id="history-heading">
        {t("history.heading")}
      </h2>
      {result ? (
        <p role={result === "denied" ? "alert" : "status"}>{t(`history.${result}`)}</p>
      ) : null}
      {history.rows.length === 0 ? (
        <p>{t("history.empty")}</p>
      ) : (
        <ul className="status__history" data-testid="history-entries">
          {history.rows.map((fact) => {
            const action = historyActionLabel(t, fact.action) ?? fact.action;
            return (
              <li key={fact.id}>
                {action} · {fact.actorName ?? t("contacts.hidden")} ·{" "}
                <time dateTime={fact.occurredAt}>{time.format(new Date(fact.occurredAt))}</time>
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
                {fact.outcome === "failed" ? ` · ${t("history.failed")}` : null}
                {fact.canUndo ? (
                  <form action={undoHistoryAction}>
                    <input type="hidden" name="kind" value={kind} />
                    <input type="hidden" name="record" value={id} />
                    <input type="hidden" name="fact" value={fact.id} />
                    <button className="button" type="submit">
                      {t("history.undo")}
                    </button>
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
