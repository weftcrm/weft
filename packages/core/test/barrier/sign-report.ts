// SPDX-License-Identifier: AGPL-3.0-only
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type BarrierReport, encodeEnvelope, reportBytes } from "../../src/plugin-runner/gate.ts";
import { digest, keyFingerprint, publicDer } from "../../src/plugin-runner/report-key.ts";

export const targetPrivatePath = "/var/lib/weft-plugin-barrier/report.key";
export const ciPrivatePath = "/run/weft-barrier-ci-keys/report.key";

export async function privateKey(path: string, create = false): Promise<KeyObject> {
  try {
    const dir = dirname(path);
    if (create)
      await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    const directory = await lstat(dir);
    if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o777) !== 0o700)
      throw new Error();
    if (create) {
      const pair = generateKeyPairSync("ed25519");
      const bytes = pair.privateKey.export({ type: "pkcs8", format: "der" });
      try {
        await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        bytes.fill(0);
      }
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (
        !stats.isFile() ||
        stats.uid !== 0 ||
        stats.nlink !== 1 ||
        (stats.mode & 0o777) !== 0o600 ||
        stats.size !== 48
      )
        throw new Error();
      const bytes = Buffer.alloc(49);
      try {
        if ((await file.read(bytes)).bytesRead !== 48) throw new Error();
        const key = createPrivateKey({ key: bytes.subarray(0, 48), type: "pkcs8", format: "der" });
        if (key.asymmetricKeyType !== "ed25519") throw new Error();
        return key;
      } finally {
        bytes.fill(0);
      }
    } finally {
      await file.close();
    }
  } catch {
    throw new Error("target_signing_key_unavailable");
  }
}

export function publicConfig(key: KeyObject): string {
  return `${JSON.stringify({ active: publicDer(createPublicKey(key)).toString("base64"), retired: [] }, null, 2)}\n`;
}

export function signReport(report: BarrierReport, key: KeyObject): string {
  const bytes = reportBytes(report);
  return encodeEnvelope(
    report,
    digest(bytes),
    keyFingerprint(createPublicKey(key)),
    sign(null, bytes, key).toString("base64"),
  );
}
