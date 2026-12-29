// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The salesperson chooses one adult signer, one of that person's numbers and
// the language, confirms the signer is an adult, then hands over the device.
import type { SignatureCandidate } from "@weft/core";
import { useId, useState } from "react";

export interface SignText {
  signer: string;
  phone: string;
  phoneHint: string;
  language: string;
  italian: string;
  english: string;
  adult: string;
  adultHint: string;
  start: string;
  /** Labels of each signer, already formatted. */
  names: Record<string, string>;
  /** "Name: number ending in 1234", by phone id. */
  phones: Record<string, string>;
  /** The refusal of each reason, already formatted. */
  reasons: Record<string, string>;
  failed: string;
}

export function SignForm({
  quote,
  locale,
  candidates,
  versions,
  text,
}: {
  quote: string;
  locale: "it" | "en";
  candidates: SignatureCandidate[];
  versions: Record<"en" | "it", string>;
  text: SignText;
}) {
  const usable = candidates.filter((c) => c.problem === null && c.phones.length > 0);
  const [signer, setSigner] = useState(usable[0]?.id ?? "");
  const [language, setLanguage] = useState(locale);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ids = useId();
  const chosen = usable.find((c) => c.id === signer);
  return (
    <form
      className="form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        const data = new FormData(event.currentTarget);
        setBusy(true);
        setError("");
        try {
          const response = await fetch(`/vendite/quotes/${quote}/sign`, {
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              signer: data.get("signer"),
              phone: data.get("phone"),
              locale: data.get("locale"),
              adult: data.get("adult") === "yes",
            }),
          });
          if (response.ok) {
            const { url } = await response.json();
            // A hard navigation drops the client router and its in-memory pages.
            window.location.replace(url);
            return;
          }
          const body = response.status === 409 ? await response.json() : {};
          setError(text.failed.replace("{reason}", text.reasons[body.reason] ?? ""));
        } catch {
          setError(text.failed.replace("{reason}", ""));
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={busy} className="form">
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-signer`}>
            {text.signer}
          </label>
          <select
            id={`${ids}-signer`}
            className="field__input"
            name="signer"
            required
            value={signer}
            onChange={(event) => setSigner(event.target.value)}
          >
            {candidates.map((c) => (
              <option
                key={c.id}
                value={c.id}
                disabled={c.problem !== null || c.phones.length === 0}
              >
                {text.names[c.id]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-phone`}>
            {text.phone}
          </label>
          <select
            id={`${ids}-phone`}
            className="field__input"
            name="phone"
            required
            key={signer}
            aria-describedby={`${ids}-phone-hint`}
          >
            {chosen?.phones.map((p) => (
              <option key={p.id} value={p.id}>
                {text.phones[p.id]}
              </option>
            ))}
          </select>
          <p className="field__hint" id={`${ids}-phone-hint`}>
            {text.phoneHint}
          </p>
        </div>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-locale`}>
            {text.language}
          </label>
          <select
            id={`${ids}-locale`}
            className="field__input"
            name="locale"
            value={language}
            onChange={(event) => setLanguage(event.currentTarget.value === "en" ? "en" : "it")}
          >
            <option value="it">{text.italian}</option>
            <option value="en">{text.english}</option>
          </select>
          {versions[language] ? (
            <p className="field__hint" role="status">
              {versions[language]}
            </p>
          ) : null}
        </div>
        <div className="field">
          <label>
            <input
              type="checkbox"
              name="adult"
              value="yes"
              required
              aria-describedby={`${ids}-adult-hint`}
            />{" "}
            {text.adult}
          </label>
          <p className="field__hint" id={`${ids}-adult-hint`}>
            {text.adultHint}
          </p>
        </div>
        {error ? (
          <p className="form__error" role="alert">
            {error}
          </p>
        ) : null}
        <button className="button button--primary" type="submit">
          {text.start}
        </button>
      </fieldset>
    </form>
  );
}
