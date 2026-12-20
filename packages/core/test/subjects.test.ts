// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { recordPolicy, restrictedText } from "../src/index.ts";
import { bellEntry } from "../src/notifications.ts";

it("requires a nonempty distinct set including the anchor", () => {
  const a = randomUUID(),
    b = randomUUID();
  expect(recordPolicy({ subjects: [b, a] }, a)).toEqual({
    subjects: [a, b].sort(),
    origin: "unknown",
    label: "unknown",
  });
  for (const subjects of [
    [],
    [b],
    [a, a.toUpperCase()],
    [a, "bad"],
    Array.from({ length: 65 }, () => randomUUID()),
  ]) {
    expect(() => recordPolicy({ subjects }, a)).toThrow();
  }
});

it("requires both a known source and a positive ordinary label", () => {
  const subjects = [randomUUID()];
  for (const origin of [
    "note",
    "activity",
    "chat",
    "email",
    "whatsapp",
    "transcript",
    "memory",
    "record",
    "plugin",
  ]) {
    expect(restrictedText({ subjects, origin, label: "operational" })).toBe(false);
    expect(restrictedText({ subjects, origin })).toBe(true);
    expect(restrictedText({ subjects, origin, label: "restricted" })).toBe(true);
  }
  for (const origin of ["health", "unknown", "unverified"]) {
    expect(restrictedText({ subjects, origin, label: "operational" })).toBe(true);
  }
});

it("removes customer fields even on a rolling upgrade", () => {
  const safe = {
    kind: "task_assigned" as const,
    id: randomUUID(),
    actorName: "Operator",
    read: false,
    createdAt: "2030-01-01",
  };
  expect(
    bellEntry({
      ...safe,
      ...{
        body: "Sensitive",
        title: "Sensitive",
        contactName: "Sensitive",
        contactId: randomUUID(),
      },
    }),
  ).toEqual(safe);
});
