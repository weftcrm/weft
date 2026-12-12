// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import fs, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, join } from "node:path";
import { MAX_REPORT_BYTES, TARGET_REPORT } from "../../src/plugin-runner/gate.ts";
import { TARGET_KEY } from "../../src/plugin-runner/report-key.ts";

// Only the native test subprocesses preload this module. Give the ordinary
// gate the two signed inputs through a private pipe, with no report on disk.
const chunks: Buffer[] = [];
let length = 0;
for await (const chunk of process.stdin) {
  length += chunk.length;
  if (length > MAX_REPORT_BYTES * 2 + 4096) throw new Error("canary_input_too_large");
  chunks.push(chunk);
}
const { root, publicKey, report } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
assert.ok(typeof root === "string" && isAbsolute(root) && process.argv.includes(root));
assert.ok(typeof publicKey === "string" && typeof report === "string");
const files = new Map([
  [join(root, TARGET_KEY), Buffer.from(publicKey)],
  [join(root, TARGET_REPORT), Buffer.from(report)],
]);
const open = fs.open;
fs.open = async (path, flags, mode) => {
  const bytes = typeof path === "string" ? files.get(path) : undefined;
  if (!bytes) return open(path, flags, mode);
  let offset = 0;
  return {
    async stat() {
      return { size: bytes.length, isFile: () => true };
    },
    async read(buffer: Buffer, start: number = 0, count: number = buffer.length) {
      const bytesRead = bytes.copy(buffer, start, offset, Math.min(offset + count, bytes.length));
      offset += bytesRead;
      return { buffer, bytesRead };
    },
    async close() {},
  } as FileHandle;
};
syncBuiltinESMExports();
