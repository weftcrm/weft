// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { RecordTypesView } from "@weft/core";
import { cleanRecordName } from "@weft/core/record-json";
import { readRecordSchema } from "@weft/core/record-schema";
import { useRouter } from "next/navigation";
import { useId } from "react";
import type { command } from "../../ui/page-commands";
import { publishRecordTypeAction } from "./actions";
import { FieldDraftForm } from "./draft-form";
import { useFieldDraft } from "./draft-state";
import { composeType, nameIssue, typeRows } from "./field-draft";
import type { FieldTexts } from "./field-editor";

/** The draft of a new record type, or of the next version of a published one. */
export function RecordTypeDraft({
  person,
  type,
  names,
  limits,
  texts,
  words,
  preview,
  full,
  count,
  sizeText,
  unavailableText,
  shortcut,
}: {
  person: string;
  /** null for a new type. */
  type: { id: string; name: string; version: string; schema: string } | null;
  /** The names of the types that are there. */
  names: readonly string[];
  limits: RecordTypesView["limits"];
  texts: FieldTexts;
  words: Readonly<Record<"label" | "name" | "name_taken" | "name_reserved", string>>;
  preview: Readonly<Partial<Record<"owner" | "sales", boolean>>>;
  full: string | null;
  count: string;
  sizeText: string;
  unavailableText: string;
  shortcut: ReturnType<typeof command>;
}) {
  const router = useRouter();
  const id = useId();
  const base = type && readRecordSchema(type.schema, limits);
  const state = useFieldDraft(`${person} ${type?.id ?? "new"}`, (first) =>
    typeRows(base, limits, first),
  );
  const { name, role, result } = state.draft;
  const issue = type ? null : nameIssue(name, names);
  // The server may know a name that this page does not list yet.
  const refused = (result?.name && (result.answer as keyof typeof words)) || issue;
  const shown = refused && (name !== "" || refused !== "name") ? words[refused] : undefined;
  return (
    <FieldDraftForm
      state={state}
      base={base}
      version={type?.version ?? ""}
      schema={type?.schema ?? ""}
      limits={limits}
      texts={texts}
      full={full}
      count={count}
      review={type ? `/records?type=${type.id}` : "/records"}
      sizeText={sizeText}
      unavailableText={unavailableText}
      compose={(from, rows) => composeType(from, rows, limits)}
      publish={async (form) => {
        if (type) form.set("target", type.id);
        const { created, ...answer } = await publishRecordTypeAction(form);
        if (!created) return answer;
        router.push(`/records?type=${created}&answer=saved`);
        return null;
      }}
      ready={issue === null}
      mandatory
      visible={!!preview[role]}
      previewId="record-type-preview"
      shortcut={shortcut}
      before={
        type ? null : (
          <>
            <label className="field">
              <span className="field__label">{words.label}</span>
              <input
                className="field__input"
                name="name"
                autoComplete="off"
                maxLength={limits.name}
                value={name}
                aria-invalid={shown ? true : undefined}
                aria-describedby={shown ? id : undefined}
                onChange={(event) =>
                  state.update({ name: event.target.value, ...(result?.name && { result: null }) })
                }
                // What stands in the field is then what the preview shows and what is saved.
                onBlur={() => {
                  const clean = cleanRecordName(name);
                  if (clean !== name) state.update({ name: clean });
                }}
              />
            </label>
            {shown && (
              <p className="form__error" id={id} role="alert">
                {shown}
              </p>
            )}
          </>
        )
      }
      sample={<strong>{type?.name ?? (cleanRecordName(name) || words.label)}</strong>}
    />
  );
}
