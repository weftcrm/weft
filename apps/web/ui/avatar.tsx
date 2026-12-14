// SPDX-License-Identifier: AGPL-3.0-only
import { Icon } from "./icon";

const hues = ["blue", "violet", "green", "amber", "teal", "indigo"] as const;

/** Derive initials and tint from the displayed name only, never from a hidden field. */
export function Avatar({ name, company = false }: { name: string | null; company?: boolean }) {
  const words = name?.trim().split(/\s+/) ?? [];
  const first = words[0] ?? "";
  const last = words.length > 1 ? (words.at(-1) ?? "") : "";
  const initials = ([...first][0] ?? "") + ([...last][0] ?? "");
  const hue = name
    ? hues[Array.from(name).reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % hues.length]
    : "gray";
  return (
    <span className={`avatar badge--${hue}`} aria-hidden="true">
      {company || !initials ? (
        <Icon name={company ? "building" : "person"} size={16} />
      ) : (
        initials.toUpperCase()
      )}
    </span>
  );
}
