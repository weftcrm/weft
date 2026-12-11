// SPDX-License-Identifier: AGPL-3.0-only
// The notifications pages without a database (slice S24): the preferences
// form, the bell's count and the addresses.
import { NotificationInputError } from "@weft/core";
import { describe, expect, it } from "vitest";
import { bellCount, notificationPath, readPreferenceForm } from "../lib/notifications";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

describe("notifications pages", () => {
  it("read a ticked box as on and a missing one as off", () => {
    expect(
      readPreferenceForm(form({ kind: "task_assigned", inApp: "on", email: "on", locale: "it" })),
    ).toEqual({ kind: "task_assigned", inApp: true, email: true, locale: "it" });
    expect(readPreferenceForm(form({ kind: "task_assigned", locale: "en" }))).toEqual({
      kind: "task_assigned",
      inApp: false,
      email: false,
      locale: "en",
    });
  });

  it("refuse a choice Weft does not know, and a box sent with another value", () => {
    for (const fields of [
      { kind: "contact_created", locale: "en" },
      { kind: "task_assigned" },
      { kind: "task_assigned", locale: "fr" },
      { kind: "task_assigned", locale: "en", email: "true" },
      { kind: "task_assigned", locale: "en", inApp: "" },
      { locale: "en" },
    ]) {
      expect(() => readPreferenceForm(form(fields)), JSON.stringify(fields)).toThrow(
        NotificationInputError,
      );
    }
  });

  it("show the bell's count up to 99, then 99+", () => {
    expect([0, 1, 99, 100, 200].map(bellCount)).toEqual(["0", "1", "99", "99+", "99+"]);
  });

  it("open a notification at its own address", () => {
    const id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    expect(notificationPath(id)).toBe(`/notifications/${id}`);
    expect(notificationPath("../x")).toBe("/notifications/..%2Fx");
  });
});
