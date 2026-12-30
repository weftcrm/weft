// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { RecordSchemaLimits } from "@weft/core/record-json";
import type { RecordSchema } from "@weft/core/record-schema";
import { unstable_rethrow } from "next/navigation";
import { type ReactNode, useEffect, useRef, useTransition } from "react";
import { Icon } from "../../ui/icon";
import type { command } from "../../ui/page-commands";
import type { DraftAnswer, FieldDraft } from "./draft-state";
import { blankField, type DraftField, definition, publishedRow, unchanged } from "./field-draft";
import { FieldEditor, type FieldTexts, SampleField } from "./field-editor";
import { JsonEditor } from "./json-editor";

type Issue = keyof FieldTexts extends infer K
  ? K extends `custom.answer.${infer I}`
    ? I
    : never
  : never;

/** What the rows describe: the schema to publish, or the first problem and its row. */
export interface Composed {
  readonly raw?: string | undefined;
  readonly index?: number | undefined;
  readonly issue?: Issue | undefined;
}

/**
 * The private draft of some fields: the form on the left, the result on the right. Contacts and
 * record types give it their own parts and their own words. Nothing leaves the page before
 * `publish`.
 */
export function FieldDraftForm({
  state: { draft: state, update, reset },
  base,
  version: current,
  schema,
  limits,
  texts,
  full,
  remaining,
  count,
  review,
  sizeText,
  unavailableText,
  compose,
  publish,
  ready = true,
  mandatory,
  before,
  after,
  sample,
  visible,
  previewId,
  shortcut,
}: {
  state: FieldDraft;
  base: RecordSchema | null;
  version: number | string;
  schema: string;
  limits: RecordSchemaLimits;
  texts: FieldTexts;
  /** Why nothing more can be published. */
  full: string | null;
  remaining: number;
  count: string;
  /** Where the published version is. */
  review: string;
  sizeText: string;
  unavailableText: string;
  compose: (base: RecordSchema | null, rows: readonly DraftField[]) => Composed;
  /** null when the page goes elsewhere and says there how it ended. */
  publish: (form: FormData) => Promise<DraftAnswer | null>;
  /** Whether the parts of the caller are complete. */
  ready?: boolean;
  mandatory?: boolean;
  before?: ReactNode;
  after?: ReactNode;
  /** Who or what the preview shows. */
  sample: ReactNode;
  visible: boolean;
  previewId: string;
  shortcut?: ReturnType<typeof command>;
}) {
  const { rows, active, role, raw, origin, result } = state;
  const [pending, startTransition] = useTransition();
  const version = origin?.version ?? current;
  const answer: DraftAnswer | null = version !== current ? { answer: "conflict" } : result;
  const preview = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const submitted = useRef(false);
  const answered = answer?.answer;
  useEffect(() => {
    // Wait until the form is no longer inert. A refresh from another form
    // can report a conflict too and should not steal focus.
    if (!pending && submitted.current && answered) {
      const problem = form.current?.querySelector<HTMLElement>("[aria-invalid=true]");
      (feedback.current ?? problem)?.focus();
      submitted.current = false;
    }
  }, [pending, answered]);
  const next = Math.max(...rows.map((row) => row.id)) + 1;
  const added = rows.filter((row) => !row.published).length;
  const draft = compose(origin ? origin.base : base, rows);
  const issue = draft.issue;
  const row = rows[active];
  if (!row) return null;
  const advanced = raw !== null;
  const source = draft.raw ?? origin?.schema ?? schema;
  const invalid =
    full !== null || pending || !ready || (!advanced && !!issue) || answered === "conflict";

  const message = answer && !answer.name && (
    <p
      ref={feedback}
      tabIndex={-1}
      role={answered === "saved" ? "status" : "alert"}
      className={answered === "saved" ? undefined : "form__error"}
    >
      {answer.field && <strong>{answer.field}: </strong>}
      {texts[`custom.answer.${answered}` as keyof FieldTexts] ?? texts["custom.answer.denied"]}{" "}
      {(answered === "conflict" || answered === "uncertain") && (
        <a href={review} target="_blank" rel="noreferrer">
          {texts["custom.draft.review"]}
        </a>
      )}
    </p>
  );
  if (full !== null && !origin)
    return (
      <>
        {message}
        <p>{full}</p>
      </>
    );

  function begin() {
    if (!origin) update({ origin: { version: current, base, schema }, rows, result: null });
  }

  function focusField() {
    requestAnimationFrame(() =>
      form.current
        ?.querySelector<HTMLInputElement>(".field-draft__field input:not([type])")
        ?.focus(),
    );
  }
  function select(index: number) {
    update({ active: index });
    focusField();
  }
  function change(changed: DraftField) {
    begin();
    update({ rows: rows.map((field) => (field.id === changed.id ? changed : field)) });
  }
  function remove(removed: DraftField) {
    if (removed.published) return change({ ...removed, removed: true });
    begin();
    update({ rows: rows.filter(({ id }) => id !== removed.id) });
    select(Math.max(0, active - 1));
  }
  const { published } = row;
  const restore =
    published && !unchanged(row, limits)
      ? () => change(publishedRow(row.id, published, limits))
      : undefined;

  return (
    <form
      className="form field-draft"
      {...shortcut}
      ref={form}
      method="post"
      inert={pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid) return;
        // A form action would reset the radio buttons even after a refusal.
        const data = new FormData(event.currentTarget);
        submitted.current = true;
        startTransition(async () => {
          try {
            const response = await publish(data);
            if (!response || response.answer === "saved") reset(response);
            else update({ result: response });
          } catch (error) {
            unstable_rethrow(error);
            update({ result: { answer: "uncertain" } });
          }
        });
      }}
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
      <input type="hidden" name="version" value={version} />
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
          {before}
          {advanced ? (
            <JsonEditor
              name="schema"
              label={texts["custom.schema"]}
              initial={raw}
              onEdit={(raw) => update({ raw })}
              limits={limits}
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
              <div className="form field-draft__field">
                <FieldEditor
                  row={row}
                  change={change}
                  texts={texts}
                  mandatory={!!mandatory}
                  error={
                    issue &&
                    draft.index === active &&
                    (issue !== "empty" || row.name !== "" || added > 1)
                      ? `custom.answer.${issue}`
                      : undefined
                  }
                />
              </div>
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
                  disabled={(!!issue && issue !== "unchanged") || added >= remaining}
                  onClick={() => {
                    update({ rows: [...rows, blankField(next)] });
                    select(rows.length);
                  }}
                >
                  <Icon name="plus" size={16} />
                  {texts["custom.draft.add"]}
                </button>
                {restore ? (
                  <button type="button" className="button" onClick={restore}>
                    <Icon name="undo" size={16} />
                    {texts["custom.draft.restore"]}
                  </button>
                ) : (
                  rows.length > 1 && (
                    <button type="button" className="button" onClick={() => remove(row)}>
                      <Icon name="x" size={16} />
                      {texts["custom.draft.remove"]}
                    </button>
                  )
                )}
              </div>
            </>
          )}
          {after}
        </div>
        {!advanced && (
          <section
            className="room__section form"
            id={previewId}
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
                      autoComplete="off"
                      name="preview"
                      checked={role === value}
                      onChange={() => update({ role: value })}
                    />
                    {texts[`custom.draft.${value}`]}
                  </label>
                ))}
              </div>
            </fieldset>
            {sample}
            {visible &&
              rows
                .filter((row) => !row.removed)
                .map((row) => (
                  <SampleField
                    key={row.id}
                    field={definition(row)}
                    texts={texts}
                    required={!!row.required}
                  />
                ))}
            <span className="field__hint" aria-live="polite">
              {texts[visible ? "custom.draft.try" : "custom.draft.hidden"]}
            </span>
          </section>
        )}
      </div>
      {message}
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
            reset();
            focusField();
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
              update({ raw: null });
              select(active);
            } else {
              begin();
              update({ raw: source });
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
