#!/usr/bin/env node
// SPDX-License-Identifier: MIT

/**
 * `weft plugin check <manifest.json> [--lang it|en]`
 *
 * Reads a manifest and prints what it does, in Italian by default.
 * Exit 0 when the card is valid, 1 when it is not, 2 when the command is wrong.
 * The file is not loaded as code.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { formatManifestIssue, type ManifestErrorCode } from "./errors.ts";
import { checkManifestJson } from "./json.ts";
import { MAX_MANIFEST_BYTES } from "./names.ts";
import { MAX_PERSON_EXPORT_BYTES, PERSON_EXPORT_FILE } from "./person-export.ts";
import { checkPersonExportFile } from "./person-export-file.ts";
import { type CheckResult, checkManifest, refused } from "./validate.ts";

const USAGE = "weft plugin check <manifest.json> [--lang it|en]\n";

const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Darwin fcntl.h: reject a symlink in any component. Node exposes only O_NOFOLLOW.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

class FileRefusal extends Error {
  readonly code: ManifestErrorCode;

  constructor(code: ManifestErrorCode) {
    super(code);
    this.code = code;
  }
}

function fileError(error: unknown): ManifestErrorCode {
  if (error instanceof FileRefusal) return error.code;
  const systemCode = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (systemCode) {
    case "ELOOP":
      return "file_symlink";
    case "ENOENT":
      return "file_missing";
    case "EACCES":
    case "EPERM":
      return "file_access";
    case "ENOTDIR":
      return "file_type";
    default:
      return "file";
  }
}

function openManifest(absolute: string): number {
  if (process.platform === "darwin") {
    return openSync(absolute, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_O_NOFOLLOW_ANY);
  }
  if (process.platform !== "linux") throw new FileRefusal("file_platform");

  // Walk from a pinned directory FD. Only the kernel's own descriptor links
  // are followed, never a link from the user-supplied path.
  const parts = absolute.split(sep).filter(Boolean);
  const name = parts.pop();
  if (!name) throw new FileRefusal("file_type");
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let dir = openSync(sep, flags);
  try {
    for (const part of parts) {
      const directory = `/proc/self/fd/${dir}/${part}`;
      if (lstatSync(directory).isSymbolicLink()) throw new FileRefusal("file_symlink");
      const next = openSync(directory, flags);
      closeSync(dir);
      dir = next;
    }
    const leaf = `/proc/self/fd/${dir}/${name}`;
    const stat = lstatSync(leaf);
    if (stat.isSymbolicLink()) throw new FileRefusal("file_symlink");
    if (!stat.isFile()) throw new FileRefusal("file_type");
    return openSync(leaf, FILE_FLAGS);
  } finally {
    closeSync(dir);
  }
}

type Refusal = Extract<CheckResult, { ok: false }>;

function readBytes(file: string, path: string, max: number): Uint8Array | Refusal {
  if (file.split(sep).includes("..")) return refused({ code: "file_path", path });
  const absolute = resolve(file);
  let descriptor: number | undefined;
  try {
    descriptor = openManifest(absolute);
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile()) return refused({ code: "file_type", path });
    if (opened.size > max) return refused({ code: "size", path });

    // Keep the bound if the file grows between fstat and read.
    const bytes = Buffer.alloc(max + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(descriptor, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    return used > max ? refused({ code: "size", path }) : bytes.subarray(0, used);
  } catch (error) {
    return refused({ code: fileError(error), path });
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function readManifest(file: string): CheckResult {
  const path = "manifest";
  const bytes = readBytes(file, path, MAX_MANIFEST_BYTES);
  if (!(bytes instanceof Uint8Array)) return bytes;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refused({ code: "json", path });
  }
  const card = checkManifestJson(text);
  const named = card.ok && card.manifest.data.personExportFile;
  if (!card.ok || !named) return card;
  // The description of the export is beside the card, and the card says which one it is.
  const said = readBytes(
    join(dirname(file), PERSON_EXPORT_FILE),
    "personExport",
    MAX_PERSON_EXPORT_BYTES,
  );
  if (!(said instanceof Uint8Array)) return said;
  if (createHash("sha256").update(said).digest("hex") !== named.digest)
    return refused({ code: "export_file", path: "personExport" });
  const read = checkPersonExportFile(card.manifest, said);
  return read.ok ? checkManifest(read.manifest) : read;
}

export function runCli(argv: readonly string[]): number {
  if (argv[0] !== "plugin" || argv[1] !== "check") {
    process.stderr.write(USAGE);
    return 2;
  }
  let file: string | undefined;
  let lang: "it" | "en" = "it";
  let languageSet = false;
  for (let index = 2; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--lang" && !languageSet) {
      const value = argv[index + 1];
      index++;
      if (value !== "it" && value !== "en") {
        process.stderr.write(USAGE);
        return 2;
      }
      lang = value;
      languageSet = true;
      continue;
    }
    if (arg === undefined || arg.startsWith("-") || file !== undefined) {
      process.stderr.write(USAGE);
      return 2;
    }
    file = arg;
  }
  if (!file) {
    process.stderr.write(USAGE);
    return 2;
  }
  const result = readManifest(file);
  if (!result.ok) {
    for (const issue of result.issues)
      process.stderr.write(`${formatManifestIssue(issue, lang)}\n`);
    return 1;
  }
  process.stdout.write(`${result.summary[lang]}\n`);
  return 0;
}

const entry = process.argv[1];
if (entry?.endsWith(`${sep}cli.ts`)) {
  process.exitCode = runCli(process.argv.slice(2));
}
