// SPDX-License-Identifier: AGPL-3.0-only
import { hostname } from "node:os";

const ipv4 = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
// No word boundary: ":" is not a word character, so \b drops ::1, fe80::, and [::1].
const ipv6 = /(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}(?:\.(?:\d{1,3})){0,3}/gi;

function redactHost(value: string): string {
  const name = hostname();
  if (name.length === 0) return value;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return value.replace(new RegExp(escaped, "gi"), "[host]");
}

/** A short reason safe to print. It is not stored in the signed report. */
export function publicFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : "";
  const cleaned = redactHost(raw)
    .replace(ipv4, "[address]")
    .replace(ipv6, "[address]")
    .replace(/[^a-zA-Z0-9 ._+/():=[\]-]/g, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 180);
  return cleaned.length > 0 ? cleaned : "probe_command_failed";
}

/** Prefer the command's own stderr so the docker argv, which holds an address, is dropped. */
export function commandFailure(error: unknown): string {
  if (error instanceof Error && "stderr" in error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    if (stderr !== "") return publicFailure(new Error(stderr));
  }
  return "probe_command_failed";
}
