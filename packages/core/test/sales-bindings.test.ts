// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { salesOffers } from "../src/sales-bindings.ts";

it("offers only supported version one sales capabilities for binding", () => {
  expect(
    salesOffers({
      "sales.quotes": "1",
      "sales.deals": "1.0.0",
      "sales.orders": "2",
      "sales.products": "10",
      "sales.extra": "1",
      "tax.regime": "1",
    }),
  ).toEqual(["sales.deals", "sales.quotes"]);
});
