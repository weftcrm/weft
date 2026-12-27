// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { viewRetainedSaleAction } from "./actions";

type Labels = {
  item: string;
  open: string;
  reason: string;
  submit: string;
  close: string;
  denied: string;
};

export function SaleReader(labels: Labels) {
  const [visible, setVisible] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Discard the whole form, including any late reply, before a history restore.
    const hide = () => flushSync(() => setVisible(false));
    window.addEventListener("pagehide", hide);
    window.addEventListener("popstate", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("popstate", hide);
    };
  }, []);
  return (
    <>
      <button
        className="button"
        ref={trigger}
        type="button"
        aria-expanded={visible}
        onClick={() => setVisible(!visible)}
      >
        {labels.open}
      </button>
      {visible && (
        <Reader
          labels={labels}
          onClose={() => {
            setVisible(false);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}

function Reader({ labels, onClose }: { labels: Labels; onClose: () => void }) {
  const [lines, setLines] = useState<string[] | null>();
  const [pending, setPending] = useState(false);
  const reason = useRef<HTMLInputElement>(null);
  const details = useRef<HTMLElement>(null);
  useEffect(() => {
    if (lines) details.current?.focus();
    else reason.current?.focus();
  }, [lines]);
  return (
    <div className="form">
      {lines ? (
        <section ref={details} tabIndex={-1} aria-label={labels.open}>
          {lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: immutable snapshot with repeated lines
            <p key={`${index}-${line}`}>{line}</p>
          ))}
        </section>
      ) : (
        <form
          className="form"
          method="post"
          autoComplete="off"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            event.currentTarget.reset();
            setPending(true);
            try {
              setLines(await viewRetainedSaleAction(form));
            } catch {
              setLines(null);
            } finally {
              setPending(false);
            }
          }}
        >
          <input type="hidden" name="item" value={labels.item} />
          <label className="field">
            {labels.reason}
            <input
              className="field__input"
              ref={reason}
              name="reason"
              maxLength={500}
              required
              pattern=".*\S.*"
            />
          </label>
          {lines === null && (
            <p className="form__error" role="alert">
              {labels.denied}
            </p>
          )}
          <button className="button" disabled={pending} type="submit">
            {labels.submit}
          </button>
        </form>
      )}
      <button type="button" className="button" onClick={onClose}>
        {labels.close}
      </button>
    </div>
  );
}
