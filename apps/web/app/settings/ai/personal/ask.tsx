// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useEffect, useRef, useState } from "react";

export function Ask({
  provider,
  label,
  send,
  cancel,
  failed,
  uncertain,
  unanswered,
}: {
  provider: string;
  label: string;
  send: string;
  cancel: string;
  failed: string;
  uncertain: string;
  unanswered: string;
}) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  useEffect(() => () => active.current?.abort(), []);
  return (
    <form
      method="post"
      autoComplete="off"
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
            // Anything without the app's own marker, such as a proxy 502, is uncertain.
            setAnswer(
              response.status === 403
                ? failed
                : response.headers.get("x-weft-outcome") === "unanswered"
                  ? unanswered
                  : uncertain,
            );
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
      <label>
        {label}
        <textarea required maxLength={65536} disabled={busy} />
      </label>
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
      <p role="status" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {answer}
      </p>
    </form>
  );
}
