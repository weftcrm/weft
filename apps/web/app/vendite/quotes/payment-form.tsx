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
import type { Locale } from "../../../i18n/locale";
import { translator } from "../../../i18n/translate";
import { formatMinor, parseEuros } from "../../../lib/money";
import { Submit } from "../../../ui/submit";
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

interface ReversalProps {
  options: { id: string; details: string; left: string }[];
  locale: Locale;
  currency: string;
  document: string;
  net: string;
  children: ReactNode;
}

/** Never carry confirmation across an answer, even when the same receipt is still open. */
export function Reversal(props: ReversalProps) {
  const { state } = useContext(Sent);
  return <ReversalFields key={`${state.attempt}:${props.net}`} {...props} />;
}

function ReversalFields({ options, locale, currency, document, net, children }: ReversalProps) {
  const { values } = useContext(Kept);
  const t = translator(locale);
  const money = (value: bigint) => `${formatMinor(value, locale)} ${currency}`;
  const [id, choose] = useState(values.movement ?? "");
  const selected = options.find((row) => row.id === id);
  const [partial, setPartial] = useState(values.scope === "part");
  const [typed, setTyped] = useState(values.amount ?? "");
  const left = BigInt(selected?.left ?? 0);
  const amount = partial ? parseEuros(typed) : left;
  const valid = amount !== null && amount > 0n && (!partial || amount < left);
  const [paused, pause] = useState(false);
  const [review, setReview] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (review !== null) dialog.current?.showModal();
  }, [review]);
  return (
    <>
      <fieldset className="form" style={{ overflowWrap: "anywhere" }}>
        <legend>{t("payment.movement")}</legend>
        <p className="field__hint">{t("payment.match")}</p>
        {options.map((row, index) => (
          <label key={row.id} className="field">
            <span>
              <input
                ref={index === 0 ? first : undefined}
                type="radio"
                name="movement"
                checked={row === selected}
                required
                value={row.id}
                onChange={() => {
                  choose(row.id);
                  pause(false);
                }}
              />{" "}
              <code>{row.id}</code>
            </span>
            <span>{row.details}</span>
            <strong>
              {t("payment.left")} {money(BigInt(row.left))}
            </strong>
          </label>
        ))}
      </fieldset>
      {paused ? (
        <p className="form__notice" role="status">
          {t("payment.paused")}
        </p>
      ) : null}
      <fieldset className="form">
        <legend>{t("payment.amount")}</legend>
        <label>
          <input
            type="radio"
            name="scope"
            value="all"
            checked={!partial}
            onChange={() => setPartial(false)}
          />{" "}
          {t("payment.all")}
          {selected ? ` · ${money(left)}` : ""}
        </label>
        <label>
          <input
            type="radio"
            name="scope"
            value="part"
            checked={partial}
            onChange={() => setPartial(true)}
          />{" "}
          {t("payment.part")}
        </label>
        {partial ? (
          <label className="field">
            {t("payment.amount")} ({currency})
            <input
              className="field__input"
              name="amount"
              required
              inputMode="decimal"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
        ) : (
          <input type="hidden" name="amount" value={formatMinor(left, locale)} />
        )}
        <span className="field__hint" aria-live="polite">
          {selected
            ? valid
              ? `${t("payment.after")} ${money(left - amount)}`
              : t("payment.range", { amount: money(left) })
            : null}
        </span>
      </fieldset>
      {children}
      <div className="form form--inline">
        <button
          type="button"
          className="button"
          disabled={!selected || !valid}
          onClick={(event) => {
            const form = event.currentTarget.form;
            if (!form?.reportValidity()) return;
            const label = (key: string) =>
              (form.elements.namedItem(key) as HTMLSelectElement | null)?.selectedOptions[0]
                ?.textContent;
            setReview(
              [new FormData(form).get("paidOn"), label("means"), label("account"), label("reason")]
                .filter(Boolean)
                .join(" · "),
            );
          }}
        >
          {t("payment.review")}
        </button>
        <button
          type="button"
          className="button button--ghost"
          onClick={() => {
            choose("");
            pause(true);
            first.current?.focus();
          }}
        >
          {t("payment.pause")}
        </button>
      </div>
      {review !== null && selected && valid ? (
        <dialog
          ref={dialog}
          className="dialog"
          aria-label={t("payment.review")}
          onClose={() => setReview(null)}
        >
          <div className="dialog__body" style={{ overflowWrap: "anywhere" }}>
            <h3 className="dialog__title">
              {t("payment.review")} · {document}
            </h3>
            <div>
              {t("payment.reference")} <code>{id}</code>
              <br />
              {selected.details}
            </div>
            <div>
              <strong>
                {t("payment.reversal")} {money(amount)}
              </strong>
              <br />
              {review}
            </div>
            <div>
              {t("payment.after")} {money(left - amount)}
              <br />
              {t("payment.netAfter")} {money(BigInt(net) - amount)}
            </div>
            <p className="field__hint">{t("payment.ledgerOnly")}</p>
            <input type="hidden" name="reviewed" value={id} />
            <input type="hidden" name="reviewedAmount" value={amount.toString()} />
            <input type="hidden" name="seenLeft" value={selected.left} />
            <input type="hidden" name="seenNet" value={net} />
            <label>
              <input type="checkbox" name="confirmed" required />{" "}
              {t("payment.checked", { id, amount: money(amount) })}
            </label>
            <div className="dialog__actions">
              <button
                type="button"
                className="button button--ghost"
                onClick={() => dialog.current?.close()}
              >
                {t("payment.edit")}
              </button>
              <Submit label={t("payment.reverse")} />
            </div>
          </div>
        </dialog>
      ) : null}
    </>
  );
}
