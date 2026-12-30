// SPDX-License-Identifier: AGPL-3.0-only
// The forms and the filters of the contacts (S14), and the duplicate warning
// and the merge form (S16), read and checked without a database.

import type { Bundle } from "@weft/core";
import { takeMarks } from "@weft/core";
import { describe, expect, it } from "vitest";
import { translator } from "../i18n/translate";
import { localActivityTime, loggedNote } from "../lib/contact-log";
import {
  applySavedView,
  bulkActionsFor,
  CONTACT_DONE,
  CONTACT_ERRORS,
  channelHref,
  contactListReturn,
  contactPath,
  creatableFields,
  duplicateWarning,
  filtered,
  givesContacts,
  groupOffer,
  groupResult,
  hiddenDuplicateLine,
  listPath,
  readBulkStatusForm,
  readContactFilters,
  readContactForm,
  readDetailsForm,
  readDetailsProbes,
  readDuplicateProbe,
  readGroupForm,
  readHandoverForm,
  readMergeForm,
  readNoteForm,
  readRelationForm,
  takeAnswer,
  viewPath,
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

describe("correction form", () => {
  const sent = form({
    contact: CONTACT,
    "was:name": "Anna",
    name: "Anna Esempio",
    "was:kind": "person",
    [`was:email:${ME}`]: "anna@example.test",
    [`email:${ME}`]: "",
    "was:email": "",
    email: "anna.esempio@example.test",
    [`was:phone:${MILANO}`]: "+39 02 1",
    [`phone:${MILANO}`]: "+39 02 1",
    "was:phone": "",
    phone: "+39 02 2",
    "was:site": MILANO,
    site: CONTACT,
    address: "Via Esempio 1",
  });

  it("reads each field with the value the person had, and no field that the form does not offer", () => {
    expect(readDetailsForm(sent)).toEqual([
      { field: "name", from: "Anna", to: "Anna Esempio" },
      { field: "email", id: ME, from: "anna@example.test", to: "" },
      { field: "email", from: null, to: "anna.esempio@example.test" },
      { field: "phone", id: MILANO, from: "+39 02 1", to: "+39 02 1" },
      { field: "phone", from: null, to: "+39 02 2" },
    ]);
  });

  it("asks for duplicates of the new values only", () => {
    expect(readDetailsProbes(sent)).toEqual([
      { name: "Anna Esempio", email: "anna.esempio@example.test", phone: "+39 02 2" },
    ]);
    expect(readDetailsProbes(form({ "was:name": "Anna", name: "Anna" }))).toEqual([]);
  });
});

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
  it("only labels calls and email, and counts the label in the limit", () => {
    for (const log of ["Chiamata", "Call", "Email"]) {
      const result = readNoteForm(form({ contact: CONTACT, body: " Follow up ", log }));
      expect(result).toEqual({ ok: true, value: { contact: CONTACT, body: `[${log}] Follow up` } });
      if (result.ok)
        expect(loggedNote(result.value.body)).toEqual({
          kind: log === "Email" ? "email" : "call",
          text: "Follow up",
        });
      for (const body of ["   ", "a".repeat(10_000)]) {
        expect(readNoteForm(form({ contact: CONTACT, body, log }))).toEqual({
          ok: false,
          error: "note",
        });
      }
    }
    expect(readNoteForm(form({ contact: CONTACT, body: "Plain", log: "unknown" }))).toEqual({
      ok: true,
      value: { contact: CONTACT, body: "Plain" },
    });
    expect(loggedNote("[Draft] Text")).toEqual({ kind: "note", text: "[Draft] Text" });
  });

  it("preserves wall clock times from both languages for activity validation", () => {
    for (const input of ["08/05/2030 10:00", "2030-05-08 10:00", "2030-05-08T10:00"]) {
      expect(localActivityTime(input)).toBe("2030-05-08T10:00");
    }
    expect(localActivityTime("tomorrow")).toBe("tomorrow");
    expect(localActivityTime(null)).toBeNull();
  });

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
      view: "all",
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

  it("reads a saved view, and treats Mine as the contacts assigned to the person", () => {
    const mine = readContactFilters({ view: "mine" }, ME);
    expect(mine.values.view).toBe("mine");
    expect(mine.values.mine).toBe(true);
    expect(mine.filters).toEqual({ assigneeId: ME });
    expect(filtered(mine.values)).toBe(true);
    expect(listPath(mine.values)).toBe("/contacts?mine=1&view=mine");
    expect(readContactFilters({ view: "later" }, ME).values.view).toBe("all");
    expect(readContactFilters({ view: "mine" }, "").filters).toEqual({});
  });

  it("fills To call back and Customers from the ready status, unless a status was chosen", () => {
    const statuses = [
      { id: IN_CONTACT, readyKey: "in_contact" as const, parentId: null },
      { id: CONTACT, readyKey: "in_contact" as const, parentId: IN_CONTACT },
      { id: MILANO, readyKey: "customer" as const, parentId: null },
    ];
    const callback = applySavedView(readContactFilters({ view: "callback" }, ME).values, statuses);
    expect(callback.status).toBe(IN_CONTACT);
    const customers = applySavedView(
      readContactFilters({ view: "customers" }, ME).values,
      statuses,
    );
    expect(customers.status).toBe(MILANO);
    const chosen = applySavedView(
      readContactFilters({ view: "callback", status: MILANO }, ME).values,
      statuses,
    );
    expect(chosen.status).toBe(MILANO);
    expect(applySavedView(readContactFilters({ view: "callback" }, ME).values, []).status).toBe("");
    expect(viewPath(readContactFilters({ q: "anna", view: "mine" }, ME).values, "all")).toBe(
      "/contacts?q=anna",
    );
  });

  it("narrows to the contacts of one colleague, unless Mine is on", () => {
    const { filters, values } = readContactFilters({ person: CONTACT.toUpperCase() }, ME);
    expect(filters).toEqual({ assigneeId: CONTACT });
    expect(filtered(values)).toBe(true);
    expect(listPath(values)).toBe(`/contacts?person=${CONTACT}`);
    expect(contactListReturn(listPath(values))).toBe(listPath(values));
    expect(viewPath(values, "customers")).toBe(`/contacts?person=${CONTACT}&view=customers`);
    expect(viewPath(values, "mine")).toBe("/contacts?mine=1&view=mine");
    const mine = readContactFilters({ person: CONTACT, mine: "1" }, ME);
    expect(mine.filters).toEqual({ assigneeId: ME });
    expect(listPath(mine.values)).toBe("/contacts?mine=1");
    expect(readContactFilters({ person: "giulia" }, ME).filters).toEqual({});
  });

  it("offers the contacts of others to who may give them, and reads up to a hundred", () => {
    const bundle = { resource: "contact", operation: "update", fields: ["assignee"] } as const;
    expect(givesContacts([{ ...bundle, scope: "own" }])).toBe(false);
    expect(givesContacts([{ ...bundle, fields: ["status"], scope: "all" }])).toBe(false);
    expect(givesContacts([{ ...bundle, scope: "site" }])).toBe(true);
    const data = form({ from: ME, to: MILANO });
    expect(readGroupForm(data)).toBeUndefined();
    for (let i = 0; i < 100; i += 1)
      data.append("contact", `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(readGroupForm(data)?.contacts).toHaveLength(100);
    data.append("contact", CONTACT);
    expect(readGroupForm(data)).toBeUndefined();
    expect(readGroupForm(form({ from: ME, to: "luca", contact: CONTACT }))).toBeUndefined();
  });

  it("reads a confirmed bulk change of status, and offers no delete", () => {
    const data = new FormData();
    data.append("contact", CONTACT.toUpperCase());
    data.append("contact", CONTACT);
    data.append("contact", ME);
    data.set("status", IN_CONTACT.toUpperCase());
    data.set("confirm", "1");
    expect(readBulkStatusForm(data)).toEqual({
      ok: true,
      value: { contacts: [CONTACT, ME], status: IN_CONTACT },
    });
    expect(readBulkStatusForm(form({ contact: CONTACT, status: IN_CONTACT }))).toEqual({
      ok: false,
      error: "status",
    });
    expect(readBulkStatusForm(form({ confirm: "1", status: IN_CONTACT }))).toEqual({
      ok: false,
      error: "failed",
    });
    expect(bulkActionsFor({ status: true, assign: false })).toEqual({
      status: true,
      assign: false,
      delete: false,
    });
    expect(bulkActionsFor({ status: false, assign: true }).status).toBe(false);
    const many = new FormData();
    for (let i = 0; i < 200; i += 1) {
      many.append("contact", `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    }
    many.append("contact", "00000000-0000-4000-8000-000000000000");
    many.set("status", IN_CONTACT);
    many.set("confirm", "1");
    const held = readBulkStatusForm(many);
    expect(held.ok ? held.value.contacts.length : 0).toBe(200);
    many.append("contact", "00000000-0000-4000-8000-000000000201");
    expect(readBulkStatusForm(many)).toEqual({ ok: false, error: "failed" });
  });

  it("sends a bulk form back only to the contacts list", () => {
    expect(contactListReturn(`/contacts?q=anna&view=mine`)).toBe("/contacts?q=anna&view=mine");
    expect(contactListReturn("/contacts")).toBe("/contacts");
    expect(contactListReturn("https://example.test/contacts")).toBe("/contacts");
    expect(contactListReturn("//example.test/contacts")).toBe("/contacts");
    expect(contactListReturn("/contacts?next=https://example.test")).toBe("/contacts");
    expect(contactListReturn("/settings")).toBe("/contacts");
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
      limited: true,
    });
  });
});

describe("taking a contact over", () => {
  const en = translator("en");
  const ready = {
    state: "ready",
    id: CONTACT,
    from: ME,
    person: "Giulia",
    family: [{ id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", from: ME }],
  } as const;

  it("shows who loses it and how many relatives follow, and holds no id", () => {
    const answer = takeAnswer(en, ready);
    expect(answer).toMatchObject({
      text: "Giulia loses this contact at once. Giulia and the people responsible for the site receive a notice.",
      family: { label: "Linked relatives too (1)", closed: null },
    });
    expect(JSON.stringify(answer)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(takeAnswer(en, { ...ready, family: [] })).toMatchObject({ family: null });
    expect(takeAnswer(en, { ...ready, family: null })).toMatchObject({
      family: { closed: "The linked relatives cannot come along with this contact." },
    });
  });

  it("marks another person, another contact and another family, in any order", () => {
    const other = { id: ME, from: CONTACT };
    const marks = takeMarks(ready);
    expect(takeMarks({ ...ready, from: CONTACT }).contact).not.toBe(marks.contact);
    expect(takeMarks({ ...ready, id: ME }).contact).not.toBe(marks.contact);
    expect(takeMarks({ ...ready, family: [] }).family).not.toBe(marks.family);
    expect(takeMarks({ ...ready, family: [other, ...ready.family] })).toEqual(
      takeMarks({ ...ready, family: [...ready.family, other] }),
    );
  });

  it("says why nothing changed", () => {
    const refused = (answer: Parameters<typeof takeAnswer>[1]) =>
      (takeAnswer(en, answer) as { refused: string }).refused;
    expect(refused({ state: "passed", person: "Nora" })).toBe(
      "Meanwhile it passed to Nora. Nothing changed.",
    );
    expect(refused({ state: "spent" })).toContain("10 contacts in the last 24 hours");
    expect(refused({ state: "limited" })).toBe(en("contacts.duplicates.limited"));
    expect(refused({ state: "family" })).toBe(en("contacts.error.family"));
    expect(refused({ state: "stays" })).toBe(en("contacts.take.stays"));
    for (const answer of [null, { state: "denied" } as const])
      expect(refused(answer)).toBe("You cannot take this contact over. Nothing changed.");
  });
});

describe("the contacts of a colleague", () => {
  const en = translator("en");
  const people = { person: "Giulia", receiver: "Marco", people: [] };

  it("says what stops and which contacts stay, and asks to confirm the others", () => {
    const answer = groupOffer(
      en,
      {
        ...people,
        contacts: [
          { id: CONTACT, name: "Anna", stops: ["sequences", "quotes"], family: null },
          { id: MILANO, name: "Bruno", why: "passed", holder: null },
          { id: ME, name: null, why: "receiver" },
        ],
      },
      IN_CONTACT,
      5,
    );
    expect(answer).toEqual({
      heading: "Give to Marco",
      lines: [
        "Open quote links and signing requests close.",
        "The sequences on a line Marco does not use stop.",
        "Contacts that you can no longer give: 2",
      ],
      stayed: [
        "Bruno: meanwhile it passed to another person",
        "Not visible to you: Marco cannot receive it",
      ],
      to: IN_CONTACT,
    });
    const nothing = { ...people, contacts: [{ id: ME, name: "Anna", stops: [], family: null }] };
    expect(groupOffer(en, nothing, ME, 1).lines).toEqual(["Nothing stops."]);
    expect(groupOffer(en, { ...people, contacts: [] }, ME, 1)).toEqual({
      heading: "Give to Marco",
      lines: ["Contacts that you can no longer give: 1"],
      stayed: [],
    });
  });

  it("says what passed, and why the others stayed", () => {
    const why = ["passed", "receiver", "family", "stays", "denied", "failed"] as const;
    const answer = groupResult(en, {
      receiver: "Marco",
      passed: 3,
      stayed: why.map((reason) => ({ name: "Anna", why: reason, holder: "Luca" })),
      gone: 0,
    });
    expect(answer).toMatchObject({ heading: "Contacts given to Marco: 3", lines: [] });
    expect(answer.to).toBeUndefined();
    expect(answer.stayed[0]).toBe("Anna: meanwhile it passed to Luca");
    expect(new Set(answer.stayed).size).toBe(why.length);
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

  it("reads who gives, who receives and the relatives, or nothing", () => {
    const entries = { from: ME, to: MILANO };
    expect(readHandoverForm(form(entries))).toEqual({ ...entries, reason: "given", family: [] });
    const member = `${CONTACT}:${ME}`;
    const read = (family: string) => readHandoverForm(form({ ...entries, family }))?.family;
    expect(read(member)).toEqual([{ id: CONTACT, from: ME }]);
    expect(read(`${member},${MILANO}:${ME}`)).toEqual([
      { id: CONTACT, from: ME },
      { id: MILANO, from: ME },
    ]);
    expect(read(`${member},`)).toBeUndefined();
    expect(read(`${member},${CONTACT}`)).toBeUndefined();
    expect(read(Array(11).fill(member).join(","))).toBeUndefined();
    expect(readHandoverForm(form({ from: ME }))).toBeUndefined();
  });

  it("answers with keys the page knows", () => {
    expect(CONTACT_DONE).toContain("merged");
    expect(CONTACT_DONE).toContain("unmerged");
    expect(CONTACT_ERRORS).toContain("merge");
  });
});
