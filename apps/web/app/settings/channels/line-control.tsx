// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useEffect, useState, useTransition } from "react";
import { controlWebLineAction } from "./actions";

export function LineControl({
  session,
  labels,
  states,
}: {
  session: string;
  labels: Record<"status" | "start" | "logout" | "qr" | "expired", string>;
  /** What each state of the line means, in words. */
  states: Record<string, string>;
}) {
  const [result, set] = useState<{ status: string; qr?: string; expires?: number }>();
  const [pending, start] = useTransition();
  useEffect(() => {
    if (!result?.expires) return;
    const clear = () => set({ status: "expired" });
    const timer = setTimeout(clear, Math.max(0, result.expires - Date.now()));
    window.addEventListener("pagehide", clear);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", clear);
    };
  }, [result]);
  return (
    <div className="form form--inline">
      {(["status", "start", "qr", "logout"] as const).map((action) => (
        <button
          key={action}
          type="button"
          className="button"
          disabled={pending}
          onClick={() => {
            set(undefined);
            start(async () => {
              set(await controlWebLineAction(session, action));
            });
          }}
        >
          {labels[action]}
        </button>
      ))}
      <output>
        {result
          ? result.status === "expired"
            ? labels.expired
            : (states[result.status] ?? states.failed)
          : null}
      </output>
      {result?.qr ? <img src={result.qr} alt={labels.qr} width="240" height="240" /> : null}
    </div>
  );
}
