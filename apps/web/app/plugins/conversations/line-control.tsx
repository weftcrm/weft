// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useEffect, useState, useTransition } from "react";
import { controlWebLineAction } from "./actions";

export function LineControl({
  session,
  labels,
}: {
  session: string;
  labels: Record<"status" | "start" | "logout" | "qr" | "expired", string>;
}) {
  const [result, set] = useState<{ status: string; qr?: string; expires?: number }>();
  const [pending, start] = useTransition();
  useEffect(() => {
    if (!result?.expires) return;
    const clear = () => set({ status: labels.expired });
    const timer = setTimeout(clear, Math.max(0, result.expires - Date.now()));
    window.addEventListener("pagehide", clear);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", clear);
    };
  }, [result, labels.expired]);
  return (
    <div>
      {(["status", "start", "qr", "logout"] as const).map((action) => (
        <button
          key={action}
          type="button"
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
      <output>{result?.status}</output>
      {result?.qr ? <img src={result.qr} alt={labels.qr} width="240" height="240" /> : null}
    </div>
  );
}
