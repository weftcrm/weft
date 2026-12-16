// SPDX-License-Identifier: AGPL-3.0-only
// The keys of company-wide duplicates (slice S16), made before a call reaches
// the database with the same rule the database applies (migration 0017): a
// name without case, accents, punctuation or word order; a phone number by its
// digits, with 00 read as +. What is not a contact, and a probe with nothing
// to compare, never reach the database. The database test compares both sides
// on the same values. Only fictional data of "Bottega Esempio" appears.
import type pg from "pg";
import { describe, expect, it } from "vitest";
import {
  CONTACT_LIMITS,
  ContactInputError,
  checkContactDuplicates,
  contactInput,
  DUPLICATE_CHECK_BUDGET,
  DUPLICATE_PHONE_DIGITS,
  duplicateNameKey,
  duplicatePhoneKey,
  duplicateProbeValues,
  mergeContacts,
  type PersonActor,
  readContactDuplicates,
  readContactMerges,
  unmergeContacts,
} from "../src/index.ts";

/** A pool that fails the test if anything asks it for a connection. */
const untouched = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was asked");
    },
  },
) as pg.Pool;

const COMPANY = "6f0c1b2a-3d4e-4f50-8a61-7b8c9d0e1f23";
const GIULIA: PersonActor = {
  kind: "user",
  id: "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d",
  credential: { kind: "web" as const, session: "a-fixture-session" },
};
const ANNA = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";

describe("the key of a name", () => {
  it("ignores case, accents, punctuation, spacing and the order of the words", () => {
    const key = duplicateNameKey("Anna Bianchi");
    expect(key).toBe("anna bianchi");
    for (const written of [
      "Bianchi, Anna",
      "  anna\tBIANCHI ",
      "ANNA-BIANCHI",
      "Bianchi Anna.",
      "\u00c0nna Bi\u00e0nchi",
      "Anna\u00a0Bianchi",
      "Anna\u2019Bianchi",
      "\uff21\uff2e\uff2e\uff21 Bianchi",
    ]) {
      expect(duplicateNameKey(written), written).toBe(key);
    }
    expect(duplicateNameKey("Caff\u00e8 Esempio")).toBe(duplicateNameKey("CAFFE' ESEMPIO"));
    expect(duplicateNameKey("Anna Bianchi")).not.toBe(duplicateNameKey("Anna Bianco"));
    expect(duplicateNameKey("Anna")).not.toBe(duplicateNameKey("Anna Bianchi"));
  });

  it("lowercases one character at a time and keeps the letters of every script", () => {
    // A capital sigma at the end of a word is σ, never the final ς that
    // lowercasing a whole word gives: the simple mapping, as the database.
    expect(duplicateNameKey("\u039f\u0394\u03a5\u03a3\u03a3\u0395\u03a5\u03a3")).toBe(
      "\u03bf\u03b4\u03c5\u03c3\u03c3\u03b5\u03c5\u03c3",
    );
    expect(duplicateNameKey("Stra\u00dfe")).toBe("stra\u00dfe");
    expect(duplicateNameKey("\u0130stanbul")).toBe("istanbul");
    expect(duplicateNameKey("\ufb01ore")).toBe("fiore");
    expect(duplicateNameKey("\u4e2d\u6587 \u540d\u5b57")).toBe("\u4e2d\u6587 \u540d\u5b57");
  });

  it("sorts the words by their bytes, and is null when no word is left", () => {
    expect(duplicateNameKey("zeta Alfa \u00e9cole")).toBe("alfa ecole zeta");
    expect(duplicateNameKey("b a b")).toBe("a b b");
    for (const empty of ["", "   ", "...", "\u2014 / \u2014", "\u3000"]) {
      expect(duplicateNameKey(empty), JSON.stringify(empty)).toBeNull();
    }
    expect(duplicateNameKey(42)).toBeNull();
  });
});

describe("the key of a phone number", () => {
  it("keeps the digits, reads a leading 00 as +, and needs six digits", () => {
    expect(DUPLICATE_PHONE_DIGITS).toBe(6);
    const key = duplicatePhoneKey("+39 02 0000 0000");
    expect(key).toBe("390200000000");
    for (const written of ["0039 02 0000 0000", "+39 (02) 0000-0000", "+39.02.0000.0000"]) {
      expect(duplicatePhoneKey(written), written).toBe(key);
    }
    expect(duplicatePhoneKey("02 0000 0000")).toBe("0200000000");
    expect(duplicatePhoneKey("12345")).toBeNull();
    expect(duplicatePhoneKey("00 12345")).toBeNull();
    expect(duplicatePhoneKey("123456")).toBe("123456");
    expect(duplicatePhoneKey(null)).toBeNull();
  });
});

describe("the duplicate check before the database", () => {
  it("costs nothing and asks nothing when no value can be compared", async () => {
    expect(DUPLICATE_CHECK_BUDGET).toEqual({ checks: 30, minutes: 10 });
    for (const probe of [
      {},
      { name: "", email: "", phone: "" },
      { name: " ... " },
      { email: "anna@" },
      { email: "%@example.test %" },
      { phone: "0000" },
      { phone: "not a number" },
      { name: "A".repeat(201) },
      { name: "\u0000\u0001" },
    ]) {
      expect(await checkContactDuplicates(untouched, COMPANY, GIULIA, probe)).toEqual({
        state: "checked",
        seen: [],
        elsewhere: null,
      });
    }
  });

  it("compares each value as the form writes it when it adds the contact: the same preprocessing, so the same key", () => {
    const written = (fields: { name?: string; email?: string; phone?: string }) =>
      contactInput({ kind: "person", name: "Anna", siteId: ANNA, ...fields });
    for (const name of [
      "Alfa\tBeta",
      "Alfa\u1680Beta",
      "  Alfa \u2003Beta ",
      "Alfa\u00a0Beta",
      "Alfa\u3000Beta",
      "alfa beta",
    ]) {
      const kept = written({ name }).name;
      expect(duplicateProbeValues({ name }).name, JSON.stringify(name)).toBe(kept);
      expect(duplicateNameKey(kept), JSON.stringify(name)).toBe("alfa beta");
    }
    for (const name of ["Alfa\u0000Beta", "Alfa\u0085Beta", "x".repeat(CONTACT_LIMITS.name + 1)]) {
      expect(() => written({ name }), JSON.stringify(name)).toThrow(ContactInputError);
      expect(duplicateProbeValues({ name }).name, JSON.stringify(name)).toBeNull();
    }
    for (const email of [" Anna@Example.TEST ", "anna@CAFF\u00c8.example"]) {
      expect(duplicateProbeValues({ email }).email, email).toBe(written({ email }).email);
    }
    for (const phone of [" +39  02\t1234 5678 ", "02 1234\u20035678"]) {
      expect(duplicateProbeValues({ phone }).phone, JSON.stringify(phone)).toBe(
        written({ phone }).phone,
      );
    }
  });

  it("reads no duplicate and no merge of what is not a contact id", async () => {
    expect(await readContactDuplicates(untouched, COMPANY, GIULIA, "anna")).toEqual({
      seen: [],
      elsewhere: null,
      limited: false,
    });
    expect(await readContactMerges(untouched, COMPANY, GIULIA, "anna")).toEqual([]);
  });

  it("refuses to merge what is not a contact, or a contact into itself, before any call", async () => {
    for (const [survivor, absorbed, problem] of [
      ["anna", ANNA, "contact"],
      [ANNA, "", "contact"],
      [ANNA, ANNA, "merge"],
      [ANNA, ANNA.toUpperCase(), "merge"],
    ] as const) {
      const refused = await mergeContacts(untouched, COMPANY, GIULIA, survivor, absorbed).catch(
        (caught: unknown) => caught,
      );
      expect(refused).toBeInstanceOf(ContactInputError);
      expect((refused as ContactInputError).problem).toBe(problem);
    }
    const undone = await unmergeContacts(untouched, COMPANY, GIULIA, ANNA, "anna").catch(
      (caught: unknown) => caught,
    );
    expect((undone as ContactInputError).problem).toBe("contact");
  });
});
