// SPDX-License-Identifier: AGPL-3.0-only
import type { HistoryKind, RecordHistory } from "@weft/core";
import type { MessageKey, Translate } from "../../i18n/translate";
import { errorKey } from "../../lib/forms";
import { undoHistoryAction } from "./actions";
import { historyPath } from "./path";

const LABELS = {
  "core.contact.custom_value_changed": "custom.history",
  "core.contact.private_custom_value_changed": "custom.history",
  "core.contact.created": "history.action.created",
  "core.contact.note_added": "history.action.noted",
  "core.contact.phone_changed": "history.action.phone",
  "core.contact.status_changed": "history.action.status",
  "core.contact.became_customer": "history.action.customer",
  "core.contact.merged": "history.action.merged",
  "core.contact.unmerged": "history.action.unmerged",
  "core.contact.relation_changed": "history.action.relation",
  "core.contact.activity_added": "history.action.activity",
  "core.contact.task_changed": "history.action.task",
  "core.contact.file_added": "history.action.fileAdded",
  "core.contact.file_removed": "history.action.fileRemoved",
  "core.contact.file_restored": "history.action.fileRestored",
  "core.contact.file_capability_created": "history.action.fileLinked",
  "core.contact.file_capability_revoked": "history.action.fileRevoked",
  "core.contact_status.created": "history.action.statusCreated",
  "core.contact_status.changed": "history.action.statusEdited",
  "core.contact_status.moved": "history.action.statusMoved",
  "core.company_theme.changed": "history.action.themeChanged",
  "core.record_type.defined": "records.history.defined",
  "core.record_type.versioned": "records.history.versioned",
  "core.record.created": "records.history.created",
  "core.record.changed": "records.history.changed",
  "core.record.deleted": "records.history.deleted",
  "core.record.link_added": "records.history.linked",
  "core.record.link_removed": "records.history.unlinked",
} as const satisfies Record<string, MessageKey>;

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
            const key = LABELS[fact.action as keyof typeof LABELS];
            const action = key === undefined ? fact.action : t(key);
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
