// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The answer of the forms that change a call or an appointment. A refusal comes back as state
// of the page and not in the address: it stands in the row that was sent and takes the focus,
// the row stays open, and the time that the person typed stays in its field.
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useActionState,
  useContext,
} from "react";
import { type AppointmentAnswer, changeAppointmentAction } from "../app/contacts/actions";
import { Input, Select } from "./input";
import { Refusal } from "./kept-forms";

const Sent = createContext<{
  answer: AppointmentAnswer;
  send: (form: FormData) => void;
  texts: Readonly<Record<string, string>>;
}>({ answer: { attempt: 0 }, send: () => undefined, texts: {} });

/** The typed time, for a page that has no field for it any more. */
function Typed({ label, locale }: { label: string; locale: string }) {
  const { typed } = useContext(Sent).answer;
  if (!typed) return null;
  const time = new Date(`${typed}Z`);
  // The clock of the shop, as typed: no zone may move it.
  const words = Number.isNaN(time.valueOf())
    ? typed
    : new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      }).format(time);
  return ` ${label} ${words}.`;
}

/** One answer for all the rows inside. `rows` names those that the page can change now. */
export function AppointmentForms({
  rows,
  texts,
  notice,
  gone,
  typed,
  open,
  locale,
  children,
}: {
  rows: readonly string[];
  texts: Readonly<Record<string, string>>;
  /** What the last saved change did. A refusal after it takes its place. */
  notice: ReactNode;
  gone: string;
  typed: string;
  open: string;
  locale: string;
  children: ReactNode;
}) {
  const [answer, send] = useActionState(changeAppointmentAction, { attempt: 0 });
  const { problem, row, contact, attempt } = answer;
  // A colleague may have moved it to another day, or taken the contact.
  const left = row !== undefined && !rows.includes(row);
  return (
    <Sent value={{ answer, send, texts }}>
      {problem === undefined ? (
        notice
      ) : row === undefined || left ? (
        <Refusal key={attempt}>
          {texts[problem] ?? texts.failed}
          {left ? (
            <>
              {` ${gone}`}
              <Typed label={typed} locale={locale} />{" "}
              <a href={`/contacts/${contact}#activities`}>{open}</a>
            </>
          ) : null}
        </Refusal>
      ) : null}
      {children}
    </Sent>
  );
}

/** The refusal of this row. `now` says how it is after a change of somebody else. */
export function RowRefusal({
  row,
  now,
  typed,
  locale,
}: {
  row: string;
  now?: string;
  /** Only where the field of the time is gone. */
  typed?: string;
  locale: string;
}) {
  const { answer, texts } = useContext(Sent);
  if (answer.problem === undefined || answer.row !== row) return null;
  return (
    <Refusal key={answer.attempt}>
      {texts[answer.problem] ?? texts.failed}
      {now && answer.problem === "stale" ? ` ${now}` : null}
      {typed ? <Typed label={typed} locale={locale} /> : null}
    </Refusal>
  );
}

export function AppointmentForm(props: Omit<ComponentProps<"form">, "action">) {
  return <form action={useContext(Sent).send} {...props} />;
}

export function AppointmentPanel({ row, ...props }: { row: string } & ComponentProps<"details">) {
  const { answer } = useContext(Sent);
  return <details open={answer.row === row || undefined} {...props} />;
}

export function AppointmentTime({
  row,
  value,
  label,
  hint,
}: {
  row: string;
  value: string;
  label: string;
  hint: string;
}) {
  const { answer } = useContext(Sent);
  const kept = answer.row === row ? answer.typed : undefined;
  return (
    <Input
      key={kept === undefined ? "saved" : answer.attempt}
      name="localTime"
      type="datetime-local"
      label={label}
      hint={hint}
      autoComplete="off"
      defaultValue={kept ?? value}
    />
  );
}

/** Who follows the appointment. The choice of a refused change stays, like its time. */
export function AppointmentColleague({
  row,
  ...props
}: { row: string } & Omit<ComponentProps<typeof Select>, "name">) {
  const { answer } = useContext(Sent);
  const kept = answer.row === row ? answer.colleague : undefined;
  const still = props.options.some(({ value }) => value === kept);
  return (
    <Select
      key={still ? answer.attempt : "saved"}
      {...props}
      name="assignee"
      required={false}
      {...(still && kept !== undefined ? { defaultValue: kept } : {})}
    />
  );
}
