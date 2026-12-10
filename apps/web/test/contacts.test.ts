// SPDX-License-Identifier: AGPL-3.0-only
// The forms and the filters of the contacts (S14), and the duplicate warning
// and the merge form (S16), read and checked without a database.
import type { Bundle } from "@weft/core";
import { describe, expect, it } from "vitest";
import { translator } from "../i18n/translate";
import {
  CONTACT_DONE,
  CONTACT_ERRORS,
  channelHref,
  contactPath,
  creatableFields,
  duplicateWarning,
  filtered,
  hiddenDuplicateLine,
  listPath,
  readContactFilters,
  readContactForm,
  readDuplicateProbe,
  readMergeForm,
  readNoteForm,
  readRelationForm,
} from "../lib/contacts";

const MILANO = "6f1c1d8e-3b5a-4c2e-9d7f-0a1b2c3d4e5f";
const CONTACT = "0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f";
const ME = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const IN_CONTACT = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";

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

describe("relation form", () => {
  it("reads a selected contact and type, a type change and removal", () => {
    expect(readRelationForm(CONTACT, form({ pair: `${ME.toUpperCase()}:family:` }))).toEqual({
      ok: true,
      value: { relatedId: ME, expectedRevision: null, type: "family", direction: null },
    });
    expect(
      readRelationForm(
        CONTACT,
        form({ related: ME, expectedRevision: MILANO, choice: "related:incoming" }),
      ),
    ).toEqual({
      ok: true,
      value: { relatedId: ME, expectedRevision: MILANO, type: "related", direction: "incoming" },
    });
    expect(readRelationForm(CONTACT, form({ related: ME, expectedRevision: MILANO }))).toEqual({
      ok: true,
      value: { relatedId: ME, expectedRevision: MILANO, type: null, direction: null },
    });
  });

  it("refuses self-links, malformed choices and removal without a revision", () => {
    const invalid: Record<string, string>[] = [
      { pair: `${CONTACT.toUpperCase()}:family:` },
      { pair: `${ME}:family:related` },
      { pair: `${ME}:family\n:` },
      { pair: "" },
      { related: ME },
      { related: ME, expectedRevision: "family", choice: "family:" },
    ];
    for (const fields of invalid) {
      expect(readRelationForm(CONTACT, form(fields))).toEqual({ ok: false, error: "relation" });
    }
  });
});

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
      {
        q: "  anna ",
        kind: "person",
        source: "website",
        site: MILANO,
        status: IN_CONTACT.toUpperCase(),
        mine: "1",
      },
      ME,
    );
    expect(filters).toEqual({
      search: "anna",
      kind: "person",
      source: "website",
      siteId: MILANO,
      statusId: IN_CONTACT,
      assigneeId: ME,
    });
    expect(values).toEqual({
      search: "anna",
      kind: "person",
      source: "website",
      site: MILANO,
      status: IN_CONTACT,
      mine: true,
    });
    expect(filtered(values)).toBe(true);
  });

  it("leaves out a value that is not one of the list, or that is repeated", () => {
    const { filters, values } = readContactFilters(
      {
        q: ["a", "b"],
        kind: "supplier",
        source: "billboard",
        site: "milano",
        status: "In contatto",
        mine: "yes",
      },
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

  it("leaves out of the search the characters a text cannot hold, and reads the contact the list goes on after", () => {
    expect(readContactFilters({ q: "An\u0000na\u0007" }, ME).filters).toEqual({ search: "Anna" });
    expect(readContactFilters({ q: "\u0000" }, ME).filters).toEqual({});
    expect(readContactFilters({ after: CONTACT.toUpperCase() }, ME).filters).toEqual({
      after: CONTACT,
    });
    expect(readContactFilters({ after: "Anna" }, ME).filters).toEqual({});
  });

  it("links the next page with the same filters, and the first page without the place", () => {
    const { values } = readContactFilters(
      { q: "anna rossi", kind: "person", status: IN_CONTACT, mine: "1" },
      ME,
    );
    expect(listPath(values, CONTACT)).toBe(
      `/contacts?q=anna+rossi&kind=person&status=${IN_CONTACT}&mine=1&after=${CONTACT}`,
    );
    expect(listPath(values)).toBe(`/contacts?q=anna+rossi&kind=person&status=${IN_CONTACT}&mine=1`);
    expect(listPath(readContactFilters({}, ME).values)).toBe("/contacts");
  });
});

describe("contact channels", () => {
  it("lead an email address to a message to that one address, with the delimiters of an address escaped, and a phone number to its digits", () => {
    expect(channelHref({ kind: "email", value: "anna@example.test" })).toBe(
      "mailto:anna@example.test",
    );
    expect(channelHref({ kind: "email", value: "anna?subject=ciao@example.test" })).toBe(
      "mailto:anna%3Fsubject%3Dciao@example.test",
    );
    expect(channelHref({ kind: "email", value: "a#b%c&d=e/f@example.test" })).toBe(
      "mailto:a%23b%25c%26d%3De%2Ff@example.test",
    );
    expect(channelHref({ kind: "email", value: "o'brien+news@example.test" })).toBe(
      "mailto:o'brien%2Bnews@example.test",
    );
    expect(channelHref({ kind: "phone", value: "+39 02 (0000) 00-00" })).toBe("tel:+390200000000");
  });

  it("are refused in a form when the email address is a list, a name, or not one mailbox", () => {
    for (const email of [
      "anna;paolo@example.test",
      "Anna <anna@example.test>",
      "anna..x@example.test",
    ]) {
      const read = readContactForm(form({ ...anna, email }));
      expect(read.ok ? undefined : read.error, email).toBe("email");
    }
    expect(CONTACT_ERRORS).toContain("fields");
  });

  it("take an address at an internationalized domain from a form in its ASCII form, and refuse a label DNS cannot hold", () => {
    const read = readContactForm(form({ ...anna, email: " Info@Caffè.example " }));
    expect(read.ok ? read.value.email : read.error).toBe("info@xn--caff-8oa.example");
    for (const email of [
      `info@${"a".repeat(64)}.example`,
      "info@caffè.example?subject=ciao",
      "caffè@example.test",
    ]) {
      const refused = readContactForm(form({ ...anna, email }));
      expect(refused.ok ? undefined : refused.error, email).toBe("email");
    }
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

describe("duplicate warning", () => {
  const it_ = translator("it");
  const en = translator("en");

  it("sends the name, the email address and the phone number as typed, and nothing else", () => {
    expect(readDuplicateProbe(form({ ...anna, notes: "x" }))).toEqual({
      name: anna.name,
      email: anna.email,
      phone: anna.phone,
    });
    expect(readDuplicateProbe(form({}))).toEqual({ name: "", email: "", phone: "" });
  });

  it("says a contact the person does not see is at another site, at theirs, or only that it exists", () => {
    const hidden = { siteName: "Milano", assigneeName: "Giulia Esempio" };
    expect(hiddenDuplicateLine(it_, hidden, ["Torino"])).toBe(
      "Gi\u00e0 presente in un'altra sede: Milano, assegnato a Giulia Esempio.",
    );
    expect(hiddenDuplicateLine(en, hidden, ["Torino", "Milano"])).toBe(
      "Already present at Milano, assigned to Giulia Esempio, among the contacts you do not see.",
    );
    for (const partial of [
      { siteName: null, assigneeName: "Giulia Esempio" },
      { siteName: "Milano", assigneeName: null },
    ]) {
      expect(hiddenDuplicateLine(en, partial, ["Milano"])).toBe(
        "Already present in the company, among the contacts you do not see.",
      );
    }
  });

  it("links each contact the person sees, and is null when there is nothing to say", () => {
    expect(
      duplicateWarning(
        en,
        {
          state: "checked",
          seen: [{ id: CONTACT, name: "Anna", siteName: "Milano", assigneeName: null }],
          elsewhere: { siteName: "Torino", assigneeName: "Luca Esempio" },
        },
        ["Milano"],
      ),
    ).toEqual({
      seen: [
        { href: contactPath(CONTACT), label: "Anna (Milano, assigned to Not visible to you)" },
      ],
      notes: ["Already present at another site: Torino, assigned to Luca Esempio."],
    });
    expect(duplicateWarning(en, { state: "checked", seen: [], elsewhere: null }, [])).toBeNull();
    expect(duplicateWarning(en, { state: "denied" }, [])).toBeNull();
    expect(duplicateWarning(en, { state: "limited" }, [])).toEqual({
      seen: [],
      notes: [en("contacts.duplicates.limited")],
    });
  });
});

describe("merge form", () => {
  it("names the contact that stays and the absorbed one, in lowercase", () => {
    expect(
      readMergeForm(form({ contact: CONTACT.toUpperCase(), absorbed: MILANO.toUpperCase() })),
    ).toEqual({ ok: true, value: { contact: CONTACT, absorbed: MILANO } });
  });

  it("is refused when a contact is missing or not an id", () => {
    for (const entries of [
      { contact: CONTACT },
      { absorbed: MILANO },
      { contact: CONTACT, absorbed: "anna" },
      { contact: CONTACT, absorbed: `${MILANO} ` },
    ]) {
      expect(readMergeForm(form(entries))).toEqual({ ok: false });
    }
  });

  it("answers with keys the page knows", () => {
    expect(CONTACT_DONE).toContain("merged");
    expect(CONTACT_DONE).toContain("unmerged");
    expect(CONTACT_ERRORS).toContain("merge");
  });
});
