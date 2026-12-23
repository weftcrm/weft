// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

/** The sentence for a question without an answer. Anything without the app's
 * own marker, such as a proxy 502, is uncertain. */
export function failureText(
  { status, headers }: Pick<Response, "status" | "headers">,
  texts: { failed: string; uncertain: string; unanswered: string; reasons: Record<string, string> },
) {
  if (status === 403) return texts.failed;
  if (headers.get("x-weft-outcome") !== "unanswered") return texts.uncertain;
  // Own entries only: "constructor" is also a property of every object.
  const why = headers.get("x-weft-reason") ?? "";
  return (Object.hasOwn(texts.reasons, why) && texts.reasons[why]) || texts.unanswered;
}

export function Ask({
  provider,
  label,
  placeholder,
  note,
  send,
  cancel,
  failed,
  uncertain,
  unanswered,
  reasons,
  children,
}: {
  provider: string;
  label: string;
  placeholder: string;
  /** Says that this is only a test and the program sees no CRM data. */
  note: ReactNode;
  send: string;
  cancel: string;
  failed: string;
  uncertain: string;
  unanswered: string;
  /** Why there is no answer and what to do, by the reason of the executor. */
  reasons: Record<string, string>;
  /** Further actions of the card, shown in the same row as Ask. */
  children?: ReactNode;
}) {
  const id = useId();
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  useEffect(() => () => active.current?.abort(), []);
  return (
    <form
      method="post"
      autoComplete="off"
      className="signin__ask"
      onSubmit={async (event) => {
        event.preventDefault();
        if (active.current) return;
        const field = event.currentTarget.querySelector("textarea");
        if (!field) return;
        const controller = new AbortController();
        active.current = controller;
        setBusy(true);
        setAnswer("");
        try {
          const response = await fetch("/settings/ai/personal/ask", {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ provider, question: field.value }),
            signal: controller.signal,
          });
          if (!response.ok) {
            setAnswer(failureText(response, { failed, uncertain, unanswered, reasons }));
            return;
          }
          const text = await response.text();
          if (!controller.signal.aborted) {
            field.value = "";
            setAnswer(text);
          }
        } catch {
          setAnswer(uncertain);
        } finally {
          active.current = null;
          setBusy(false);
        }
      }}
    >
      <div className="field">
        <label className="field__label" htmlFor={id}>
          {label}
        </label>
        <textarea
          id={id}
          className="field__input signin__question"
          placeholder={placeholder}
          required
          maxLength={65536}
          disabled={busy}
        />
      </div>
      <p className="signin__hint">{note}</p>
      <div className="signin__actions">
        <button className="button" type="submit" disabled={busy}>
          {send}
        </button>
        {busy && (
          <button
            className="button"
            type="button"
            onClick={() => {
              active.current?.abort();
              setAnswer(uncertain);
            }}
          >
            {cancel}
          </button>
        )}
        {children}
      </div>
      <p
        role="status"
        className={answer ? "signin__answer" : "signin__answer signin__answer--empty"}
      >
        {answer}
      </p>
    </form>
  );
}
