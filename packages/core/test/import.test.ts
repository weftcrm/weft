// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  assertImportTargetAllowed,
  CORE_ACTIONS,
  fingerprintImportRecord,
  generateImportToken,
  hashImportToken,
  IMPORT_ADAPTER_VERSION,
  ImportInputError,
  ImportVersionError,
  MAX_ACTION_VERSION,
  normalizeImportFingerprint,
  normalizeImportToken,
  validateImportAdapterKind,
  validateImportReceipt,
  validateImportSource,
  validateImportVersion,
  validateSessionBatchKey,
} from "../src/index.ts";
import { catalogue } from "../src/tools/catalogue.ts";

describe("controlled historical import validation (S60)", () => {
  it("validates adapter and transform versions and refuses malformed or out-of-range values", () => {
    expect(validateImportVersion(1)).toBe(1);
    expect(validateImportVersion(IMPORT_ADAPTER_VERSION, { min: 1, max: 1 })).toBe(1);
    expect(validateImportVersion(MAX_ACTION_VERSION)).toBe(MAX_ACTION_VERSION);
    expect(validateImportAdapterKind("contacts")).toBe("contacts");
    expect(validateSessionBatchKey("batch-01")).toBe("batch-01");

    for (const bad of [0, -1, 1.5, Number.NaN, MAX_ACTION_VERSION + 1, "1", null, undefined]) {
      expect(() => validateImportVersion(bad)).toThrow(ImportVersionError);
    }
    expect(() => validateImportVersion(2, { min: 1, max: 1 })).toThrow(ImportVersionError);
    expect(() => validateImportAdapterKind("Invalid Kind!")).toThrow(ImportInputError);
    expect(() => validateSessionBatchKey("   ")).toThrow(ImportInputError);
    expect(() => validateSessionBatchKey("bad\nkey")).toThrow(ImportInputError);
  });

  it("validates import receipts, computes deterministic fingerprints, and refuses auth targets", () => {
    const fpA = fingerprintImportRecord({
      name: "Ada Lovelace",
      email: "ada@example.test",
      extra: { b: 2, a: 1 },
    });
    const fpB = fingerprintImportRecord({
      extra: { a: 1, b: 2 },
      email: "ada@example.test",
      name: "Ada Lovelace",
    });
    expect(fpA.equals(fpB)).toBe(true);
    expect(fpA.length).toBe(32);

    const receipt = validateImportReceipt({
      source: "legacy_crm",
      sourceTable: "contacts",
      sourceKey: "rec-001",
      transformVersion: 1,
      fingerprint: fpA.toString("hex"),
      targetKind: "contact",
      outcome: "applied",
      batchKey: "batch-01",
    });
    expect(receipt.fingerprintHex).toBe(fpA.toString("hex"));
    expect(receipt.targetKind).toBe("contact");
    expect(receipt.batchKey).toBe("batch-01");

    expect(() => normalizeImportFingerprint(Buffer.alloc(16))).toThrow(ImportInputError);
    expect(() => normalizeImportFingerprint("not-hex")).toThrow(ImportInputError);
    expect(() => validateImportSource("Invalid Source!")).toThrow(ImportInputError);

    for (const forbidden of [
      "user",
      "users",
      "account",
      "accounts",
      "session",
      "sessions",
      "two_factors",
      "password_resets",
      "weft_auth.users",
    ]) {
      expect(() => assertImportTargetAllowed(forbidden)).toThrow(ImportInputError);
      expect(() =>
        validateImportReceipt({
          source: "legacy_crm",
          sourceTable: "users",
          sourceKey: "u-1",
          transformVersion: 1,
          fingerprint: fpA,
          targetKind: forbidden,
          outcome: "applied",
        }),
      ).toThrow(ImportInputError);
    }

    const token = generateImportToken();
    expect(normalizeImportToken(token)).toBe(token);
    expect(hashImportToken(token).length).toBe(32);
    expect(() => normalizeImportToken("short")).toThrow(ImportInputError);
  });

  it("registers owner-scoped business import actions and exposes zero migration tools to MCP agents", () => {
    const importActions = CORE_ACTIONS.filter(
      (a) =>
        a.id.startsWith("core.import.") ||
        a.id === "core.contact.imported" ||
        a.id === "core.contact.import_conflict",
    );
    expect(importActions.map((a) => a.ref)).toEqual([
      "core.contact.import_conflict@1",
      "core.contact.imported@1",
      "core.import.session_closed@1",
      "core.import.session_opened@1",
      "core.import.session_revoked@1",
    ]);
    for (const action of importActions) {
      expect(action.allow.system).toEqual([]);
      expect(action.allow.grant).toBeDefined();
      expect(action.undo.kind).toBe("none");
    }

    const mcpImportTools = catalogue.filter(
      (tool) => tool.name.includes("import") || tool.sql.includes("import_"),
    );
    expect(mcpImportTools).toEqual([]);
  });
});
