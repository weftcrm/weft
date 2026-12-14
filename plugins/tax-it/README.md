# Italy (`com.weft.tax-it`)

Data-only provider of `tax.regime@1` for the published Italian VAT categories. The regime id is `it`. The mark is `none`: the categories are the published ordinary rates, not a classification of a product.

The regime document lives in `content/regime.json` so the licence gate can admit it. Install reads that file and stores it after the same check. It is not copied into `release/`, and `release-files.json` lists only the manifest: the release hash is not a second admission mechanism.

Code in this package, where any is added later, is AGPL-3.0-only. The rule data is CC0-1.0.
