// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The installer runs migrations and the web server from the same Next build.
 * Source checkouts can run migrations and tests before the first build. */
export function weftVersion(): string | undefined {
  if (process.env.WEFT_BUILD_ID) return process.env.WEFT_BUILD_ID;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  try {
    return readFileSync(resolve(root, "apps/web/.next/BUILD_ID"), "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!existsSync(resolve(root, ".git"))) return undefined;
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  }
}
