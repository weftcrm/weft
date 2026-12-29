// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The form of the print settings. A refused save comes back as form state:
// the notice names the problem, and both boxes hold the draft as it was sent,
// so nothing typed is lost and nothing refused goes into the address. The
// form shows one notice, of the last save only: a refusal after a save
// replaces its success notice, which would otherwise claim the refused text.
import { useActionState, useState } from "react";
import { TextArea } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import {
  changePrintSettingsAction,
  type PrintSettingsProblemCode,
  type PrintSettingsState,
} from "./actions";

export interface PrintSettingsTexts {
  details: string;
  detailsHint: string;
  terms: string;
  termsHint: string;
  reprint: string;
  save: string;
  /** The notice of a save that went through. */
  saved: string;
  /** Said with every refusal: neither box changed. */
  notSaved: string;
  /** Each notice, with `{characters}` where the refused characters go. */
  problems: Record<PrintSettingsProblemCode, string>;
}

export function PrintSettingsForm({
  texts,
  saved,
  detailsLimit,
  writable,
}: {
  texts: PrintSettingsTexts;
  saved: { terms: string; companyDetails: string };
  detailsLimit: number;
  writable: boolean;
}) {
  const [state, send] = useActionState<PrintSettingsState, FormData>(changePrintSettingsAction, {
    attempt: 0,
  });
  const problem = state.problem;
  return (
    <form className="form" action={send}>
      {problem ? (
        <p className="form__error" role="status" data-print-settings-problem={problem}>
          {texts.problems[problem].replace("{characters}", state.characters ?? "")} {texts.notSaved}
        </p>
      ) : state.saved ? (
        <p className="form__notice" role="status" data-print-settings-saved="">
          {texts.saved}
        </p>
      ) : null}
      <TextArea
        key={`details-${state.attempt}`}
        name="companyDetails"
        label={texts.details}
        hint={texts.detailsHint}
        maxLength={detailsLimit}
        defaultValue={state.companyDetails ?? saved.companyDetails}
        required={false}
        disabled={!writable}
        rows={4}
      />
      <TermsBox
        key={`terms-${state.attempt}`}
        label={texts.terms}
        hint={texts.termsHint}
        defaultValue={state.terms ?? saved.terms}
        disabled={!writable}
      />
      <p className="room__text">{texts.reprint}</p>
      {writable ? <Submit label={texts.save} primary /> : null}
    </form>
  );
}

// A native maxlength would silently cut a paste before the owner can check it.
// Count Unicode characters, with the same line endings as the textarea.
function TermsBox(props: { label: string; hint: string; defaultValue: string; disabled: boolean }) {
  const [count, setCount] = useState(() => [...props.defaultValue.replace(/\r\n?/g, "\n")].length);
  return (
    <TextArea
      {...props}
      name="terms"
      hint={props.hint.replace("{count}", String(count))}
      onChange={(event) => setCount([...event.currentTarget.value].length)}
      required={false}
      rows={8}
    />
  );
}
