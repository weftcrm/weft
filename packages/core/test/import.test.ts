// SPDX-License-Identifier: AGPL-3.0-only
import bcrypt from "bcryptjs";
import { describe, expect, it } from "vitest";
import { validateAgendaDates } from "../src/import/agenda.ts";
import { writtenSourceKey } from "../src/import/map.ts";
import {
  assertImportTargetAllowed,
  BCRYPT_COST_BOUNDS,
  CORE_ACTIONS,
  fingerprintImportRecord,
  generateImportToken,
  hashImportToken,
  IMPORT_ADAPTER_VERSION,
  IMPORTED_PASSWORD_ALGORITHMS,
  ImportedCredentialError,
  ImportInputError,
  ImportVersionError,
  isImportedPasswordHash,
  isNativeScryptHash,
  MAX_ACTION_VERSION,
  normalizeImportFingerprint,
  normalizeImportToken,
  parseImportedPasswordHash,
  READY_ROLES,
  validateImportAdapterKind,
  validateImportReceipt,
  validateImportSource,
  validateImportVersion,
  validateSessionBatchKey,
  validateSourceKey,
  verifyImportedPasswordHash,
} from "../src/index.ts";
import { catalogue } from "../src/tools/catalogue.ts";

describe("controlled historical import validation (S60)", () => {
  it("checks calendar dates without including source values in errors", () => {
    validateAgendaDates({
      startsOn: "2024-02-29",
      endsOn: "2024-02-29",
      deadlineDate: "2024-03-01",
    });
    for (const deadlineDate of ["2023-02-29", "2024-02-29T00:00Z", "private"]) {
      expect(() => validateAgendaDates({ deadlineDate })).toThrow(/expected a calendar date/);
      expect(() => validateAgendaDates({ deadlineDate })).not.toThrow(deadlineDate);
    }
    expect(() => validateAgendaDates({ startsOn: "2024-02-29", endsOn: "2024-02-28" })).toThrow(
      ImportInputError,
    );
  });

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

  it("refuses a key that is an address, or the number or the name of the person of the row", () => {
    const person = {
      name: "Nicolò De Prova",
      email: "nico@example.test",
      phone: "+39 02 0000 0177",
    };
    for (const key of [
      "nico@example.test",
      "contact:Somebody@Example.test/2",
      "<20200102.77@mail.example.test>",
      "0039-02-0000.0177",
      "+39 02 0000 0177",
      "Nicolò De Prova",
      "de prova, NICOLO",
    ]) {
      expect(() => writtenSourceKey(key, person), key).toThrow(ImportInputError);
      expect(() => writtenSourceKey(key, person), key).not.toThrow(key);
      expect(validateSourceKey(key)).toBe(key);
    }
    expect(() => writtenSourceKey("118", { phone: "118" })).toThrow(ImportInputError);
    expect(() => writtenSourceKey("nico@localhost", {})).not.toThrow();
    for (const key of ["1042", "contact-1042", "nico", "@handle", "crm@2", "02 0000 0178"])
      expect(writtenSourceKey(key, person)).toBe(key);
    expect(writtenSourceKey("1042", { name: "", email: null, phone: undefined })).toBe("1042");
    expect(() =>
      writtenSourceKey("row:nico@localhost.test2", { email: "nico@localhost.test2" }),
    ).toThrow(ImportInputError);
  });

  it("compares a key with a number of any length, and only with the number of the row", () => {
    for (const [key, phone] of [
      ["24731", "24 731"],
      ["0039 21", "+39 21"],
      ["3921", "0039 21"],
      ["24\u2013731", "24731"],
      ["\uff12\uff14\uff17\uff13\uff11", "24731"],
      ["00", "00"],
      ["24731", "tel. 24 731"],
    ] as const)
      expect(() => writtenSourceKey(key, { phone }), key).toThrow("is the phone number of the row");
    for (const [key, phone] of [
      ["24732", "24 731"],
      ["2473", "24 731"],
      ["ID-24731", "24 731"],
      ["0021", "+39 21"],
      ["24731", undefined],
      ["24731", "n24731@example.test"],
      ["24731", ""],
      ["--", "24 731"],
      ["00", ""],
    ] as const)
      expect(writtenSourceKey(key, { phone }), key).toBe(key);
  });

  it("takes for an address only a local part, an @ and a domain with a dot and letters", () => {
    for (const key of [
      "legacy@/v1.2",
      "legacy@v1.2",
      "a@b",
      "@example.test",
      "x @example.test",
      "a@.test",
      "a@1.2.3",
    ])
      expect(writtenSourceKey(key), key).toBe(key);
    for (const key of [
      "legacy/7@example.test",
      "x:nico.prova+old@mail.example.test;2",
      "nico@example.test-2",
      "nicol\u00f2@citt\u00e0.test",
      "nico@example.xn--p1ai",
      "nico\uff20example.test",
    ])
      expect(() => writtenSourceKey(key), key).toThrow("contains an email address");
  });

  it("registers owner-scoped business import actions and exposes zero migration tools to MCP agents", () => {
    const importActions = CORE_ACTIONS.filter(
      (a) =>
        a.id.startsWith("core.import.") ||
        a.id === "core.contact.imported" ||
        a.id === "core.contact.import_conflict" ||
        a.id.endsWith(".imported"),
    );
    expect(importActions.map((a) => a.ref)).toEqual([
      "core.contact.import_conflict@1",
      "core.contact.imported@1",
      "core.credential.imported@1",
      "core.import.session_closed@1",
      "core.import.session_opened@1",
      "core.import.session_revoked@1",
      "core.person.imported@1",
      "core.role.imported@1",
      "core.site.imported@1",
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

describe("imported password credential validation (S64)", () => {
  it("recognizes and verifies fake bcrypt hashes (2a, 2b, 2y) and refuses unrecognized formats", async () => {
    expect(IMPORTED_PASSWORD_ALGORITHMS).toEqual(["bcrypt"]);
    expect(BCRYPT_COST_BOUNDS).toEqual({ min: 4, max: 12 });

    const password = "Synthetic-Legacy-Password-2026!";
    const hash2b = await bcrypt.hash(password, 4);
    expect(hash2b.startsWith("$2b$04$")).toBe(true);
    const hash2a = `$2a$${hash2b.slice(4)}`;
    const hash2y = `$2y$${hash2b.slice(4)}`;

    for (const [variant, candidate] of [
      ["2b", hash2b],
      ["2a", hash2a],
      ["2y", hash2y],
    ] as const) {
      expect(isImportedPasswordHash(candidate)).toBe(true);
      expect(parseImportedPasswordHash(candidate)).toEqual({
        algorithm: "bcrypt",
        variant,
        cost: 4,
        hash: candidate,
      });
      expect(await verifyImportedPasswordHash(password, candidate)).toBe(true);
      expect(await verifyImportedPasswordHash("wrong-password", candidate)).toBe(false);
    }

    // Legacy bcrypt truncates input at 72 UTF-8 bytes (both ASCII and multibyte).
    const prefix72Ascii = "a".repeat(72);
    const hash72Ascii = await bcrypt.hash(prefix72Ascii, 4);
    expect(await verifyImportedPasswordHash(`${prefix72Ascii}ZZZ`, hash72Ascii)).toBe(true);
    expect(await verifyImportedPasswordHash(`${"a".repeat(71)}b`, hash72Ascii)).toBe(false);

    // 24 three-byte UTF-8 characters = 72 bytes.
    const prefix72Utf8 = "€".repeat(24);
    expect(Buffer.byteLength(prefix72Utf8, "utf8")).toBe(72);
    const hash72Utf8 = await bcrypt.hash(prefix72Utf8, 4);
    expect(await verifyImportedPasswordHash(`${prefix72Utf8}extra`, hash72Utf8)).toBe(true);
    expect(await verifyImportedPasswordHash(`${"€".repeat(23)}x`, hash72Utf8)).toBe(false);

    // Native scrypt hashes are recognized as native, never as imported bcrypt.
    const nativeScrypt = `${"a".repeat(32)}:${"0".repeat(128)}`;
    expect(isNativeScryptHash(nativeScrypt)).toBe(true);
    expect(isImportedPasswordHash(nativeScrypt)).toBe(false);
    expect(isNativeScryptHash(hash2b)).toBe(false);
    expect(isNativeScryptHash("scrypt:test-only-hash")).toBe(false);

    // Unrecognized formats, plaintext, broken variants, and out-of-range costs (>12) are refused.
    const invalidHashes = [
      "",
      password,
      "md5:5d41402abc4b2a76b9719d911017c592",
      "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG",
      `$2x$${hash2b.slice(4)}`,
      `$2b$03$${hash2b.slice(7)}`,
      `$2b$13$${hash2b.slice(7)}`,
      `$2b$15$${hash2b.slice(7)}`,
      `$2b$16$${hash2b.slice(7)}`,
      `$2b$31$${hash2b.slice(7)}`,
      `${hash2b}extra`,
      hash2b.slice(0, 59),
      ` ${hash2b}`,
      nativeScrypt,
    ];
    for (const bad of invalidHashes) {
      expect(isImportedPasswordHash(bad)).toBe(false);
      expect(() => parseImportedPasswordHash(bad)).toThrow(ImportedCredentialError);
      expect(await verifyImportedPasswordHash(password, bad)).toBe(false);
    }
    expect(await verifyImportedPasswordHash("", hash2b)).toBe(false);
  });
});

it("keeps all five ready roles and custom role management off MCP", () => {
  expect(READY_ROLES).toEqual(["owner", "site_manager", "sales", "warehouse", "read_only"]);
  expect(catalogue.some((t) => /team_create_role|import_team/.test(t.sql))).toBe(false);
});
