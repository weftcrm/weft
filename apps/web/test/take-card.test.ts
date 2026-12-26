// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { ActionDeniedError, ActionFailedError, takeMarks } from "@weft/core";
import { afterEach, expect, it, vi } from "vitest";
import * as contacts from "../../../packages/core/src/contacts.ts";
import * as actions from "../../../packages/core/src/core-actions.ts";
import { takeCardAction } from "../app/contacts/actions";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => {},
  requirePerson: async () => ({}),
}));
vi.mock("../lib/log", () => ({ logEvent: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
});

const action = "core.contact.taken@1";
it.each([
  ["disk_full", new ActionDeniedError(action, "disk")],
  ["disk_stale", new ActionDeniedError(action, "disk_stale")],
  ["failed", new ActionFailedError(action, randomUUID(), "failed", new Error("unavailable"))],
  [
    "take_stays",
    new ActionFailedError(
      action,
      randomUUID(),
      "failed",
      Object.assign(new Error("blocked"), { code: "55006", constraint: "stays" }),
    ),
  ],
] as const)("returns to the card with %s when taking fails", async (reason, error) => {
  const id = randomUUID(),
    from = randomUUID();
  const form = new FormData();
  form.set("contact", id);
  form.set("takeContact", takeMarks({ id, from, family: null }).contact);
  vi.spyOn(contacts, "asViewer").mockResolvedValueOnce(from);
  vi.spyOn(contacts, "canReadContact").mockResolvedValue(true);
  vi.spyOn(actions, "performAction").mockRejectedValueOnce(error);
  await expect(takeCardAction(form)).rejects.toThrow(
    `/contacts/${id}?handover=${reason}#contact-channels`,
  );
});
