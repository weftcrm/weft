// SPDX-License-Identifier: AGPL-3.0-only
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { expect, it } from "vitest";
import { repositoryRoot } from "../src/repository-root.ts";
import { MONEY_CAP, RATE_CAP, rateBpsAt, taxLine } from "../src/tax.ts";

interface PackRate {
  readonly category: string;
  readonly rate_bps: number;
  readonly valid_from: string;
  readonly valid_to: string | null;
}

interface ExpectedLine {
  readonly amount: bigint;
  readonly included: boolean;
  readonly net: bigint;
  readonly vat: bigint;
  readonly gross: bigint;
}

/** Written-out results. Not produced by taxLine. */
const TABLE: Readonly<Record<number, readonly ExpectedLine[]>> = {
  2200: [
    { amount: 12_000n, included: true, net: 9_836n, vat: 2_164n, gross: 12_000n },
    { amount: 12_000n, included: false, net: 12_000n, vat: 2_640n, gross: 14_640n },
    { amount: 10_000n, included: true, net: 8_197n, vat: 1_803n, gross: 10_000n },
    { amount: 10_000n, included: false, net: 10_000n, vat: 2_200n, gross: 12_200n },
    { amount: 0n, included: true, net: 0n, vat: 0n, gross: 0n },
  ],
  1700: [
    { amount: 12_000n, included: true, net: 10_256n, vat: 1_744n, gross: 12_000n },
    { amount: 12_000n, included: false, net: 12_000n, vat: 2_040n, gross: 14_040n },
    { amount: 10_000n, included: true, net: 8_547n, vat: 1_453n, gross: 10_000n },
    { amount: 10_000n, included: false, net: 10_000n, vat: 1_700n, gross: 11_700n },
    { amount: 0n, included: false, net: 0n, vat: 0n, gross: 0n },
  ],
};

function pack(folder: string) {
  const file = join(repositoryRoot(), "plugins", folder, "content", "regime.json");
  return JSON.parse(readFileSync(file, "utf8")) as {
    regime_id: string;
    rounding: string;
    rates: PackRate[];
  };
}

it("tax line uses integer minor units and half-up for both packs", () => {
  const italy = pack("tax-it");
  const sanMarino = pack("tax-sm");
  expect(rateBpsAt(italy, "standard", "2026-12-14")).toBe(2200);
  expect(rateBpsAt(italy, "standard", "2012-01-01")).toBe(2100);
  expect(rateBpsAt(sanMarino, "ordinary", "2026-12-14")).toBe(1700);
  for (const document of [italy, sanMarino]) {
    const rate = rateBpsAt(
      document,
      document.regime_id === "it" ? "standard" : "ordinary",
      "2026-12-14",
    );
    expect(rate).not.toBeNull();
    for (const line of TABLE[rate ?? 0] ?? []) {
      expect(
        taxLine({
          amountMinor: line.amount,
          vatIncluded: line.included,
          rateBps: rate ?? 0,
          rounding: document.rounding,
        }),
      ).toEqual({ ok: true, netMinor: line.net, vatMinor: line.vat, grossMinor: line.gross });
    }
  }
  const chair = taxLine({
    amountMinor: 12_000n,
    vatIncluded: true,
    rateBps: 2200,
    rounding: "half_up",
  });
  expect(chair).toEqual({ ok: true, netMinor: 9_836n, vatMinor: 2_164n, grossMinor: 12_000n });
  const net = taxLine({
    amountMinor: 9_836n,
    vatIncluded: false,
    rateBps: 2200,
    rounding: "half_up",
  });
  expect(net).toEqual({ ok: true, netMinor: 9_836n, vatMinor: 2_164n, grossMinor: 12_000n });
});

it("tax line refuses a rate and an amount one past the limit and accepts the limit", () => {
  const atRate = taxLine({
    amountMinor: 10_000n,
    vatIncluded: true,
    rateBps: RATE_CAP,
    rounding: "half_up",
  });
  expect(atRate).toEqual({ ok: true, netMinor: 5_000n, vatMinor: 5_000n, grossMinor: 10_000n });
  expect(
    taxLine({ amountMinor: 10_000n, vatIncluded: true, rateBps: RATE_CAP + 1, rounding: "half_up" })
      .ok,
  ).toBe(false);
  expect(
    taxLine({ amountMinor: MONEY_CAP, vatIncluded: false, rateBps: 0, rounding: "half_up" }),
  ).toEqual({ ok: true, netMinor: MONEY_CAP, vatMinor: 0n, grossMinor: MONEY_CAP });
  expect(
    taxLine({ amountMinor: MONEY_CAP + 1n, vatIncluded: false, rateBps: 0, rounding: "half_up" })
      .ok,
  ).toBe(false);
  expect(
    taxLine({ amountMinor: 1n, vatIncluded: true, rateBps: 22.5, rounding: "half_up" }).ok,
  ).toBe(false);
});

it("rate lookup uses the latest range that covers the date", () => {
  const document = {
    rounding: "half_up",
    rates: [
      { category: "ordinary", rate_bps: 1000, valid_from: "2011-01-01", valid_to: "2011-12-31" },
      { category: "ordinary", rate_bps: 1700, valid_from: "2011-11-22", valid_to: null },
    ],
  };
  expect(rateBpsAt(document, "ordinary", "2011-12-01")).toBe(1700);
  expect(rateBpsAt(document, "ordinary", "2011-06-01")).toBe(1000);
  expect(rateBpsAt(document, "ordinary", "2010-12-31")).toBeNull();
});

it("no regime document lives outside the tax packs", () => {
  const root = repositoryRoot();
  const hits: string[] = [];
  const skip = new Set(["node_modules", ".git", "dist", ".next", ".test-results"]);
  const categories = new Set<string>();
  const rates = new Set<string>();
  const regimes = new Set<string>();
  for (const pack of ["plugins/tax-it/content/regime.json", "plugins/tax-sm/content/regime.json"]) {
    const document = JSON.parse(readFileSync(join(root, pack), "utf8")) as {
      regime_id: string;
      categories: { id: string }[];
      rates: { rate_bps: number }[];
    };
    // Two-letter regime ids (it, sm, and a fixture such as fy) are also locale
    // codes. A scan of those two letters would match ordinary copy, so they
    // stay unscanned. A longer id is still a country token.
    if (document.regime_id.length > 2) regimes.add(document.regime_id);
    for (const category of document.categories) categories.add(category.id);
    for (const rate of document.rates) rates.add(String(rate.rate_bps));
  }
  // Official pack ids are named once, in the release registry.
  const registry = "packages/core/src/plugin-integrity/release.ts";
  const codeExt = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".sql", ".css", ".json"]);
  const literal = new RegExp(
    [...rates]
      .flatMap((bps) => {
        const basis = Number(bps);
        // 400, 500 and 1000 collide with ordinary constants, and 4%, 5% and
        // 10% with ordinary proportions. The "rate_bps" scan still catches
        // those rates. 1700, 2100 and 2200 are the country rates.
        if (basis < 1700) return [];
        const percent = basis / 100;
        const fraction = (basis / 10000).toFixed(2);
        return [
          `(?<![0-9A-Fa-fx{#])${basis}(?![0-9])`,
          `(?<![0-9.])${fraction.replace(".", String.raw`\.`)}(?![0-9])`,
          `(?<![0-9])${percent}%`,
        ];
      })
      .join("|"),
  );
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder)) {
      if (skip.has(entry)) continue;
      const path = join(folder, entry);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      if (!stat.isFile()) continue;
      if (entry.endsWith(".test.ts") || entry.endsWith(".test.tsx")) continue;
      const rel = relative(root, path).split(sep).join("/");
      if (rel.startsWith("plugins/tax-")) continue;
      if (rel.split("/").includes("test")) continue;
      const text = readFileSync(path, "utf8");
      if (rel !== registry && text.includes("com.weft.tax-")) hits.push(`${rel}: com.weft.tax-`);
      for (const id of categories) {
        if (text.includes(`"${id}"`)) hits.push(`${rel}: ${id}`);
      }
      for (const id of regimes) {
        if (text.includes(`"${id}"`)) hits.push(`${rel}: ${id}`);
      }
      for (const bps of rates) {
        if (text.includes(`"rate_bps": ${bps}`) || text.includes(`"rate_bps":${bps}`)) {
          hits.push(`${rel}: ${bps}`);
        }
      }
      const ext = entry.includes(".") ? entry.slice(entry.lastIndexOf(".")) : "";
      // A plan sentence may name the demo rate. A code literal may not. The
      // version of a package in a manifest (pdfkit 0.21.0) is not a rate.
      const code = entry === "package.json" ? text.replace(/"\d+\.\d+\.\d+"/g, '""') : text;
      if (codeExt.has(ext) && literal.test(code)) hits.push(`${rel}: rate literal`);
    }
  };
  walk(root);
  expect(hits).toEqual([]);
});

it("ships included prices without a category, rate or extra note", () => {
  const included = pack("tax-included");
  expect(included).toMatchObject({
    regime_id: "included",
    mode: "included_only",
    mark: "unverified",
    categories: [],
    rates: [],
    legal_notes: [{ en: "Taxes included", it: "Imposte incluse" }],
  });
  expect(rateBpsAt(included, "standard", "2026-12-14")).toBeNull();
});
