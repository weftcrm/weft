// SPDX-License-Identifier: AGPL-3.0-only
import { lstat, opendir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const STAGE = /^\.[0-9a-f]{64}-[A-Za-z0-9]{6}$/;
const MAX_STAGE_AGE_MS = 60 * 60 * 1000;

/** Reclaim private stages abandoned in the shared store by an earlier process. */
export async function sweepOfficialPluginStages(store = process.env.WEFT_PLUGIN_ARTEFACT_STORE) {
  if (store === undefined) return;
  const cutoff = Date.now() - MAX_STAGE_AGE_MS;
  try {
    if (!isAbsolute(store) || !(await lstat(store)).isDirectory()) {
      throw new Error("Invalid artefact store");
    }
    for await (const entry of await opendir(store)) {
      if (!entry.isDirectory() || !STAGE.test(entry.name)) continue;
      const path = join(store, entry.name);
      try {
        const stat = await lstat(path);
        if (
          stat.isDirectory() &&
          stat.uid === process.getuid?.() &&
          (stat.mode & 0o777) === 0o700 &&
          stat.mtimeMs < cutoff
        )
          await rm(path, { force: true, recursive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.error("weft plugin integrity: stage could not be swept");
        }
      }
    }
  } catch {
    console.error("weft plugin integrity: stage sweep unavailable");
  }
}
