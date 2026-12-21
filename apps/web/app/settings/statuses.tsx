// SPDX-License-Identifier: AGPL-3.0-only
// The statuses of the contacts (S15), for a person whose roles manage them:
// the owner. Every status has a type that never changes (open, customer,
// lost); the owner renames a status, changes its colour, moves it up or down
// among its siblings, and adds statuses of the first level or sub-statuses,
// which take the type of their parent. Renaming never changes the type, so
// what Weft does by type (a contact becoming a customer, D7) keeps working.
// The forms are in actions.ts; the database checks every change again.
import {
  type AgendaOption,
  CONTACT_STATUS_COLOURS,
  CONTACT_STATUS_LIMITS,
  CONTACT_STATUS_TYPES,
  type ContactStatus,
  managesContactStatuses,
  type PersonActor,
  readAgendaOptions,
  readContactStatuses,
  statusHue,
} from "@weft/core";
import type { Translate } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import {
  badgeClass,
  STATUS_DONE,
  STATUS_ERRORS,
  STATUSES_ANCHOR,
  statusName,
} from "../../lib/contact-statuses";
import { businessPool } from "../../lib/database";
import { errorKey } from "../../lib/forms";
import { FormError, Input, Select } from "../../ui/input";
import {
  agendaOptionAction,
  createStatusAction,
  editStatusAction,
  moveStatusAction,
} from "./actions";

/** The statuses as `person` may manage them, or undefined when their roles do not. */
export async function readStatusesFor(
  person: PersonActor,
): Promise<{ statuses: readonly ContactStatus[]; options: AgendaOption[] } | undefined> {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return undefined;
  try {
    if (!(await managesContactStatuses(pool, companyId, person))) return undefined;
    return {
      statuses: await readContactStatuses(pool, companyId, person),
      options: await readAgendaOptions(pool, companyId, person),
    };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "42501") return undefined;
    throw error;
  }
}

function colourOptions(t: Translate) {
  return CONTACT_STATUS_COLOURS.map((colour) => ({
    value: colour,
    label: t(`settings.statuses.colour.${colour}`),
  }));
}

function StatusItem({
  t,
  status,
  first,
  last,
}: {
  t: Translate;
  status: ContactStatus;
  first: boolean;
  last: boolean;
}) {
  const sub = status.parentId !== null;
  return (
    <li
      className={sub ? "statuses__item statuses__item--sub" : "statuses__item"}
      data-testid={`status-${status.readyKey ?? status.id}`}
    >
      <p className="statuses__meta">
        <span className={badgeClass(status.colour)}>{statusName(t, status)}</span>{" "}
        {t("settings.statuses.type")}: {t(`contacts.status.type.${status.type}`)}
      </p>
      <form className="form form--inline" action={editStatusAction}>
        <input type="hidden" name="status" value={status.id} />
        {/* No native maxlength: a browser counts UTF-16 units, the server
            counts characters, so an emoji would stop the field early. */}
        <Input
          name="label"
          label={t("settings.statuses.label")}
          hint={
            status.readyKey === null
              ? t("settings.statuses.add.label.hint", CONTACT_STATUS_LIMITS)
              : t("settings.statuses.label.hint", CONTACT_STATUS_LIMITS)
          }
          autoComplete="off"
          defaultValue={status.label ?? ""}
          required={status.readyKey === null}
        />
        <Select
          name="colour"
          label={t("settings.statuses.colour")}
          // A key from before S24b (grey, orange) selects the hue it became:
          // a key the list lacks would select its first option, and saving
          // the form would change the colour unasked.
          defaultValue={statusHue(status.colour) ?? status.colour}
          options={colourOptions(t)}
        />
        <button type="submit" className="button">
          {t("settings.statuses.save")}
        </button>
      </form>
      <p>
        <a href={`/settings?historyStatus=${status.id}#record-history`}>{t("history.heading")}</a>
      </p>
      <div className="statuses__moves">
        {first ? null : (
          <form action={moveStatusAction}>
            <input type="hidden" name="status" value={status.id} />
            <input type="hidden" name="direction" value="up" />
            <button type="submit" className="button">
              {t("settings.statuses.up")}
            </button>
          </form>
        )}
        {last ? null : (
          <form action={moveStatusAction}>
            <input type="hidden" name="status" value={status.id} />
            <input type="hidden" name="direction" value="down" />
            <button type="submit" className="button">
              {t("settings.statuses.down")}
            </button>
          </form>
        )}
      </div>
    </li>
  );
}

export function StatusesSection({
  t,
  statuses,
  options = [],
  answer,
}: {
  t: Translate;
  statuses: readonly ContactStatus[];
  options?: AgendaOption[];
  answer: unknown;
}) {
  const done = errorKey(STATUS_DONE, answer);
  const error = errorKey(STATUS_ERRORS, answer);
  const siblings = (status: ContactStatus) =>
    statuses.filter((other) => other.parentId === status.parentId);
  const tops = statuses.filter((status) => status.parentId === null);
  return (
    <section
      className="room__section"
      id={STATUSES_ANCHOR}
      aria-labelledby="settings-statuses"
      data-testid="statuses"
    >
      <h2 className="room__heading" id="settings-statuses">
        {t("settings.statuses.heading")}
      </h2>
      <p className="room__text">{t("settings.statuses.intro")}</p>
      {done === undefined ? null : (
        <p className="form__notice" role="status">
          {t(`settings.statuses.done.${done}`)}
        </p>
      )}
      <FormError
        text={
          error === undefined
            ? undefined
            : t(`settings.statuses.error.${error}`, CONTACT_STATUS_LIMITS)
        }
      />
      <details open={done === "configured" || undefined}>
        <summary>{t("agenda.options")}</summary>
        {statuses.map((status) => {
          const option = options.find((o) => o.statusId === status.id);
          return (
            <form
              className="form form--inline"
              action={agendaOptionAction}
              key={option?.revision ?? status.id}
            >
              <input type="hidden" name="statusId" value={status.id} />
              <Input
                name="days"
                label={`${statusName(t, status)} · ${t("agenda.defaultDays")}`}
                autoComplete="off"
                type="number"
                min={0}
                max={36500}
                required={false}
                defaultValue={String(option?.days ?? "")}
              />
              <OptionButtons t={t} option={option} />
            </form>
          );
        })}
        {[...options.filter((o) => o.code), undefined].map((option) => (
          <form
            className="form form--inline"
            key={option?.revision ?? "new"}
            action={agendaOptionAction}
            data-testid={`outcome-${option?.code ?? "new"}`}
          >
            {option?.code ? (
              <>
                <strong>{option.code}</strong>
                <input type="hidden" name="code" value={option.code} />
              </>
            ) : (
              <Input name="code" label={t("agenda.code")} maxLength={64} autoComplete="off" />
            )}
            <Input
              name="en"
              label={t("agenda.en")}
              autoComplete="off"
              maxLength={100}
              defaultValue={option?.en ?? ""}
            />
            <Input
              name="it"
              label={t("agenda.it")}
              autoComplete="off"
              maxLength={100}
              defaultValue={option?.it ?? ""}
            />
            <label>
              <input type="checkbox" name="active" defaultChecked={option?.active ?? true} />
              {t("agenda.active")}
            </label>
            <OptionButtons t={t} option={option} />
          </form>
        ))}
      </details>
      <ul className="statuses">
        {statuses.map((status) => {
          const row = siblings(status);
          return (
            <StatusItem
              key={status.id}
              t={t}
              status={status}
              first={row[0]?.id === status.id}
              last={row.at(-1)?.id === status.id}
            />
          );
        })}
      </ul>
      <h3 className="room__heading">{t("settings.statuses.add.heading")}</h3>
      <form className="form" action={createStatusAction}>
        <Select
          name="parent"
          label={t("settings.statuses.add.parent")}
          hint={t("settings.statuses.add.parent.hint")}
          required={false}
          defaultValue=""
          options={[
            { value: "", label: t("settings.statuses.add.parent.none") },
            ...tops.map((status) => ({ value: status.id, label: statusName(t, status) })),
          ]}
        />
        <Select
          name="type"
          label={t("settings.statuses.type")}
          defaultValue="open"
          options={CONTACT_STATUS_TYPES.map((type) => ({
            value: type,
            label: t(`contacts.status.type.${type}`),
          }))}
        />
        <Input
          name="label"
          label={t("settings.statuses.label")}
          hint={t("settings.statuses.add.label.hint", CONTACT_STATUS_LIMITS)}
          autoComplete="off"
        />
        <Select
          name="colour"
          label={t("settings.statuses.colour")}
          defaultValue="gray"
          options={colourOptions(t)}
        />
        <button type="submit" className="button button--primary">
          {t("settings.statuses.add.submit")}
        </button>
      </form>
    </section>
  );
}

function OptionButtons({ t, option }: { t: Translate; option: AgendaOption | undefined }) {
  return (
    <>
      <input type="hidden" name="revision" value={option?.revision ?? ""} />
      <button className="button" type="submit">
        {t("agenda.save")}
      </button>
      {option?.canRestore ? (
        <button type="submit" className="button" formNoValidate name="restore">
          {t("agenda.restore")}
        </button>
      ) : null}
    </>
  );
}
