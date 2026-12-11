// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { RecordJsonLimits } from "@weft/core/record-json";
import { useActionState } from "react";
import { JsonEditor } from "../../records/json-editor";
import { searchContactIndexAction } from "./actions";

export interface ContactIndexSearchLabels {
  heading: string;
  hint: string;
  field: string;
  value: string;
  button: string;
  size: string;
  unavailable: string;
  empty: string;
  invalid: string;
  limit: string;
  denied: string;
}

export function ContactIndexSearchForm({
  fields,
  limits,
  labels,
}: {
  fields: readonly { id: string; label: string }[];
  limits: RecordJsonLimits;
  labels: ContactIndexSearchLabels;
}) {
  const [state, dispatch, pending] = useActionState(searchContactIndexAction, null);
  const error =
    state?.answer === "limit"
      ? labels.limit
      : state?.answer === "denied"
        ? labels.denied
        : labels.invalid;
  return (
    <section className="room__section" aria-labelledby="custom-index-search-heading">
      <h2 className="room__heading" id="custom-index-search-heading">
        {labels.heading}
      </h2>
      <p>{labels.hint}</p>
      <form className="form" action={dispatch}>
        <label>
          {labels.field}
          <select name="field">
            {fields.map((field) => (
              <option key={field.id} value={field.id}>
                {field.label}
              </option>
            ))}
          </select>
        </label>
        <JsonEditor
          name="data"
          label={labels.value}
          initial=""
          limits={limits}
          sizeText={labels.size}
          unavailableText={labels.unavailable}
        />
        <button className="button" type="submit" disabled={pending}>
          {labels.button}
        </button>
      </form>
      {state?.answer === "matches" ? (
        <ul className="list" aria-label={labels.heading}>
          {state.matches.map((match) => (
            <li key={match.id}>
              <a href={`/contacts/${match.id}`}>{match.name}</a>
            </li>
          ))}
        </ul>
      ) : state?.answer === "empty" ? (
        <p role="status">{labels.empty}</p>
      ) : state === null ? null : (
        <p role="alert">{error}</p>
      )}
    </section>
  );
}
