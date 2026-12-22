// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { WhatsAppTemplate } from "@weft/core";
import { useState } from "react";

export function TemplateEditor({
  templates,
  name,
  phone,
  label,
  preview,
  empty,
}: {
  templates: WhatsAppTemplate[];
  name: string;
  phone: string;
  label: string;
  preview: string;
  empty: string;
}) {
  const [selected, setSelected] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const template = templates[selected];
  if (!template) return <p role="status">{empty}</p>;
  function value(index: number, key: string) {
    const part = template?.parts[index];
    const initial = /^(phone|telefono|mobile)$/i.test(key)
      ? phone
      : /^(name|nome|customer_name|contact_name)$/i.test(key) ||
          (key === "1" && part?.type === "body")
        ? name
        : "";
    return values[index + "." + key] ?? initial;
  }
  return (
    <fieldset>
      <label>
        {label}
        <select
          value={selected}
          onChange={(event) => {
            setSelected(Number(event.target.value));
            setValues({});
          }}
        >
          {templates.map((t, i) => (
            <option key={t.revision + t.name + t.language} value={i}>
              {t.name} ({t.language})
            </option>
          ))}
        </select>
      </label>
      <input type="hidden" name="waTemplate" value={template.name} />
      <input type="hidden" name="waLanguage" value={template.language} />
      <input type="hidden" name="waRevision" value={template.revision} />
      {template.parts.map((p, i) =>
        p.fields.map((key) => {
          const field = i + "." + key;
          return (
            <label key={field}>
              {p.type} · {key}
              <input
                required
                pattern=".*\S.*"
                name={"waValue." + field}
                value={value(i, key)}
                maxLength={p.type === "header" ? 60 : 1024}
                onChange={(e) => setValues({ ...values, [field]: e.target.value })}
              />
            </label>
          );
        }),
      )}
      <section aria-live="polite">
        <strong>{preview}</strong>
        {template.parts.map((p, i) => (
          <p key={p.type + String(p.index)}>
            {p.media ??
              p.pattern.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key) => value(i, key) || "…")}
            {p.subtype === "copy_code" ? " " + value(i, "code") : ""}
          </p>
        ))}
      </section>
    </fieldset>
  );
}
