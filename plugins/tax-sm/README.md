# San Marino (`com.weft.tax-sm`)

Data-only provider of `tax.regime@1`. The regime id is `sm`. The pack ships marked `unverified`.

The only rate included is the ordinary import tax (imposta monofase sulle importazioni) of 17% from published notices dated 22 November 2011. It is not VAT. Reduced rates are not included. Nothing here is an accountant's check. The product shows the unverified mark until the owner records that check.

The regime document lives in `content/regime.json` so the licence gate can admit it. Install reads that file and stores it after the same check. It is not copied into `release/`.

Code in this package, where any is added later, is AGPL-3.0-only. The rule data is CC0-1.0.
