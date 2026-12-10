// SPDX-License-Identifier: AGPL-3.0-only
// The values of a contact and of a note (slice S14), checked before a call
// reaches the database, with the same shapes the database checks again
// (migration 0015). Only fictional people of "Bottega Esempio" appear, and
// email addresses use example.test.
import { describe, expect, it } from "vitest";
import {
  CONTACT_FIELDS,
  CONTACT_KINDS,
  CONTACT_LIMITS,
  CONTACT_SLOTS,
  CONTACT_SOURCES,
  ContactInputError,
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
    expect(CONTACT_FIELDS).toEqual(["address", "email", "name", "notes", "phone", "source"]);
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
});
