// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { ContactCustomSettings } from "@weft/core";
import type { RecordSchema } from "@weft/core/record-schema";
import { Avatar } from "../../../ui/avatar";
import { Icon } from "../../../ui/icon";
import { FieldDraftForm } from "../../records/draft-form";
import { useFieldDraft } from "../../records/draft-state";
import { appendFields, blankField } from "../../records/field-draft";
import type { FieldTexts } from "../../records/field-editor";
import { publishContactFieldsAction } from "./actions";
import { reserved } from "./names";

export function ContactFieldDraft({
  person,
  base,
  view,
  texts,
  full,
  remaining,
  count,
  customer,
  sizeText,
  unavailableText,
}: {
  person: string;
  base: RecordSchema;
  view: ContactCustomSettings;
  texts: FieldTexts;
  full: boolean;
  remaining: number;
  count: string;
  customer: string;
  sizeText: string;
  unavailableText: string;
}) {
  const state = useFieldDraft(person, (first) => [blankField(first)]);
  const { access, role } = state.draft;
  return (
    <FieldDraftForm
      state={state}
      base={base}
      version={view.version}
      schema={view.schema}
      limits={view.limits}
      texts={texts}
      full={full ? texts[view.typeAvailable ? "custom.draft.full" : "custom.draft.noType"] : null}
      remaining={remaining}
      count={count}
      review="/settings#contact-custom-settings"
      sizeText={sizeText}
      unavailableText={unavailableText}
      compose={(from, rows) => appendFields(from ?? base, rows, view.limits, reserved)}
      publish={async (form) => ({ answer: await publishContactFieldsAction(access, form) })}
      visible={!!view.preview[role]?.[access]}
      previewId="contact-field-preview"
      sample={
        <div className="form form--inline">
          <Avatar name="Anna Ferrari" />
          <strong>Anna Ferrari</strong>
          <span className="badge badge--green">{customer}</span>
        </div>
      }
      after={
        <fieldset className="field">
          <legend className="field__label">{texts["custom.access"]}</legend>
          {(["team", "owner"] as const).map((value) => (
            <label key={value} className="choices__option">
              <input
                type="radio"
                autoComplete="off"
                name="access"
                value={value}
                checked={value === access}
                onChange={() => state.update({ access: value })}
              />
              <Icon name={value === "owner" ? "lock" : "users"} size={16} />
              {texts[`custom.${value}`]}
            </label>
          ))}
          <span className="field__hint">
            {texts[access === "owner" ? "custom.draft.ownerHint" : "custom.draft.teamHint"]}
          </span>
        </fieldset>
      }
    />
  );
}
