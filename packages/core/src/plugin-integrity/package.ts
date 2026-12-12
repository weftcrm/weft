// SPDX-License-Identifier: AGPL-3.0-only
import { lstat, opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_MANIFEST_BYTES } from "@weft/plugin-manifest";
import {
  ArtefactMismatch,
  MAX_FILE_BYTES,
  readArtefactFile,
} from "../plugin-runner/artefact-store.ts";

export const MAX_PACKAGE_BYTES = 16 * MAX_FILE_BYTES;
export const MAX_FILES = 256;
export const MAX_PATH_BYTES = 240;

export function validSegment(segment: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(segment) && !segment.endsWith(".") && segment !== "__proto__";
}

function packageTree(paths: readonly string[]) {
  if (paths.length === 0 || paths.length > MAX_FILES) throw new Error("Invalid release file count");
  const tree = new Map<string, Map<string, boolean>>();
  tree.set("", new Map());
  for (const path of paths) {
    if (path.length > MAX_PATH_BYTES) throw new Error("Official plugin path is too long");
    const segments = path.split("/");
    let parent = "";
    for (const [index, segment] of segments.entries()) {
      if (!validSegment(segment)) throw new Error("Invalid official plugin path");
      const entries = tree.get(parent);
      if (!entries) throw new Error("Official plugin path is both a file and directory");
      const directory = index < segments.length - 1;
      const folded = segment.toLowerCase();
      const previous = [...entries.keys()].find((name) => name.toLowerCase() === folded);
      if (
        previous !== undefined &&
        (previous !== segment || !directory || !entries.get(previous))
      ) {
        throw new Error("Duplicate or colliding official plugin paths");
      }
      entries.set(segment, directory);
      parent = parent ? `${parent}/${segment}` : segment;
      if (directory && !tree.has(parent)) tree.set(parent, new Map());
    }
  }
  return tree;
}

/** Compare the entire tree with its inventory, including dotfiles and directories. */
export async function readPackage(
  root: string,
  paths: readonly string[],
  visit: (relative: string, bytes: Buffer) => Promise<void>,
): Promise<void> {
  const tree = packageTree(paths);
  let remaining = MAX_PACKAGE_BYTES;
  for (const [relative, expected] of tree) {
    const path = join(root, relative);
    const parent = relative ? join(root, dirname(relative)) : dirname(root);
    const beforeParent = await lstat(parent);
    const before = await lstat(path);
    if (!beforeParent.isDirectory() || !before.isDirectory()) {
      throw new ArtefactMismatch("Invalid official plugin directory");
    }
    const seen = new Set<string>();
    for await (const entry of await opendir(path)) {
      const directory = expected.get(entry.name);
      if (directory === undefined || (directory ? !entry.isDirectory() : !entry.isFile())) {
        throw new ArtefactMismatch("Unlisted or invalid official plugin entry");
      }
      seen.add(entry.name);
      if (!directory) {
        const file = relative ? `${relative}/${entry.name}` : entry.name;
        const limit = file === "manifest.json" ? MAX_MANIFEST_BYTES : MAX_FILE_BYTES;
        const bytes = await readArtefactFile(join(path, entry.name), Math.min(remaining, limit));
        remaining -= bytes.length;
        await visit(file, bytes);
      }
    }
    const after = await lstat(path);
    const afterParent = await lstat(parent);
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.ctimeMs !== before.ctimeMs ||
      afterParent.dev !== beforeParent.dev ||
      afterParent.ino !== beforeParent.ino
    ) {
      throw new Error("Official plugin directory changed during copy");
    }
    if (seen.size !== expected.size) throw new ArtefactMismatch("Missing official plugin entry");
  }
}
