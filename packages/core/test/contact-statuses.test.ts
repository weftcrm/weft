// SPDX-License-Identifier: AGPL-3.0-only
// The values of a contact status (slice S15), checked before a call reaches
// the database, with the same shapes the database checks again (migration
// 0016): the fixed types, the colours, the ready statuses, the label counted
// in characters as the database counts them, the id derived from a seed and
// where a new status may go. Only fictional data of "Bottega Esempio" appears.
import { describe, expect, it } from "vitest";
import {
  CONTACT_STATUS_COLOURS,
  CONTACT_STATUS_DIRECTIONS,
  CONTACT_STATUS_LIMITS,
  CONTACT_STATUS_TYPES,
  type ContactStatus,
  ContactStatusInputError,
  contactStatusIdFromSeed,
  isContactStatusColour,
  isContactStatusDirection,
  isContactStatusType,
  READY_CONTACT_STATUSES,
  statusCreation,
  statusHue,
  statusLabel,
} from "../src/index.ts";

const READY: readonly ContactStatus[] = [
  {
    id: "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4e01",
    parentId: null,
    type: "open",
    readyKey: "new",
    label: null,
    colour: "blue",
    position: 1,
  },
  {
    id: "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4e02",
    parentId: null,
    type: "open",
    readyKey: "in_contact",
    label: null,
    colour: "teal",
    position: 2,
  },
  {
    id: "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4e03",
    parentId: null,
    type: "customer",
    readyKey: "customer",
    label: null,
    colour: "green",
    position: 3,
  },
  {
    id: "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4e04",
    parentId: null,
    type: "lost",
    readyKey: "lost",
    label: null,
    colour: "gray",
    position: 4,
  },
  {
    id: "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4e05",
    parentId: "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4e04",
    type: "lost",
    readyKey: null,
    label: "Troppo caro",
    colour: "red",
    position: 1,
  },
];

const LOST = READY[3]?.id as string;
const TOO_EXPENSIVE = READY[4]?.id as string;

function problemOf(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    if (error instanceof ContactStatusInputError) return error.problem;
    throw error;
  }
}

describe("contact status values", () => {
  it("have three fixed types, a palette of colours, four ready statuses and two directions", () => {
    expect(CONTACT_STATUS_TYPES).toEqual(["open", "customer", "lost"]);
    expect(CONTACT_STATUS_COLOURS).toEqual([
      "gray",
      "blue",
      "indigo",
      "violet",
      "teal",
      "green",
      "amber",
      "red",
    ]);
    expect(isContactStatusColour("grey")).toBe(false);
    expect(statusHue("grey")).toBe("gray");
    expect(statusHue("orange")).toBe("amber");
    expect(statusHue("teal")).toBe("teal");
    expect(statusHue("pink")).toBeNull();
    expect(READY_CONTACT_STATUSES).toEqual(["new", "in_contact", "customer", "lost"]);
    expect(CONTACT_STATUS_DIRECTIONS).toEqual(["up", "down"]);
    expect(isContactStatusType("customer")).toBe(true);
    expect(isContactStatusType("won")).toBe(false);
    expect(isContactStatusColour("teal")).toBe(true);
    expect(isContactStatusColour("#00ff00")).toBe(false);
    expect(isContactStatusDirection("down")).toBe(true);
    expect(isContactStatusDirection("sideways")).toBe(false);
  });

  it("keep a label on one line: control characters become spaces, runs of white space one space, the ends trimmed", () => {
    expect(statusLabel("  In\tcontatto \n")).toBe("In contatto");
    expect(statusLabel("Con\u0007campanello")).toBe("Con campanello");
    expect(statusLabel("\u0085")).toBe("");
    expect(statusLabel(42)).toBe("");
  });

  it("count a label in characters as the database does: an emoji is one", () => {
    const longest = "🪑".repeat(CONTACT_STATUS_LIMITS.label);
    expect(statusLabel(longest)).toBe(longest);
    expect(problemOf(() => statusLabel(`${longest}x`))).toBe("label");
  });

  it("derive the id of a new status from its seed, as the database does, and only from a uuid", () => {
    const seed = "6f1e2d3c-4b5a-4968-8776-655443322110";
    const id = contactStatusIdFromSeed(seed);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(contactStatusIdFromSeed(seed.toUpperCase())).toBe(id);
    expect(contactStatusIdFromSeed("6f1e2d3c-4b5a-4968-8776-655443322111")).not.toBe(id);
    expect(() => contactStatusIdFromSeed("not a seed")).toThrow(TypeError);
  });
});

describe("a new contact status", () => {
  it("of the first level has its own type, a label and a colour of the palette", () => {
    const creation = statusCreation(
      { type: "open", label: " Richiamare ", colour: "amber" },
      READY,
    );
    expect(creation).toMatchObject({
      type: "open",
      parentId: null,
      label: "Richiamare",
      colour: "amber",
    });
    expect(creation.seed).toMatch(/^[0-9a-f-]{36}$/);
    expect(problemOf(() => statusCreation({ label: "Senza tipo", colour: "red" }, READY))).toBe(
      "type",
    );
    expect(
      problemOf(() =>
        statusCreation({ type: "won" as "open", label: "Vinto", colour: "red" }, READY),
      ),
    ).toBe("type");
    expect(
      problemOf(() =>
        statusCreation({ type: "open", label: "Rosa", colour: "pink" as "red" }, READY),
      ),
    ).toBe("colour");
    expect(
      problemOf(() => statusCreation({ type: "open", label: " \t ", colour: "red" }, READY)),
    ).toBe("label");
  });

  it("under a status of the first level takes the type of its parent, and no other", () => {
    const creation = statusCreation({ parentId: LOST, label: "Sparito", colour: "gray" }, READY);
    expect(creation).toMatchObject({ type: null, parentId: LOST, label: "Sparito" });
    expect(
      statusCreation({ parentId: LOST, type: "lost", label: "Sparito", colour: "gray" }, READY),
    ).toMatchObject({ parentId: LOST });
    expect(
      problemOf(() =>
        statusCreation({ parentId: LOST, type: "open", label: "Sparito", colour: "gray" }, READY),
      ),
    ).toBe("type");
  });

  it("goes only under a status of the company of the first level", () => {
    for (const parentId of [
      TOO_EXPENSIVE,
      "0b8a3f4e-5d6c-4b7a-8e9f-0a1b2c3d4eff",
      "not a status",
    ]) {
      expect(
        problemOf(() => statusCreation({ parentId, label: "Più giù", colour: "red" }, READY)),
        parentId,
      ).toBe("parent");
    }
  });
});
