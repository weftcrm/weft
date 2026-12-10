// SPDX-License-Identifier: AGPL-3.0-only
// Install codes without a database: how they are made, read back and hashed.
// A code reaches the matcher only as a boolean or a count, never as a value
// (test/secret-assertions.test.ts).
import { describe, expect, it } from "vitest";
import {
  generateInstallCode,
  hashInstallCode,
  INSTALL_CODE_ALPHABET,
  INSTALL_CODE_LENGTH,
  normalizeEmail,
  normalizeInstallCode,
} from "../src/owner.ts";

describe("install codes", () => {
  it("are five groups of five letters of an alphabet without I, L, O and U, and never repeat", () => {
    expect(INSTALL_CODE_ALPHABET).toHaveLength(32);
    expect(INSTALL_CODE_ALPHABET).not.toMatch(/[ILOU]/);
    const codes = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const code = generateInstallCode();
      expect(
        /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/.test(code),
        "five groups of five letters",
      ).toBe(true);
      codes.add(code);
    }
    expect(codes.size).toBe(200);
    // 25 letters of 32: 125 bits.
    expect(INSTALL_CODE_LENGTH * Math.log2(INSTALL_CODE_ALPHABET.length)).toBe(125);
  });

  it("are read back however they were typed: spaces, dashes and lowercase do not matter", () => {
    const code = generateInstallCode();
    const plain = code.replaceAll("-", "");
    expect(normalizeInstallCode(code) === plain, "as shown").toBe(true);
    expect(normalizeInstallCode(` ${code.toLowerCase()} `) === plain, "lowercase, spaced").toBe(
      true,
    );
    expect(normalizeInstallCode(code.replaceAll("-", " ")) === plain, "spaces for dashes").toBe(
      true,
    );
  });

  it("refuse anything that cannot be a code", () => {
    const plain = generateInstallCode().replaceAll("-", "");
    for (const [at, typed] of [
      undefined,
      42,
      "",
      plain.slice(1),
      `${plain}A`,
      `${plain.slice(1)}I`,
      `${plain.slice(1)}!`,
      `${plain}${" ".repeat(100)}`,
    ].entries()) {
      expect(normalizeInstallCode(typed) === undefined, `typed form ${at}`).toBe(true);
    }
  });

  it("are kept only as a SHA-256 of the normalized form", () => {
    const plain = generateInstallCode().replaceAll("-", "");
    const hash = hashInstallCode(plain);
    expect(hash.length).toBe(32);
    expect(
      hash.toString("hex").includes(Buffer.from(plain).toString("hex")),
      "the hash holds the code",
    ).toBe(false);
    expect(hashInstallCode(plain).equals(hash)).toBe(true);
    expect(hashInstallCode(plain.toLowerCase()).equals(hash)).toBe(false);
  });
});

describe("email addresses", () => {
  it("are stored and looked up trimmed and in lowercase", () => {
    expect(normalizeEmail("  Marco@Bottega-Esempio.example ")).toBe(
      "marco@bottega-esempio.example",
    );
  });
});
