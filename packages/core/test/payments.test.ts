// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { instalments, paymentBalance } from "../src/payments.ts";

it("keeps the remainder in the final instalment and credits until explicitly reversed", () => {
  expect(instalments(1001n, 3)).toEqual({ part: 333n, last: 335n });
  expect(() => instalments(1n, 2)).toThrow();
  expect(paymentBalance(500n, 700n)).toEqual({ due: 0n, credit: 200n });
  expect(paymentBalance(500n, 700n - 250n)).toEqual({ due: 50n, credit: 0n });
});
