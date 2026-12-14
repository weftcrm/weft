// SPDX-License-Identifier: AGPL-3.0-only
// A logged call or email is a plain contact note, readable in any client.
// No message is sent. Only these literal prefixes participate in the timeline.
const labels = {
  Chiamata: "call",
  Call: "call",
  Email: "email",
} as const;

export function logPrefix(label: string) {
  return Object.hasOwn(labels, label) ? `[${label}] ` : "";
}

export function loggedNote(body: string) {
  for (const [label, kind] of Object.entries(labels)) {
    const prefix = logPrefix(label);
    if (body.startsWith(prefix)) return { kind, text: body.slice(prefix.length) };
  }
  return { kind: "note" as const, text: body };
}

/** Accept the existing ISO input and the two labels shown by the activity editor.
 * Civil times still pass through the same calendar and time-zone validation. */
export function localActivityTime(input: FormDataEntryValue | null) {
  if (typeof input !== "string") return input;
  return input
    .trim()
    .replace(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}:\d{2})$/, "$3-$2-$1T$4")
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/, "$1T$2");
}
