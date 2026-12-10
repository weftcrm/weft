# Vendite (Sales): official plugin (placeholder)

Licence: AGPL-3.0-only, except `content/`, which is CC0-1.0.

Nothing of the plugin is built yet. Its identity card, the one the check command explains in Italian, is the fixture `packages/plugin-manifest/fixtures/vendite.manifest.json`. Installing and turning Vendite on comes later.

Vendite will be installed by default and can be turned off or replaced. It will add:

- deals, quotes, orders and price lists;
- payments and referrals.

It uses only what the core exposes through its manifest, like any other plugin. When it is built, this folder gets a `package.json` and joins the pnpm workspace.

`content/` will hold the templates and texts of this plugin (document templates, example record types, knowledge texts). They are CC0-1.0 so that third-party plugins can reuse them without taking on the AGPL.
