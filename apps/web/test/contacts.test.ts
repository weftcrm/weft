// SPDX-License-Identifier: AGPL-3.0-only
// The forms and the filters of the contacts (S14), read and checked without a database.
import type { Bundle } from "@weft/core";
import { describe, expect, it } from "vitest";
import {
  CONTACT_ERRORS,
  contactPath,
  creatableFields,
  filtered,
  readContactFilters,
  readContactForm,
  readNoteForm,
} from "../lib/contacts";

const MILANO = "6f1c1d8e-3b5a-4c2e-9d7f-0a1b2c3d4e5f";
const CONTACT = "0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f";
const ME = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

const anna = {
  kind: "person",
  name: "  Anna   Esempio ",
  site: MILANO.toUpperCase(),
  source: "website",
  email: " Anna@Example.TEST ",
  phone: " +39 02  1234 5678 ",
  address: "",
};

describe("new contact form", () => {
  it("is read with the name on one line, the site and the email address in lowercase, and empty fields left out", () => {
    expect(readContactForm(form(anna))).toEqual({
      ok: true,
      value: {
        kind: "person",
        name: "Anna Esempio",
        siteId: MILANO,
        source: "website",
        email: "anna@example.test",
        phone: "+39 02 1234 5678",
      },
    });
    expect(
      readContactForm(form({ kind: "company", name: "Mobili Esempio", site: MILANO, source: "" })),
    ).toEqual({ ok: true, value: { kind: "company", name: "Mobili Esempio", siteId: MILANO } });
  });

  it("is refused with the first problem only, as a key the page knows", () => {
    const refused = (entries: Record<string, string>) => {
      const read = readContactForm(form({ ...anna, ...entries }));
      return read.ok ? undefined : read.error;
    };
    expect(refused({ kind: "supplier" })).toBe("kind");
    expect(refused({ name: "   " })).toBe("name");
    expect(refused({ name: "x".repeat(201) })).toBe("name");
    expect(refused({ site: "milano" })).toBe("site");
    expect(refused({ source: "billboard" })).toBe("source");
    expect(refused({ email: "anna-at-example.test" })).toBe("email");
    expect(refused({ phone: "call me" })).toBe("phone");
    expect(refused({ address: "a".repeat(501) })).toBe("address");
    for (const entries of [{ kind: "x" }, { name: "" }, { site: "" }, { email: "@" }]) {
      expect(CONTACT_ERRORS).toContain(refused(entries));
    }
  });
});

describe("note form", () => {
  it("keeps the lines of the note and names the contact in lowercase", () => {
    expect(
      readNoteForm(form({ contact: CONTACT.toUpperCase(), body: " Called.\r\nCall back. " })),
    ).toEqual({
      ok: true,
      value: { contact: CONTACT, body: "Called.\nCall back." },
    });
  });

  it("is refused when the note is empty or too long, or names no contact", () => {
    expect(readNoteForm(form({ contact: CONTACT, body: "  " }))).toEqual({
      ok: false,
      error: "note",
    });
    expect(readNoteForm(form({ contact: CONTACT, body: "n".repeat(10_001) }))).toEqual({
      ok: false,
      error: "note",
    });
    expect(readNoteForm(form({ contact: "anna", body: "Called." }))).toEqual({
      ok: false,
      error: "failed",
    });
  });
});

describe("contact list filters", () => {
  it("reads every filter from the address of the page", () => {
    const { filters, values } = readContactFilters(
      { q: "  anna ", kind: "person", source: "website", site: MILANO, mine: "1" },
      ME,
    );
    expect(filters).toEqual({
      search: "anna",
      kind: "person",
      source: "website",
      siteId: MILANO,
      assigneeId: ME,
    });
    expect(values).toEqual({
      search: "anna",
      kind: "person",
      source: "website",
      site: MILANO,
      mine: true,
    });
    expect(filtered(values)).toBe(true);
  });

  it("leaves out a value that is not one of the list, or that is repeated", () => {
    const { filters, values } = readContactFilters(
      { q: ["a", "b"], kind: "supplier", source: "billboard", site: "milano", mine: "yes" },
      ME,
    );
    expect(filters).toEqual({});
    expect(filtered(values)).toBe(false);
    expect(readContactFilters({ q: "x".repeat(300) }, ME).filters.search).toHaveLength(200);
    expect(readContactFilters({ mine: "1" }, "").filters).toEqual({});
  });

  it("links each contact to its own page", () => {
    expect(contactPath(CONTACT)).toBe(`/contacts/${CONTACT}`);
  });
});

describe("fields of a new contact", () => {
  const bundle = (operation: Bundle["operation"], fields: string[], resource = "contact") =>
    ({ resource, operation, fields, scope: "site" }) as Bundle;

  it("offers the fields of the bundles that create a contact with a name", () => {
    const fields = creatableFields([
      bundle("create", ["name", "email", "source"]),
      bundle("create", ["name", "phone"]),
      bundle("create", ["address"]),
      bundle("update", ["name", "address"]),
      bundle("create", ["name", "address"], "site"),
    ]);
    expect([...fields].sort()).toEqual(["email", "name", "phone", "source"]);
    expect(creatableFields([]).size).toBe(0);
  });
});
