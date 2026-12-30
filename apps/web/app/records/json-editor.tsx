// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { type RecordJsonLimits, recordJsonBytes } from "@weft/core/record-json";
import { useId, useState } from "react";

type JsonField = "schema" | "data";

export function JsonEditor({
  name,
  label,
  initial,
  limits,
  sizeText,
  unavailableText,
  onEdit,
  id: givenId,
  problem,
}: {
  name: JsonField;
  label: string;
  initial: string;
  limits: RecordJsonLimits;
  sizeText: string;
  unavailableText: string;
  onEdit?: (raw: string) => void;
  id?: string;
  /** The id of the text that says why the value was refused. */
  problem?: string | undefined;
}) {
  const ownId = useId();
  const id = givenId ?? ownId;
  const kind = name === "schema" ? "schemaBytes" : "dataBytes";

  function count(input: string): number | null {
    try {
      return recordJsonBytes(input, limits, kind);
    } catch {
      return null;
    }
  }

  const [text, setText] = useState(initial);
  // The page can replace a text it controls, for example when the changes are discarded.
  const size = count(onEdit ? initial : text);
  return (
    <div className="field json-editor">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <textarea
        className="field__input"
        id={id}
        name={name}
        defaultValue={onEdit ? undefined : initial}
        value={onEdit ? initial : undefined}
        rows={8}
        cols={42}
        required
        spellCheck={false}
        aria-invalid={size === null || problem !== undefined || undefined}
        aria-describedby={problem ? `${problem} ${id}-size` : `${id}-size`}
        // Browsers can reveal only the caret, leaving the rest under the phone navigation.
        onFocus={(event) => event.currentTarget.scrollIntoView({ block: "nearest" })}
        onChange={(event) => {
          setText(event.currentTarget.value);
          onEdit?.(event.currentTarget.value);
        }}
      />
      <output className="field__hint" id={`${id}-size`} data-testid={`record-${name}-size`}>
        {size === null ? unavailableText : sizeText.replace("{count}", String(size))}
      </output>
    </div>
  );
}
