// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** The checkout that contains the core, walking up from `start`. */
export function repositoryRoot(start = process.cwd()): string {
  let directory = start;
  for (;;) {
    if (existsSync(join(directory, "packages/core/src/plugins.ts"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return start;
    directory = parent;
  }
}
