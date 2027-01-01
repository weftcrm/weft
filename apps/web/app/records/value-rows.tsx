// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The fields that a person fills in, on a contact and on a record: one control for each field, what
// is wrong with it, and the choice when somebody else changed it in the meantime.
import type { RecordSchemaLimits } from "@weft/core/record-json";
import type { FieldSchema } from "@weft/core/record-schema";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { type Translate, translator } from "../../i18n/translate";
import { FieldControl } from "./field-editor";
import { FieldValue, ShownText } from "./field-shown";
import {
  controlKind,
  type FieldProblem,
  localNumber,
  typedValue,
  type Written,
  writtenValue,
} from "./field-value";
import { JsonEditor } from "./json-editor";
import type { useValuesDraft, ValueEdit } from "./values-state";

export interface ValueField {
  readonly id: string;
  readonly label: string;
  readonly definition: FieldSchema;
  /** The saved JSON, or null without a value. */
  readonly value: string | null;
  readonly revision: string;
  readonly required?: boolean;
}

export interface ValueRow<F extends ValueField> {
  readonly field: F;
  readonly typed: string | null;
  readonly written: Written;
  readonly problem: FieldProblem | null;
  readonly changed: boolean;
  readonly moved: boolean;
  readonly retyped: ValueEdit | null;
  readonly shown: string | false | null | undefined;
  readonly id: string;
}

function problemText(t: Translate, problem: FieldProblem): string {
  const { code, limit = "", count = 0, part = [], kind = "object" } = problem;
  if (code === "json") return t("custom.answer.json");
  const text =
    code === "type"
      ? t(`custom.problem.type.${kind === "integer" ? "number" : kind}`)
      : t(`custom.problem.${code}`, { limit, count });
  if (part.length === 0) return text;
  const where = part.map((step) =>
    typeof step === "number" ? t("custom.problem.item", { number: step }) : step,
  );
  return t("custom.problem.part", { part: where.join(" › "), problem: text });
}

/** What the field accepts, before the person types. */
function limitsText(t: Translate, locale: Locale, field: FieldSchema): string {
  const said = (kind: "length" | "range", min?: string, max?: string) => {
    if (min === undefined && max === undefined) return [];
    const values = { min: localNumber(min ?? "", locale), max: localNumber(max ?? "", locale) };
    const key = min === undefined ? "max" : max === undefined ? "min" : "both";
    return [t(`custom.limit.${kind}.${key}`, values)];
  };
  return [
    ...(field.description ? [field.description] : []),
    ...(field.type === "integer" ? [t("custom.limit.integer")] : []),
    ...(field.type === "string" && !field.enum
      ? said("length", field.minLength, field.maxLength)
      : field.type === "number" || field.type === "integer"
        ? said("range", field.minimum, field.maximum)
        : []),
  ].join(" ");
}

/** What was typed in a field whose control is not there any more. */
export function TypedValue({
  t,
  locale,
  edit,
}: {
  t: Translate;
  locale: Locale;
  edit: Pick<ValueEdit, "typed" | "kind">;
}) {
  return typeof edit.typed === "string" && edit.kind !== "choice" && edit.kind !== "boolean" ? (
    <ShownText t={t} text={edit.typed} />
  ) : (
    <FieldValue t={t} locale={locale} json={edit.typed} />
  );
}

/** A required text that may be empty, or one that is: only then an empty control needs a choice. */
function keepsEmpty({ definition, required, value }: ValueField): boolean {
  if (definition.type !== "string") return false;
  return value === '""' || (required === true && !(Number(definition.minLength) > 0));
}

/** The rows of a form and their controls. What a person typed is in the draft, never in here. */
export function useValueRows<F extends ValueField>({
  store: { draft, edit: start, change },
  fields,
  locale,
  limits,
  pending,
  empty,
  answerText,
}: {
  store: Pick<ReturnType<typeof useValuesDraft>, "draft" | "edit" | "change">;
  fields: readonly F[];
  locale: Locale;
  /** Only read for a field. */
  limits: RecordSchemaLimits;
  pending: boolean;
  /** What an emptied text becomes: a text without characters, or no value. */
  empty: "text" | "none";
  /** Why the last save of the field was refused. */
  answerText: (answer: string) => string;
}) {
  const t = translator(locale);
  const prefix = useId();
  // What is typed before React listens would be lost. The server's page starts closed.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const feedback = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(null);

  const rows = fields.map((field) => {
    const kept = draft.edits[field.id];
    // The text of another kind of control would mean something else here.
    const retyped = kept?.changed && kept.kind !== controlKind(field.definition) ? kept : null;
    // A field typed in and put back is not an edit, so a newer value simply takes its place.
    const edit =
      !retyped && (kept?.changed || kept?.revision === field.revision) ? kept : undefined;
    const typed = edit ? edit.typed : typedValue(field.definition, field.value, locale);
    const written = edit
      ? writtenValue(field.definition, typed, limits, locale)
      : { json: field.value };
    const problem: FieldProblem | null =
      "problem" in written
        ? written.problem
        : field.required && written.json === null
          ? { code: "required" }
          : null;
    // The value already saved is not a change, also when a save lost its answer.
    const changed = edit !== undefined && !("json" in written && written.json === field.value);
    const moved = changed && edit.revision !== field.revision;
    // Why the field is not saved. A new value or a new type has its own words beside the field.
    const shown = moved
      ? null
      : problem?.code === "required"
        ? edit?.left && problemText(t, problem)
        : !changed
          ? null
          : problem
            ? edit.left && problemText(t, problem)
            : edit.answer && answerText(edit.answer);
    const id = `${prefix}${field.id}`;
    return { field, typed, written, problem, changed, moved, retyped, shown, id };
  });
  useEffect(() => {
    if (pending || focus.current === null) return;
    const target =
      focus.current === "feedback"
        ? feedback.current
        : (document.getElementById(focus.current) ?? feedback.current);
    focus.current = null;
    target?.closest("details")?.setAttribute("open", "");
    target?.focus();
  });

  function put(field: F, typed: string | null) {
    const written = writtenValue(field.definition, typed, limits, locale);
    const kind = controlKind(field.definition);
    start(({ edits }) => {
      const kept = edits[field.id];
      return {
        result: null,
        edits: {
          ...edits,
          [field.id]: {
            revision: field.revision,
            // An edit that was put back does not hold on to the value it started from.
            ...(kept?.changed && kept.kind === kind ? kept : undefined),
            kind,
            label: field.label,
            typed,
            changed: !("json" in written && written.json === field.value),
            answer: undefined,
          },
        },
      };
    });
  }
  function type(field: F, typed: string | null) {
    if (typed === "" && empty === "none" && !keepsEmpty(field)) return put(field, null);
    // A number has no empty text. Typing in a field without a value and deleting it is not one either.
    const none = field.value === null || controlKind(field.definition) === "number";
    put(field, typed === "" && none ? null : typed);
  }

  function control(row: ValueRow<F>): ReactNode {
    const { field, typed, id, shown, moved, retyped } = row;
    const errorId = `${id}error`;
    const hintId = `${id}hint`;
    const refusal = shown || moved || retyped ? errorId : undefined;
    const kind = controlKind(field.definition);
    const hint = [
      ...(field.required ? [`${t("custom.draft.required")}.`] : []),
      limitsText(t, locale, field.definition),
    ]
      .join(" ")
      .trim();
    // Without characters a text field has two answers, and the control alone looks the same.
    const needsText = field.definition.type === "string" && Number(field.definition.minLength) > 0;
    const blank =
      kind === "text" &&
      (typed === "" || (typed === null && !needsText)) &&
      (empty === "text" || keepsEmpty(field));
    const choice = blank ? (
      <fieldset className="field" aria-label={t("custom.value.blank", { field: field.label })}>
        <div className="segmented">
          {([null, ""] as const).map((answer) => (
            <label className="segmented__option" key={String(answer)}>
              <input
                type="radio"
                autoComplete="off"
                name={`${id}blank`}
                checked={typed === answer}
                onChange={() => put(field, answer)}
              />
              {t(answer === null ? "contacts.value.none" : "custom.value.empty")}
            </label>
          ))}
        </div>
      </fieldset>
    ) : null;
    const clear =
      typed !== null && !blank && (kind === "text" || kind === "json") ? (
        <button
          className="button"
          type="button"
          aria-label={t("custom.clearField", { field: field.label })}
          onClick={() => {
            focus.current = id;
            put(field, null);
          }}
        >
          {t("custom.clear")}
        </button>
      ) : null;
    const error =
      moved || retyped ? (
        <>
          <p className="form__error" id={errorId} role="alert">
            {t(retyped ? "custom.retyped" : "custom.moved")}{" "}
            {retyped ? (
              <TypedValue t={t} locale={locale} edit={retyped} />
            ) : (
              <FieldValue t={t} locale={locale} json={field.value} />
            )}
          </p>
          <div className="form form--inline">
            <button
              className="button"
              type="button"
              aria-describedby={errorId}
              onClick={() => {
                focus.current = id;
                change([field.id], null, { result: null });
              }}
            >
              {t("custom.moved.theirs")}
            </button>
            {retyped ? null : (
              <button
                className="button"
                type="button"
                aria-describedby={errorId}
                onClick={() => {
                  focus.current = id;
                  change(
                    [field.id],
                    { revision: field.revision, answer: undefined },
                    { result: null },
                  );
                }}
              >
                {t("custom.moved.mine")}
              </button>
            )}
          </div>
        </>
      ) : shown ? (
        <p className="form__error" id={errorId} role="alert">
          {shown}
        </p>
      ) : null;
    if (kind === "json")
      return (
        <div className="field" key={field.id}>
          <span className="field__label">{field.label}</span>
          <FieldValue t={t} locale={locale} json={field.value} />
          <details open={draft.edits[field.id] !== undefined || undefined}>
            <summary>{t("custom.edit", { field: field.label })}</summary>
            <div className="form">
              {typed === null && field.value !== null ? (
                <p className="field__hint">{t("custom.value.willClear")}</p>
              ) : null}
              <JsonEditor
                id={id}
                name="data"
                label={t("custom.value", { field: field.label })}
                initial={typed ?? ""}
                onEdit={(raw) => type(field, raw)}
                problem={refusal}
                limits={limits}
                sizeText={t("records.byteCount", { max: limits.dataBytes })}
                unavailableText={t("records.byteCountUnavailable", { max: limits.dataBytes })}
              />
              {error}
              {clear}
            </div>
          </details>
        </div>
      );
    return (
      <div className="field" key={field.id}>
        <label className="field__label" htmlFor={id}>
          {field.label}
        </label>
        <FieldControl
          id={id}
          field={field.definition}
          typed={typed}
          change={(next) => type(field, next)}
          onBlur={() => {
            if (row.changed) change([field.id], { left: true });
          }}
          words={{
            none: t("contacts.value.none"),
            yes: t("custom.draft.yes"),
            no: t("custom.draft.no"),
            empty: t("custom.value.empty"),
          }}
          aria-required={field.required || undefined}
          aria-invalid={refusal ? true : undefined}
          aria-describedby={[refusal, hint && hintId].filter(Boolean).join(" ") || undefined}
        />
        {choice}
        {error}
        {hint ? (
          <p className="field__hint" id={hintId}>
            {hint}
          </p>
        ) : null}
        {clear}
      </div>
    );
  }

  return {
    rows,
    control,
    ready,
    feedback,
    focus,
    /** Whether there is something to discard. */
    started: rows.some((row) => draft.edits[row.field.id] !== undefined),
    words: { discard: t("custom.discard") },
  };
}

/** The form around the rows. Ctrl+Enter saves from any field. */
export function ValuesForm<F extends ValueField>({
  labelledBy,
  values,
  pending,
  save,
  disabled = false,
  submit,
  started = values.started,
  discard,
  before,
}: {
  labelledBy: string;
  values: ReturnType<typeof useValueRows<F>>;
  pending: boolean;
  save: () => void;
  disabled?: boolean;
  submit: string;
  /** Whether there is something to discard. */
  started?: boolean;
  discard: () => void;
  before?: ReactNode;
}) {
  return (
    <form
      className="form"
      autoComplete="off"
      noValidate
      inert={pending}
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault();
          save();
        }
      }}
    >
      <fieldset className="field" disabled={!values.ready} aria-labelledby={labelledBy}>
        <div className="form">
          {before}
          {values.rows.map(values.control)}
        </div>
      </fieldset>
      <div className="form form--inline">
        <button
          type="submit"
          className="button button--primary"
          aria-keyshortcuts="Control+Enter Meta+Enter"
          aria-busy={pending}
          disabled={disabled}
        >
          {submit}
        </button>
        <button type="button" className="button" disabled={!started} onClick={discard}>
          {values.words.discard}
        </button>
      </div>
    </form>
  );
}
