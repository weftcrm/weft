// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { RunnerError } from "./errors.ts";

export const TARGET_KEY = "packages/core/barrier/target-key.json";
export const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const publicDer = (key: KeyObject) => key.export({ type: "spki", format: "der" });
export const keyFingerprint = (key: KeyObject) => digest(publicDer(key));

export interface ReportKeys {
  readonly active: KeyObject;
  readonly retired: readonly KeyObject[];
}

export function parseReportKeys(text: string): ReportKeys {
  try {
    const { active, retired, ...extra } = JSON.parse(text);
    if (Object.keys(extra).length || !Array.isArray(retired) || retired.length > 12)
      throw new Error();
    const keys = [active, ...retired].map((encoded) => {
      if (typeof encoded !== "string") throw new Error();
      const bytes = Buffer.from(encoded, "base64");
      const key = createPublicKey({ key: bytes, type: "spki", format: "der" });
      if (key.asymmetricKeyType !== "ed25519" || publicDer(key).toString("base64") !== encoded)
        throw new Error();
      return key;
    });
    if (new Set(keys.map(keyFingerprint)).size !== keys.length) throw new Error();
    const [current, ...previous] = keys;
    if (!current) throw new Error();
    return { active: current, retired: previous };
  } catch {
    throw new RunnerError("barrier_report_tampered");
  }
}

export async function readReportKeys(path: string, managed = false): Promise<ReportKeys> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.size > 4096) throw new Error();
      if (managed && (stats.uid !== 0 || stats.nlink !== 1 || (stats.mode & 0o022) !== 0))
        throw new Error();
      const buffer = Buffer.alloc(4097);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stats.size) throw new Error();
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      // The enrolled form has one spelling. Duplicate names cannot replace an authority.
      if (managed && text !== `${JSON.stringify(JSON.parse(text), null, 2)}\n`) throw new Error();
      return parseReportKeys(text);
    } finally {
      await file.close();
    }
  } catch {
    throw new RunnerError("barrier_report_tampered");
  }
}
