// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from "vitest";
import { POST as actions } from "../app/plugins/[pluginId]/actions/route";
import { POST as flow } from "../app/plugins/[pluginId]/flow/route";
import { POST as sales } from "../app/vendite/action/route";

const mocks = vi.hoisted(() => ({ person: vi.fn(), sales: vi.fn() }));
vi.mock("../app/vendite/run", () => ({ runVendite: mocks.sales }));
vi.mock("../lib/visitor", () => ({
  ForbiddenError: class ForbiddenError extends Error {},
  requirePerson: mocks.person,
}));
vi.mock("../lib/access", () => ({ sameOrigin: () => true }));
vi.mock("../lib/auth", () => ({
  AuthConfigError: class AuthConfigError extends Error {},
  authSettings: () => ({ baseURL: "https://example.test" }),
}));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({
  businessPool: () => "business",
  pluginHostPool: () => "jobs",
}));

beforeEach(() => {
  mocks.person.mockReset().mockResolvedValue({ kind: "user", id: "person" });
});

it.each([
  ["actions", actions],
  ["flow", flow],
] as const)(
  "accepts only a body that says it is JSON in %s, before it asks who the person is",
  async (name, route) => {
    const post = async (type: string) => {
      const request = new Request(`https://example.test/plugins/com.example.panels/${name}`, {
        method: "POST",
        headers: { "content-type": type },
        body: "{",
      });
      const response = await route(request, {
        params: Promise.resolve({ pluginId: "com.example.panels" }),
      });
      return { request, response };
    };
    for (const type of [
      "text/plain",
      "text/plain; charset=application/json",
      "application/x-www-form-urlencoded",
      "",
    ]) {
      const { request, response } = await post(type);
      expect([type, response.status]).toEqual([type, 415]);
      expect(await response.json()).toEqual({ status: "invalid" });
      expect(request.bodyUsed).toBe(false);
    }
    expect(mocks.person).not.toHaveBeenCalled();
    // The route reads this one, and finds that it is not complete.
    for (const type of ["application/json; charset=utf-8", "Application/JSON"])
      expect((await post(type)).response.status).toBe(400);
  },
);

it("accepts only a body that says it is JSON in the action of the Sales plugin", async () => {
  mocks.sales.mockReset().mockResolvedValue("listed");
  const post = async (headers: HeadersInit, body: BodyInit = '{"operation":"x"}') => {
    const url = "https://example.test/vendite/action";
    const response = await sales(new Request(url, { method: "POST", headers, body }));
    return [response.status, await response.json()];
  };
  for (const type of ["text/plain", "application/x-www-form-urlencoded", ""])
    expect(await post({ "content-type": type })).toEqual([415, { code: "invalid" }]);
  expect(await post({}, new Uint8Array())).toEqual([415, { code: "invalid" }]);
  expect(mocks.sales).not.toHaveBeenCalled();
  expect(await post({ "content-type": "application/json" })).toEqual([200, { code: "listed" }]);
  expect(mocks.sales).toHaveBeenCalledExactlyOnceWith("x");
});
