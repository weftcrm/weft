// SPDX-License-Identifier: AGPL-3.0-only
import { MAX_PRIVATE_PACKAGE_BYTES } from "@weft/core";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
}));

vi.mock("@weft/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@weft/core")>();
  return {
    ...actual,
    listPlugins: mocks.listPlugins,
  };
});

vi.mock("../lib/visitor", () => ({
  ForbiddenError: class ForbiddenError extends Error {},
  refuseRestricted: vi.fn(async () => undefined),
  requirePerson: vi.fn(async () => ({
    id: "00000000-0000-4000-8000-000000000001",
    credential: { kind: "session", session: "test-session" },
  })),
}));

vi.mock("../lib/access", () => ({
  sameOrigin: vi.fn(() => true),
}));

vi.mock("../lib/auth", () => ({
  authSettings: vi.fn(() => ({ baseURL: "http://localhost:3000" })),
}));

vi.mock("../lib/company", () => ({
  instanceCompanyId: vi.fn(() => "00000000-0000-4000-8000-000000000002"),
}));

vi.mock("../lib/database", () => ({
  businessPool: vi.fn(() => ({})),
}));

import { POST } from "../app/settings/plugins/private/route";

afterEach(() => {
  mocks.listPlugins.mockReset();
});

describe("private plugin upload route", () => {
  it("rejects non-managers before reading body and bounds chunked uploads", async () => {
    // 1. Non-manager is rejected with 403 before a single byte of the body stream is pulled.
    mocks.listPlugins.mockResolvedValueOnce(null);
    let nonManagerPulled = false;
    const untouchedStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          nonManagerPulled = true;
          controller.enqueue(new Uint8Array(1024));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const deniedReq = new NextRequest("http://localhost:3000/settings/plugins/private", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=----weft",
        origin: "http://localhost:3000",
      },
      body: untouchedStream,
      duplex: "half",
    } as never);
    const deniedRes = await POST(deniedReq);
    expect(deniedRes.status).toBe(403);
    expect(deniedReq.bodyUsed).toBe(false);
    expect(nonManagerPulled).toBe(false);

    // 2. Chunked upload without content-length exceeding MAX_PRIVATE_PACKAGE_BYTES + 64 KiB returns 413.
    mocks.listPlugins.mockResolvedValueOnce([]);
    const maxAllowed = MAX_PRIVATE_PACKAGE_BYTES + 64 * 1024;
    const chunkSize = 256 * 1024;
    let bytesSent = 0;
    let cancelled = false;
    const oversizedChunked = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (bytesSent > maxAllowed + chunkSize * 8) {
            controller.close();
            return;
          }
          bytesSent += chunkSize;
          controller.enqueue(new Uint8Array(chunkSize));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const chunkedReq = new NextRequest("http://localhost:3000/settings/plugins/private", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=----weft",
        origin: "http://localhost:3000",
      },
      body: oversizedChunked,
      duplex: "half",
    } as never);
    expect(chunkedReq.headers.get("content-length")).toBeNull();
    const chunkedRes = await POST(chunkedReq);
    expect(chunkedRes.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(bytesSent).toBeLessThanOrEqual(maxAllowed + chunkSize);
  });
});
