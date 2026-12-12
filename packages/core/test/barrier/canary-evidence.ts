// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync } from "node:crypto";
import type { BarrierReport } from "../../src/plugin-runner/gate.ts";
import { publicConfig, signReport } from "./sign-report.ts";

export function canaryEvidence(root: string, report: BarrierReport) {
  const { privateKey } = generateKeyPairSync("ed25519");
  return {
    root,
    publicKey: publicConfig(privateKey),
    report: signReport({ ...report, environment: "target" }, privateKey),
  };
}
