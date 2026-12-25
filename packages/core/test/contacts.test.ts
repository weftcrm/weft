// SPDX-License-Identifier: AGPL-3.0-only
// The values of a contact and of a note (slice S14), checked before a call
// reaches the database, with the same shapes the database checks again
// (migration 0015). Only fictional people of "Bottega Esempio" appear, and
// email addresses use example.test.
import { describe, expect, it } from "vitest";
import { contactDetailsRefusal } from "../src/contact-details.ts";
import {
  CONTACT_FIELDS,
  CONTACT_KINDS,
  CONTACT_LIMITS,
  CONTACT_SLOTS,
  CONTACT_SOURCES,
  ContactInputError,
  contactDetailChanges,
  contactIdFromSeed,
  contactInput,
  isContactKind,
  isContactSource,
  type NewContact,
  normalizeContactEmail,
  normalizeContactPhone,
  noteBody,
} from "../src/index.ts";

const MILANO = "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4e5f";

const anna: NewContact = { kind: "person", name: "Anna", siteId: MILANO };

function problemOf(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    if (error instanceof ContactInputError) return error.problem;
    throw error;
  }
  return undefined;
}

describe("contact values", () => {
  it("are a person or a company, from a fixed list of sources, with the fields the grants name", () => {
    expect(CONTACT_KINDS).toEqual(["person", "company"]);
    expect(CONTACT_SOURCES).toEqual([
      "website",
      "walk_in",
      "phone_call",
      "referral",
      "event",
      "advertising",
      "other",
    ]);
    expect(CONTACT_FIELDS).toEqual([
      "address",
      "email",
      "name",
      "notes",
      "phone",
      "source",
      "status",
    ]);
    expect(CONTACT_SLOTS).toEqual(["contact.detail.tab"]);
    expect(isContactKind("company")).toBe(true);
    expect(isContactKind("Company")).toBe(false);
    expect(isContactSource("walk_in")).toBe(true);
    expect(isContactSource("newsletter")).toBe(false);
    expect(isContactSource(undefined)).toBe(false);
  });

  it("are trimmed, with inner spaces kept as one, the address in lowercase, and empty optional values left out", () => {
    expect(
      contactInput({
        kind: "person",
        name: "  Anna   Bianchi ",
        siteId: MILANO.toUpperCase(),
        source: "website",
        address: " Via Esempio 1,  Milano ",
        email: "  Anna@Example.Test ",
        phone: " +39 02  0000 0000 ",
      }),
    ).toEqual({
      kind: "person",
      name: "Anna Bianchi",
      source: "website",
      address: "Via Esempio 1, Milano",
      siteId: MILANO,
      email: "anna@example.test",
      phone: "+39 02 0000 0000",
    });
    expect(contactInput({ ...anna, address: "  ", email: "", phone: " " })).toEqual({
      kind: "person",
      name: "Anna",
      source: null,
      address: null,
      siteId: MILANO,
      email: null,
      phone: null,
    });
  });

  it("refuse what the database would refuse, naming the part that is wrong", () => {
    expect(problemOf(() => contactInput({ ...anna, kind: "shop" as never }))).toBe("kind");
    expect(problemOf(() => contactInput({ ...anna, name: "   " }))).toBe("name");
    expect(
      problemOf(() => contactInput({ ...anna, name: "x".repeat(CONTACT_LIMITS.name + 1) })),
    ).toBe("name");
    expect(problemOf(() => contactInput({ ...anna, name: "Anna\u0000" }))).toBe("name");
    expect(problemOf(() => contactInput({ ...anna, siteId: "Milano" }))).toBe("site");
    expect(problemOf(() => contactInput({ ...anna, source: "newsletter" as never }))).toBe(
      "source",
    );
    expect(
      problemOf(() => contactInput({ ...anna, address: "x".repeat(CONTACT_LIMITS.address + 1) })),
    ).toBe("address");
    expect(problemOf(() => contactInput({ ...anna, email: "anna-at-example.test" }))).toBe("email");
    expect(problemOf(() => contactInput({ ...anna, phone: "call me" }))).toBe("phone");
    expect(problemOf(() => contactInput(anna))).toBeUndefined();
  });

  it("take an email address with one @ and no space, at most 254 characters", () => {
    expect(normalizeContactEmail(" Paolo@Example.Test")).toBe("paolo@example.test");
    expect(normalizeContactEmail("paolo@example")).toBe("paolo@example");
    for (const wrong of ["", "paolo", "paolo@", "@example.test", "pa olo@example.test", "a@b@c"]) {
      expect(normalizeContactEmail(wrong), wrong).toBeNull();
    }
    expect(normalizeContactEmail(`${"a".repeat(250)}@b.test`)).toBeNull();
    expect(normalizeContactEmail(42)).toBeNull();
  });

  it("take one mailbox of plain characters, the delimiters of an address included, never a list or a name", () => {
    for (const right of [
      "anna?subject=ciao@example.test",
      "o'brien+news@example.test",
      "a#b%c&d=e/f@example.test",
      "anna.esempio@posta.example.test",
    ]) {
      expect(normalizeContactEmail(right), right).toBe(right);
    }
    for (const wrong of [
      "anna,paolo@example.test",
      "anna;paolo@example.test",
      "Anna <anna@example.test>",
      '"anna"@example.test',
      "anna..esempio@example.test",
      ".anna@example.test",
      "anna.@example.test",
      "anna@-example.test",
      "anna@example-.test",
      "anna@example..test",
      "anna@exa_mple.test",
      "anna@[192.0.2.1]",
      "annà@example.test",
      `${"a".repeat(65)}@example.test`,
    ]) {
      expect(normalizeContactEmail(wrong), wrong).toBeNull();
    }
  });

  it("keep an address at an internationalized domain in its ASCII form, and refuse a label or a domain DNS cannot hold", () => {
    // The domain in Unicode becomes its ASCII (IDNA) form, label by label; an ASCII domain stays as it is.
    expect(normalizeContactEmail("info@caffè.example")).toBe("info@xn--caff-8oa.example");
    expect(normalizeContactEmail(" Info@CAFFÈ.Example ")).toBe("info@xn--caff-8oa.example");
    expect(normalizeContactEmail("info@xn--caff-8oa.example")).toBe("info@xn--caff-8oa.example");
    expect(normalizeContactEmail("info@posta.caffè。example")).toBe(
      "info@posta.xn--caff-8oa.example",
    );
    const label63 = "a".repeat(63);
    expect(normalizeContactEmail(`info@${label63}.example`)).toBe(`info@${label63}.example`);
    // An ASCII domain is kept as written, never read as the address of a host.
    expect(normalizeContactEmail("info@0x7f.1")).toBe("info@0x7f.1");
    // IDNA maps a capital sigma to σ, not to the final ς that lowercasing
    // gives: both spellings are the same A-label.
    expect(normalizeContactEmail("info@ΔΟΚΙΜΉΣ.example")).toBe("info@xn--jxalpdlp6a.example");
    expect(normalizeContactEmail("info@δοκιμήσ.example")).toBe("info@xn--jxalpdlp6a.example");
    for (const wrong of [
      // A label of 64 characters, in ASCII or once in its ASCII form.
      `info@${"a".repeat(64)}.example`,
      `info@${"è".repeat(60)}.example`,
      // A label that is not one, or a delimiter next to a Unicode label.
      "info@-caffè.example",
      "info@caffè-.example",
      "info@xn--zz.example",
      "info@caffè..example",
      "info@caffè.example?subject=ciao",
      "info@caffè.example#x",
      "info@caffè.example/x",
      "info@caffè.example:25",
      "info@caffè example",
      "info@caffè.example,paolo@example.test",
      "info@[caffè.example]",
      "info@caffè\u0085.example",
      // A fullwidth delimiter, which the conversion would turn into an ASCII one.
      "info@caffè？subject=ciao.example",
      "info@caffè／x.example",
      // A character that maps to a dot (one dot leader).
      "info@caffè\u2024x.example",
      // A character IDNA ignores, which the ASCII form would drop: a soft
      // hyphen, a zero width space, a variation selector.
      "info@caffè\u00ad.example",
      "info@caffè\u200b.example",
      "info@caffè\ufe0f.example",
      // SMTPUTF8 local parts and quoted local parts are not taken.
      "caffè@example.test",
      '"info caffè"@example.test',
    ]) {
      expect(normalizeContactEmail(wrong), wrong).toBeNull();
    }
  });

  it("take a phone number of digits, spaces and ( ) . / -, with an optional + first, starting and ending with a digit", () => {
    expect(normalizeContactPhone("+39 02 0000 0000")).toBe("+39 02 0000 0000");
    expect(normalizeContactPhone("02 (0000) 000")).toBe("02 (0000) 000");
    expect(normalizeContactPhone("02/000.000-0")).toBe("02/000.000-0");
    expect(normalizeContactPhone("00")).toBe("00");
    for (const wrong of [
      "",
      "0",
      "+",
      "+ 39",
      "ab",
      "(02) 000",
      "02 000 x",
      "02 000-",
      "++39 02",
    ]) {
      expect(normalizeContactPhone(wrong), wrong).toBeNull();
    }
    expect(normalizeContactPhone("0".repeat(CONTACT_LIMITS.phone + 1))).toBeNull();
  });
});

describe("note values", () => {
  it("keep their lines, trimmed at both ends, with Windows line ends made plain", () => {
    expect(noteBody("  Vuole la sedia in faggio.\r\nRichiamare lunedì.  ")).toBe(
      "Vuole la sedia in faggio.\nRichiamare lunedì.",
    );
  });

  it("refuse an empty note and one longer than 10,000 characters", () => {
    expect(problemOf(() => noteBody(" \n "))).toBe("note");
    expect(problemOf(() => noteBody(undefined))).toBe("note");
    expect(problemOf(() => noteBody("x".repeat(CONTACT_LIMITS.note + 1)))).toBe("note");
    expect(noteBody("x".repeat(CONTACT_LIMITS.note))).toHaveLength(CONTACT_LIMITS.note);
  });

  it("refuse a note of blank characters only, or with a character the database does not keep, and count characters as the database does", () => {
    for (const blank of ["\t\n", " \r\n\t ", " 　", "﻿"]) {
      expect(
        problemOf(() => noteBody(blank)),
        JSON.stringify(blank),
      ).toBe("note");
    }
    for (const control of ["Vuole\u0000la sedia", "a\u0001b", "a\u000bb", "a\u007fb", "a\u0085b"]) {
      expect(
        problemOf(() => noteBody(control)),
        JSON.stringify(control),
      ).toBe("note");
    }
    expect(noteBody("\tPrima riga\n\tSeconda riga")).toBe("Prima riga\n\tSeconda riga");
    const faces = "\u{1f600}".repeat(CONTACT_LIMITS.note);
    expect(noteBody(faces)).toBe(faces);
    expect(problemOf(() => noteBody(`${faces}x`))).toBe("note");
  });
});

describe("contact ids", () => {
  it("are derived from a seed, as the database derives them, and are version 8 ids", () => {
    const seed = "6f1c1d8e-3b5a-4c2e-9d7f-0a1b2c3d4e5f";
    expect(contactIdFromSeed(seed)).toBe("201b0824-a5db-8866-bedf-ab128e3da382");
    expect(contactIdFromSeed(seed.toUpperCase())).toBe("201b0824-a5db-8866-bedf-ab128e3da382");
    expect(contactIdFromSeed(MILANO)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(contactIdFromSeed(MILANO)).not.toBe(contactIdFromSeed(seed));
    expect(() => contactIdFromSeed("Anna")).toThrow(TypeError);
  });
});

describe("the correction of a contact", () => {
  const id = "7e6d5c4b-3a29-4f18-8e07-6d5c4b3a2918";

  it("writes only what changed, in the form of a new contact", () => {
    expect(
      contactDetailChanges([
        { field: "name", from: "Anna", to: "  Anna   Esempio " },
        { field: "source", from: null, to: "" },
        { field: "address", from: "Via Esempio 1", to: "" },
        { field: "email", id, from: "anna@example.test", to: "anna@example.test" },
        { field: "phone", from: null, to: " +39 02 1234 " },
      ]),
    ).toEqual([
      { field: "name", from: "Anna", to: "Anna Esempio" },
      { field: "address", from: "Via Esempio 1", to: null },
      { field: "phone", from: null, to: "+39 02 1234" },
    ]);
  });

  it("does not add an address twice, and names the value that is not acceptable", () => {
    const same = {
      field: "email",
      id,
      from: "anna@example.test",
      to: "anna@example.test",
    } as const;
    expect(
      contactDetailChanges([same, { field: "email", from: null, to: "ANNA@example.test" }]),
    ).toEqual([]);
    for (const [field, to] of [
      ["name", " "],
      ["email", "anna"],
      ["phone", "x"],
      ["kind", "other"],
      ["source", "nowhere"],
    ] as const)
      expect(problemOf(() => contactDetailChanges([{ field, from: "a", to }]))).toBe(field);
    // An older value that would not be accepted today stays as it is.
    expect(contactDetailChanges([{ field: "phone", id, from: "x", to: "x" }])).toEqual([]);
  });

  it("gives a person the reason of a refusal, and hides any other error", () => {
    const problem = (error: object) => contactDetailsRefusal(error)?.problem;
    expect(problem({ code: "55006", constraint: "held" })).toBe("held");
    expect(problem({ cause: { code: "55006", constraint: "kind" } })).toBe("kind_closed");
    expect(problem({ code: "55006", constraint: "changed" })).toBe("changed");
    expect(problem({ code: "23505" })).toBe("changed");
    expect(problem({ code: "42501" })).toBeUndefined();
  });
});
