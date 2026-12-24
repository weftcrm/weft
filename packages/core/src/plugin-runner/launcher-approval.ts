// SPDX-License-Identifier: AGPL-3.0-only
import {
  type PrivateTrustConfig,
  parsePrivateTrustConfig,
  publisherRegistered,
  readSignedApproval,
  readTrustText,
} from "../plugin-integrity/approval.ts";
import { OFFICIAL_RELEASE } from "../plugin-integrity/release.ts";
import {
  ArtefactChanged,
  approvalPath,
  MAX_APPROVAL_BYTES,
  readArtefactFile,
} from "./artefact-store.ts";

/** The keys that the operator trusts. Root owns the directory and the file. */
export const LAUNCHER_TRUST_FILE = "/var/lib/weft-plugin-launcher/trust/private-plugin-keys.json";

export interface LauncherTrust {
  readonly path: string;
  /** A test launcher. Its file says `"test": true`, which every real reader refuses. */
  readonly test: boolean;
}

/** Read the trust file now. Anyone but root who could write it could approve code. */
export async function readLauncherTrust(
  { path, test }: LauncherTrust,
  owner = 0,
): Promise<PrivateTrustConfig | null> {
  const text = await readTrustText(
    path,
    ({ uid, nlink, mode }) => uid === owner && nlink === 1 && (mode & 0o022) === 0,
  );
  if (text === null) return null;
  try {
    if (!test) return parsePrivateTrustConfig(text);
    const { test: marked, ...config } = JSON.parse(text);
    return marked === true ? parsePrivateTrustConfig(JSON.stringify(config)) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the launcher may run code with this digest, which it computed from its own copy.
 *
 * Code of this release may run. Any other code needs, beside its bundle, the signed review of
 * exactly this digest, from a reviewer who is not revoked, for a publisher key that is still
 * registered. The web app writes that file, so it is read as hostile input, and the trust file is
 * read again for every run. It does not say for which installation the code was approved: the
 * launcher knows no database.
 */
export async function approvedCode(
  store: string,
  digest: string,
  trust: LauncherTrust | undefined,
  owner = 0,
): Promise<boolean> {
  if (
    OFFICIAL_RELEASE.some(
      ({ files }: { files: Readonly<Record<string, string>> }) => files["plugin.mjs"] === digest,
    )
  )
    return true;
  const keys = trust && (await readLauncherTrust(trust, owner));
  if (!keys) return false;
  try {
    const bytes = await readArtefactFile(approvalPath(store, digest), MAX_APPROVAL_BYTES).catch(
      (error: unknown) => {
        // The web app replaced the file meanwhile. These bytes come whole from one descriptor.
        if (error instanceof ArtefactChanged && error.completeBytes) return error.completeBytes;
        throw error;
      },
    );
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const signed = readSignedApproval(JSON.parse(text), keys, "runtime");
    return (
      signed !== null &&
      signed.approval.codeDigest === digest &&
      publisherRegistered(keys, signed.approval.publisher, signed.approval.publisherKey)
    );
  } catch {
    return false;
  }
}
