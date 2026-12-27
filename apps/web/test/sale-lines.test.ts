// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { saleLines } from "../app/records/sale-lines";

it("shows frozen order totals, payment dates, delivery and support without private snapshots", () => {
  const lines = saleLines(
    {
      kind: "sale",
      number: "PRE-1",
      acceptedAt: "2026-03-05T19:00:00Z",
      signature: { signer: "private signer" },
      orders: [
        {
          number: "ORD-1",
          revision: 2,
          createdAt: "2026-03-06T09:00:00Z",
          document: {
            tax: { mode: "included_only", currency: "EUR", rounding: "half_up", rule: "after_tax" },
            discountBps: 1000,
            lines: [
              {
                body: { private: "raw" },
                printable: "Table",
                money: { grossMinor: "12000", vatIncluded: true },
              },
            ],
          },
        },
      ],
      payments: [
        {
          kind: "receipt",
          amount: "10800",
          input: { paidOn: "2026-03-08", means: "cash", account: "private account" },
        },
      ],
      afterSales: [
        {
          kind: "delivery",
          detail: "Main door",
          state: "delivered",
          history: [{ at: "2026-03-12T10:00:00Z" }],
        },
        {
          kind: "ticket",
          detail: "Replace a leg",
          state: "resolved",
          history: [{ at: "2026-03-15T11:00:00Z" }],
        },
      ],
    },
    "en",
  ).join("\n");
  expect(lines).toContain("Total 108.00 EUR");
  expect(lines).toContain("Payment · 2026-03-08 · 108.00 EUR · Cash");
  expect(lines).toContain("Delivery · Main door · Delivered · 2026-03-12");
  expect(lines).toContain("After-sales case · Replace a leg · Resolved · 2026-03-15");
  expect(lines).not.toMatch(/private|raw|object Object/);
});
it("keeps missing imported amounts and days distinct from zero and the entry date", () => {
  const lines = saleLines(
    {
      kind: "imported_sale",
      revisions: [{ label: "Archivio", revision: 1, payload: { document: { money: null } } }],
      payments: [{ kind: "receipt", amount: "100", at: "2026-02-01", input: {} }],
    },
    "it",
  ).join("\n");
  expect(lines).toContain("Archivio");
  expect(lines).toContain("Importo non registrato");
  expect(lines).not.toMatch(/01\/02\/2026|0,00/);
});

it("shows the full confirmed balance instead of the increment", () => {
  const lines = saleLines(
    { payments: [{ kind: "confirmation", input: { paid: "2500" }, amount: "1000" }] },
    "en",
  );
  expect(lines[0]).toContain("25.00");
  expect(lines[0]).not.toContain("10.00");
});

it("shows instants on the day of the server and plain dates as written", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Europe/Rome";
  try {
    const lines = saleLines(
      {
        kind: "sale",
        number: "PRE-2",
        acceptedAt: "2026-12-31T23:30:00+00:00",
        payments: [{ kind: "receipt", amount: "100", input: { paidOn: "2026-12-31" } }],
      },
      "en",
    );
    expect(lines[0]).toContain("2027-01-01");
    expect(lines[1]).toContain("2026-12-31");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
