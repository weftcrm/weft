// SPDX-License-Identifier: AGPL-3.0-only
// The forms of the contact statuses (S15), read and checked without a
// database, and the names a status shows with. Only fictional data of
// "Bottega Esempio" appears.
import type { ContactStatus } from "@weft/core";
import { describe, expect, it } from "vitest";
import { translator } from "../i18n/translate";
import {
  badgeClass,
  readNewStatusForm,
  readStatusEditForm,
  readStatusForm,
  readStatusMoveForm,
  STATUS_ERRORS,
  statusesAnswer,
  statusName,
  statusOptions,
} from "../lib/contact-statuses";

const CONTACT = "0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f";
const IN_CONTACT = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const LOST = "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f";

const STATUSES: readonly ContactStatus[] = [
  {
    id: IN_CONTACT,
    parentId: null,
    type: "open",
    readyKey: "in_contact",
    label: null,
    colour: "teal",
    position: 1,
  },
  {
    id: LOST,
    parentId: null,
    type: "lost",
    readyKey: "lost",
    label: "Non interessato",
    colour: "gray",
    position: 2,
  },
  {
    id: "4d5e6f7a-8b9c-4d0e-8f2a-3b4c5d6e7f8a",
    parentId: LOST,
    type: "lost",
    readyKey: null,
    label: "Troppo caro",
    colour: "red",
    position: 1,
  },
];

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

describe("contact status names", () => {
  it("are the company's own label, or the translated name of a ready status", () => {
    expect(statusName(translator("it"), STATUSES[0] as ContactStatus)).toBe("In contatto");
    expect(statusName(translator("en"), STATUSES[0] as ContactStatus)).toBe("In contact");
    expect(statusName(translator("it"), STATUSES[1] as ContactStatus)).toBe("Non interessato");
  });

  it("list a sub-status after its parent, marked as one, and draw a badge in the status's colour", () => {
    expect(statusOptions(translator("it"), STATUSES)).toEqual([
      { value: IN_CONTACT, label: "In contatto" },
      { value: LOST, label: "Non interessato" },
      { value: STATUSES[2]?.id, label: "– Troppo caro" },
    ]);
    expect(badgeClass("teal")).toBe("badge badge--teal");
    // A key of the palette before S24b, while migration 0030 moves the rows.
    expect(badgeClass("grey")).toBe("badge badge--gray");
    expect(badgeClass("orange")).toBe("badge badge--amber");
    expect(badgeClass("not-a-hue")).toBe("badge badge--gray");
  });
});

describe("status form of a contact", () => {
  it("names the contact and the status in lowercase", () => {
    expect(
      readStatusForm(form({ contact: CONTACT.toUpperCase(), status: IN_CONTACT.toUpperCase() })),
    ).toEqual({ ok: true, value: { contact: CONTACT, status: IN_CONTACT } });
  });

  it("is refused when it names no status, or no contact", () => {
    expect(readStatusForm(form({ contact: CONTACT, status: "In contatto" }))).toEqual({
      ok: false,
      error: "status",
    });
    expect(readStatusForm(form({ status: IN_CONTACT }))).toEqual({ ok: false, error: "failed" });
  });
});

describe("status forms of Settings", () => {
  it("read a new status of the first level with its type, or a sub-status under its parent", () => {
    expect(
      readNewStatusForm(
        form({ parent: "", type: "open", label: "  Da  richiamare ", colour: "amber" }),
      ),
    ).toEqual({ ok: true, value: { type: "open", label: "Da richiamare", colour: "amber" } });
    expect(
      readNewStatusForm(
        form({ parent: LOST.toUpperCase(), type: "open", label: "Sparito", colour: "gray" }),
      ),
    ).toEqual({ ok: true, value: { parentId: LOST, label: "Sparito", colour: "gray" } });
    // The keys of the palette before S24b are no longer offered, nor taken.
    for (const colour of ["grey", "orange"]) {
      expect(
        readNewStatusForm(form({ parent: "", type: "open", label: "Vecchio", colour })),
      ).toEqual({ ok: false, error: "colour" });
    }
  });

  it("refuse a new status with the first problem only", () => {
    const refused = (entries: Record<string, string>) => {
      const read = readNewStatusForm(
        form({ parent: "", type: "open", label: "Nuovo", colour: "red", ...entries }),
      );
      return read.ok ? undefined : read.error;
    };
    expect(refused({ label: " \u0007 " })).toBe("label");
    expect(refused({ label: "🪑".repeat(61) })).toBe("label");
    expect(refused({ colour: "pink" })).toBe("colour");
    expect(refused({ type: "won" })).toBe("type");
    expect(refused({ parent: "lost" })).toBe("parent");
    expect(refused({ label: "🪑".repeat(60) })).toBeUndefined();
  });

  it("read a change of a status, an empty name included, and a move up or down", () => {
    expect(readStatusEditForm(form({ status: IN_CONTACT, label: "", colour: "blue" }))).toEqual({
      ok: true,
      value: { status: IN_CONTACT, label: "", colour: "blue" },
    });
    expect(readStatusEditForm(form({ status: "x", label: "", colour: "blue" }))).toEqual({
      ok: false,
      error: "status",
    });
    expect(readStatusEditForm(form({ status: IN_CONTACT, label: "", colour: "pink" }))).toEqual({
      ok: false,
      error: "colour",
    });
    expect(readStatusMoveForm(form({ status: LOST, direction: "up" }))).toEqual({
      ok: true,
      value: { status: LOST, direction: "up" },
    });
    expect(readStatusMoveForm(form({ status: LOST, direction: "left" }))).toEqual({
      ok: false,
      error: "direction",
    });
  });

  it("answer at the section of the statuses, with a reason the page knows", () => {
    expect(statusesAnswer({ done: "moved" })).toBe("/settings?statuses=moved#statuses");
    expect(statusesAnswer({ error: "denied" })).toBe("/settings?statuses=denied#statuses");
    for (const error of STATUS_ERRORS) {
      expect(translator("en")(`settings.statuses.error.${error}`)).not.toContain("settings.");
    }
  });
});
