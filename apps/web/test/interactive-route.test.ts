// SPDX-License-Identifier: AGPL-3.0-only
import type { InteractiveAnswer, InteractiveRefusal } from "@weft/core";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "../app/plugins/[pluginId]/interactive/route";
import { companyFont } from "../lib/company-font";
import { ForbiddenError } from "../lib/visitor";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  origin: vi.fn(),
  person: vi.fn(),
  business: vi.fn(),
  jobs: vi.fn(),
  company: vi.fn(),
}));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  runInteractiveOperation: mocks.run,
}));
vi.mock("../lib/visitor", () => ({
  ForbiddenError: class ForbiddenError extends Error {},
  requirePerson: mocks.person,
}));
vi.mock("../lib/access", () => ({ sameOrigin: mocks.origin }));
vi.mock("../lib/auth", () => ({ authSettings: () => ({ baseURL: "https://example.test" }) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: mocks.company }));
vi.mock("../lib/database", () => ({
  businessPool: mocks.business,
  pluginHostPool: mocks.jobs,
}));

const person = { kind: "user", id: "person", credential: { kind: "web", session: "session" } };
const body = {
  contactId: "contact",
  operation: "panels.save@1",
  input: { note: "secret-input" },
  key: "key",
};
const post = (value: unknown, init: RequestInit = {}) => {
  const request = new Request("https://example.test/plugins/com.example.panels/interactive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof value === "string" ? value : JSON.stringify(value),
    ...init,
  });
  const params = Promise.resolve({ pluginId: "com.example.panels" });
  return { request, answer: POST(request, { params }) };
};

beforeEach(() => {
  mocks.run.mockReset().mockResolvedValue({ status: "ok", output: { total: 1 } });
  mocks.origin.mockReset().mockReturnValue(true);
  mocks.person.mockReset().mockResolvedValue(person);
  mocks.business.mockReset().mockReturnValue("business");
  mocks.jobs.mockReset().mockReturnValue("jobs");
  mocks.company.mockReset().mockReturnValue("company");
});

it("passes one call of the signed-in person to the host and stores no answer in a cache", async () => {
  const { request, answer } = post(body);
  const response = await answer;
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ status: "ok", output: { total: 1 } });
  expect(mocks.run).toHaveBeenCalledExactlyOnceWith(
    "business",
    "jobs",
    "company",
    person,
    { ...body, pluginId: "com.example.panels", signal: request.signal },
    { font: companyFont },
  );
});

it("passes the screen that asks, and only in its own closed form", async () => {
  const screen = { id: "guide", packageDigest: "a".repeat(64) };
  expect((await post({ ...body, screen }).answer).status).toBe(200);
  expect(mocks.run.mock.calls[0]?.[4]).toMatchObject({ screen });
  const two = { ...screen, otherId: "b" };
  expect((await post({ ...body, screen: two }).answer).status).toBe(200);
  expect(mocks.run.mock.calls[1]?.[4]).toMatchObject({ screen: two });
  mocks.run.mockClear();
  for (const other of [
    null,
    "guide",
    [screen],
    { id: "guide" },
    { ...screen, more: 1 },
    { ...screen, otherId: 1 },
  ]) {
    const response = await post({ ...body, screen: other }).answer;
    expect(response.status).toBe(400);
  }
  expect(mocks.run).not.toHaveBeenCalled();
});

it("refuses another origin and a missing session before it reads the body", async () => {
  mocks.origin.mockReturnValueOnce(false);
  const foreign = post(body);
  expect((await foreign.answer).status).toBe(403);
  expect(foreign.request.bodyUsed).toBe(false);
  mocks.person.mockRejectedValueOnce(new ForbiddenError());
  const anonymous = post(body);
  expect((await anonymous.answer).status).toBe(403);
  expect(anonymous.request.bodyUsed).toBe(false);
  expect(mocks.run).not.toHaveBeenCalled();
});

it("accepts only a body that says it is JSON, before it asks who the person is", async () => {
  for (const type of [
    "text/plain",
    "text/plain; charset=application/json",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "application/json-seq",
    "",
  ]) {
    const { request, answer } = post(body, { headers: { "content-type": type } });
    const response = await answer;
    expect([type, response.status]).toEqual([type, 415]);
    expect(await response.json()).toEqual({ status: "invalid" });
    expect(request.bodyUsed).toBe(false);
  }
  expect(mocks.person).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  for (const type of ["application/json; charset=utf-8", "Application/JSON"])
    expect((await post(body, { headers: { "content-type": type } }).answer).status).toBe(200);
});

it("answers a repeated call without an output", async () => {
  mocks.run.mockResolvedValueOnce({ status: "already_saved" });
  const response = await post(body).answer;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "already_saved" });
});

it("refuses a body that is too large, open or malformed", async () => {
  for (const value of [
    { ...body, input: { note: "x".repeat(70_000) } },
    { ...body, more: 1 },
    { ...body, contactId: 1 },
    [body],
    "null",
    "{",
    '{"contactId":"a","contactId":"b"}',
  ]) {
    const response = await post(value).answer;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: "invalid" });
  }
  expect(mocks.run).not.toHaveBeenCalled();
  // The largest input still passes with the fields around it.
  expect((await post({ ...body, input: { note: "x".repeat(65_525) } }).answer).status).toBe(200);
});

it("gives every refusal a status, and says when to try again", async () => {
  const statuses: Record<InteractiveRefusal, number> = {
    invalid: 400,
    permission_lost: 403,
    consent_missing: 409,
    plugin_disabled: 409,
    plugin_invalid: 409,
    plugin_updated: 409,
    conflict: 409,
    document_limit: 409,
    names_hidden: 403,
    key_reused: 409,
    cancelled: 499,
    failed: 502,
    invalid_output: 502,
    busy: 503,
    unavailable: 503,
  };
  for (const [status, code] of Object.entries(statuses)) {
    mocks.run.mockResolvedValueOnce({ status } as InteractiveAnswer);
    const response = await post(body).answer;
    expect([status, response.status]).toEqual([status, code]);
    expect(response.headers.get("retry-after")).toBe(status === "busy" ? "2" : null);
    expect(await response.json()).toEqual({ status });
  }
});

it("names the settings that are missing in the log alone", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const names = {
      WEFT_BUSINESS_DATABASE_URL: mocks.business,
      WEFT_JOBS_DATABASE_URL: mocks.jobs,
      WEFT_COMPANY_ID: mocks.company,
    };
    for (const missing of [
      ...Object.keys(names).map((name) => [name]),
      ["WEFT_JOBS_DATABASE_URL", "WEFT_COMPANY_ID"],
    ]) {
      log.mockClear();
      for (const name of missing) names[name as keyof typeof names].mockReturnValueOnce(undefined);
      const response = await post(body).answer;
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('{"status":"unavailable"}');
      expect(log.mock.calls).toEqual([[`weft: plugins.unavailable setting=${missing.join(",")}`]]);
    }
    expect(mocks.run).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it("logs no request data, and nothing when the person has left", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    mocks.run.mockRejectedValueOnce(new Error("secret-input"));
    const failed = await post(body).answer;
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe('{"status":"unavailable"}');
    expect(log.mock.calls).toEqual([["weft: plugins.unavailable name=Error"]]);
    log.mockClear();
    const page = new AbortController();
    mocks.run.mockImplementationOnce(async () => {
      page.abort();
      throw new Error("secret-input");
    });
    expect((await post(body, { signal: page.signal }).answer).status).toBe(499);
    mocks.run.mockRejectedValueOnce(Object.assign(new Error("secret-input"), { code: "42501" }));
    expect((await post(body).answer).status).toBe(403);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
