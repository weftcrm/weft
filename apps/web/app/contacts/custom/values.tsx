// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The company's fields on a contact. Only the fields a person changed are sent, each with the
// revision they were looking at. Whatever happens to a field in the meantime, what they typed
// stays here until they save it or discard it.
import type { CustomField } from "@weft/core";
import type { RecordSchemaLimits } from "@weft/core/record-json";
import type { FieldSchema } from "@weft/core/record-schema";
import { unstable_rethrow } from "next/navigation";
import { type ReactNode, useEffect, useId, useRef, useState, useTransition } from "react";
import type { Locale } from "../../../i18n/locale";
import { type MessageKey, type Translate, translator } from "../../../i18n/translate";
import { FieldControl } from "../../records/field-editor";
import { FieldValue } from "../../records/field-shown";
import {
  controlKind,
  type FieldProblem,
  localNumber,
  typedValue,
  writtenValue,
} from "../../records/field-value";
import { JsonEditor } from "../../records/json-editor";
import { setCustomValueAction } from "./actions";
import { useValuesDraft, type ValueEdit } from "./values-state";

export type ContactValueField = Omit<CustomField, "key" | "schema"> & {
  readonly definition: FieldSchema;
};

function problemText(t: Translate, problem: FieldProblem): string {
  const { code, limit = "", count = 0 } = problem;
  if (code === "json") return t("custom.answer.json");
  return t(`custom.problem.${code}`, { limit, count });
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

/** Why the last save of the field was refused, in words that fit one field. */
function answerText(t: Translate, answer: string): string {
  if (answer === "json" || answer === "duplicate") return t(`custom.answer.${answer}`);
  if (answer === "limit") return t("custom.problem.limit");
  const known = (["data", "conflict", "uncertain"] as const).find((item) => item === answer);
  return t(`custom.refused.${known ?? "denied"}`);
}

/**
 * A field was withdrawn, or the person lost its access, while they were writing. Its name may be
 * one they can no longer read, so the page gives back their own text and nothing else.
 */
export function LostValues({
  owner,
  locale,
  editable,
}: {
  owner: string;
  locale: Locale;
  editable: readonly string[];
}) {
  const t = translator(locale);
  const { draft, drop } = useValuesDraft(owner);
  const lost = Object.entries(draft.edits).filter(
    ([id, edit]) => edit.changed && edit.typed && !editable.includes(id),
  );
  if (lost.length === 0) return null;
  return (
    <section className="room__section" aria-label={t("custom.gone.heading")}>
      {lost.map(([id, edit]) => (
        <div className="form" key={id}>
          <p className="form__error" role="alert">
            {t("custom.gone")}{" "}
            {edit.kind === "choice" || edit.kind === "boolean" ? (
              <FieldValue t={t} locale={locale} json={edit.typed} />
            ) : (
              <bdi>{edit.typed}</bdi>
            )}
          </p>
          <button className="button" type="button" onClick={() => drop([id], null)}>
            {t("custom.gone.discard")}
          </button>
        </div>
      ))}
    </section>
  );
}

export function ContactValues({
  owner,
  contact,
  locale,
  limits,
  fields,
}: {
  /** The person and the contact the edits belong to. */
  owner: string;
  contact: string;
  locale: Locale;
  limits: RecordSchemaLimits;
  fields: readonly ContactValueField[];
}) {
  const t = translator(locale);
  const prefix = useId();
  const { draft, update, drop, mark } = useValuesDraft(owner);
  const [pending, startTransition] = useTransition();
  // What is typed before React listens would be lost. The server's page starts closed.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const feedback = useRef<HTMLParagraphElement>(null);
  const focus = useRef<string | null>(null);

  const rows = fields
    .filter((field) => field.edit)
    .map((field) => {
      const kept = draft.edits[field.id];
      // A field typed in and put back is not an edit, so a newer value simply takes its place.
      const edit = kept?.changed || kept?.revision === field.revision ? kept : undefined;
      const typed = edit ? edit.typed : typedValue(field.definition, field.value, locale);
      const written = edit
        ? writtenValue(field.definition, typed, limits, locale)
        : { json: field.value };
      const problem = "problem" in written ? written.problem : null;
      // The value already saved is not a change, also when a save lost its answer.
      const changed = edit !== undefined && !("json" in written && written.json === field.value);
      const moved = changed && edit.revision !== field.revision;
      const shown =
        problem && edit?.left
          ? problemText(t, problem)
          : changed && !moved && edit.answer
            ? answerText(t, edit.answer)
            : undefined;
      return { field, typed, written, problem, changed, moved, shown, id: `${prefix}${field.id}` };
    });
  type Row = (typeof rows)[number];
  const changes = rows.filter((row) => row.changed);
  const wrong = changes.filter((row) => row.problem || row.moved || row.shown);
  const readable = fields.filter((field) => !field.edit);

  useEffect(() => {
    if (pending || focus.current === null) return;
    const target =
      focus.current === "feedback" ? feedback.current : document.getElementById(focus.current);
    focus.current = null;
    target?.closest("details")?.setAttribute("open", "");
    target?.focus();
  });

  function put(field: ContactValueField, typed: string | null) {
    const written = writtenValue(field.definition, typed, limits, locale);
    update(({ edits }) => ({
      result: null,
      edits: {
        ...edits,
        [field.id]: {
          revision: field.revision,
          // An edit that was put back does not hold on to the value it started from.
          ...(edits[field.id]?.changed ? edits[field.id] : undefined),
          kind: controlKind(field.definition),
          typed,
          changed: !("json" in written && written.json === field.value),
          answer: undefined,
        },
      },
    }));
  }
  function type(field: ContactValueField, typed: string | null) {
    // A number has no empty text. Typing in a field without a value and deleting it is not one either.
    const none = field.value === null || controlKind(field.definition) === "number";
    put(field, typed === "" && none ? null : typed);
  }

  function save() {
    if (pending || changes.length === 0) return;
    const stopped = changes.find((row) => row.problem || row.moved);
    if (stopped) {
      focus.current = stopped.id;
      mark(
        changes.map(({ field }) => field.id),
        { left: true },
      );
      update(() => ({ result: "fix" }));
      return;
    }
    const sent = changes.map(({ field, written }) => ({
      field: field.id,
      access: field.access,
      revision: draft.edits[field.id]?.revision ?? field.revision,
      value: "json" in written ? written.json : null,
    }));
    startTransition(async () => {
      let answers: Readonly<Record<string, string>>;
      try {
        answers = await setCustomValueAction(contact, sent);
      } catch (error) {
        unstable_rethrow(error);
        answers = Object.fromEntries(sent.map(({ field }) => [field, "uncertain"]));
      }
      const refused = sent.filter(({ field }) => answers[field] !== "saved");
      focus.current = refused[0] ? `${prefix}${refused[0].field}` : "feedback";
      startTransition(() =>
        update(({ edits }) => ({
          result: refused.length ? "fix" : "saved",
          edits: Object.fromEntries(
            Object.entries(edits).flatMap(([id, edit]) => {
              if (answers[id] === "saved") return [];
              const answer = refused.some(({ field }) => field === id)
                ? (answers[id] ?? "denied")
                : edit.answer;
              return [[id, { ...edit, answer }]];
            }),
          ),
        })),
      );
    });
  }

  function control(row: Row): ReactNode {
    const { field, typed, id, shown, moved } = row;
    const errorId = `${id}error`;
    const hintId = `${id}hint`;
    const refusal = shown || moved ? errorId : undefined;
    const kind = controlKind(field.definition);
    const limit = limitsText(t, locale, field.definition);
    const empty = kind === "text" && typed === "";
    const hint = [limit, empty ? t("custom.value.emptyHint") : ""].filter(Boolean).join(" ");
    const clear =
      typed !== null && (kind === "text" || kind === "json") ? (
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
    const error = moved ? (
      <>
        <p className="form__error" id={errorId} role="alert">
          {t("custom.moved")} <FieldValue t={t} locale={locale} json={field.value} />
        </p>
        <div className="form form--inline">
          <button
            className="button"
            type="button"
            aria-describedby={errorId}
            onClick={() => {
              focus.current = id;
              drop([field.id], null);
            }}
          >
            {t("custom.moved.theirs")}
          </button>
          <button
            className="button"
            type="button"
            aria-describedby={errorId}
            onClick={() => {
              focus.current = id;
              mark([field.id], { revision: field.revision, answer: undefined });
            }}
          >
            {t("custom.moved.mine")}
          </button>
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
            if (row.changed) mark([field.id], { left: true });
          }}
          words={{
            none: t("contacts.value.none"),
            yes: t("custom.draft.yes"),
            no: t("custom.draft.no"),
            empty: t("custom.value.empty"),
          }}
          aria-invalid={refusal ? true : undefined}
          aria-describedby={[refusal, hint && hintId].filter(Boolean).join(" ") || undefined}
        />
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

  const messages = { saved: "custom.answer.saved", discarded: "custom.discarded" } as const;
  const result = draft.result === "saved" || draft.result === "discarded" ? draft.result : null;
  return (
    <section
      className="room__section"
      id="contact-custom-fields"
      aria-labelledby="contact-custom-heading"
    >
      <h2 className="room__heading" id="contact-custom-heading">
        {t("custom.fields")}
      </h2>
      {result ? (
        <p className="form__notice" role="status" tabIndex={-1} ref={feedback}>
          {t(messages[result] satisfies MessageKey)}
        </p>
      ) : null}
      {rows.length ? (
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
          {draft.result === "fix" && wrong.length ? (
            <p className="form__error" role="alert">
              {t("custom.fix", { count: wrong.length })}{" "}
              {wrong.map((row, index) => (
                <span key={row.id}>
                  {index ? ", " : ""}
                  <a
                    href={`#${row.id}`}
                    onClick={(event) => {
                      event.preventDefault();
                      document.getElementById(row.id)?.focus();
                    }}
                  >
                    {row.field.label}
                  </a>
                </span>
              ))}
            </p>
          ) : null}
          <fieldset className="field" disabled={!ready} aria-labelledby="contact-custom-heading">
            <div className="form">{rows.map(control)}</div>
          </fieldset>
          <div className="form form--inline">
            <button
              type="submit"
              className="button button--primary"
              aria-keyshortcuts="Control+Enter Meta+Enter"
              aria-busy={pending}
              disabled={changes.length === 0}
            >
              {t("custom.save")}
            </button>
            <button
              type="button"
              className="button"
              disabled={rows.every((row) => draft.edits[row.field.id] === undefined)}
              onClick={() => {
                focus.current = "feedback";
                drop(
                  rows.map((row) => row.field.id),
                  "discarded",
                );
              }}
            >
              {t("custom.discard")}
            </button>
          </div>
        </form>
      ) : null}
      {readable.length ? (
        <dl className="contact__details">
          {readable.map((field) => (
            <div key={field.id} className="contact__detail">
              <dt>{field.label}</dt>
              <dd>
                <FieldValue t={t} locale={locale} json={field.value} />
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  );
}
