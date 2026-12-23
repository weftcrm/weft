// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Owner settings for the supplier link. Off fields stay off until the owner
// turns them on and acknowledges the warning. Unknown keys never appear here.
import { useActionState } from "react";
import { Input } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import {
  changeShareSettingsAction,
  type ShareSettingsProblemCode,
  type ShareSettingsState,
} from "./actions";

export interface ShareSettingsTexts {
  minutes: string;
  minutesHint: string;
  opens: string;
  opensHint: string;
  fields: string;
  warning: string;
  save: string;
  saved: string;
  notSaved: string;
  on: readonly { key: string; label: string }[];
  off: readonly { key: string; label: string }[];
  problems: Record<ShareSettingsProblemCode, string>;
}

export function ShareSettingsForm({
  texts,
  saved,
  writable,
}: {
  texts: ShareSettingsTexts;
  saved: {
    minutes: number;
    opens: number;
    fields: Record<string, boolean>;
    warningAck: boolean;
  };
  writable: boolean;
}) {
  const [state, send] = useActionState<ShareSettingsState, FormData>(changeShareSettingsAction, {
    attempt: 0,
  });
  const fields: Record<string, boolean> = { ...(state.fields ?? saved.fields) };
  const problem = state.problem;
  return (
    <form className="form" action={send}>
      <fieldset className="form" disabled={!writable}>
        {problem ? (
          <p className="form__error" role="status" data-share-settings-problem={problem}>
            {texts.problems[problem]} {texts.notSaved}
          </p>
        ) : state.saved ? (
          <p className="form__notice" role="status" data-share-settings-saved="">
            {texts.saved}
          </p>
        ) : null}
        <Input
          key={`minutes-${state.attempt}`}
          name="minutes"
          label={texts.minutes}
          hint={texts.minutesHint}
          type="number"
          autoComplete="off"
          inputMode="numeric"
          min={1}
          max={10080}
          defaultValue={state.minutes ?? String(saved.minutes)}
        />
        <Input
          key={`opens-${state.attempt}`}
          name="opens"
          label={texts.opens}
          hint={texts.opensHint}
          type="number"
          autoComplete="off"
          inputMode="numeric"
          min={1}
          max={10}
          defaultValue={state.opens ?? String(saved.opens)}
        />
        <fieldset className="field">
          <legend className="field__label">{texts.fields}</legend>
          {texts.on.map((item) => (
            <label key={item.key} className="field__hint">
              <input
                type="checkbox"
                name={item.key}
                value="yes"
                defaultChecked={fields[item.key] === true}
                disabled={!writable}
              />{" "}
              {item.label}
            </label>
          ))}
          {texts.off.map((item) => (
            <label key={item.key} className="field__hint">
              <input
                type="checkbox"
                name={item.key}
                value="yes"
                defaultChecked={fields[item.key] === true}
                disabled={!writable}
              />{" "}
              {item.label}
            </label>
          ))}
        </fieldset>
        <label className="field__hint">
          <input
            type="checkbox"
            name="warning"
            value="yes"
            defaultChecked={state.warning ?? saved.warningAck}
            disabled={!writable}
          />{" "}
          {texts.warning}
        </label>
      </fieldset>
      {writable ? <Submit label={texts.save} primary /> : null}
    </form>
  );
}
