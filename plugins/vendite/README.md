# Vendite

Official Sales plugin skeleton (`com.weft.vendite`). The card declares
`sales.products@1`, `sales.deals@1`, `sales.quotes@1` and `sales.orders@1`.
The menu slot is `app.menu`. Code runs only through the core plugin runner,
and only after the barrier gate allows it.

With a person in scope, the runner lists readable quotes and the latest revision
of each readable order. The other two list actions answer `vendite_not_ready`. Any other
operation answers `invalid`. A disabled installation answers `plugin_disabled`
and keeps its records.

Texts under `content/` are CC0-1.0. The package is AGPL-3.0-only.
