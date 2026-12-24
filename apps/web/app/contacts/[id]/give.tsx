// SPDX-License-Identifier: AGPL-3.0-only
// Handing the contact to a colleague, in two steps of one dialog: the person,
// then what stops or stays closed for that person. The names of the relatives
// who can pass too are chosen here. The database checks everything again.
import type { ContactHandover, HandoverStop } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { handOverAction } from "../actions";
import { RecordDialog } from "./record-controls";

function Stops({
  t,
  stops,
  person,
}: {
  t: Translate;
  stops: readonly HandoverStop[];
  person: string;
}) {
  return stops.length ? (
    <ul className="room__list field__hint">
      {stops.map((stop) => (
        <li key={stop}>{t(`contacts.give.stops.${stop}`, { person })}</li>
      ))}
    </ul>
  ) : null;
}

export function Give({
  t,
  contact,
  back,
  view,
  to,
}: {
  t: Translate;
  contact: string;
  back: string;
  view: ContactHandover;
  to: string | null;
}) {
  const receiver = view.people.find((person) => person.id === to);
  return (
    <RecordDialog
      id="give"
      label={t("contacts.give")}
      close={t("shell.shortcuts.close")}
      show={receiver !== undefined}
      trigger={t("contacts.give")}
    >
      <h2 className="room__heading">
        {receiver ? t("contacts.give.to", { person: receiver.name }) : t("contacts.give")}
      </h2>
      {receiver ? (
        <form className="form" action={handOverAction} data-quick-submit="">
          <input type="hidden" name="contact" value={contact} />
          <input type="hidden" name="return" value={back} />
          <input type="hidden" name="from" value={view.from} />
          <input type="hidden" name="to" value={receiver.id} />
          {view.stops.length ? null : <p className="room__text">{t("contacts.give.nothing")}</p>}
          <Stops t={t} stops={view.stops} person={receiver.name} />
          {view.family.length ? (
            <fieldset className="choices">
              <legend className="field__label">{t("contacts.give.family")}</legend>
              {view.family.map((member) => (
                <div key={member.id}>
                  <label className="choices__option">
                    <input type="checkbox" name="family" value={`${member.id}:${member.from}`} />
                    {member.name}
                  </label>
                  <Stops t={t} stops={member.stops} person={receiver.name} />
                </div>
              ))}
            </fieldset>
          ) : null}
          <Submit label={t("contacts.give.confirm")} primary />
        </form>
      ) : view.people.length ? (
        <form className="form" method="get" data-quick-submit="">
          <input type="hidden" name="from" value={back} />
          <Select
            name="giveTo"
            label={t("contacts.field.assignee")}
            options={view.people.map(({ id, name }) => ({ value: id, label: name }))}
          />
          <Submit label={t("contacts.give.next")} />
        </form>
      ) : (
        <p className="room__text">{t("contacts.give.nobody")}</p>
      )}
    </RecordDialog>
  );
}
