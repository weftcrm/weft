// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { authorizePacing } from "../lib/authorize-pacing.ts";

it("returns a cancelled authorize waiter's turn to the next request", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  try {
    const pace = authorizePacing(16);
    const started: number[] = [];
    pace(() => started.push(1));
    const cancel = pace(() => started.push(2));
    pace(() => started.push(3));
    cancel();
    vi.advanceTimersByTime(62);
    expect(started).toEqual([1]);
    vi.advanceTimersByTime(1);
    expect(started).toEqual([1, 3]);
    vi.advanceTimersByTime(200);
    expect(started).toEqual([1, 3]);
  } finally {
    vi.useRealTimers();
  }
});
