// SPDX-License-Identifier: AGPL-3.0-only
import { type Bundle, bundlesOffer } from "@weft/core";

/** Presentation hints only. Catalog operations have no site or assignee. */
export function catalogControls(bundles: readonly Bundle[]) {
  const company = bundles.filter((bundle) => bundle.scope === "all");
  const addProduct = bundlesOffer(company, "catalog", "create", ["name"]);
  const addList = bundlesOffer(company, "catalog", "create", ["name", "currency", "vat_included"]);
  const setPrice = bundlesOffer(company, "catalog", "update", ["amount"]);
  return {
    read: bundlesOffer(company, "catalog", "read", [
      "name",
      "amount",
      "currency",
      "vat_included",
      "regime",
    ]),
    addProduct,
    addList,
    setPrice,
    /** A file of prices adds products and lists too. */
    importPrices: addProduct && addList && setPrice,
    /** Also to link a price to an article and to put a withdrawn one back on sale. */
    withdrawPrice: bundlesOffer(company, "catalog", "delete", ["amount"]),
    setRegime: bundlesOffer(company, "catalog", "update", ["regime"]),
    install: bundlesOffer(company, "plugin", "update", ["lifecycle"]),
  };
}
