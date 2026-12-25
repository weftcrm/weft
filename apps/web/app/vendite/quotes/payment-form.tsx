// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The forms of the payments. A refused save comes back as form state: the notice stands in the
// form that was sent and takes the focus, and the fields hold what the person typed, so nothing
// is lost and nothing typed goes into the address. Only the confirmation is asked again.
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useActionState,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { PaymentState } from "./actions";

const Sent = createContext<{
  state: PaymentState;
  send: (form: FormData) => void;
  refused: string;
}>({ state: { attempt: 0 }, send: () => undefined, refused: "" });
const Kept = createContext<{ values: Readonly<Record<string, string>>; attempt: number }>({
  values: {},
  attempt: 0,
});

function Notice({ role, children }: { role: "alert" | "status"; children: ReactNode }) {
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => notice.current?.focus(), []);
  return (
    <p
      ref={notice}
      tabIndex={-1}
      className={role === "alert" ? "form__error" : "form__notice"}
      role={role}
    >
      {children}
    </p>
  );
}

/** One answer for all the forms inside. `forms` names those on the page now. */
export function PaymentForms({
  action,
  forms,
  saved,
  refused,
  children,
}: {
  action: (previous: PaymentState, form: FormData) => Promise<PaymentState>;
  forms: readonly string[];
  saved: string;
  refused: string;
  children: ReactNode;
}) {
  const [state, send] = useActionState(action, { attempt: 0 });
  // A colleague may have paid the rest meanwhile, and the form that was sent is gone.
  const gone = state.refused !== undefined && !forms.includes(state.refused);
  return (
    <Sent value={{ state, send, refused }}>
      {state.saved ? (
        <Notice key={state.attempt} role="status">
          {saved}
        </Notice>
      ) : gone ? (
        <Notice key={state.attempt} role="alert">
          {refused}
        </Notice>
      ) : null}
      {children}
    </Sent>
  );
}

export function PaymentForm({
  name,
  request,
  refused,
  children,
  ...props
}: { name: string; request: string; refused?: string; children: ReactNode } & Omit<
  ComponentProps<"form">,
  "action"
>) {
  const { state, send, refused: usual } = useContext(Sent);
  const mine = state.refused === name;
  const kept = mine
    ? { values: state.values ?? {}, attempt: state.attempt }
    : { values: {}, attempt: 0 };
  return (
    <form className="form" action={send} {...props}>
      {mine ? (
        <Notice key={state.attempt} role="alert">
          {refused ?? usual}
        </Notice>
      ) : null}
      <input type="hidden" name="form" value={name} />
      <input type="hidden" name="request" value={(mine && state.request) || request} />
      <Kept value={kept}>{children}</Kept>
    </form>
  );
}

/** A closed part that stays open when a form in it was refused. */
export function PaymentDetails({
  forms,
  ...props
}: { forms: readonly string[] } & ComponentProps<"details">) {
  const { refused } = useContext(Sent).state;
  return <details open={refused !== undefined && forms.includes(refused)} {...props} />;
}

type Field = { name: string; label: ReactNode };

export function KeptInput({
  name,
  label,
  defaultValue,
  ...props
}: Field & ComponentProps<"input">) {
  const { values, attempt } = useContext(Kept);
  return (
    <label className="field">
      {label}
      <input
        key={attempt}
        className="field__input"
        name={name}
        defaultValue={values[name] ?? defaultValue}
        {...props}
      />
    </label>
  );
}

/** When the first instalment is due, or that nobody agreed on a day yet. */
export function PlanDate(props: { label: string; undated: string }) {
  const { attempt } = useContext(Kept);
  return <PlanDateFields key={attempt} {...props} />;
}

function PlanDateFields({ label, undated }: { label: string; undated: string }) {
  const { values } = useContext(Kept);
  const [open, setOpen] = useState(values.undated === "on");
  return (
    <>
      <KeptInput
        label={label}
        type="date"
        name="firstDue"
        min="2000-01-01"
        max="2099-12-31"
        required={!open}
        disabled={open}
      />
      <label>
        <input
          type="checkbox"
          name="undated"
          defaultChecked={open}
          onChange={(event) => setOpen(event.target.checked)}
        />{" "}
        {undated}
      </label>
    </>
  );
}

export function KeptSelect({ name, label, ...props }: Field & ComponentProps<"select">) {
  const { values, attempt } = useContext(Kept);
  return (
    <label className="field">
      {label}
      <select
        key={attempt}
        className="field__input"
        name={name}
        defaultValue={values[name]}
        {...props}
      />
    </label>
  );
}
