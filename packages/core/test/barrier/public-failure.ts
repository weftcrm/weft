// SPDX-License-Identifier: AGPL-3.0-only

const address =
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b|\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b/gi;

/** A short reason safe to print. It is not stored in the signed report. */
export function publicFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : "";
  const cleaned = raw
    .replace(address, "[address]")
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
  return publicFailure(error);
}
