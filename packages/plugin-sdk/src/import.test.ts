// SPDX-License-Identifier: MIT
import { expect, it, vi } from "vitest";
import { reserveHistoricalNumbers } from "./import.ts";

it("reserves the maximum once and returns the current counter", async () => {
  const reserve = vi.fn(async () => 99);
  const run = (numbers: number[]) =>
    reserveHistoricalNumbers(reserve, "example", "ticket", numbers);
  expect(await run([])).toBeUndefined();
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(run([84, invalid])).rejects.toThrow(RangeError);
  }
  expect(await run([7, 84, 12])).toBe(99);
  expect(reserve).toHaveBeenCalledExactlyOnceWith("example", "ticket", 84);
});
