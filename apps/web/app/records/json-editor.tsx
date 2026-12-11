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
}: {
  name: JsonField;
  label: string;
  initial: string;
  limits: RecordJsonLimits;
  sizeText: string;
  unavailableText: string;
}) {
  const id = useId();
  const kind = name === "schema" ? "schemaBytes" : "dataBytes";

  function count(input: string): number | null {
    try {
      return recordJsonBytes(input, limits, kind);
    } catch {
      return null;
    }
  }

  const [size, setSize] = useState(() => count(initial));
  return (
    <div className="form__field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        name={name}
        defaultValue={initial}
        rows={8}
        cols={42}
        required
        spellCheck={false}
        aria-describedby={`${id}-size`}
        onChange={(event) => setSize(count(event.currentTarget.value))}
      />
      <output id={`${id}-size`} data-testid={`record-${name}-size`}>
        {size === null ? unavailableText : sizeText.replace("{count}", String(size))}
      </output>
    </div>
  );
}
