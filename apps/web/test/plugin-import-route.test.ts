// SPDX-License-Identifier: AGPL-3.0-only
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  may: vi.fn(),
  run: vi.fn(),
  origin: vi.fn(),
  log: vi.fn(),
}));
vi.mock("@weft/core", () => ({ mayImportSettings: mocks.may, importPluginSettings: mocks.run }));
vi.mock("../lib/visitor", () => ({
  ForbiddenError: class ForbiddenError extends Error {},
  refuseRestricted: async () => undefined,
  requirePerson: async () => ({ id: "person" }),
}));
vi.mock("../lib/access", () => ({ sameOrigin: mocks.origin }));
vi.mock("../lib/auth", () => ({ authSettings: () => ({ baseURL: "http://localhost:3000" }) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}), pluginHostPool: () => ({}) }));
vi.mock("../lib/log", () => ({ logEvent: mocks.log }));

import { POST } from "../app/settings/plugins/import/route";

const FORM = "multipart/form-data; boundary=----weft";
/** A request whose body has this many KiB, and how many of them the route read. */
function request(size: number, type = FORM) {
  const sent = { size: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent.size === size) return controller.close();
        sent.size++;
        controller.enqueue(new Uint8Array(1024));
      },
    },
    { highWaterMark: 0 },
  );
  const init = { method: "POST", headers: { "content-type": type }, body, duplex: "half" };
  return { sent, request: new NextRequest("http://localhost:3000/", init as never) };
}
const said = async (response: Response) => [response.status, await response.text()];

beforeEach(() => {
  mocks.may.mockReset().mockResolvedValue(true);
  mocks.run.mockReset();
  mocks.origin.mockReset().mockReturnValue(true);
});

it("refuses anybody but the owner, and another site, before it reads the body", async () => {
  mocks.may.mockResolvedValue(false);
  for (const type of [FORM, "text/plain"]) {
    const refused = request(64, type);
    expect(await said(await POST(refused.request))).toEqual([403, ""]);
    expect(refused.sent.size).toBe(0);
  }
  mocks.may.mockResolvedValue(true);
  mocks.origin.mockReturnValue(false);
  const foreign = request(1);
  expect(await said(await POST(foreign.request))).toEqual([403, ""]);
  expect(foreign.sent.size).toBe(0);
});

it("stops reading a body that is too large", async () => {
  const large = request(1000);
  expect(await said(await POST(large.request))).toEqual([413, '{"status":"file_too_large"}']);
  expect(large.sent.size).toBeLessThanOrEqual(25);
  expect(mocks.run).not.toHaveBeenCalled();
});

it("refuses a body that is not the form, and gives an owner who lost the right one answer", async () => {
  for (const type of [FORM, "text/plain"])
    expect(await said(await POST(request(1, type).request))).toEqual([
      400,
      '{"status":"file_invalid"}',
    ]);
  const form = new FormData();
  form.set("plugin", "com.example.workshop");
  form.set("kind", "rates");
  form.set("file", new File(["{}"], "rates.json"));
  const init = { method: "POST", body: form };
  mocks.run.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("private"));
  expect(await said(await POST(new NextRequest("http://localhost:3000/", init)))).toEqual([
    403,
    "",
  ]);
  const failed = await POST(new NextRequest("http://localhost:3000/", init));
  expect(await said(failed)).toEqual([500, '{"status":"unavailable"}']);
});
