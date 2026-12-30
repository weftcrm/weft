// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The form of a record, made from the version of its type. A save sends every field together with
// the record it started from. What was typed stays here after any refusal.
import type { RecordSchemaLimits } from "@weft/core/record-json";
import { unstable_rethrow, useRouter } from "next/navigation";
import { useId, useTransition } from "react";
import type { Locale } from "../../i18n/locale";
import { type Translate, translator } from "../../i18n/translate";
import { writeRecordAction } from "./actions";
import { controlKind } from "./field-value";
import { useValueRows, type ValueField, ValuesForm } from "./value-rows";
import { useValuesDraft } from "./values-state";

interface Choice {
  readonly id: string;
  readonly name: string;
}

/** Why the record was not saved, when it is not about one field. */
function refusalText(t: Translate, answer: string, isNew: boolean): string {
  if (answer === "uncertain")
    return t(isNew ? "records.answer.uncertain" : "custom.refused.uncertain");
  const known = (["conflict", "data", "limit"] as const).find((item) => item === answer);
  if (known === "conflict") return t("records.answer.changed");
  return t(`records.answer.${known ?? "refused"}`);
}

export function RecordValues({
  person,
  locale,
  limits,
  record,
  type,
}: {
  person: string;
  locale: Locale;
  limits: RecordSchemaLimits;
  /** The record to correct. */
  record?: {
    readonly id: string;
    readonly revision: string;
    readonly fields: readonly ValueField[];
  };
  /** The type of a new record. The first version is the one the page offers. */
  type?: {
    readonly id: string;
    readonly sites: readonly Choice[];
    readonly versions: readonly (Choice & { readonly fields: readonly ValueField[] })[];
  };
}) {
  const t = translator(locale);
  const router = useRouter();
  const id = useId();
  const store = useValuesDraft(`${person} ${record ? "record" : "new"} ${record?.id ?? type?.id}`);
  const { draft, update, edit } = store;
  const [pending, startTransition] = useTransition();
  const version = type?.versions.find((item) => item.id === draft.version) ?? type?.versions[0];
  const only = type?.sites.length === 1 ? type.sites[0]?.id : undefined;
  const site = type?.sites.find((item) => item.id === draft.site)?.id ?? only ?? "";
  const values = useValueRows({
    store,
    fields: record?.fields ?? version?.fields ?? [],
    locale,
    limits,
    pending,
    empty: "none",
    answerText: () => "",
  });
  const { rows, focus, feedback } = values;
  const { result, answer } = draft;
  const siteId = `${id}site`;
  const noSite = result === "left" && !answer && type !== undefined && site === "";
  const waiting = rows.some((row) => row.changed || row.retyped);

  function save() {
    if (pending || (record && !waiting)) return;
    const stopped = rows.filter((row) => row.problem || row.moved || row.retyped);
    if (stopped.length || (type && !site)) {
      focus.current = type && !site ? siteId : (stopped[0]?.id ?? null);
      // A field that nobody touched has no edit yet. It needs one to say what is missing.
      edit(({ edits }) => ({
        result: "left",
        answer: undefined,
        edits: {
          ...edits,
          ...Object.fromEntries(
            rows
              .filter((row) => row.problem)
              .map(({ field, typed }) => [
                field.id,
                {
                  ...(edits[field.id] ?? {
                    typed,
                    kind: controlKind(field.definition),
                    revision: field.revision,
                    changed: false,
                  }),
                  left: true,
                },
              ]),
          ),
        },
      }));
      return;
    }
    const data = `{${rows
      .flatMap(({ field, written }) =>
        "json" in written && written.json !== null
          ? [`${JSON.stringify(field.id)}:${written.json}`]
          : [],
      )
      .join(",")}}`;
    startTransition(async () => {
      let saved: Awaited<ReturnType<typeof writeRecordAction>>;
      try {
        saved = await writeRecordAction(
          record
            ? { target: record.id, revision: record.revision, data }
            : { versionId: version?.id, siteId: site, data },
        );
      } catch (error) {
        unstable_rethrow(error);
        saved = { answer: "uncertain" };
      }
      const done = saved.answer === "saved";
      focus.current = "feedback";
      startTransition(() => {
        // A new record opens with its own notice. The form behind it starts again.
        if (done && type) router.push(`/records?record=${saved.id}&answer=saved`);
        edit(() =>
          done
            ? record
              ? { edits: {}, result: "saved", answer: undefined }
              : { edits: {}, site: "", version: "", result: null, answer: undefined }
            : { result: "left", answer: saved.answer },
        );
      });
    });
  }

  const left = result === "left";
  // Newer data or another edit can settle what the last save left.
  const said =
    result === "saved"
      ? !waiting
      : left
        ? answer !== undefined ||
          noSite ||
          rows.some((row) => row.shown || row.moved || row.retyped)
        : result !== null;
  const heading = `${id}heading`;
  return (
    <section className="room__section record-form" id="record-form" aria-labelledby={heading}>
      <h2 className="room__heading" id={heading}>
        {t(record ? "records.fields" : "records.create")}
      </h2>
      {said && !pending ? (
        <div
          className={left ? "form__error" : "form__notice"}
          role={left ? "alert" : "status"}
          tabIndex={-1}
          ref={feedback}
        >
          {left
            ? answer
              ? refusalText(t, answer, !record)
              : t("records.answer.fields")
            : t(result === "saved" ? "records.answer.saved" : "records.discarded")}
        </div>
      ) : null}
      <ValuesForm
        labelledBy={heading}
        values={values}
        pending={pending}
        save={save}
        disabled={record !== undefined && !waiting}
        submit={t(record ? "records.change" : "records.create")}
        started={values.started || Boolean(draft.site)}
        discard={() => {
          focus.current = "feedback";
          update(() => ({ edits: {}, site: "", result: "discarded", answer: undefined }));
        }}
        before={
          type ? (
            <>
              <div className="field">
                <label className="field__label" htmlFor={siteId}>
                  {t("records.site")}
                </label>
                <select
                  className="field__input"
                  id={siteId}
                  autoComplete="off"
                  value={site}
                  aria-required
                  aria-invalid={noSite || undefined}
                  aria-describedby={noSite ? `${siteId}error` : undefined}
                  onChange={(event) => edit(() => ({ site: event.target.value }))}
                >
                  <option value="">—</option>
                  {type.sites.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                {noSite ? (
                  <p className="form__error" id={`${siteId}error`} role="alert">
                    {t("custom.problem.required")}
                  </p>
                ) : null}
              </div>
              {type.versions.length > 1 ? (
                <div className="field">
                  <label className="field__label" htmlFor={`${id}version`}>
                    {t("records.versionLabel")}
                  </label>
                  <select
                    className="field__input"
                    id={`${id}version`}
                    autoComplete="off"
                    value={version?.id}
                    // The fields that both versions have keep what was typed.
                    onChange={(event) => edit(() => ({ version: event.target.value }))}
                  >
                    {type.versions.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </>
          ) : null
        }
      />
    </section>
  );
}
