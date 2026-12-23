// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import {
  applyShareTextDecision,
  defaultShareFields,
  parseShareFields,
  SHARE_FIELDS_NEVER,
  SHARE_FIELDS_OFF,
  SHARE_FIELDS_ON,
  SHARE_LIMITS,
  shareTextHash,
} from "../src/letter.ts";

it("keeps supplier-link duration and open counts inside the owner caps", () => {
  expect(SHARE_LIMITS.defaultSeconds).toBe(1800);
  expect(SHARE_LIMITS.maxSeconds).toBe(604800);
  expect(SHARE_LIMITS.defaultOpens).toBe(3);
  expect(SHARE_LIMITS.maxOpens).toBe(10);
});

it("starts the generic supplier document with the closed field list", () => {
  expect([...SHARE_FIELDS_ON]).toEqual([
    "reference",
    "product",
    "description",
    "measurements",
    "variant",
    "options",
    "quantity",
    "delivery_date",
  ]);
  expect([...SHARE_FIELDS_OFF]).toEqual([
    "customer_name",
    "delivery_address",
    "delivery_phone",
    "delivery_notes",
  ]);
  expect([...SHARE_FIELDS_NEVER]).toEqual([
    "prices",
    "discounts",
    "margins",
    "tax_code",
    "customer_email",
    "internal_notes",
    "health",
  ]);
  expect(defaultShareFields()).toEqual({
    reference: true,
    product: true,
    description: true,
    measurements: true,
    variant: true,
    options: true,
    quantity: true,
    delivery_date: true,
    customer_name: false,
    delivery_address: false,
    delivery_phone: false,
    delivery_notes: false,
  });
});

it("refuses an unknown supplier-document key and every never field", () => {
  expect(() => parseShareFields({ extra: true })).toThrow();
  for (const key of SHARE_FIELDS_NEVER) {
    expect(() => parseShareFields({ [key]: true })).toThrow();
  }
  expect(parseShareFields({ customer_name: true }).customer_name).toBe(true);
  expect(parseShareFields({}).reference).toBe(true);
});

it("binds a free-text decision to that text and that revision", () => {
  const original = "Deliver after the holiday";
  const hash = shareTextHash(original, 2);
  expect(shareTextHash(original, 2)).toBe(hash);
  expect(shareTextHash(original, 3)).not.toBe(hash);
  expect(shareTextHash("other", 2)).not.toBe(hash);
  expect(
    applyShareTextDecision({
      original,
      revision: 2,
      hash,
      choice: "include",
    }),
  ).toBe(original);
  expect(
    applyShareTextDecision({
      original,
      revision: 2,
      hash,
      choice: "correct",
      corrected: "Deliver Monday",
    }),
  ).toBe("Deliver Monday");
  expect(
    applyShareTextDecision({
      original,
      revision: 2,
      hash,
      choice: "exclude",
    }),
  ).toBeUndefined();
  expect(() =>
    applyShareTextDecision({
      original,
      revision: 3,
      hash,
      choice: "include",
    }),
  ).toThrow();
});
