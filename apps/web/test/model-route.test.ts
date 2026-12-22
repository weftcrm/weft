// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { POST } from "../app/files/model/route";

const fixture = vi.hoisted(() => ({
  content: { blocks: [{ component: "model", format: "obj" }] },
  verify: vi.fn(),
  open: vi.fn(),
}));
vi.mock("@weft/core", () => ({
  canReadContact: async () => true,
  isModelFormat: (value: string) => value === "obj",
  pluginSlotCards: async () => [
    { plugin_id: "example.mesh", publisher: "example", declaration: { content: fixture.content } },
  ],
  loadOfficialPlugin: async () => undefined,
  loadPrivatePlugin: fixture.verify,
  listContactPrivateAssets: async () => [
    { id: "00000000-0000-4000-8000-000000000001", displayName: "shape.obj" },
  ],
  openPrivateModelAsset: fixture.open,
  ModelInputError: class extends Error {},
}));
vi.mock("../lib/access", () => ({ sameOrigin: () => true }));
vi.mock("../lib/auth", () => ({ authSettings: () => ({ baseURL: "https://crm.example" }) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "example" }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}), pluginHostPool: () => ({}) }));
vi.mock("../lib/files", () => ({ fileEdgeError: () => undefined, rejectFileMethod: vi.fn() }));
vi.mock("../lib/log", () => ({ logEvent: vi.fn() }));
vi.mock("../lib/visitor", () => ({ requirePerson: async () => ({}) }));

it("opens a model only for a verified plugin with the stored view", async () => {
  const body = JSON.stringify({
    pluginId: "example.mesh",
    contactId: randomUUID(),
    assetId: "00000000-0000-4000-8000-000000000001",
    format: "obj",
  });
  const post = () =>
    POST(
      new Request("https://crm.example/files/model", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }) as NextRequest,
    );
  const verified = (content: unknown) => ({
    answer: "verified",
    manifest: { ui: [{ slot: "contact.detail.tab", content }] },
  });
  fixture.open.mockResolvedValue({ model: {}, displayName: "shape.obj", byteSize: 100 });
  fixture.verify
    .mockResolvedValueOnce(verified(structuredClone(fixture.content)))
    .mockResolvedValueOnce({ answer: "integrity_mismatch" })
    .mockResolvedValueOnce(verified({ blocks: [] }));
  expect((await post()).status).toBe(200);
  expect((await post()).status).toBe(404);
  expect((await post()).status).toBe(404);
  expect(fixture.open).toHaveBeenCalledTimes(1);
});
