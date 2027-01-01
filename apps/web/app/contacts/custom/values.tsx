// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The company's fields on a contact. Only the fields a person changed are sent, each with the
// revision they were looking at. What they typed stays here until they save it or discard it, for
// as long as they can still fill in that field.
import type { CustomFieldForm } from "@weft/core";
import type { RecordSchemaLimits } from "@weft/core/record-json";
import type { FieldSchema } from "@weft/core/record-schema";
import { unstable_rethrow } from "next/navigation";
import { useEffect, useRef, useTransition } from "react";
import type { Locale } from "../../../i18n/locale";
import { type Translate, translator } from "../../../i18n/translate";
import { FieldValue } from "../../records/field-shown";
import { useValueRows, ValuesForm } from "../../records/value-rows";
import { useForgottenDraft, useValuesDraft } from "../../records/values-state";
import { setCustomValueAction } from "./actions";

export type ContactValueField = Omit<CustomFieldForm, "key" | "schema"> & {
  readonly definition: FieldSchema;
};

// What Next accepts in one call of an action. It refuses a larger body before the action runs, and
// the answer does not say why. Every value fits on its own (dataBytes and jsonInputFactor).
const SAVE_BYTES = 1024 * 1024;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Why the last save of the field was refused, in words that fit one field. */
function answerText(t: Translate, answer: string): string {
  if (answer === "json" || answer === "duplicate") return t(`custom.answer.${answer}`);
  if (answer === "limit") return t("custom.problem.limit");
  const known = (["data", "conflict", "uncertain", "size", "held"] as const).find(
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
  const store = useValuesDraft(owner);
  const { draft, update, change } = store;
  const [pending, startTransition] = useTransition();
  const values = useValueRows({
    store,
    fields: fields.filter((field) => field.edit),
    locale,
    limits,
    pending,
    empty: "text",
    answerText: (answer) => answerText(t, answer),
  });
  const { rows, focus, feedback } = values;
  const changes = rows.filter((row) => row.changed);
  const readable = fields.filter((field) => !field.edit);

  // A field was withdrawn, or the person lost its access, while they were changing it. What they had
  // in the control may hold what they can no longer read, so nothing of the field comes back. An
  // answer on its way can still say that it was saved.
  const gone = pending
    ? []
    : Object.keys(draft.edits).filter((id) => !rows.some((row) => row.field.id === id));
  const lost = draft.lost || gone.some((id) => draft.edits[id]?.changed);
  useEffect(() => {
    if (gone.length) change(gone, null, { lost });
  });

  function save() {
    if (pending || changes.length === 0) return;
    // A field someone else changed waits for the person's choice. It does not stop the others.
    const ready = changes.filter((row) => !row.moved);
    const stopped = ready.length ? ready.find((row) => row.problem) : changes[0];
    if (stopped) {
      focus.current = stopped.id;
      change(
        changes.map(({ field }) => field.id),
        { left: true, answer: "held" },
        { result: "left", lost: false },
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
    startTransition(async () => {
      let answers: Readonly<Record<string, string>>;
      try {
        answers = await setCustomValueAction(contact, sent);
      } catch (error) {
        unstable_rethrow(error);
        answers = Object.fromEntries(sent.map(({ field }) => [field, "uncertain"]));
      }
      const reasons = Object.fromEntries(
        all.map((item) => [
          item.field,
          sent.includes(item) ? (answers[item.field] ?? "denied") : "size",
        ]),
      );
      const left = changes.find(({ field }) => reasons[field.id] !== "saved");
      focus.current = left?.id ?? "feedback";
      startTransition(() =>
        update(({ edits }) => ({
          result: left || rows.some((row) => row.retyped) ? "left" : "saved",
          lost: false,
          edits: Object.fromEntries(
            Object.entries(edits)
              .filter(([id]) => reasons[id] !== "saved")
              .map(([id, edit]) => [id, { ...edit, answer: reasons[id] }]),
          ),
        })),
      );
    });
  }

  // What the last save left is explained beside each field. A lost field has no place of its own.
  // Newer data can settle a field that was left, or bring back one that looked saved.
  // Saved stands alone: not while anything waits, and not beside the notice of a lost field.
  const { result } = draft;
  const left = result === "left";
  const waiting = rows.some((row) => row.changed || row.retyped);
  const said = result === "saved" ? !waiting && !pending && !lost : left === waiting;
  const outcome =
    result === null || !said ? null : (
      <div
        className={left ? "form__error" : "form__notice"}
        role={left ? "alert" : "status"}
        tabIndex={-1}
        ref={feedback}
      >
        {t(left ? "custom.left" : result === "saved" ? "custom.answer.saved" : "custom.discarded")}
      </div>
    );
  const notices = (
    <>
      {outcome}
      {lost ? (
        <div
          className="form__error"
          role="alert"
          tabIndex={-1}
          ref={outcome ? undefined : feedback}
        >
          {t("custom.lost")}{" "}
          <button className="button" type="button" onClick={() => update(() => ({ lost: false }))}>
            {t("custom.lost.close")}
          </button>
        </div>
      ) : null}
    </>
  );
  if (!fields.length) return notices;
  return (
    <section
      className="room__section"
      id="contact-custom-fields"
      aria-labelledby="contact-custom-heading"
    >
      <h2 className="room__heading" id="contact-custom-heading">
        {t("custom.fields")}
      </h2>
      {notices}
      {rows.length ? (
        <ValuesForm
          labelledBy="contact-custom-heading"
          values={values}
          pending={pending}
          save={save}
          disabled={changes.length === 0}
          submit={t("custom.save")}
          discard={() => {
            focus.current = "feedback";
            change(
              rows.map((row) => row.field.id),
              null,
              { result: "discarded" },
            );
          }}
        />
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
