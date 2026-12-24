// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from "vitest";
import { POST as actions } from "../app/plugins/[pluginId]/actions/route";
import { POST as flow } from "../app/plugins/[pluginId]/flow/route";

const mocks = vi.hoisted(() => ({ person: vi.fn() }));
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
