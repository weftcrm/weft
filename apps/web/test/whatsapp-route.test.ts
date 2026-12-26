// SPDX-License-Identifier: AGPL-3.0-only
// The address that takes the trace of WhatsApp: who may call it, and that no number passes there.
import { beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  person: vi.fn(),
  record: vi.fn(),
  log: vi.fn(),
  Forbidden: class extends Error {},
}));
vi.mock("../lib/visitor", () => ({ requirePerson: core.person, ForbiddenError: core.Forbidden }));
vi.mock("../lib/auth", () => ({ authSettings: () => ({ baseURL: "https://crm.example.test" }) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => "pool" }));
vi.mock("../lib/log", () => ({ logEvent: core.log }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  recordWhatsappOpened: core.record,
}));

import { ActionDeniedError } from "@weft/core";
import { POST } from "../app/contacts/[id]/whatsapp/route";

const contact = "00000000-0000-4000-8000-000000000002";
const ask = async (id = contact, origin = "https://crm.example.test") => {
  const response = await POST(
    new Request(`https://crm.example.test/contacts/${contact}/whatsapp`, {
      method: "POST",
      headers: { origin },
    }),
    { params: Promise.resolve({ id }) },
  );
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.text()).toBe("");
  return response.status;
};

beforeEach(() => {
  vi.resetAllMocks();
  core.person.mockResolvedValue({ id: "person" });
});

it("leaves the trace of the person of the session on that contact", async () => {
  expect(await ask()).toBe(204);
  expect(core.record.mock.calls).toEqual([["pool", "company", { id: "person" }, contact]]);
});

it("refuses another website, a visitor without a session, a wrong address and a denied call", async () => {
  expect(await ask(contact, "https://other.example.test")).toBe(403);
  expect(await ask("not-a-contact")).toBe(404);
  core.person.mockRejectedValueOnce(new core.Forbidden());
  expect(await ask()).toBe(403);
  expect(core.record).not.toHaveBeenCalled();
  core.record.mockRejectedValueOnce(
    new ActionDeniedError("core.contact.whatsapp_opened@1", "database"),
  );
  expect(await ask()).toBe(403);
  expect(core.log).not.toHaveBeenCalled();
  core.record.mockRejectedValueOnce(new Error("no database"));
  expect(await ask()).toBe(503);
  expect(core.log).toHaveBeenCalledTimes(1);
});
