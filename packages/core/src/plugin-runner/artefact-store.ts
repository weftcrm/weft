// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { repositoryRoot } from "../repository-root.ts";

export const MAX_FILE_BYTES = 1024 * 1024;
export const ARTEFACT_DIGEST = /^[0-9a-f]{64}$/;
export class ArtefactMismatch extends Error {}

export class ArtefactChanged extends Error {
  readonly completeBytes: Buffer | undefined;

  constructor(completeBytes?: Buffer, cause?: unknown) {
    super("Artefact file changed during copy", { cause });
    this.completeBytes = completeBytes;
  }
}

export const sha256 = (bytes: NodeJS.ArrayBufferView | string) =>
  createHash("sha256").update(bytes).digest("hex");

export function validateArtefactDigest(digest: string): string {
  if (!ARTEFACT_DIGEST.test(digest)) throw new ArtefactMismatch("Invalid artefact digest");
  return digest;
}

/** A `screen` file goes to a browser. The runner opens only `mjs`, so it never runs one. */
export type ArtefactKind = "mjs" | "screen";

export function artefactPath(store: string, digest: string, kind: ArtefactKind = "mjs") {
  return join(store, `${validateArtefactDigest(digest)}.${kind}`);
}

/** A signed review is far smaller. */
export const MAX_APPROVAL_BYTES = 16 * 1024;

/** The signed review of the bundle with this digest. The launcher reads it beside the bundle. */
export function approvalPath(store: string, digest: string) {
  return join(store, `${validateArtefactDigest(digest)}.approval.json`);
}

function isInsideDirectory(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Verify that the content-addressed artefact store is an absolute real
 * directory outside the repository checkout.
 */
export async function assertExternalArtefactStore(
  store: string,
  checkoutRoot = repositoryRoot(),
): Promise<string> {
  if (!isAbsolute(store)) throw new Error("Artefact store path must be absolute");
  const stat = await lstat(store);
  if (!stat.isDirectory()) throw new Error("Artefact store must be a directory");
  const [realStore, realRoot] = await Promise.all([
    realpath(store),
    realpath(checkoutRoot).catch(() => checkoutRoot),
  ]);
  if (isInsideDirectory(realStore, realRoot)) {
    throw new Error("Artefact store must be outside the repository checkout");
  }
  return store;
}

/**
 * Atomically store a content-addressed plugin bundle outside the checkout,
 * verifying its SHA-256 digest before and after staging.
 */
export async function writeArtefact(
  store: string,
  digest: string,
  bytes: Buffer,
  checkoutRoot = repositoryRoot(),
  kind: ArtefactKind = "mjs",
): Promise<string> {
  validateArtefactDigest(digest);
  await assertExternalArtefactStore(store, checkoutRoot);
  if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
    throw new ArtefactMismatch("Invalid artefact size");
  }
  if (sha256(bytes) !== digest) {
    throw new ArtefactMismatch("Artefact digest mismatch");
  }
  const stage = await mkdtemp(join(store, `.${digest}-`));
  try {
    const pending = artefactPath(stage, digest, kind);
    await writeFile(pending, bytes, { flag: "wx", mode: 0o444 });
    const verified = await readArtefactFile(pending, bytes.length);
    if (sha256(verified) !== digest) {
      throw new ArtefactMismatch("Staged artefact digest mismatch");
    }
    const target = artefactPath(store, digest, kind);
    await rename(pending, target);
    return target;
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Put the signed review of a bundle beside it, for the launcher. The database holds the original,
 * so this is written at the installation and again whenever a load finds another text.
 */
export async function writeApproval(
  store: string,
  digest: string,
  approval: unknown,
  checkoutRoot = repositoryRoot(),
): Promise<void> {
  const target = approvalPath(store, digest);
  await assertExternalArtefactStore(store, checkoutRoot);
  const bytes = Buffer.from(JSON.stringify(approval));
  if (bytes.length > MAX_APPROVAL_BYTES) throw new ArtefactMismatch("Invalid approval size");
  const present = await readArtefactFile(target, MAX_APPROVAL_BYTES).catch(() => undefined);
  if (present?.equals(bytes)) return;
  const stage = await mkdtemp(join(store, `.${digest}-`));
  try {
    const pending = approvalPath(stage, digest);
    await writeFile(pending, bytes, { flag: "wx", mode: 0o444 });
    await rename(pending, target);
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Read a stored content-addressed plugin bundle from an external store and
 * verify its SHA-256 digest on every load.
 */
export async function verifyStoredArtefact(
  store: string,
  digest: string,
  checkoutRoot = repositoryRoot(),
  kind: ArtefactKind = "mjs",
): Promise<Buffer> {
  validateArtefactDigest(digest);
  await assertExternalArtefactStore(store, checkoutRoot);
  const bytes = await readArtefactFile(artefactPath(store, digest, kind), MAX_FILE_BYTES);
  if (bytes.length === 0 || sha256(bytes) !== digest) {
    throw new ArtefactMismatch("Stored artefact digest mismatch");
  }
  return bytes;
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
    const complete = length === before.size ? bytes.subarray(0, length) : undefined;
    const after = await lstat(path).catch((error: unknown) => {
      throw new ArtefactChanged(complete, error);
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
