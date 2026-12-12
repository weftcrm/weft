// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

export const MAX_FILE_BYTES = 1024 * 1024;
export class ArtefactMismatch extends Error {}

export class ArtefactChanged extends Error {
  readonly completeBytes: Buffer | undefined;

  constructor(completeBytes?: Buffer) {
    super("Artefact file changed during copy");
    this.completeBytes = completeBytes;
  }
}

export const sha256 = (bytes: NodeJS.ArrayBufferView | string) =>
  createHash("sha256").update(bytes).digest("hex");

export function artefactPath(store: string, digest: string) {
  return join(store, `${digest}.mjs`);
}

/** Read a bounded regular file with one link, including if its path races. */
export async function readArtefactFile(path: string, maximum = MAX_FILE_BYTES): Promise<Buffer> {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > maximum) {
      throw new ArtefactMismatch("Invalid artefact file");
    }
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await fd.read(bytes, length, bytes.length - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const complete = length < bytes.length ? bytes.subarray(0, length) : undefined;
    const after = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new ArtefactChanged(complete);
      throw error;
    });
    if (
      length !== before.size ||
      after.nlink !== 1 ||
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    ) {
      throw new ArtefactChanged(complete);
    }
    return bytes.subarray(0, length);
  } finally {
    await fd.close();
  }
}
