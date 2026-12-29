// SPDX-License-Identifier: AGPL-3.0-only
import { isAbsolute } from "node:path";
import { INTENDED_GRANTS } from "./grants.ts";
import { MIGRATIONS, type MigrationEntry } from "./manifest.ts";
import {
  exactKeys,
  isPlainObject,
  readTrustText,
  verifyCanonicalSignature,
} from "./plugin-integrity/approval.ts";
import { keyFingerprint, readReportKeys } from "./plugin-runner/report-key.ts";
import { STATE_VERSION } from "./recovery-state.ts";
import { weftVersion } from "./version.ts";

export interface ReturnApproval {
  schema: "weft.return.v1";
  from: string;
  to: string;
  issuedAt: string;
  expiresAt: string;
  journal: { state: number; operations: number[] };
  migrations: MigrationEntry[];
  functions: { signature: string; checksum: string }[];
  added: { kind: string; name: string; checksum: string }[];
  replaced: { signature: string; from: string; to: string }[];
  grants: { role: string; grant: string }[];
}

const hex = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
/** Same envelope as a private review. Only the separately pinned active return key can sign. */
export async function returnApproval(): Promise<ReturnApproval> {
  const {
    WEFT_RETURN_APPROVAL: path,
    WEFT_RETURN_KEYS: keys,
    WEFT_RETURN_FROM: from,
  } = process.env;
  if (!path || !isAbsolute(path) || !keys || !isAbsolute(keys) || !from || !sha.test(from))
    throw new Error("Return startup requires absolute approval and key paths and WEFT_RETURN_FROM");
  const active = await readReportKeys(keys)
    .then(({ active }) => active)
    .catch(() => {
      throw new Error("Invalid return authority");
    });
  const bytes = await readTrustText(path);
  if (!bytes) throw new Error("Cannot read return approval");
  let signed: {
    approval: ReturnApproval;
    reviewerKey: string;
    signature: string;
  };
  try {
    signed = JSON.parse(bytes);
  } catch {
    throw new Error("Invalid return approval JSON");
  }
  if (
    !signed?.approval ||
    signed.reviewerKey !== keyFingerprint(active) ||
    !verifyCanonicalSignature(
      Buffer.from(JSON.stringify(signed.approval)),
      active,
      signed.signature,
    ) ||
    bytes !==
      JSON.stringify({
        approval: signed.approval,
        reviewerKey: signed.reviewerKey,
        signature: signed.signature,
      })
  )
    throw new Error("Missing or invalid return signature or authority");
  const approval = signed.approval;
  const { to, issuedAt, expiresAt, journal, migrations, functions, grants, added, replaced } =
    approval;
  if (
    approval.schema !== "weft.return.v1" ||
    !isPlainObject(approval) ||
    !exactKeys(approval, [
      "schema",
      "from",
      "to",
      "issuedAt",
      "expiresAt",
      "added",
      "replaced",
      "journal",
      "migrations",
      "functions",
      "grants",
    ])
  )
    throw new Error("Invalid return approval");
  if (
    approval.from !== from ||
    from === to ||
    typeof to !== "string" ||
    !sha.test(to) ||
    to !== weftVersion()
  )
    throw new Error("Wrong return release pair");
  if (
    typeof issuedAt !== "string" ||
    !(Date.parse(issuedAt) <= Date.now()) ||
    new Date(issuedAt).toISOString() !== issuedAt ||
    typeof expiresAt !== "string" ||
    Date.parse(expiresAt) - Date.parse(issuedAt) > 24 * 60 * 60 * 1000 ||
    !(Date.parse(expiresAt) > Date.now()) ||
    new Date(expiresAt).toISOString() !== expiresAt
  )
    throw new Error("Invalid or expired return approval");
  if (
    !isPlainObject(journal) ||
    !exactKeys(journal, ["state", "operations"]) ||
    journal.state !== STATE_VERSION ||
    JSON.stringify(journal.operations) !== "[1,2,3,4,5,6,7,8,9,10,11]"
  )
    throw new Error("Unsupported rights journal formats");
  if (
    !Array.isArray(migrations) ||
    migrations.length === 0 ||
    migrations.some(
      (m, i) =>
        !isPlainObject(m) ||
        !exactKeys(m, ["version", "name", "checksum"]) ||
        m.version !== MIGRATIONS.length + i + 1 ||
        typeof m.name !== "string" ||
        !/^\d{4}_[a-z0-9]+(?:_[a-z0-9]+)*$/.test(m.name) ||
        Number(m.name.slice(0, 4)) !== m.version ||
        typeof m.checksum !== "string" ||
        !hex.test(m.checksum),
    )
  )
    throw new Error("Invalid return migration sequence, gap or checksum");
  if (
    !Array.isArray(functions) ||
    functions.some(
      (f) =>
        !isPlainObject(f) ||
        !exactKeys(f, ["signature", "checksum"]) ||
        typeof f.signature !== "string" ||
        !/^weft\.[a-z][a-z0-9_]*\(.*\)$/.test(f.signature) ||
        typeof f.checksum !== "string" ||
        !hex.test(f.checksum),
    ) ||
    new Set(functions.map((f) => f.signature)).size !== functions.length
  )
    throw new Error("Invalid return function declarations");
  if (
    !Array.isArray(added) ||
    added.some(
      (a) =>
        !isPlainObject(a) ||
        !exactKeys(a, ["kind", "name", "checksum"]) ||
        !["column", "constraint", "index", "relation", "trigger", "rule"].includes(a.kind) ||
        typeof a.name !== "string" ||
        !a.name.startsWith("weft.") ||
        typeof a.checksum !== "string" ||
        !hex.test(a.checksum),
    ) ||
    new Set(added.map((a) => [a.kind, a.name].join(" "))).size !== added.length
  )
    throw new Error("Invalid return object additions");
  if (
    !Array.isArray(replaced) ||
    replaced.some(
      (f) =>
        !isPlainObject(f) ||
        !exactKeys(f, ["signature", "from", "to"]) ||
        typeof f.signature !== "string" ||
        !f.signature.startsWith("weft.") ||
        typeof f.from !== "string" ||
        !hex.test(f.from) ||
        typeof f.to !== "string" ||
        !hex.test(f.to) ||
        f.from === f.to,
    ) ||
    new Set(replaced.map((f) => f.signature)).size !== replaced.length
  )
    throw new Error("Invalid return function replacements");
  const allowed = new Set(functions.map((f) => `function ${f.signature}: EXECUTE`));
  if (
    !Array.isArray(grants) ||
    grants.some(
      (g) =>
        !isPlainObject(g) ||
        !exactKeys(g, ["role", "grant"]) ||
        typeof g.role !== "string" ||
        !Object.hasOwn(INTENDED_GRANTS, g.role) ||
        !allowed.has(g.grant),
    ) ||
    new Set(grants.map((g) => `${g.role} ${g.grant}`)).size !== grants.length
  )
    throw new Error("Return grants must name a runtime role and a new function");
  return approval;
}
