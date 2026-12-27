// SPDX-License-Identifier: AGPL-3.0-only
// Handing the contact to a colleague, in two steps of one dialog: the person,
// then what stops or stays closed for that person. The linked relatives pass
// too with one box: all of them or none. The database checks everything again.
import { type ContactHandover, HANDOVER_STOPS, type HandoverStop, takeMarks } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { staysText } from "../../../lib/contacts";
import { Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { handOverAction, takeCardAction } from "../actions";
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

/** What stays with the person who gives: `when` says for which state of the relatives' box. */
function Stays({ t, count, when }: { t: Translate; count: number; when: "alone" | "together" }) {
  return staysText(t, count).map((text) => (
    <p className="field__hint" data-stays={when} key={when}>
      {text}
    </p>
  ));
}

/** One box for all the relatives; unavailable, and silent on the reason, when one cannot pass. */
function Family({
  t,
  family,
  person,
}: {
  t: Translate;
  family: ContactHandover["family"];
  person: string;
}) {
  if (family?.length === 0) return null;
  const stops = HANDOVER_STOPS.filter((stop) =>
    family?.some((member) => member.stops.includes(stop)),
  );
  return (
    <div className="field">
      <label className="choices__option">
        <input
          type="checkbox"
          name="family"
          value={family?.map((member) => `${member.id}:${member.from}`).join(",")}
          disabled={family === null}
          aria-describedby={family === null ? "give-family-hint" : undefined}
        />
        {t("contacts.give.family")}
        {family ? `: ${family.map((member) => member.name).join(", ")}` : null}
      </label>
      {family === null ? (
        <p className="field__hint" id="give-family-hint">
          {t("contacts.give.family.unavailable", { person })}
        </p>
      ) : null}
      <Stops t={t} stops={stops} person={person} />
    </div>
  );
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
          <Stays t={t} count={view.stays} when="alone" />
          <Family t={t} family={view.family} person={receiver.name} />
          {view.family?.length ? <Stays t={t} count={view.familyStays} when="together" /> : null}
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

export function TakeCard({
  t,
  contact,
  from,
  back,
}: {
  t: Translate;
  contact: string;
  from: string;
  back: string;
}) {
  return (
    <RecordDialog
      id="take"
      label={t("contacts.take")}
      close={t("shell.shortcuts.close")}
      trigger={t("contacts.take")}
    >
      <h2 className="room__heading">{t("contacts.take")}</h2>
      <form className="form" action={takeCardAction} data-quick-submit="">
        <input type="hidden" name="contact" value={contact} />
        <input
          type="hidden"
          name="takeContact"
          value={takeMarks({ id: contact, from, family: null }).contact}
        />
        <input type="hidden" name="return" value={back} />
        <p className="room__text">{t("contacts.take.card")}</p>
        <Stops t={t} stops={["quotes", "consents", "replies"]} person="" />
        <Submit label={t("contacts.take.confirm")} />
      </form>
    </RecordDialog>
  );
}
