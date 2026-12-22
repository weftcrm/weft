// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { surplusPrices, surplusSettings } from "@weft/core";
import { useActionState } from "react";
import { Submit } from "../../../ui/submit";

type Prices = Awaited<ReturnType<typeof surplusPrices>> | null;
export function SurplusForm({
  labels,
  loadAction,
  saveAction,
}: {
  labels: typeof surplusSettings.en;
  loadAction: () => Promise<Prices>;
  saveAction: (data: FormData) => Promise<void>;
}) {
  const [prices, load, pending] = useActionState<Prices | undefined>(loadAction, undefined);
  return (
    <>
      <form action={load}>
        <Submit label={labels.load} />
      </form>
      {!pending &&
        prices !== undefined &&
        (!prices?.pairs.length ? (
          <p role="alert">{labels.unavailable}</p>
        ) : (
          <form className="form" action={saveAction}>
            <label className="field">
              {labels.choose}
              <select className="field__input" name="pair" required defaultValue="">
                <option value="" disabled>
                  —
                </option>
                {prices.pairs.map((p) => (
                  <option key={p.provider + " " + p.id} value={JSON.stringify(p)}>
                    {p.provider} · {p.id} · {p.input} / {p.output} / {p.reasoning ?? "—"} ·{" "}
                    {labels.probe} {p.probeMicro / 1000000} USD
                  </option>
                ))}
              </select>
            </label>
            <p>{labels.estimate}</p>
            <label className="field">
              {labels.limit}
              <input
                className="field__input"
                type="number"
                step="0.000001"
                min="0.000001"
                name="limit"
                required
              />
            </label>
            {(["budget", "pin", "fallback", "accept"] as const).map((name) => (
              <label key={name}>
                <input type="checkbox" required name={name} /> {labels[name]}
              </label>
            ))}
            <label>
              <input type="checkbox" name="health" /> {labels.health}
            </label>
            <Submit primary label={labels.save} />
          </form>
        ))}
    </>
  );
}
