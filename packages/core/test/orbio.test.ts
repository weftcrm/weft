// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { routeAi } from "../src/ai/router.ts";

it("requires both checks for confidential own-key health transfers", async () => {
  const send = vi.fn(async () => ({ value: "ok", cost: 0 }));
  const request = {
    payment: { kind: "own-key" },
    health: true,
    selected: "US",
    acknowledged: true,
    selectedProvider: "fixture",
    provider: { region: "US", id: "fixture", send },
  } as const;
  const yes = async () => true;
  for (const accepted of [false, true]) {
    await expect(
      routeAi({
        ...request,
        authorizeHealth: async () => accepted,
        authorizePrivateTransfer: async () => !accepted,
      }),
    ).rejects.toThrow("ai_policy");
  }
  expect(send).not.toHaveBeenCalled();
  expect(await routeAi({ ...request, authorizeHealth: yes, authorizePrivateTransfer: yes })).toBe(
    "ok",
  );
});
