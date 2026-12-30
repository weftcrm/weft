// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The company's fields on a contact. Only the fields a person changed are sent, each with the
// revision they were looking at. What they typed stays here until they save it or discard it, for
// as long as they can still fill in that field.
import type { CustomFieldForm } from "@weft/core";
import type { RecordSchemaLimits } from "@weft/core/record-json";
import type { FieldSchema } from "@weft/core/record-schema";
import { unstable_rethrow } from "next/navigation";
import { type ReactNode, useEffect, useId, useRef, useState, useTransition } from "react";
import type { Locale } from "../../../i18n/locale";
import { type Translate, translator } from "../../../i18n/translate";
import { FieldControl } from "../../records/field-editor";
import { FieldValue, ShownText } from "../../records/field-shown";
import {
  controlKind,
  type FieldProblem,
  localNumber,
  typedValue,
  writtenValue,
} from "../../records/field-value";
import { JsonEditor } from "../../records/json-editor";
import { setCustomValueAction } from "./actions";
import { useForgottenDraft, useValuesDraft } from "./values-state";

export type ContactValueField = Omit<CustomFieldForm, "key" | "schema"> & {
  readonly definition: FieldSchema;
};

// What Next accepts in one call of an action. It refuses a larger body before the action runs, and
// the answer does not say why. Every value fits on its own (dataBytes and jsonInputFactor).
const SAVE_BYTES = 1024 * 1024;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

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
  const known = (["data", "conflict", "uncertain", "size"] as const).find(
    (item) => item === answer,
  );
  return t(`custom.refused.${known ?? "denied"}`);
}

/** Above a contact that took in the one the person had open. The focus tells them where they are. */
export function MergedNotice({ text }: { text: string }) {
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => notice.current?.focus(), []);
  return (
    <p className="form__notice record-notice" role="status" tabIndex={-1} ref={notice}>
      {text}
    </p>
  );
}

/** On the page of a contact that is gone: the changes go with it, and the page says so once. */
export function ForgottenValues({ text }: { text: string }) {
  return useForgottenDraft() ? (
    <p className="form__error" role="alert">
      {text}
    </p>
  ) : null;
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
  /** Only read for a field. */
  limits: RecordSchemaLimits;
  fields: readonly ContactValueField[];
}) {
  const t = translator(locale);
  const prefix = useId();
  const { draft, update, edit: start, change, lose } = useValuesDraft(owner);
  const [pending, startTransition] = useTransition();
  // What is typed before React listens would be lost. The server's page starts closed.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const feedback = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(null);

  const rows = fields
    .filter((field) => field.edit)
    .map((field) => {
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
      const problem = "problem" in written ? written.problem : null;
      // The value already saved is not a change, also when a save lost its answer.
      const changed = edit !== undefined && !("json" in written && written.json === field.value);
      const moved = changed && edit.revision !== field.revision;
      // Why the field is not saved yet. The summary and the text beside the field both use it.
      const why = retyped
        ? t("custom.refused.type")
        : !changed
          ? null
          : moved
            ? t("custom.refused.conflict")
            : problem
              ? problemText(t, problem)
              : edit.answer
                ? answerText(t, edit.answer)
                : t("custom.refused.held");
      const shown = changed && !moved && (problem ? edit.left : edit.answer) ? why : null;
      const id = `${prefix}${field.id}`;
      return { field, typed, written, problem, changed, moved, retyped, why, shown, id };
    });
  type Row = (typeof rows)[number];
  const changes = rows.filter((row) => row.changed);
  const readable = fields.filter((field) => !field.edit);

  // A field was withdrawn, or the person lost its access, while they were changing it. What they had
  // in the control may hold what they can no longer read, so nothing of the field comes back. An
  // answer on its way can still say that it was saved.
  const gone = pending
    ? []
    : Object.keys(draft.edits).filter((id) => !rows.some((row) => row.field.id === id));
  const lost = draft.lost + gone.filter((id) => draft.edits[id]?.changed).length;
  useEffect(() => {
    if (gone.length) lose(gone);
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

  function put(field: ContactValueField, typed: string | null) {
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
            typed,
            changed: !("json" in written && written.json === field.value),
            answer: undefined,
          },
        },
      };
    });
  }
  function type(field: ContactValueField, typed: string | null) {
    // A number has no empty text. Typing in a field without a value and deleting it is not one either.
    const none = field.value === null || controlKind(field.definition) === "number";
    put(field, typed === "" && none ? null : typed);
  }

  function save() {
    if (pending || changes.length === 0) return;
    // A field someone else changed waits for the person's choice. It does not stop the others.
    const ready = changes.filter((row) => !row.moved);
    const stopped = ready.length ? ready.find((row) => row.problem) : changes[0];
    if (stopped) {
      focus.current = stopped.id;
      change(
        changes.map(({ field }) => field.id),
        { left: true },
        0,
      );
      return;
    }
    const all = ready.map(({ field, written }) => ({
      field: field.id,
      access: field.access,
      revision: draft.edits[field.id]?.revision ?? field.revision,
      value: "json" in written ? written.json : null,
    }));
    // What does not fit in this call stays for the next one, and says so.
    let room = SAVE_BYTES - bytes([contact, []]);
    const sent = all.filter((item) => {
      room -= bytes(item) + 1;
      return room >= 0;
    });
    const waiting = all.filter((item) => !sent.includes(item)).map(({ field }) => field);
    startTransition(async () => {
      let answers: Readonly<Record<string, string>>;
      try {
        answers = await setCustomValueAction(contact, sent);
      } catch (error) {
        unstable_rethrow(error);
        answers = Object.fromEntries(sent.map(({ field }) => [field, "uncertain"]));
      }
      answers = { ...answers, ...Object.fromEntries(waiting.map((id) => [id, "size"])) };
      const saved = all.filter(({ field }) => answers[field] === "saved");
      const left = changes.find(({ field }) => answers[field.id] !== "saved");
      focus.current = left?.id ?? "feedback";
      startTransition(() =>
        update(({ edits }) => ({
          result: saved.length,
          edits: Object.fromEntries(
            Object.entries(edits).flatMap(([id, edit]) => {
              if (answers[id] === "saved") return [];
              const answer = all.some(({ field }) => field === id)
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
    const { field, typed, id, shown, moved, retyped } = row;
    const errorId = `${id}error`;
    const hintId = `${id}hint`;
    const refusal = shown || moved || retyped ? errorId : undefined;
    const kind = controlKind(field.definition);
    const hint = limitsText(t, locale, field.definition);
    // Without characters a text field has two answers, and the control alone looks the same.
    const needsText = field.definition.type === "string" && Number(field.definition.minLength) > 0;
    const blank = kind === "text" && (typed === "" || (typed === null && !needsText));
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
            {typeof retyped?.typed === "string" &&
            retyped.kind !== "choice" &&
            retyped.kind !== "boolean" ? (
              <ShownText t={t} text={retyped.typed} />
            ) : (
              <FieldValue t={t} locale={locale} json={retyped ? retyped.typed : field.value} />
            )}
          </p>
          <div className="form form--inline">
            <button
              className="button"
              type="button"
              aria-describedby={errorId}
              onClick={() => {
                focus.current = id;
                change([field.id], null, null);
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
                  change([field.id], { revision: field.revision, answer: undefined }, null);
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

  // The one place that says what the last save did: how many fields it wrote, how many are still
  // waiting and why. "Saved." alone means that nothing is waiting.
  const { result } = draft;
  const left = typeof result === "number" ? rows.filter((row) => row.why) : [];
  const summary =
    left.length || lost ? (
      <div className="form__error" role="alert" tabIndex={-1} ref={feedback}>
        {typeof result === "number"
          ? t("custom.outcome", { saved: result, left: left.length + lost })
          : null}
        <ul className="room__list">
          {left.map((row) => (
            <li key={row.id}>
              <a
                href={`#${row.id}`}
                onClick={(event) => {
                  event.preventDefault();
                  document.getElementById(row.id)?.focus();
                }}
              >
                {row.field.label}
              </a>
              : {row.why}
            </li>
          ))}
          {lost ? (
            <li>
              {t("custom.lost", { count: lost })}{" "}
              <button
                className="button"
                type="button"
                onClick={() => update(() => ({ lost: 0, result: null }))}
              >
                {t("custom.lost.close")}
              </button>
            </li>
          ) : null}
        </ul>
      </div>
    ) : result !== null ? (
      <div className="form__notice" role="status" tabIndex={-1} ref={feedback}>
        {t(result === "discarded" ? "custom.discarded" : "custom.answer.saved")}
      </div>
    ) : null;
  if (!fields.length) return summary;
  return (
    <section
      className="room__section"
      id="contact-custom-fields"
      aria-labelledby="contact-custom-heading"
    >
      <h2 className="room__heading" id="contact-custom-heading">
        {t("custom.fields")}
      </h2>
      {summary}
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
                change(
                  rows.map((row) => row.field.id),
                  null,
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
