// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The form of a record, made from the version of its type. A save sends every field together with
// the record it started from. What was typed stays here after any refusal.
import type { RecordSchemaLimits } from "@weft/core/record-json";
import { unstable_rethrow, useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import type { Locale } from "../../i18n/locale";
import { type Translate, translator } from "../../i18n/translate";
import { writeRecordAction } from "./actions";
import { controlKind } from "./field-value";
import { TypedValue, useValueRows, type ValueField, ValuesForm } from "./value-rows";
import { type FormVersion, useValuesDraft } from "./values-state";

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
    readonly versions: readonly FormVersion[];
  };
}) {
  const t = translator(locale);
  const router = useRouter();
  const id = useId();
  const store = useValuesDraft(`${person} ${record ? "record" : "new"} ${record?.id ?? type?.id}`);
  const { draft, update } = store;
  const [pending, startTransition] = useTransition();
  // The page offers a site and a version until the draft starts. Then they are the person's.
  const only = type?.sites.length === 1 ? type.sites[0]?.id : undefined;
  const site = draft.site ?? only ?? "";
  const offered = type?.versions.find((item) => item.id === draft.version?.id);
  const version = offered ?? draft.version ?? type?.versions[0];
  // The save can find it out before the page does.
  const refused = draft.result === "left" ? draft.answer : undefined;
  const siteGone =
    site !== "" && type?.sites.every((item) => item.id !== site || refused === "site") === true;
  const versionGone =
    type !== undefined && draft.version !== undefined && (!offered || refused === "version");
  // Once the person had to choose, the choice stays on the page also with one version left.
  const [asked, setAsked] = useState(false);
  if (versionGone && !asked) setAsked(true);
  const edit: typeof store.edit = (next) =>
    store.edit((before) => ({ ...(type && { site, version }), ...next(before) }));
  const values = useValueRows({
    store: { ...store, edit },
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
  const versionId = `${id}version`;
  const noSite = siteGone || (result === "left" && !answer && type !== undefined && site === "");
  // What was typed for another version stays in the draft, and the person reads it before saving.
  const leftOut = Object.entries(draft.edits).filter(
    ([key, item]) =>
      type !== undefined &&
      item.changed &&
      item.typed !== null &&
      version?.fields.every((field) => field.id !== key),
  );
  const waiting = rows.some((row) => row.changed || row.retyped);

  function save() {
    if (pending || (record && !waiting)) return;
    const stopped = rows.filter((row) => row.problem || row.moved || row.retyped);
    const unplaced = type !== undefined && (site === "" || siteGone);
    if (stopped.length || unplaced || versionGone) {
      focus.current = unplaced ? siteId : versionGone ? versionId : (stopped[0]?.id ?? null);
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
            : { typeId: type?.id, versionId: version?.id, siteId: site, data },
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
              : { edits: {}, site: undefined, version: undefined, result: null, answer: undefined }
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
          versionGone ||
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
            ? answer && answer !== "site" && answer !== "version"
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
        started={values.started || Boolean(draft.site) || leftOut.length > 0}
        discard={() => {
          focus.current = "feedback";
          update(() => ({
            edits: {},
            site: undefined,
            version: undefined,
            result: "discarded",
            answer: undefined,
          }));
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
                  value={siteGone ? "" : site}
                  aria-required
                  aria-invalid={noSite || undefined}
                  aria-describedby={noSite ? `${siteId}error` : undefined}
                  onChange={(event) =>
                    edit(() => ({ site: event.target.value, result: null, answer: undefined }))
                  }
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
                    {t(siteGone ? "records.answer.siteGone" : "custom.problem.required")}
                  </p>
                ) : null}
              </div>
              {type.versions.length > 1 || asked ? (
                <div className="field">
                  <label className="field__label" htmlFor={versionId}>
                    {t("records.versionLabel")}
                  </label>
                  <select
                    className="field__input"
                    id={versionId}
                    autoComplete="off"
                    value={versionGone ? "" : version?.id}
                    aria-invalid={versionGone || undefined}
                    aria-describedby={
                      [versionGone && `${versionId}error`, leftOut.length && `${versionId}left`]
                        .filter(Boolean)
                        .join(" ") || undefined
                    }
                    // The fields that both versions have keep what was typed.
                    onChange={(event) =>
                      edit((before) => ({
                        version:
                          type.versions.find((item) => item.id === event.target.value) ??
                          before.version,
                        result: null,
                        answer: undefined,
                      }))
                    }
                  >
                    {versionGone ? <option value="">—</option> : null}
                    {type.versions.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                  {versionGone ? (
                    <p className="form__error" id={`${versionId}error`} role="alert">
                      {t("records.answer.versionGone")}
                    </p>
                  ) : null}
                  {leftOut.length > 0 ? (
                    <div className="form__notice" id={`${versionId}left`} role="status">
                      {t("records.leftOut")}
                      <ul>
                        {leftOut.map(([key, item]) => (
                          <li key={key}>
                            {item.label ?? key}: <TypedValue t={t} locale={locale} edit={item} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null
        }
      />
    </section>
  );
}
