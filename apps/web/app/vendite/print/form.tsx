// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The form of the print settings. A refused save comes back as form state:
// the notice names the problem, and the fields hold the draft as it was sent,
// so nothing typed is lost and nothing refused goes into the address. The
// form shows one notice, of the last save only: a refusal after a save
// replaces its success notice, which would otherwise claim the refused text.
import type { PrintSettings } from "@weft/core";
import { useActionState, useState } from "react";
import { Input, TextArea } from "../../../ui/input";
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
  termsVersion: string;
  privacy: string;
  privacyHint: string;
  privacyVersion: string;
  english: string;
  requireTexts: string;
  exportFile: string;
  importFile: string;
  imported: string;
  invalid: string;
  reprint: string;
  save: string;
  /** The notice of a save that went through. */
  saved: string;
  /** Said with every refusal: the saved settings did not change. */
  notSaved: string;
  /** Each notice, with `{characters}` where the refused characters go. */
  problems: Record<PrintSettingsProblemCode, string>;
}

export function PrintSettingsForm({
  texts,
  saved,
  supportsPrivacy,
  detailsLimit,
  writable,
}: {
  texts: PrintSettingsTexts;
  saved: PrintSettings;
  supportsPrivacy: boolean;
  detailsLimit: number;
  writable: boolean;
}) {
  const [state, send] = useActionState<PrintSettingsState, FormData>(changePrintSettingsAction, {
    attempt: 0,
  });
  const [file, setFile] = useState<{
    attempt: number;
    draft?: PrintSettings;
    id: number;
    invalid?: boolean;
  }>();
  const current = file?.attempt === state.attempt ? file : undefined;
  const draft = current?.draft ?? state.draft ?? saved;
  const problem = current?.draft ? undefined : state.problem;
  const key = `${state.attempt}-${current?.id ?? 0}`;
  return (
    <form className="form" action={send}>
      {current ? (
        <p role="status" className={current.invalid ? "form__error" : "form__notice"}>
          {current.invalid ? texts.invalid : texts.imported}
        </p>
      ) : null}
      {problem ? (
        <p className="form__error" role="status" data-print-settings-problem={problem}>
          {texts.problems[problem].replace("{characters}", state.characters ?? "")} {texts.notSaved}
        </p>
      ) : state.saved && !current ? (
        <p className="form__notice" role="status" data-print-settings-saved="">
          {texts.saved}
        </p>
      ) : null}
      <TextArea
        key={`details-${key}`}
        name="companyDetails"
        label={texts.details}
        hint={texts.detailsHint}
        maxLength={detailsLimit}
        defaultValue={draft.companyDetails}
        required={false}
        disabled={!writable}
        rows={4}
      />
      <Pair
        key={key}
        pair={draft}
        texts={texts}
        disabled={!writable}
        extended={supportsPrivacy}
        prefix=""
      />
      {supportsPrivacy ? (
        <>
          <English key={`en-${key}`} draft={draft} texts={texts} disabled={!writable} />
          <label key={`required-${key}`}>
            <input
              type="checkbox"
              name="requireTexts"
              disabled={!writable}
              defaultChecked={draft.requireTexts ?? false}
            />{" "}
            {texts.requireTexts}
          </label>
        </>
      ) : null}
      <p className="room__text">{texts.reprint}</p>
      {writable ? <Submit label={texts.save} primary /> : null}
      {supportsPrivacy ? (
        <>
          <button
            type="button"
            className="button"
            onClick={() => {
              const link = document.createElement("a");
              link.href = URL.createObjectURL(
                new Blob([JSON.stringify(saved, null, 2)], { type: "application/json" }),
              );
              link.download = "weft-print.json";
              link.click();
              setTimeout(() => URL.revokeObjectURL(link.href), 1000);
            }}
          >
            {texts.exportFile}
          </button>
          {writable ? (
            <label className="field">
              {texts.importFile}
              <input
                type="file"
                accept=".json,application/json"
                className="field__input"
                onChange={async (event) => {
                  const selected = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (!selected) return;
                  const attempt = state.attempt;
                  try {
                    if (selected.size > 1024 * 1024) throw Error();
                    const parsed = readSettingsFile(await selected.text());
                    setFile((previous) => ({
                      attempt,
                      draft: parsed,
                      id: (previous?.id ?? 0) + 1,
                    }));
                  } catch {
                    setFile((previous) => ({
                      ...(previous?.attempt === attempt ? previous : {}),
                      attempt,
                      invalid: true,
                      id: previous?.attempt === attempt ? previous.id : 0,
                    }));
                  }
                }}
              />
            </label>
          ) : null}
        </>
      ) : null}
    </form>
  );
}

function English({
  draft,
  texts,
  disabled,
}: {
  draft: PrintSettings;
  texts: PrintSettingsTexts;
  disabled: boolean;
}) {
  const [enabled, setEnabled] = useState(!!draft.english);
  return (
    <>
      <label>
        <input
          type="checkbox"
          name="english"
          disabled={disabled}
          checked={enabled}
          onChange={(event) => setEnabled(event.currentTarget.checked)}
        />{" "}
        {texts.english}
      </label>
      {enabled ? (
        <Pair
          prefix="en-"
          texts={texts}
          pair={draft.english ?? { terms: "" }}
          extended
          disabled={disabled}
        />
      ) : null}
    </>
  );
}

// Keep a long paste intact so the author can correct either text.
function Pair({
  pair,
  texts,
  disabled,
  extended,
  prefix,
}: {
  pair: NonNullable<PrintSettings["english"]>;
  texts: PrintSettingsTexts;
  disabled: boolean;
  extended: boolean;
  prefix: string;
}) {
  const length = (s: string) => [...s.replace(/\r\n?|[\u2028\u2029]/g, "\n")].length;
  const [terms, setTerms] = useState(() => length(pair.terms));
  const [privacy, setPrivacy] = useState(() => length(pair.privacy ?? ""));
  const label = (title: string) => (prefix ? `${title} (EN)` : title);
  return (
    <>
      <TextArea
        name={prefix + "terms"}
        label={label(texts.terms)}
        hint={texts.termsHint.replace("{count}", String(terms + privacy))}
        defaultValue={pair.terms}
        disabled={disabled}
        required={false}
        rows={8}
        onChange={(event) => setTerms(length(event.currentTarget.value))}
      />
      {extended ? (
        <>
          <Input
            name={prefix + "termsVersion"}
            label={label(texts.termsVersion)}
            defaultValue={pair.termsVersion ?? ""}
            autoComplete="off"
            readOnly={disabled}
            required={false}
          />
          <TextArea
            name={prefix + "privacy"}
            label={label(texts.privacy)}
            hint={texts.privacyHint}
            defaultValue={pair.privacy ?? ""}
            disabled={disabled}
            required={false}
            rows={8}
            onChange={(event) => setPrivacy(length(event.currentTarget.value))}
          />
          <Input
            name={prefix + "privacyVersion"}
            label={label(texts.privacyVersion)}
            defaultValue={pair.privacyVersion ?? ""}
            autoComplete="off"
            readOnly={disabled}
            required={false}
          />
        </>
      ) : null}
    </>
  );
}

// Loading only fills a draft. Saving it still runs the normal server checks.
export function readSettingsFile(body: string): PrintSettings {
  const value = JSON.parse(body);
  function pair(data: Record<string, unknown>, extra: string[]) {
    const keys = ["terms", "privacy", "termsVersion", "privacyVersion"];
    if (
      !data ||
      typeof data.terms !== "string" ||
      Object.entries(data).some(([k, v]) =>
        keys.includes(k)
          ? typeof v !== "string" || (k.endsWith("Version") && /[\r\n]/.test(v))
          : !extra.includes(k),
      )
    )
      throw Error();
  }
  pair(value, ["companyDetails", "english", "requireTexts"]);
  if (
    typeof value.companyDetails !== "string" ||
    ("requireTexts" in value && typeof value.requireTexts !== "boolean")
  )
    throw Error();
  if ("english" in value) pair(value.english, []);
  return value;
}
