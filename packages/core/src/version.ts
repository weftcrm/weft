// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT = /^[0-9a-f]{40}$/;

/** The image carries the same source commit for migrations and web requests.
 * A local checkout can supply HEAD without building an image. */
export function weftVersion(): string | undefined {
  const version = process.env.WEFT_VERSION;
  if (version) return COMMIT.test(version) ? version : undefined;
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    if (!fs.existsSync(resolve(root, ".git"))) return undefined;
    const head = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return COMMIT.test(head) ? head : undefined;
  } catch {
    // Git may be unavailable or refuse to read a checkout owned by another user.
    return undefined;
  }
}

/** A partial setup must never fall back to ordinary startup or migration. */
export function returnRequested(): boolean {
  return (
    process.env.WEFT_RETURN_APPROVAL !== undefined ||
    process.env.WEFT_RETURN_KEYS !== undefined ||
    process.env.WEFT_RETURN_FROM !== undefined
  );
}
