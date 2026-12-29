// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { ContactCustomSettings, CustomFieldAccess } from "@weft/core";
import type { RecordSchema } from "@weft/core/record-schema";
import { useActionState, useRef, useState } from "react";
import { Avatar } from "../../../ui/avatar";
import { Icon } from "../../../ui/icon";
import { appendFields, blankField, type DraftField, definition } from "../../records/field-draft";
import { FieldEditor, type FieldTexts, SampleField } from "../../records/field-editor";
import { JsonEditor } from "../../records/json-editor";
import { publishContactFieldsAction } from "./actions";
import { reserved } from "./names";

export function ContactFieldDraft({
  base,
  view,
  texts,
  remaining,
  count,
  customer,
  sizeText,
  unavailableText,
}: {
  base: RecordSchema;
  view: ContactCustomSettings;
  texts: FieldTexts;
  remaining: number;
  count: string;
  customer: string;
  sizeText: string;
  unavailableText: string;
}) {
  const [rows, setRows] = useState([blankField(0)]);
  const [active, setActive] = useState(0);
  const [access, setAccess] = useState<CustomFieldAccess>("team");
  const [role, setRole] = useState<"sales" | "owner">("owner");
  const [raw, setRaw] = useState<string | null>(null);
  const [answer, send, pending] = useActionState(publishContactFieldsAction, null);
  const preview = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const next = useRef(1);
  const draft = appendFields(base, rows, view.limits, reserved);
  const issue = draft.issue;
  const current = rows[active];
  if (!current) return null;
  const visible = view.preview[role]?.[access];
  const advanced = raw !== null;
  const source = draft.raw ?? view.schema;
  const invalid = pending || (!advanced && !!issue) || answer === "conflict";

  function select(index: number) {
    setActive(index);
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLInputElement>("input:not([type])")?.focus(),
    );
  }
  function change(row: DraftField) {
    setRows(rows.map((field) => (field.id === row.id ? row : field)));
  }

  return (
    <form
      className="form field-draft"
      ref={form}
      action={send}
      noValidate
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault();
          if (!invalid) event.currentTarget.requestSubmit();
        } else if (
          event.key === "Enter" &&
          event.target instanceof HTMLInputElement &&
          !event.nativeEvent.isComposing
        ) {
          // A sample answer must never trigger an implicit publication.
          event.preventDefault();
        }
      }}
    >
      <input type="hidden" name="version" value={view.version} />
      <div className="form form--inline">
        {!advanced && (
          <button
            className="button field-draft__jump"
            aria-label={texts["custom.draft.jump"]}
            type="button"
            onClick={() => {
              preview.current?.focus({ preventScroll: true });
              preview.current?.scrollIntoView({ block: "start" });
            }}
          >
            <Icon name="eye" size={16} />
            {texts["custom.draft.jump"]}
          </button>
        )}
        <span className="field__hint">{count}</span>
      </div>
      <div className={advanced ? "field" : "field-draft__columns"}>
        <div className="form">
          {advanced ? (
            <JsonEditor
              name="schema"
              label={texts["custom.schema"]}
              initial={raw}
              onEdit={setRaw}
              limits={view.limits}
              sizeText={sizeText}
              unavailableText={unavailableText}
            />
          ) : (
            <>
              <input type="hidden" name="schema" value={draft.raw ?? ""} />
              {rows.length > 1 && (
                <div className="form form--inline">
                  {rows.map((row, index) => (
                    <button
                      key={row.id}
                      type="button"
                      className={active === index ? "button button--primary" : "button"}
                      aria-pressed={active === index}
                      onClick={() => select(index)}
                    >
                      {row.name || texts["custom.draft.new"]}
                      {draft.index === index && issue !== "empty" && (
                        <Icon name="alert" size={14} />
                      )}
                    </button>
                  ))}
                </div>
              )}
              <FieldEditor
                row={current}
                change={change}
                texts={texts}
                error={
                  issue &&
                  draft.index === active &&
                  (issue !== "empty" || current.name !== "" || rows.length > 1)
                    ? `custom.answer.${issue}`
                    : undefined
                }
              />
              {issue && draft.index === undefined && (
                <p className="form__error" role="alert">
                  {issue === "limit"
                    ? texts["custom.draft.tooLong"]
                    : texts[`custom.answer.${issue}`]}
                </p>
              )}
              <div className="form form--inline">
                <button
                  type="button"
                  className="button"
                  disabled={!!issue || rows.length >= remaining}
                  onClick={() => {
                    setRows([...rows, blankField(next.current++)]);
                    select(rows.length);
                  }}
                >
                  <Icon name="plus" size={16} />
                  {texts["custom.draft.add"]}
                </button>
                {rows.length > 1 && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setRows(rows.filter((row) => row.id !== current.id));
                      select(Math.max(0, active - 1));
                    }}
                  >
                    <Icon name="x" size={16} />
                    {texts["custom.draft.remove"]}
                  </button>
                )}
              </div>
            </>
          )}
          <fieldset className="field">
            <legend className="field__label">{texts["custom.access"]}</legend>
            {(["team", "owner"] as const).map((value) => (
              <label key={value} className="choices__option">
                <input
                  type="radio"
                  name="access"
                  value={value}
                  checked={value === access}
                  onChange={() => setAccess(value)}
                />
                <Icon name={value === "owner" ? "lock" : "users"} size={16} />
                {texts[`custom.${value}`]}
              </label>
            ))}
            <span className="field__hint">
              {texts[access === "owner" ? "custom.draft.ownerHint" : "custom.draft.teamHint"]}
            </span>
          </fieldset>
        </div>
        {!advanced && (
          <section
            className="room__section form"
            id="contact-field-preview"
            aria-label={texts["custom.draft.preview"]}
            ref={preview}
            tabIndex={-1}
          >
            <fieldset className="field">
              <legend className="field__label">{texts["custom.draft.view"]}</legend>
              <div className="segmented">
                {(["owner", "sales"] as const).map((value) => (
                  <label className="segmented__option" key={value}>
                    <input
                      type="radio"
                      name="preview"
                      checked={role === value}
                      onChange={() => setRole(value)}
                    />
                    {texts[`custom.draft.${value}`]}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="form form--inline">
              <Avatar name="Anna Ferrari" />
              <strong>Anna Ferrari</strong>
              <span className="badge badge--green">{customer}</span>
            </div>
            {visible &&
              rows.map((row) => <SampleField key={row.id} field={definition(row)} texts={texts} />)}
            <span className="field__hint" aria-live="polite">
              {texts[visible ? "custom.draft.try" : "custom.draft.hidden"]}
            </span>
          </section>
        )}
      </div>
      {answer && (
        <div className="form__error" role="alert">
          {texts[`custom.answer.${answer}` as keyof FieldTexts] ?? texts["custom.answer.denied"]}{" "}
          {answer === "conflict" && (
            <a href="/settings#contact-custom-settings" target="_blank" rel="noreferrer">
              {texts["custom.draft.review"]}
            </a>
          )}
        </div>
      )}
      <div className="form form--inline">
        <button
          type="submit"
          className="button button--primary"
          aria-keyshortcuts="Control+Enter Meta+Enter"
          disabled={invalid}
        >
          {texts["custom.publish"]}
        </button>
        <button
          className="button"
          type="button"
          onClick={() => {
            setRows([blankField(next.current++)]);
            setRaw(null);
            select(0);
          }}
        >
          {texts["custom.draft.reset"]}
        </button>
        <button
          className="button button--ghost"
          type="button"
          disabled={advanced && raw !== source}
          onClick={() => {
            if (advanced) {
              setRaw(null);
              select(active);
            } else {
              setRaw(source);
              requestAnimationFrame(() => form.current?.querySelector("textarea")?.focus());
            }
          }}
        >
          {texts[advanced ? "custom.draft.simple" : "custom.draft.advanced"]}
        </button>
      </div>
    </form>
  );
}
