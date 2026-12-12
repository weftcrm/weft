// SPDX-License-Identifier: AGPL-3.0-only
import type { BigIntStats } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_MANIFEST_BYTES } from "@weft/plugin-manifest";
import {
  ArtefactChanged,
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

const FILE_ERRORS = new Set([
  "EACCES",
  "EBUSY",
  "EIO",
  "ELOOP",
  "EMFILE",
  "ENFILE",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "EPERM",
  "EROFS",
  "ESTALE",
]);

export function fileErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && FILE_ERRORS.has(code) ? code : undefined;
}

export class PackageReadError extends Error {
  readonly reason: "entry_unreadable" | "entry_changed" | "stage_io";
  readonly path: string;
  readonly errno: string | undefined;

  constructor(reason: PackageReadError["reason"], path: string, errno?: string) {
    super("Official plugin directory or file could not be verified");
    this.reason = reason;
    this.path = path;
    this.errno = errno;
  }
}

/**
 * Compare the entire tree with its inventory, including dotfiles. With no
 * visitor, only metadata is read. The identity includes every entry.
 */
export async function readPackage(
  root: string,
  paths: readonly string[],
  visit?: (relative: string, bytes: Buffer) => Promise<void>,
  onUnavailable?: (error: PackageReadError) => void,
): Promise<string> {
  const tree = packageTree(paths);
  const identities: string[] = [];
  let remaining = MAX_PACKAGE_BYTES;
  function record(error: unknown, path: string) {
    if (error instanceof ArtefactMismatch) throw error;
    const failure =
      error instanceof PackageReadError
        ? error
        : new PackageReadError("entry_unreadable", path || ".", fileErrorCode(error));
    if (!onUnavailable) throw failure;
    onUnavailable(failure);
  }
  for (const [relative, expected] of tree) {
    const path = join(root, relative);
    const parent = relative ? join(root, dirname(relative)) : dirname(root);
    try {
      const beforeParent = await lstat(parent);
      const before = await lstat(path, { bigint: true });
      if (!beforeParent.isDirectory() || !before.isDirectory()) {
        throw new ArtefactMismatch("Invalid official plugin directory");
      }
      if ((before.mode & 0o444n) === 0n || (before.mode & 0o111n) === 0n) {
        throw new PackageReadError("entry_unreadable", relative || ".", "EACCES");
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
        if (directory) continue;
        const file = relative ? `${relative}/${entry.name}` : entry.name;
        const absolute = join(path, entry.name);
        const limit = Math.min(
          remaining,
          file === "manifest.json" ? MAX_MANIFEST_BYTES : MAX_FILE_BYTES,
        );
        try {
          const stat = await lstat(absolute, { bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) {
            throw new ArtefactMismatch("Invalid artefact file");
          }
          remaining -= Number(stat.size);
          if ((stat.mode & 0o444n) === 0n)
            throw new PackageReadError("entry_unreadable", file, "EACCES");
          const identity = fileIdentity(stat);
          identities.push(`${file}/${identity}`);
          if (visit)
            await visitEntry(absolute, file, limit, identity, visit, onUnavailable !== undefined);
        } catch (error) {
          record(error, file);
        }
      }
      const after = await lstat(path, { bigint: true });
      const afterParent = await lstat(parent);
      if (
        fileIdentity(after) !== directoryIdentity ||
        afterParent.dev !== beforeParent.dev ||
        afterParent.ino !== beforeParent.ino
      ) {
        throw new PackageReadError("entry_changed", relative || ".");
      }
      if (seen.size !== expected.size) throw new ArtefactMismatch("Missing official plugin entry");
    } catch (error) {
      record(error, relative);
    }
  }
  return sha256(identities.sort().join("\n"));
}

async function visitEntry(
  absolute: string,
  relative: string,
  limit: number,
  identity: string,
  visit: (relative: string, bytes: Buffer) => Promise<void>,
  inspectUnstableCopy: boolean,
) {
  let bytes: Buffer;
  try {
    bytes = await readArtefactFile(absolute, limit);
  } catch (error) {
    if (!(error instanceof ArtefactChanged)) throw error;
    if (inspectUnstableCopy && error.completeBytes) await visit(relative, error.completeBytes);
    throw new PackageReadError("entry_changed", relative, fileErrorCode(error.cause));
  }
  await visit(relative, bytes);
  const after = await lstat(absolute, { bigint: true });
  if (fileIdentity(after) !== identity) throw new PackageReadError("entry_changed", relative);
}
