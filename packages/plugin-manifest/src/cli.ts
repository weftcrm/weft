#!/usr/bin/env node
// SPDX-License-Identifier: MIT

/**
 * `weft plugin check <manifest.json> [--lang it|en]`
 *
 * Reads a manifest and prints what it does, in Italian by default.
 * Exit 0 when the card is valid, 1 when it is not, 2 when the command is wrong.
 * The file is not loaded as code.
 */
import { readFileSync } from "node:fs";
import { sep } from "node:path";
import { checkManifest } from "./validate.ts";

const USAGE = "weft plugin check <manifest.json> [--lang it|en]\n";
const MAX_BYTES = 64 * 1024;

export function runCli(argv: readonly string[]): number {
  if (argv[0] !== "plugin" || argv[1] !== "check") {
    process.stderr.write(USAGE);
    return 2;
  }
  let file: string | undefined;
  let lang: "it" | "en" = "it";
  for (let index = 2; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--lang") {
      const value = argv[index + 1];
      index++;
      if (value !== "it" && value !== "en") {
        process.stderr.write("weft: --lang must be it or en\n");
        return 2;
      }
      lang = value;
      continue;
    }
    if (arg === undefined || arg.startsWith("-") || file !== undefined) {
      process.stderr.write(USAGE);
      return 2;
    }
    file = arg;
  }
  if (file === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    process.stderr.write("weft: cannot read the manifest\n");
    return 1;
  }
  if (Buffer.byteLength(text) > MAX_BYTES) {
    process.stderr.write("weft: the manifest is larger than 64 KiB\n");
    return 1;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    process.stderr.write("weft: the manifest is not JSON\n");
    return 1;
  }
  const result = checkManifest(parsed);
  if (!result.ok) {
    for (const error of result.errors) process.stderr.write(`${error}\n`);
    return 1;
  }
  process.stdout.write(`${result.summary[lang]}\n`);
  return 0;
}

const entry = process.argv[1];
if (entry?.endsWith(`${sep}cli.ts`)) {
  process.exit(runCli(process.argv.slice(2)));
}
