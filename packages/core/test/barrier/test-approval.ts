// SPDX-License-Identifier: AGPL-3.0-only
// Keys that live for one run of the barrier. The launcher under test runs a bundle only with a
// signed review, so the harness signs its own. The trust file carries `"test": true`, and every
// reader of a real installation refuses a trust file with that field.
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign,
} from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
  approvalPayload,
  type PrivatePackageApproval,
} from "../../src/plugin-integrity/approval.ts";
import { approvalPath } from "../../src/plugin-runner/artefact-store.ts";
import { keyFingerprint, publicDer } from "../../src/plugin-runner/report-key.ts";

/** The publisher of the sample bundles. */
const PUBLISHER = "bottega";

export interface TestSigners {
  readonly reviewer: KeyObject;
  readonly publisher: KeyObject;
}

const publicText = (key: KeyObject) => publicDer(createPublicKey(key)).toString("base64");
const privateText = (key: KeyObject) =>
  key.export({ type: "pkcs8", format: "der" }).toString("base64");

/** New keys, as the public file of the launcher and the private text of the harness. */
export function createTestSigners(): { trust: string; signers: string } {
  const reviewer = generateKeyPairSync("ed25519").privateKey;
  const publisher = generateKeyPairSync("ed25519").privateKey;
  return {
    trust: JSON.stringify({
      test: true,
      reviewers: { active: publicText(reviewer), retired: [] },
      publishers: { [PUBLISHER]: [publicText(publisher)] },
    }),
    signers: JSON.stringify({
      reviewer: privateText(reviewer),
      publisher: privateText(publisher),
    }),
  };
}

export function readTestSigners(text: string): TestSigners {
  const { reviewer, publisher } = JSON.parse(text) as Record<keyof TestSigners, string>;
  const key = (encoded: string) =>
    createPrivateKey({ key: Buffer.from(encoded, "base64"), type: "pkcs8", format: "der" });
  return { reviewer: key(reviewer), publisher: key(publisher) };
}

/** The signed review of the bundle with this digest, as the web app stores it. */
export function testApproval(codeDigest: string, { reviewer, publisher }: TestSigners): string {
  const now = Date.now();
  const approval: PrivatePackageApproval = {
    schema: 1,
    companyId: randomUUID(),
    pluginId: "com.example.barrier",
    publisher: PUBLISHER,
    version: "0.1.0",
    publisherKey: keyFingerprint(createPublicKey(publisher)),
    packageDigest: codeDigest,
    codeDigest,
    reviewMode: "automatic",
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
  };
  return JSON.stringify({
    approval,
    reviewerKey: keyFingerprint(createPublicKey(reviewer)),
    signature: sign(null, approvalPayload(approval), reviewer).toString("base64"),
  });
}

/** Put the signed review of a sample bundle beside it. */
export async function approveBundle(store: string, digest: string, signers: TestSigners) {
  await writeFile(approvalPath(store, digest), testApproval(digest, signers));
}
