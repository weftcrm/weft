// SPDX-License-Identifier: AGPL-3.0-only
import type { BigIntStats } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_MANIFEST_BYTES } from "@weft/plugin-manifest";
import {
  ArtefactMismatch,
  MAX_FILE_BYTES,
  readArtefactFile,
  sha256,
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

export function fileIdentity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.mode, stat.nlink, stat.size].join(
    ":",
  );
}

/**
 * Compare the entire tree with its inventory, including dotfiles. With no
 * visitor, only metadata is read. The identity includes every entry.
 */
export async function readPackage(
  root: string,
  paths: readonly string[],
  visit?: (relative: string, bytes: Buffer) => Promise<void>,
): Promise<string> {
  const tree = packageTree(paths);
  const identities: string[] = [];
  let remaining = MAX_PACKAGE_BYTES;
  for (const [relative, expected] of tree) {
    const path = join(root, relative);
    const parent = relative ? join(root, dirname(relative)) : dirname(root);
    const beforeParent = await lstat(parent);
    const before = await lstat(path, { bigint: true });
    if (!beforeParent.isDirectory() || !before.isDirectory()) {
      throw new ArtefactMismatch("Invalid official plugin directory");
    }
    const directoryIdentity = fileIdentity(before);
    identities.push(`${relative}/${directoryIdentity}`);
    const seen = new Set<string>();
    for await (const entry of await opendir(path)) {
      const directory = expected.get(entry.name);
      if (directory === undefined || (directory ? !entry.isDirectory() : !entry.isFile())) {
        throw new ArtefactMismatch("Unlisted or invalid official plugin entry");
      }
      seen.add(entry.name);
      if (!directory) {
        const file = relative ? `${relative}/${entry.name}` : entry.name;
        const absolute = join(path, entry.name);
        const limit = Math.min(
          remaining,
          file === "manifest.json" ? MAX_MANIFEST_BYTES : MAX_FILE_BYTES,
        );
        const stat = await lstat(absolute, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) {
          throw new ArtefactMismatch("Invalid artefact file");
        }
        remaining -= Number(stat.size);
        const identity = fileIdentity(stat);
        identities.push(`${file}/${identity}`);
        if (visit) {
          const bytes = await readArtefactFile(absolute, limit);
          if (fileIdentity(await lstat(absolute, { bigint: true })) !== identity) {
            throw new Error("Official plugin file changed during copy");
          }
          await visit(file, bytes);
        }
      }
    }
    const after = await lstat(path, { bigint: true });
    const afterParent = await lstat(parent);
    if (
      fileIdentity(after) !== directoryIdentity ||
      afterParent.dev !== beforeParent.dev ||
      afterParent.ino !== beforeParent.ino
    ) {
      throw new Error("Official plugin directory changed during copy");
    }
    if (seen.size !== expected.size) throw new ArtefactMismatch("Missing official plugin entry");
  }
  return sha256(identities.sort().join("\n"));
}
