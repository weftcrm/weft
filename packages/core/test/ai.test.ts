// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { routeAi } from "../src/ai/router.ts";

it("defaults to Europe, requires US acknowledgement and blocks health transfers", async () => {
  const send = vi.fn(async () => ({ value: "ok", cost: 0 }));
  const request = {
    payment: { kind: "own-key" },
    provider: { id: "example-us", region: "US", send },
    selectedProvider: "example-us",
    health: false,
  } as const;
  await expect(routeAi(request)).rejects.toThrow("ai_policy");
  await expect(routeAi({ ...request, selected: "US" })).rejects.toThrow("ai_policy");
  await expect(
    routeAi({
      ...request,
      selected: "US",
      acknowledged: true,
      health: true,
      authorizeHealth: async () => true,
    }),
  ).rejects.toThrow("ai_policy");
  await expect(
    routeAi({ ...request, selected: "US", acknowledged: true, selectedProvider: "another" }),
  ).rejects.toThrow("ai_policy");
  expect(send).not.toHaveBeenCalled();
  expect(await routeAi({ ...request, selected: "US", acknowledged: true })).toBe("ok");
  expect(await routeAi({ ...request, provider: { region: "EU", send } })).toBe("ok");
  const personal = { kind: "personal", connectionActive: async () => true } as const;
  await expect(routeAi({ ...request, payment: personal, health: true })).rejects.toThrow(
    "ai_policy",
  );
  await expect(
    routeAi({ ...request, payment: { ...personal, connectionActive: async () => false } }),
  ).rejects.toThrow("ai_policy");
  expect(
    await routeAi({
      ...request,
      payment: personal,
      health: true,
      authorizeHealth: async () => true,
    }),
  ).toBe("ok");
  expect(
    await routeAi({ ...request, payment: { kind: "local" }, provider: { region: "local", send } }),
  ).toBe("ok");
});

it("reserves before dispatch, never retries an uncertain call and settles the reported cost", async () => {
  const budget = { reserve: vi.fn(async () => true), settle: vi.fn(async () => true) };
  const send = vi.fn(async () => ({ value: "ok", cost: 3 }));
  const request = {
    payment: { kind: "credits", budget, id: "request", maximum: 5 },
    provider: { region: "EU", send },
    health: false,
  } as const;
  budget.reserve.mockResolvedValueOnce(false);
  await expect(routeAi(request)).rejects.toThrow("ai_budget");
  expect(send).not.toHaveBeenCalled();
  send.mockRejectedValueOnce(new Error("offline"));
  await expect(routeAi(request)).rejects.toThrow("offline");
  expect(send).toHaveBeenCalledTimes(1);
  expect(budget.settle).not.toHaveBeenCalled();
  expect(await routeAi({ ...request, payment: { ...request.payment, id: "second" } })).toBe("ok");
  expect(budget.settle).toHaveBeenCalledWith("second", 3);
});
