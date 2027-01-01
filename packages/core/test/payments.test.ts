// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { instalments, paymentBalance, reversiblePayments } from "../src/payments.ts";

it("keeps the remainder in the final instalment and credits until explicitly reversed", () => {
  expect(instalments(1001n, 3)).toEqual({ part: 333n, last: 335n });
  expect(() => instalments(1n, 2)).toThrow();
  expect(paymentBalance(500n, 700n)).toEqual({ due: 0n, credit: 200n });
  expect(paymentBalance(500n, 700n - 250n)).toEqual({ due: 50n, credit: 0n });
});

it("offers for a reversal what is left of each payment, up to what is left of all", () => {
  const event = (id: string, kind: "receipt" | "reversal" | "void", amount: string, to?: string) =>
    ({ id, kind, amount, movement: to ?? null }) as Parameters<
      typeof reversiblePayments
    >[0]["events"][number];
  const events = [
    event("a", "receipt", "500"),
    event("b", "receipt", "300"),
    event("c", "void", "900"),
    event("d", "reversal", "300", "b"),
    event("e", "reversal", "100", "a"),
  ];
  const left = (net: string) => reversiblePayments({ events, net }).map((e) => [e.id, e.left]);
  expect(left("400")).toEqual([["a", 400n]]);
  // An imported reversal names no payment, so it only lowers the net amount.
  expect(left("150")).toEqual([["a", 150n]]);
  expect(left("0")).toEqual([]);
  for (const id of ["", " ", "a"]) {
    const ambiguous = [...events, event(id, "receipt", "400")];
    for (const historical of [true, false])
      expect(reversiblePayments({ events: ambiguous, net: "800", historical })).toEqual([]);
  }
});
